import { Module, OnModuleInit } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Factura } from './entities/factura.entity';
import { FacturaItem } from './entities/factura-item.entity';
import { ComprobantePago } from './entities/comprobante.entity';
import { Usuario } from './entities/usuario.entity';
import { Rol } from './entities/rol.entity';
import { CategoriaCarta } from './entities/categoria-carta.entity';
import { ItemCarta } from './entities/item-carta.entity';
import { CartaItemTamano } from './entities/carta-item-tamano.entity';
import { Venta } from './entities/venta.entity';
import { VentaItem } from './entities/venta-item.entity';
import { FormaPago } from './entities/forma-pago.entity';
import { Pedido } from './entities/pedido.entity';
import { PedidoItem } from './entities/pedido-item.entity';
import { TurnoCaja } from './entities/turno-caja.entity';
import { MovimientoCaja } from './entities/movimiento-caja.entity';
import { PagoPropina } from './entities/pago-propina.entity';
import { PagoPedido } from './entities/pago-pedido.entity';
import { RefreshToken } from './entities/refresh-token.entity';
import { HealthController } from './health.controller';
import { FacturasModule } from './facturas/facturas.module';
import { ComprobantesModule } from './comprobantes/comprobantes.module';
import { GastosModule } from './gastos/gastos.module';
import { CartaModule } from './carta/carta.module';
import { CartaService } from './carta/carta.service';
import { VentasModule } from './ventas/ventas.module';
import { VentasService } from './ventas/ventas.service';
import { PedidosModule } from './pedidos/pedidos.module';
import { PedidosService } from './pedidos/pedidos.service';
import { ResumenesModule } from './resumenes/resumenes.module';
import { TurnosCajaModule } from './turnos-caja/turnos-caja.module';
import { CorrelativoModule } from './common/correlativo.module';
import { CorrelativoService } from './common/correlativo.service';
import { RealtimeModule } from './realtime/realtime.module';
import { AuthModule } from './auth/auth.module';
import { OcrModule } from './ocr/ocr.module';
import { EscaneoModule } from './escaneo/escaneo.module';
import { AuthService } from './auth/auth.service';
import { RolesService } from './auth/roles.service';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { RolesGuard } from './auth/roles.guard';
import { PermisosGuard } from './auth/permisos.guard';

@Module({
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: PermisosGuard },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
  imports: [
    // Rate limiting global: 120 solicitudes por minuto por IP (default). Los
    // endpoints sensibles (login/OTP/register/forgot) usan límites más estrictos
    // vía @Throttle en AuthController.
    ThrottlerModule.forRoot([
      { ttl: 60000, limit: 120 },
    ]),
    TypeOrmModule.forRoot({
      type: 'postgres',
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      username: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASS || '',
      database: process.env.DB_NAME || 'fiumicello',
      entities: [
        Factura, FacturaItem, ComprobantePago, Usuario, Rol,
        CategoriaCarta, ItemCarta, CartaItemTamano, Venta, VentaItem, FormaPago,
        Pedido, PedidoItem, TurnoCaja, MovimientoCaja, PagoPropina, PagoPedido,
        RefreshToken,
      ],
      synchronize: true,
      logging: false,
    }),
    FacturasModule,
    ComprobantesModule,
    GastosModule,
    CartaModule,
    VentasModule,
    PedidosModule,
    ResumenesModule,
    TurnosCajaModule,
    RealtimeModule,
    AuthModule,
    CorrelativoModule,
    OcrModule,
    EscaneoModule,
  ],
})
export class AppModule implements OnModuleInit {
  constructor(
    private readonly auth: AuthService,
    private readonly roles: RolesService,
    private readonly carta: CartaService,
    private readonly ventas: VentasService,
    private readonly pedidos: PedidosService,
    private readonly correlativo: CorrelativoService,
  ) {}

  async onModuleInit() {
    await this.auth.seedInitialUsers();
    await this.roles.seedBaseRoles();
    await this.carta.seedIfEmpty();
    await this.ventas.seedFormasPago();
    // Secuencia central de numeracion (F-0001...) compartida por comandas/ventas.
    await this.correlativo.asegurarSecuencia();
  }
}