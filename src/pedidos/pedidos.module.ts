import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Pedido } from '../entities/pedido.entity';
import { PedidoItem } from '../entities/pedido-item.entity';
import { FormaPago } from '../entities/forma-pago.entity';
import { Venta } from '../entities/venta.entity';
import { VentaItem } from '../entities/venta-item.entity';
import { CartaItemTamano } from '../entities/carta-item-tamano.entity';
import { Usuario } from '../entities/usuario.entity';
import { PagoPedido } from '../entities/pago-pedido.entity';
import { PedidosService } from './pedidos.service';
import { PedidosController } from './pedidos.controller';
import { TurnosCajaModule } from '../turnos-caja/turnos-caja.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { CorrelativoModule } from '../common/correlativo.module';

@Module({
  imports: [TypeOrmModule.forFeature([Pedido, PedidoItem, FormaPago, Venta, VentaItem, CartaItemTamano, Usuario, PagoPedido]), TurnosCajaModule, RealtimeModule, CorrelativoModule],
  controllers: [PedidosController],
  providers: [PedidosService],
  exports: [PedidosService],
})
export class PedidosModule {}