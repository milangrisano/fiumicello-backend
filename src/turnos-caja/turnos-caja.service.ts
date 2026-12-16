import { Injectable, NotFoundException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Like } from 'typeorm';
import { TurnoCaja } from '../entities/turno-caja.entity';
import { MovimientoCaja } from '../entities/movimiento-caja.entity';
import { Venta } from '../entities/venta.entity';
import { PagoPedido } from '../entities/pago-pedido.entity';
import { Pedido } from '../entities/pedido.entity';
import { Factura } from '../entities/factura.entity';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { nowLocalISO, hoyLocal, nowLocalDate } from '../common/date-utils';

export interface ArqueoResult {
  turno: TurnoCaja;
  porMedio: { medio: string; total: number }[];
  efectivoInicial: number;
  ventasEfectivo: number;
  propinaEfectivo: number;
  egresos: number;
  ingresos: number;
  comprasDelDia: { fuente: string; nombre: string; detalle: string | null; monto: number }[];
  totalCompras: number;
  efectivoTeorico: number;
  efectivoFisico: number | null;
  faltante: number;   // >0 => NO se puede cerrar
  excedente: number;  // >0 => propina/sobrante (no bloquea)
  puedeCerrar: boolean;
}

@Injectable()
export class TurnosCajaService {
  constructor(
    @InjectRepository(TurnoCaja) private turnos: Repository<TurnoCaja>,
    @InjectRepository(MovimientoCaja) private movs: Repository<MovimientoCaja>,
    @InjectRepository(Venta) private ventas: Repository<Venta>,
    @InjectRepository(PagoPedido) private pagosPedido: Repository<PagoPedido>,
    @InjectRepository(Pedido) private pedidos: Repository<Pedido>,
    @InjectRepository(Factura) private facturas: Repository<Factura>,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** Turno abierto del cajero (si lo hay). */
  async abierto(idCajero: number): Promise<TurnoCaja | null> {
    return this.turnos.findOne({ where: { id_cajero: idCajero, estado: 'abierto' } });
  }

  /** Turno activo para operar (cualquiera abierto, para ligar ventas). */
  async activo(): Promise<TurnoCaja | null> {
    return this.turnos.findOne({ where: { estado: 'abierto' }, order: { id: 'DESC' } });
  }

  async abrir(idCajero: number, efectivoInicial: number): Promise<TurnoCaja> {
    const existente = await this.abierto(idCajero);
    if (existente) throw new BadRequestException('Ya tiene un turno de caja abierto.');
    const fechaHoy = hoyLocal(); // YYYY-MM-DD local (America/Bogota)
    const delDia = await this.turnos.count({
      where: { fecha: Like(`${fechaHoy}%`) } as any,
    });
    const t = this.turnos.create({
      id_cajero: idCajero,
      fecha: nowLocalISO(),
      numero_dia: delDia + 1,
      estado: 'abierto',
      efectivo_inicial: efectivoInicial,
    });
    const guardado = await this.turnos.save(t);
    // Al abrir un turno nuevo, la pestaña de cocina debe empezar vacía: las
    // comandas del turno previo que quedaron en los estados activos de cocina
    // (en espera / preparando / listos) se marcan 'retirada' (desaparecen de
    // la cola). Persisten en BD: no afecta venta ni caja, solo la vista cocina.
    // (Decisión Enrique 2026-12-16: un turno nuevo no debe mostrar comandas de
    // turnos anteriores.)
    const activasCocina = await this.pedidos.find({
      where: [{ estado_cocina: 'recibida' }, { estado_cocina: 'preparando' }, { estado_cocina: 'lista' }],
    });
    if (activasCocina.length > 0) {
      for (const p of activasCocina) p.estado_cocina = 'retirada';
      await this.pedidos.save(activasCocina);
      this.realtime.emitCocinaEstado({ limpiado: true });
    }
    this.realtime.emitTurnoAbierto({ id: guardado.id, id_cajero: guardado.id_cajero });
    return guardado;
  }

  private async calcularArqueo(t: TurnoCaja): Promise<ArqueoResult> {
    const ventasTurno = await this.ventas.find({
      where: { id_turno: t.id, anulada: false },
    });
    const porMedioMap = new Map<string, number>();
    let ventasEfectivo = 0;
    for (const v of ventasTurno) {
      // Check if this sale has split payments
      const pagos = await this.pagosPedido.find({ where: { id_venta: v.id } });
      if (pagos && pagos.length > 0) {
        // Split payment: sum each part under its own forma_pago_nombre
        for (const pago of pagos) {
          const medio = pago.forma_pago_nombre || 'Sin medio';
          if (medio.toLowerCase() === 'pendiente') continue; // excluded
          const monto = Number(pago.monto ?? 0);
          porMedioMap.set(medio, (porMedioMap.get(medio) || 0) + monto);
          if (medio.toLowerCase() === 'efectivo') ventasEfectivo += monto;
        }
      } else {
        // Legacy: entire sale under its forma_pago_nombre
        const medio = v.forma_pago_nombre || 'Sin medio';
        if (medio.toLowerCase() === 'pendiente') continue; // excluded
        const total = Number(v.total ?? 0);
        porMedioMap.set(medio, (porMedioMap.get(medio) || 0) + total);
        if (medio.toLowerCase() === 'efectivo') ventasEfectivo += total;
      }
    }
    const porMedio = [...porMedioMap.entries()].map(([medio, total]) => ({ medio, total }));

    const movs = await this.movs.find({ where: { id_turno: t.id } });
    let egresos = 0;
    let ingresos = 0;
    const movsEgreso = movs.filter((m) => m.tipo === 'egreso');
    const movsIngreso = movs.filter((m) => m.tipo === 'ingreso');
    for (const m of movs) {
      const monto = Number(m.monto ?? 0);
      if (m.tipo === 'egreso') egresos += monto;
      else if (m.tipo === 'ingreso') ingresos += monto;
    }

    // Compras del día: el día calendario del turno (regla 2026-12-16: las 24h
    // del día calendario son hábiles para las compras de ese turno, sin importar
    // la hora del cierre). Incluye facturas de compra (proveedor) del día + los
    // egresos de caja del turno (concepto).
    const diaTurno = (t.fecha || '').slice(0, 10);
    const facturasDia = await this.facturas.find({
      where: { fecha: diaTurno as any },
    });
    const comprasDelDia = [
      ...facturasDia.map((f) => ({
        fuente: 'factura',
        nombre: f.proveedor || f.numero_factura || 'Compra',
        detalle: f.numero_factura || null,
        monto: Number(f.total_con_impuestos ?? 0),
      })),
      ...movsEgreso.map((m) => ({
        fuente: 'egreso',
        nombre: m.concepto || 'Egreso',
        detalle: null,
        monto: Number(m.monto ?? 0),
      })),
    ].sort((a, b) => b.monto - a.monto);
    const totalCompras = comprasDelDia.reduce((s, c) => s + c.monto, 0);

    const efectivoInicial = Number(t.efectivo_inicial ?? 0);
    const propinaEfectivo = Number(t.propina_efectivo ?? 0);
    // Teórico que debe quedar en caja:
    const efectivoTeorico = efectivoInicial + ventasEfectivo - propinaEfectivo - egresos + ingresos;
    const efectivoFisico = t.efectivo_final != null ? Number(t.efectivo_final) : null;

    let faltante = 0;
    let excedente = 0;
    if (efectivoFisico != null) {
      if (efectivoTeorico > efectivoFisico) faltante = efectivoTeorico - efectivoFisico;
      else if (efectivoFisico > efectivoTeorico) excedente = efectivoFisico - efectivoTeorico;
    }
    const puedeCerrar = faltante <= 0;

    return {
      turno: t,
      porMedio,
      efectivoInicial,
      ventasEfectivo,
      propinaEfectivo,
      egresos,
      ingresos,
      comprasDelDia,
      totalCompras,
      efectivoTeorico,
      efectivoFisico,
      faltante,
      excedente,
      puedeCerrar,
    };
  }

  async arqueo(idTurno: number): Promise<ArqueoResult> {
    const t = await this.turnos.findOne({ where: { id: idTurno } });
    if (!t) throw new NotFoundException('Turno no encontrado.');
    return this.calcularArqueo(t);
  }

  /** Cierra el turno. BLOQUEA si hay faltante de efectivo. */
  async cerrar(idTurno: number, efectivoFinal: number, propinaEfectivo: number, propinaOtros: number): Promise<TurnoCaja> {
    const t = await this.turnos.findOne({ where: { id: idTurno } });
    if (!t) throw new NotFoundException('Turno no encontrado.');
    if (t.estado === 'cerrado') throw new BadRequestException('El turno ya está cerrado.');
    t.propina_efectivo = propinaEfectivo;
    t.propina_otros = propinaOtros;
    t.efectivo_final = efectivoFinal;
    const a = await this.calcularArqueo(t);
    if (!a.puedeCerrar) {
      // guardamos la diferencia pero no cerramos
      t.diferencia = a.faltante;
      await this.turnos.save(t);
      throw new ForbiddenException(
        `No se puede cerrar: faltante de efectivo de ${a.faltante.toFixed(2)}. Cuadre la caja antes de cerrar.`,
      );
    }
    t.diferencia = 0;
    t.estado = 'cerrado';
    t.cierre_at = nowLocalDate();
    const cerrado = await this.turnos.save(t);
    this.realtime.emitTurnoCerrado({ id: cerrado.id });
    return cerrado;
  }

  async listar(): Promise<TurnoCaja[]> {
    return this.turnos.find({ order: { id: 'DESC' } });
  }
}
