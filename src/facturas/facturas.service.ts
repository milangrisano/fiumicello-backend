import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Factura } from '../entities/factura.entity';
import { FacturaItem } from '../entities/factura-item.entity';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { CreateFacturaDto, UpdateFacturaDto } from './dto/factura.dto';

export interface FacturasFiltros {
  desde?: string;
  hasta?: string;
  proveedor?: string;
  q?: string; // texto libre: nº factura + proveedor + concepto (LIKE)
  estado?: string;
  metodo?: string;
  montoMin?: number;
  montoMax?: number;
  limit?: number;
  offset?: number;
}

@Injectable()
export class FacturasService {
  constructor(
    @InjectRepository(Factura)
    private readonly repo: Repository<Factura>,
    @InjectRepository(FacturaItem)
    private readonly itemsRepo: Repository<FacturaItem>,
    private readonly dataSource: DataSource,
    private readonly realtime: RealtimeGateway,
  ) {}

  private buildWithFilters(filters: FacturasFiltros) {
    const qb = this.repo.createQueryBuilder('f');
    qb.orderBy('f.fecha', 'DESC');
    qb.addOrderBy('f.id', 'DESC');
    if (filters.desde) {
      qb.andWhere('f.fecha >= :desde', { desde: filters.desde });
    }
    if (filters.hasta) {
      qb.andWhere('f.fecha <= :hasta', { hasta: filters.hasta });
    }
    if (filters.proveedor) {
      qb.andWhere('f.proveedor LIKE :prov', { prov: '%' + filters.proveedor + '%' });
    }
    if (filters.q) {
      // Texto libre: busca en nº factura, proveedor o concepto/descripción.
      qb.andWhere(
        '(f.numero_factura LIKE :qt OR f.proveedor LIKE :qt OR f.concepto LIKE :qt)',
        { qt: '%' + filters.q + '%' },
      );
    }
    if (filters.estado) {
      qb.andWhere('f.estado = :estado', { estado: filters.estado });
    }
    if (filters.metodo) {
      qb.andWhere('f.metodo_pago = :met', { met: filters.metodo });
    }
    if (filters.montoMin) {
      qb.andWhere('f.total_con_impuestos >= :min', { min: filters.montoMin });
    }
    if (filters.montoMax) {
      qb.andWhere('f.total_con_impuestos <= :max', { max: filters.montoMax });
    }
    return qb;
  }

  async findAll(filters: FacturasFiltros) {
    const qb = this.buildWithFilters(filters);
    const limit = filters.limit ? filters.limit : 100;
    const offset = filters.offset ? filters.offset : 0;
    const data = await qb.getMany();
    const total = await qb.getCount();
    return { data, total, limit, offset };
  }

  async findOne(id: number) {
    const result = await this.repo.findOneBy({ id });
    if (!result) throw new NotFoundException(`Factura ${id} no encontrada.`);
    return result;
  }

  async findItems(id: number) {
    const factura = await this.findOne(id);
    const items = await this.itemsRepo.findBy({ id_factura: id });
    return { factura, items };
  }

  /**
   * Todos los ítems de TODAS las facturas de compra, agrupados por producto
   * (descripción) sumando cantidad y total, con el proveedor y nº de factura.
   * Filtrable por rango de fecha de factura (desde/hasta, formato YYYY-MM-DD)
   * y por texto libre `q` (descripción/categoría/proveedor/nº factura, LIKE).
   * Ordenado por total gastado descendente.
   */
  async todosItems(desde?: string, hasta?: string, q?: string): Promise<{ items: Record<string, unknown>[]; total: number }> {
    const qb = this.itemsRepo
      .createQueryBuilder('i')
      .select('i.descripcion', 'descripcion')
      .addSelect('i.categoria', 'categoria')
      .addSelect('i.proveedor', 'proveedor')
      .addSelect('i.numero_factura', 'numero_factura')
      .addSelect('i.fecha_factura', 'fecha_factura')
      .addSelect('SUM(COALESCE(i.cantidad, 0))', 'cantidad')
      .addSelect('SUM(COALESCE(i.total, 0))', 'total')
      .where('i.descripcion IS NOT NULL AND i.descripcion <> \'\'');
    if (desde) {
      qb.andWhere('i.fecha_factura >= :desde', { desde });
    }
    if (hasta) {
      qb.andWhere('i.fecha_factura <= :hasta', { hasta });
    }
    if (q && q.trim()) {
      // Texto libre: busca en descripción, categoría, proveedor o nº factura.
      qb.andWhere(
        '(i.descripcion LIKE :qt OR i.categoria LIKE :qt OR i.proveedor LIKE :qt OR i.numero_factura LIKE :qt)',
        { qt: '%' + q.trim() + '%' },
      );
    }
    const rows = await qb
      .groupBy('i.descripcion')
      .addGroupBy('i.categoria')
      .addGroupBy('i.proveedor')
      .addGroupBy('i.numero_factura')
      .addGroupBy('i.fecha_factura')
      .orderBy('SUM(COALESCE(i.total, 0))', 'DESC')
      .getRawMany();
    const items = rows.map((r) => ({
      producto: r.descripcion,
      categoria: r.categoria,
      proveedor: r.proveedor,
      numero_factura: r.numero_factura,
      fecha: r.fecha_factura,
      cantidad: Number(r.cantidad ?? 0),
      total: Number(r.total ?? 0),
    }));
    const total = items.reduce((s, it) => s + (it.total || 0), 0);
    return { items, total };
  }

  /**
   * Duplicate rule: same numero_factura + proveedor + fecha already exists.
   * Supports the physical + email intake paths converging on the same invoice.
   */
  async findDuplicada(dto: CreateFacturaDto): Promise<Factura | null> {
    if (!dto.numero_factura) return null;
    const qb = this.repo
      .createQueryBuilder('f')
      .where('f.numero_factura = :num', { num: dto.numero_factura });
    // Identidad de factura = numero_factura + fecha (esquema AAAAMMDD_#factura_*).
    // El proveedor es descriptivo en el nombre del archivo, no parte de la identidad,
    // para que herb y el OCR no dupliquen por diferencias de mayúsculas/puntos/acentos.
    if (dto.fecha) qb.andWhere('f.fecha = :fecha', { fecha: dto.fecha });
    return qb.getOne();
  }

  /**
   * Dedupe fuzzy: si existe otra factura del MISMO proveedor con total dentro de
   * ±1% (Capa 3 — REPORTE-BUG-BAJA-RESOLUCION). Cubre el caso donde el número de
   * factura se leyó mal en una imagen de baja calidad: aunque numero_factura no
   * coincida, si proveedor ≈ y total ≈ es muy probable el mismo documento reenviado.
   */
  async findFuzzy(proveedor?: string, total?: number): Promise<Factura | null> {
    const prov = (proveedor ?? '').trim();
    if (!prov || total === undefined || !(total > 0)) return null;
    const tol = total * 0.01; // ±1%
    return this.repo
      .createQueryBuilder('f')
      .where('f.proveedor LIKE :prov', { prov: `%${prov}%` })
      .andWhere('f.total_con_impuestos BETWEEN :lo AND :hi', {
        lo: total - tol,
        hi: total + tol,
      })
      .getOne();
  }

  async create(dto: CreateFacturaDto): Promise<Factura> {
    const dup = await this.findDuplicada(dto);
    if (dup) {
      throw new ConflictException(
        `La factura ${dto.numero_factura} (${dto.proveedor}, ${dto.fecha}) ya está registrada (id ${dup.id}).`,
      );
    }

    return this.dataSource.transaction(async (manager) => {
      const factura = manager.create(Factura, {
        ...dto,
        moneda: dto.moneda || 'COP',
        created_at: new Date().toISOString(),
      });
      const saved = await manager.save(factura);

      if (dto.items && dto.items.length > 0) {
        const items = dto.items.map((it) =>
          manager.create(FacturaItem, {
            ...it,
            id_factura: saved.id,
            numero_factura: it.numero_factura ?? dto.numero_factura ?? null,
            fecha_factura: it.fecha_factura ?? dto.fecha ?? null,
            proveedor: it.proveedor ?? dto.proveedor ?? null,
            moneda: it.moneda ?? dto.moneda ?? 'COP',
          }),
        );
        await manager.save(items);
      }

      // Notificar en tiempo real (lista de facturas en el frontend).
      try {
        this.realtime.emitFacturaNueva({
          id: saved.id,
          numero_factura: saved.numero_factura,
          proveedor: saved.proveedor,
          fecha: saved.fecha,
          total_con_impuestos: saved.total_con_impuestos,
        });
      } catch {
        // El evento realtime nunca debe romper la creación de la factura.
      }

      return saved;
    });
  }

  async update(id: number, dto: UpdateFacturaDto): Promise<Factura> {
    const factura = await this.findOne(id);
    Object.assign(factura, dto);
    await this.repo.save(factura);

    if (dto.items !== undefined) {
      // Replace the item set on update.
      await this.itemsRepo.delete({ id_factura: id });
      if (dto.items.length > 0) {
        const items = dto.items.map((it) =>
          this.itemsRepo.create({
            ...it,
            id_factura: id,
            numero_factura: it.numero_factura ?? factura.numero_factura ?? null,
            fecha_factura: it.fecha_factura ?? factura.fecha ?? null,
            proveedor: it.proveedor ?? factura.proveedor ?? null,
            moneda: it.moneda ?? factura.moneda ?? 'COP',
          }),
        );
        await this.itemsRepo.save(items);
      }
    }
    return this.findOne(id);
  }

  /**
   * Replace the item set of an EXISTING invoice (used by consolidation of
   * duplicates: when a re-scanned duplicate brings MORE information/items
   * than the stored record, update the items of the existing id in place —
   * never duplicate the row, never lose information).
   */
  async reemplazarItems(
    id: number,
    items: Array<Record<string, unknown>>,
  ): Promise<number> {
    await this.findOne(id);
    await this.itemsRepo.delete({ id_factura: id });
    if (items.length > 0) {
      const factura = await this.findOne(id);
      const filas = items.map((it) =>
        this.itemsRepo.create({
          ...(it as Partial<FacturaItem>),
          id_factura: id,
          numero_factura:
            (it as any)?.numero_factura ?? factura.numero_factura ?? null,
          fecha_factura:
            (it as any)?.fecha_factura ?? factura.fecha ?? null,
          proveedor: (it as any)?.proveedor ?? factura.proveedor ?? null,
          moneda: (it as any)?.moneda ?? factura.moneda ?? 'COP',
        }),
      );
      await this.itemsRepo.save(filas);
    }
    return items.length;
  }

  async remove(id: number): Promise<{ deleted: boolean; id: number }> {
    await this.findOne(id);
    // Soft delete: se marca deleted_at (la fila y su histórico contable queda
    // en BD, excluida de consultas). No borra físico los ítems.
    await this.repo.softDelete(id);
    return { deleted: true, id };
  }
}