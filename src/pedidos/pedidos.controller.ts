import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
} from '@nestjs/common';
import { PedidosService } from './pedidos.service';
import {
  CreatePedidoDto,
  AgregarItemsPedidoDto,
  CambiarEstadoCocinaDto,
  CobrarPedidoDto,
  PagoParteDto,
  SolicitarAnulacionDto,
  AnularPedidoDto,
} from './dto/pedidos.dto';
import { RequirePermiso } from '../auth/permiso.decorator';
import { PERMISSIONS } from '../auth/permissions';
import { CurrentUser, JwtUser } from '../auth/current-user.decorator';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiBody,
  ApiCreatedResponse,
  ApiBadRequestResponse,
  ApiForbiddenResponse,
} from '@nestjs/swagger';

@ApiTags('pedidos')
@ApiBearerAuth('access-token')
@Controller('pedidos')
export class PedidosController {
  constructor(private readonly pedidos: PedidosService) {}

  @Post()
  @RequirePermiso(PERMISSIONS.ventas_crear)
  @HttpCode(HttpStatus.CREATED)
  crear(@Body() body: CreatePedidoDto, @CurrentUser() user: JwtUser) {
    return this.pedidos.crear(body, user?.id || 0);
  }

  // ---- Cocina (cola) ----
  /** Comandas en cocina: todas, con estado_cocina (para que cocinero y mesero vean los 4 estados). */
  @Get('cocina/cola')
  @RequirePermiso(PERMISSIONS.cocina_ver)
  cola() {
    return this.pedidos.colaCocina();
  }

  /** Avanzar/cambiar el estado de cocina de una comanda (cocinero: recibida->preparando->lista; mesero: retirada). */
  @Post(':id/cocina')
  @RequirePermiso(PERMISSIONS.cocina_actualizar)
  cambiarEstadoCocina(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: CambiarEstadoCocinaDto,
  ) {
    return this.pedidos.cambiarEstadoCocina(id, body.estado_cocina || '');
  }

  @Get()
  @RequirePermiso(PERMISSIONS.ventas_ver)
  listar(
    @Query('estado') estado?: string,
    @Query('escenario') escenario?: string,
    @Query('id_turno') idTurno?: string,
  ) {
    return this.pedidos.listar(estado, escenario, idTurno ? Number(idTurno) : undefined);
  }

  @Get(':id')
  @RequirePermiso(PERMISSIONS.ventas_ver)
  obtener(@Param('id', ParseIntPipe) id: number) {
    return this.pedidos.obtener(id);
  }

  @Post(':id/items')
  @RequirePermiso(PERMISSIONS.ventas_crear)
  agregarItems(@Param('id', ParseIntPipe) id: number, @Body() body: AgregarItemsPedidoDto) {
    return this.pedidos.agregarItemsApi(id, body.items || []);
  }

  @Post(':id/cobrar')
  @RequirePermiso(PERMISSIONS.ventas_crear)
  @ApiOperation({ summary: 'Cobrar un pedido (división completa) en una sola llamada.' })
  @ApiParam({ name: 'id', type: 'number', description: 'Id del pedido.' })
  @ApiBody({ type: CobrarPedidoDto, required: true })
  @ApiCreatedResponse({ description: 'Pedido cobrado (facturada / pagada_pendiente).' })
  @ApiBadRequestResponse({ description: 'Debe abrir caja primero, o la suma de partes no coincide.' })
  @ApiForbiddenResponse({ description: 'Pedido no abierto / superadmin bypass.' })
  cobrar(@Param('id', ParseIntPipe) id: number, @Body() body: CobrarPedidoDto) {
    return this.pedidos.cobrar(id, body.id_forma_pago, body.pagos);
  }

  /**
   * Cobra UNA parte de un pedido dividido (pago incremental "parte a parte").
   * Regla de negocio: la cuenta se cierra SOLO al pagar la última parte (cuando
   * la suma de pagos == total); si quedan pendientes, el pedido sigue 'abierta'
   * y es retomable. Cada parte cobrada genera movimiento de caja de inmediato.
   */
  @Post(':id/pagar')
  @RequirePermiso(PERMISSIONS.ventas_crear)
  @ApiOperation({
    summary: 'Cobrar UNA parte de la cuenta (pago incremental parte a parte).',
    description:
      'Registra una parte pagada (genera movimiento de caja inmediato). Si queda pendiente, ' +
      'el pedido se mantiene abierta (retomable: se ven pagos, total_pagado y pendiente). ' +
      'Se cierra automáticamente con la última parte pagada (suma de pagos == total).',
  })
  @ApiParam({ name: 'id', type: 'number', description: 'Id del pedido.' })
  @ApiBody({ type: PagoParteDto, required: true })
  @ApiCreatedResponse({ description: 'Parte pagada; pedido actualizado (pagos, total_pagado, pendiente).' })
  @ApiBadRequestResponse({ description: 'Debe abrir caja, o el monto supera lo pendiente.' })
  @ApiForbiddenResponse({ description: 'Pedido no cobrable, o cuenta ya en cobro con la que se intenta agregar ítems.' })
  pagar(@Param('id', ParseIntPipe) id: number, @Body() body: PagoParteDto) {
    return this.pedidos.pagarParte(id, body);
  }

  @Post(':id/entregar')
  @RequirePermiso(PERMISSIONS.ventas_crear)
  entregar(@Param('id', ParseIntPipe) id: number) {
    return this.pedidos.entregar(id);
  }

  /** Solicitud de anulación (cajero): guarda el motivo y notifica a aprobadores. */
  @Post(':id/solicitar-anulacion')
  @RequirePermiso(PERMISSIONS.ventas_crear)
  solicitarAnulacion(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: SolicitarAnulacionDto,
    @CurrentUser() user: JwtUser,
  ) {
    return this.pedidos.solicitarAnulacion(id, body?.motivo || '', user?.id || 0);
  }

  /** Aprobación de anulación (superadmin/admin/encargado): valida la contraseña del aprobador. */
  @Post(':id/anular')
  @RequirePermiso(PERMISSIONS.pedidos_anular)
  anular(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: AnularPedidoDto,
    @CurrentUser() user: JwtUser,
  ) {
    return this.pedidos.anular(id, body?.password || '', { id: user?.id || 0, rol: user?.rol || '' });
  }
}