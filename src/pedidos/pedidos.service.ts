import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Pedido } from '../entities/pedido.entity';
import { PedidoItem } from '../entities/pedido-item.entity';
import { ItemCarta } from '../entities/item-carta.entity';
import { CartaItemTamano } from '../entities/carta-item-tamano.entity';
import { FormaPago } from '../entities/forma-pago.entity';
import { Venta } from '../entities/venta.entity';
import { VentaItem } from '../entities/venta-item.entity';
import { Usuario } from '../entities/usuario.entity';
import { PagoPedido } from '../entities/pago-pedido.entity';
import * as bcrypt from 'bcrypt';
import { TurnosCajaService } from '../turnos-caja/turnos-caja.service';
import { nowLocalISO } from '../common/date-utils';
import { CorrelativoService } from '../common/correlativo.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';

export interface AddItemInput {
  id_producto: number;
  tamanio?: string | null;
  cantidad?: number;
  nota?: string | null;
  costo_unitario?: number | null;
}

export interface CreatePedidoInput {
  escenario: 'mesa' | 'para_llevar' | 'domicilio';
  numero_mesa?: string | null;
  cliente_nombre?: string | null;
  direccion?: string | null;
  telefono?: string | null;
  items: AddItemInput[];
}

@Injectable()
export class PedidosService {
  constructor(
    @InjectRepository(Pedido) private readonly pedidos: Repository<Pedido>,
    @InjectRepository(PedidoItem)
    private readonly pedidoItems: Repository<PedidoItem>,
    @InjectRepository(FormaPago)
    private readonly formasPago: Repository<FormaPago>,
    @InjectRepository(Venta)
    private readonly ventas: Repository<Venta>,
    @InjectRepository(VentaItem)
    private readonly ventaItems: Repository<VentaItem>,
    @InjectRepository(CartaItemTamano)
    private readonly tamaniosRepo: Repository<CartaItemTamano>,
    @InjectRepository(Usuario)
    private readonly usuarios: Repository<Usuario>,
    @InjectRepository(PagoPedido)
    private readonly pagosPedido: Repository<PagoPedido>,
    private readonly dataSource: DataSource,
    private readonly turnosCaja: TurnosCajaService,
    private readonly realtime: RealtimeGateway,
    private readonly correlativo: CorrelativoService,
  ) {}

  private async precio(prod: ItemCarta, tamanio?: string | null): Promise<number> {
    const t = (tamanio || '').trim();
    // Tamaños dinámicos (carta_item_tamanios): si existe una fila con ese
    // nombre, se usa su precio. Así soporta 1/2 Mediana, 1/2 Grande, ...
    if (t) {
      const fila = await this.tamaniosRepo.findOne({
        where: { id_item: prod.id, nombre: t },
      });
      if (fila) return Number(fila.precio);
    }
    // Fallback a las columnas fijas de legado por nombre.
    const tl = t.toLowerCase();
    if (tl === 'personal') return Number(prod.precio_personal ?? 0);
    if (tl === 'mediana') return Number(prod.precio_mediana ?? 0);
    if (tl === 'grande') return Number(prod.precio_grande ?? 0);
    return Number(prod.precio ?? 0);
  }

  private async recalcularDirecto(
    pedidoId: number,
    repo?: Repository<PedidoItem>,
  ): Promise<number> {
    const itemRepo = repo ?? this.pedidoItems;
    const items = await itemRepo.find({ where: { id_pedido: pedidoId } });
    let t = 0;
    for (const i of items) t += Number(i.subtotal);
    return t;
  }

  /** Create an order from its items (price snapshot at creation time). */
  async crear(data: CreatePedidoInput, usuarioId: number): Promise<Pedido> {
    if (!data.items || data.items.length === 0) {
      throw new BadRequestException('El pedido debe incluir al menos un item.');
    }
    const escenario = data.escenario || 'mesa';
    if (escenario === 'mesa' && !data.numero_mesa) {
      throw new BadRequestException('Indique el número de mesa.');
    }
    if (escenario === 'mesa' && data.numero_mesa) {
      const abierta = await this.pedidos.findOne({
        where: { estado: 'abierta', escenario: 'mesa', numero_mesa: data.numero_mesa },
      });
      if (abierta) {
        throw new BadRequestException(
          `La mesa ${data.numero_mesa} ya está abierta. Agrégale productos o pide su cuenta.`,
        );
      }
    }
    if (escenario === 'para_llevar' && !data.cliente_nombre) {
      throw new BadRequestException('Indique el nombre de la persona para llevarla.');
    }
    if (escenario === 'domicilio' && !data.cliente_nombre) {
      throw new BadRequestException('Indique el nombre para el domicilio.');
    }

    const p = await this.dataSource.transaction(async (em) => {
      const ped = em.getRepository(Pedido).create({
        estado: 'abierta',
        escenario,
        numero_mesa: data.numero_mesa || null,
        cliente_nombre: data.cliente_nombre || null,
        direccion: data.direccion || null,
        telefono: data.telefono || null,
        total: 0,
        creado_por: usuarioId ?? null,
        hora_pedido: new Date().toISOString(),
      });
      await em.getRepository(Pedido).save(ped);
      await this.agregarItems(ped.id, data.items, em.getRepository(PedidoItem));
      ped.total = await this.recalcularDirecto(ped.id, em.getRepository(PedidoItem));
      await em.getRepository(Pedido).save(ped);
      return ped;
    });
    const pedido = await this.obtener(p.id);
    this.realtime.emitComandaNueva({ id: pedido.id, escenario: pedido.escenario });
    return pedido;
  }

  private async agregarItems(
    pedidoId: number,
    items: AddItemInput[],
    repo?: Repository<PedidoItem>,
  ) {
    const itemRepo = repo ?? this.pedidoItems;
    for (const it of items) {
      const prod = await this.dataSource
        .getRepository(ItemCarta)
        .findOneBy({ id: it.id_producto });
      if (!prod) throw new NotFoundException('Producto no encontrado.');
      const cantidad = it.cantidad && it.cantidad > 0 ? it.cantidad : 1;
      const precio = await this.precio(prod, it.tamanio);
      // Costo: usa el valor explícito si lo envían, si no el del catálogo.
      const costo =
        it.costo_unitario != null && !isNaN(Number(it.costo_unitario))
          ? Number(it.costo_unitario)
          : (prod.costo != null ? Number(prod.costo) : null);
      await itemRepo.save(
        itemRepo.create({
          id_pedido: pedidoId,
          id_producto: prod.id,
          nombre: prod.nombre,
          tamanio: it.tamanio || null,
          cantidad,
          precio_unitario: precio,
          subtotal: precio * cantidad,
          costo_unitario: costo,
          nota: it.nota || null,
          created_at: new Date().toISOString(),
        }),
      );
    }
  }

  /** Add product(s) + note to an OPEN order. */
  async agregarItemsApi(id: number, items: AddItemInput[]) {
    const p = await this.pedidos.findOneBy({ id });
    if (!p) throw new NotFoundException('Pedido no encontrado.');
    if (p.estado !== 'abierta') {
      throw new ForbiddenException('Solo se pueden agregar items a pedidos abiertos.');
    }
    // Regla de negocio: una cuenta en COBRO por partes no admite más ítems.
    // (se detecta por numero_factura ya asignado = primer pago hecho).
    if (p.numero_factura) {
      throw new ForbiddenException('La cuenta ya está en cobro; no se pueden agregar más ítems.');
    }
    await this.agregarItems(id, items);
    const total = await this.recalcularDirecto(id);
    p.total = total;
    await this.pedidos.save(p);
    return this.obtener(id);
  }

  async listar(estado?: string, escenario?: string, idTurno?: number) {
    const where: any = {};
    if (estado) where.estado = estado;
    if (escenario) where.escenario = escenario;
    if (idTurno) where.id_turno = idTurno;
    const rows = await this.pedidos.find({ where, order: { id: 'DESC' } });
    const items = await this.pedidoItems.find();
    const pagos = await this.pagosPedido.find();
    const out: any[] = [];
    for (const p of rows) {
      const res: any = this.shape(p, items.filter((i) => i.id_pedido === p.id));
      // Seguimiento de cobro por partes (mismo que obtener: pagos + total_pagado + pendiente).
      const pagosPedido = pagos.filter((x) => x.id_pedido === p.id);
      res.pagos = pagosPedido;
      res.total_pagado = pagosPedido.reduce((acc, x) => acc + Number(x.monto || 0), 0);
      res.pendiente = Math.max(0, Number(p.total) - res.total_pagado);
      out.push(res);
    }
    return out;
  }

  async obtener(id: number) {
    const p = await this.pedidos.findOneBy({ id });
    if (!p) throw new NotFoundException('Pedido no encontrado.');
    const items = await this.pedidoItems.find({ where: { id_pedido: id } });
    const res = this.shape(p, items) as any;
    // Seguimiento de cobro por partes (pago incremental retomable):
    // pagos ya cobrados + total pagado + pendiente.
    const pagos = await this.pagosPedido.find({ where: { id_pedido: id } });
    res.pagos = pagos;
    res.total_pagado = pagos.reduce((acc, x) => acc + Number(x.monto || 0), 0);
    res.pendiente = Math.max(0, Number(p.total) - res.total_pagado);
    return res;
  }

  private shape(p: Pedido, items: PedidoItem[]) {
    return { ...p, items };
  }

  /** Charge the order (mesa -> facturada; para_llevar/domicilio -> pagada_pendiente)
   *  AND register the sale (Venta + VentaItems) for accounting summaries.
   *  Supports split payments via optional `pagos` array. */
  async cobrar(
    id: number,
    idFormaPago?: number | null,
    pagos?: { monto: number; id_forma_pago?: number | null }[],
  ) {
    const p = await this.pedidos.findOneBy({ id });
    if (!p) throw new NotFoundException('Pedido no encontrado.');
    if (p.estado !== 'abierta') {
      throw new ForbiddenException('El pedido ya no está abierto.');
    }
    // Requerir turno de caja abierto para poder cobrar.
    const turno = await this.turnosCaja.activo();
    if (!turno) {
      throw new BadRequestException('Debe abrir la caja (turno) antes de cobrar.');
    }

    // Validate split payments if provided
    let formaPagoNombre: string | null = null;
    let firstPagoFormaPagoId: number | null = null;
    let firstPagoFormaPagoNombre: string | null = null;

    if (pagos && pagos.length > 0) {
      // Sum of parts must match order total (±0.01)
      const sumaPartes = pagos.reduce((acc, cur) => acc + Number(cur.monto || 0), 0);
      if (Math.abs(sumaPartes - Number(p.total)) > 0.01) {
        throw new BadRequestException(
          'La suma de las partes no coincide con el total del pedido.',
        );
      }
      // Resolve forma_pago_nombre for the first part (used as snapshot on Venta)
      if (pagos[0].id_forma_pago) {
        const fp = await this.formasPago.findOneBy({ id: pagos[0].id_forma_pago });
        if (fp) firstPagoFormaPagoNombre = fp.nombre;
      }
      firstPagoFormaPagoId = pagos[0].id_forma_pago || null;
    } else {
      // Legacy single payment method
      if (idFormaPago) {
        const fp = await this.formasPago.findOneBy({ id: idFormaPago });
        if (fp) formaPagoNombre = fp.nombre;
      }
      firstPagoFormaPagoId = idFormaPago || null;
      firstPagoFormaPagoNombre = formaPagoNombre;
    }

    p.id_forma_pago = firstPagoFormaPagoId;
    p.forma_pago_nombre = firstPagoFormaPagoNombre;
    p.numero_factura = await this.siguienteNumeroFactura();
    if (p.escenario === 'mesa') {
      p.estado = 'facturada';
    } else {
      p.estado = 'pagada_pendiente';
    }

    // Registrar la venta (para los resúmenes contables) con sus ítems.
    await this.dataSource.transaction(async (em) => {
      const ventaRepo = em.getRepository(Venta);
      const ventaItemRepo = em.getRepository(VentaItem);
      const pagoPedidoRepo = em.getRepository(PagoPedido);

      const v = ventaRepo.create({
        numero_factura: p.numero_factura!,
        escenario: p.escenario,
        numero_mesa: p.numero_mesa,
        cliente_nombre: p.cliente_nombre,
        direccion: p.direccion,
        telefono: p.telefono,
        id_forma_pago: p.id_forma_pago,
        forma_pago_nombre: p.forma_pago_nombre,
        total: p.total,
        creado_por: p.creado_por,
        fecha: nowLocalISO(),
        id_turno: turno.id,
      });
      await ventaRepo.save(v);

      const items = await em.getRepository(PedidoItem).find({ where: { id_pedido: id } });
      for (const it of items) {
        await ventaItemRepo.save(
          ventaItemRepo.create({
            id_venta: v.id,
            id_producto: it.id_producto,
            nombre: it.nombre,
            tamanio: it.tamanio,
            cantidad: it.cantidad,
            precio_unitario: it.precio_unitario,
            subtotal: it.subtotal,
            costo_unitario: it.costo_unitario,
            created_at: new Date().toISOString(),
          }),
        );
      }

      // Create PagoPedido rows for each split payment part
      if (pagos && pagos.length > 0) {
        const fecha = nowLocalISO();
        for (const parte of pagos) {
          let nombreFormaPago: string | null = null;
          if (parte.id_forma_pago) {
            const fp = await this.formasPago.findOneBy({ id: parte.id_forma_pago });
            if (fp) nombreFormaPago = fp.nombre;
          }
          await pagoPedidoRepo.save(
            pagoPedidoRepo.create({
              id_pedido: p.id,
              id_venta: v.id,
              monto: Number(parte.monto),
              id_forma_pago: parte.id_forma_pago || null,
              forma_pago_nombre: nombreFormaPago,
              fecha,
            }),
          );
        }
      }
    });

    await this.pedidos.save(p);
    // Tiempo real: al cobrar, los demás terminales refrescan "para llevar" y
    // "domicilios" al instante (la comanda pasa a pagada_pendiente).
    this.realtime.emitPedidoActualizado({ id: p.id, escenario: p.escenario, estado: p.estado });
    return this.obtener(id);
  }

  /**
   * Cobra UNA parte de un pedido dividido (pago incremental "parte a parte").
   * Reglas (diseño aprobado por Enrique, 0.18.x):
   *  - Si es el PRIMER pago del pedido: crea la Venta (numero_factura + items) y
   *    registra el pago en pagos_pedido (cuenta en el arqueo de caja YA).
   *  - Si quedan montos sin pagar: el pedido SIGUE 'abierta' (retomable en mesas).
   *  - Cuando la suma de pagos == total: el pedido se cierra (facturada | pagada_pendiente).
   *  - NO hay botón "cerrar cuenta": se cierra con la ÚLTIMA parte pagada.
   */
  async pagarParte(
    id: number,
    parte: { monto: number; id_forma_pago?: number | null },
  ) {
    const p = await this.pedidos.findOneBy({ id });
    if (!p) throw new NotFoundException('Pedido no encontrado.');
    if (p.estado === 'anulada' || p.estado === 'entregada') {
      throw new ForbiddenException('El pedido ya no está cobrable.');
    }
    if (p.estado !== 'abierta' && p.estado !== 'facturada' && p.estado !== 'pagada_pendiente') {
      throw new ForbiddenException('El pedido ya no está abierto.');
    }
    const turno = await this.turnosCaja.activo();
    if (!turno) {
      throw new BadRequestException('Debe abrir la caja (turno) antes de cobrar.');
    }

    const monto = Number(parte.monto || 0);
    if (monto <= 0) throw new BadRequestException('El monto de la parte debe ser mayor a 0.');

    // Pagos ya cobrados de este pedido (seguimiento).
    const pagosPrevios = await this.pagosPedido.find({ where: { id_pedido: id } });
    const sumaCobrada = pagosPrevios.reduce((acc, x) => acc + Number(x.monto || 0), 0);
    const pendiente = Number(p.total) - sumaCobrada;

    if (monto > pendiente + 0.01) {
      throw new BadRequestException(
        `El monto de la parte (${monto}) supera lo pendiente (${pendiente.toFixed(2)}).`,
      );
    }

    // Resolver forma de pago de esta parte.
    let formaPagoNombre: string | null = null;
    if (parte.id_forma_pago) {
      const fp = await this.formasPago.findOneBy({ id: parte.id_forma_pago });
      if (fp) formaPagoNombre = fp.nombre;
    }

    // ¿Ya existe una venta para este pedido? (se crea en el primer pago).
    // Se busca por el numero_factura ya asignado (correlativo único).
    let venta = p.numero_factura
      ? await this.ventas.findOneBy({ numero_factura: p.numero_factura })
      : null;

    await this.dataSource.transaction(async (em) => {
      const ventaRepo = em.getRepository(Venta);
      const ventaItemRepo = em.getRepository(VentaItem);
      const pagoPedidoRepo = em.getRepository(PagoPedido);

      // Primer pago: crear la venta (numero_factura + items + snapshot del medio).
      if (!venta) {
        p.numero_factura = await this.siguienteNumeroFactura();
        p.id_forma_pago = parte.id_forma_pago || null;
        p.forma_pago_nombre = formaPagoNombre;
        const v = ventaRepo.create({
          numero_factura: p.numero_factura!,
          escenario: p.escenario,
          numero_mesa: p.numero_mesa,
          cliente_nombre: p.cliente_nombre,
          direccion: p.direccion,
          telefono: p.telefono,
          id_forma_pago: p.id_forma_pago,
          forma_pago_nombre: p.forma_pago_nombre,
          total: p.total,
          creado_por: p.creado_por,
          fecha: nowLocalISO(),
          id_turno: turno.id,
        });
        venta = await ventaRepo.save(v);
        const items = await em.getRepository(PedidoItem).find({ where: { id_pedido: id } });
        for (const it of items) {
          await ventaItemRepo.save(
            ventaItemRepo.create({
              id_venta: venta.id,
              id_producto: it.id_producto,
              nombre: it.nombre,
              tamanio: it.tamanio,
              cantidad: it.cantidad,
              precio_unitario: it.precio_unitario,
              subtotal: it.subtotal,
              costo_unitario: it.costo_unitario,
              created_at: new Date().toISOString(),
            }),
          );
        }
      }

      // Registrar ESTE pago (cuenta en el arqueo de caja de inmediato).
      await pagoPedidoRepo.save(
        pagoPedidoRepo.create({
          id_pedido: p.id,
          id_venta: venta.id,
          monto,
          id_forma_pago: parte.id_forma_pago || null,
          forma_pago_nombre: formaPagoNombre,
          fecha: nowLocalISO(),
        }),
      );
    });

    // ¿Se completó la cuenta? Cerrar SOLO con la última parte (no hay botón de cierre).
    const sumaNueva = sumaCobrada + monto;
    const completa = Math.abs(sumaNueva - Number(p.total)) <= 0.01;
    if (completa) {
      p.id_forma_pago = p.id_forma_pago;
      if (p.escenario === 'mesa') {
        p.estado = 'facturada';
      } else {
        p.estado = 'pagada_pendiente';
      }
    }
    await this.pedidos.save(p);

    // Tiempo real: refresca mesas/para-llevar/domicilios en todos los terminales.
    this.realtime.emitPedidoActualizado({ id: p.id, escenario: p.escenario, estado: p.estado });

    return this.obtener(id);
  }

  /** Mark a para_llevar/domicilio order as delivered. */
  async entregar(id: number) {
    const p = await this.pedidos.findOneBy({ id });
    if (!p) throw new NotFoundException('Pedido no encontrado.');
    if (p.escenario === 'mesa') {
      throw new ForbiddenException('Las mesas no se entregan; se cierran al cobrar.');
    }
    if (p.estado !== 'pagada_pendiente') {
      throw new ForbiddenException('El pedido no está pendiente de entrega.');
    }
    p.estado = 'entregada';
    p.hora_entrega = new Date().toISOString();
    await this.pedidos.save(p);
    // Tiempo real: el pedido entraga desaparece de "para llevar"/"domicilios"
    // en TODOS los terminales, evitando tocar el botón sobre algo ya entregado
    // (que era lo que producía el snackbar "El pedido no está pendiente de
    // entrega." al otro terminal).
    this.realtime.emitPedidoActualizado({ id: p.id, escenario: p.escenario, estado: p.estado });
    return this.obtener(id);
  }

  async cancelar(id: number) {
    const p = await this.pedidos.findOneBy({ id });
    if (!p) throw new NotFoundException('Pedido no encontrado.');
    // Soft delete: se conserva el pedido y su histórico (los pedidos se anulan
    // lógicamente; no se borran físico).
    await this.pedidos.softDelete(id);
    return { ok: true };
  }

  /**
   * El cajero SOLICITA anular una mesa/pedido abierto: guarda el motivo en el
   * pedido y emite un evento en tiempo real para que superadmin/admin/encargado
   * (con permiso pedidos:anular) aprueben con su contraseña. No anula aún.
   */
  async solicitarAnulacion(id: number, motivo: string, solicitanteId: number) {
    const p = await this.pedidos.findOneBy({ id });
    if (!p) throw new NotFoundException('Pedido no encontrado.');
    if (p.estado !== 'abierta') {
      throw new BadRequestException('Solo se puede anular un pedido abierto.');
    }
    p.motivo_anulacion = (motivo || '').trim() || null;
    await this.pedidos.save(p);
    this.realtime.emitSolicitudAnulacion({
      id: p.id,
      escenario: p.escenario,
      numero_mesa: p.numero_mesa,
      cliente_nombre: p.cliente_nombre,
      total: Number(p.total),
      motivo: p.motivo_anulacion,
      solicitado_por: solicitanteId,
    });
    return { ok: true, mensaje: 'Solicitud de anulación enviada para aprobación.' };
  }

  /**
   * El aprobador (superadmin/admin/encargado) aprueba la anulación con su
   * contraseña. Se valida contra su password_hash y que su rol tenga permiso
   * pedidos:anular; luego el pedido pasa a 'anulada' (lógica, no se borra).
   */
  async anular(id: number, password: string, aprobador: { id: number; rol: string }) {
    const p = await this.pedidos.findOneBy({ id });
    if (!p) throw new NotFoundException('Pedido no encontrado.');
    if (p.estado !== 'abierta') {
      throw new BadRequestException('Solo se puede anular un pedido abierto.');
    }
    // El que aprueba debe ser superadmin/admin/encargado (misma lógica que la
    // autorización de ingresos). Se valida por ROL explícito para no depender
    // de un catálogo de permisos desactualizado en la BD.
    if (!['superadmin', 'admin', 'encargado'].includes(aprobador.rol)) {
      throw new ForbiddenException('Solo superadmin, admin o encargado pueden aprobar una anulación.');
    }
    // Validar la contraseña del aprobador.
    const autor = await this.usuarios.findOneBy({ id: aprobador.id });
    if (!autor || !autor.password_hash) {
      throw new UnauthorizedException('Credenciales del aprobador inválidas.');
    }
    const ok = await bcrypt.compare(password || '', autor.password_hash);
    if (!ok) throw new UnauthorizedException('Contraseña del aprobador incorrecta.');
    // Anulación lógica: conserva el pedido e ítems, solo cambia de estado.
    p.estado = 'anulada';
    p.anulado_por = aprobador.id;
    p.anulado_en = new Date().toISOString();
    await this.pedidos.save(p);
    this.realtime.emitPedidoAnulado({
      id: p.id,
      escenario: p.escenario,
      numero_mesa: p.numero_mesa,
      necesidad: 'refresh-vivos',
    });
    return this.obtener(id);
  }

  /** Cola de cocina: comandas con su estado_cocina e ITEMS, ordenadas por llegada. */
  async colaCocina() {
    const rows = await this.pedidos.find({ order: { id: 'ASC' } });
    const result: any[] = [];
    for (const p of rows) {
      if (!['recibida', 'preparando', 'lista', 'retirada'].includes(p.estado_cocina)) continue;
      const items = await this.pedidoItems.find({ where: { id_pedido: p.id }, order: { id: 'ASC' } });
      result.push({
        id: p.id,
        escenario: p.escenario,
        numero_mesa: p.numero_mesa,
        cliente_nombre: p.cliente_nombre,
        estado: p.estado,
        estado_cocina: p.estado_cocina,
        total: p.total,
        hora_pedido: p.hora_pedido,
        creado_por: p.creado_por,
        items: items.map((it) => ({
          nombre: it.nombre,
          cantidad: it.cantidad,
          tamanio: it.tamanio,
          nota: it.nota,
          subtotal: it.subtotal,
        })),
      });
    }
    return result;
  }

  /** Cambia el estado de cocina de una comanda y emite el evento en tiempo real. */
  async cambiarEstadoCocina(id: number, estado: string) {
    const validos = ['recibida', 'preparando', 'lista', 'retirada'];
    if (!validos.includes(estado)) {
      throw new BadRequestException(`Estado de cocina inválido: ${estado}`);
    }
    const p = await this.pedidos.findOneBy({ id });
    if (!p) throw new NotFoundException('Pedido no encontrado.');
    p.estado_cocina = estado;
    await this.pedidos.save(p);
    this.realtime.emitCocinaEstado({
      id: p.id,
      estado_cocina: p.estado_cocina,
    });
    return { ok: true, id: p.id, estado_cocina: p.estado_cocina };
  }

  private async siguienteNumeroFactura(): Promise<string> {
    return this.correlativo.siguiente();
  }
}

// alias for clarity in the create signature above
type CreateUserInput = CreatePedidoInput;