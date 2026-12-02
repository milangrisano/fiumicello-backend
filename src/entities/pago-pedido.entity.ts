import { Entity, PrimaryGeneratedColumn, Column } from 'typeorm';

/**
 * Split payment part for an order. Allows a single order to be paid with
 * multiple payment methods (e.g., 50k cash + 30k card + 20k Nequi).
 * Linked to the order (id_pedido) and optionally to the sale (id_venta).
 * No soft delete: payments are excluded by the order state; history is preserved.
 */
@Entity('pagos_pedido')
export class PagoPedido {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'integer', nullable: false })
  id_pedido: number;

  @Column({ type: 'integer', nullable: true })
  id_venta: number | null;

  @Column({ type: 'numeric', precision: 18, scale: 2, nullable: false, default: 0 })
  monto: number;

  @Column({ type: 'integer', nullable: true })
  id_forma_pago: number | null;

  @Column({ type: 'text', nullable: true })
  forma_pago_nombre: string | null;

  @Column({ type: 'text', nullable: true })
  fecha: string | null;
}
