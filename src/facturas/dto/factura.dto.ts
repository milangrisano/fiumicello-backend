import {
  ArrayNotEmpty,
  IsArray,
  IsNumber,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class CreateFacturaItemDto {
  @IsOptional() @IsString() descripcion?: string;
  @IsOptional() @IsNumber() cantidad?: number;
  @IsOptional() @IsNumber() precio_unitario?: number;
  @IsOptional() @IsNumber() base_imponible?: number;
  @IsOptional() @IsNumber() iva?: number;
  @IsOptional() @IsNumber() total?: number;
  @IsOptional() @IsString() categoria?: string;
  @IsOptional() @IsString() numero_factura?: string;
  @IsOptional() @IsString() fecha_factura?: string;
  @IsOptional() @IsString() proveedor?: string;
  @IsOptional() @IsString() moneda?: string;
}

export class CreateFacturaDto {
  @IsOptional() @IsString() fecha?: string;
  @IsOptional() @IsString() numero_factura?: string;
  @IsOptional() @IsString() proveedor?: string;
  @IsOptional() @IsString() concepto?: string;
  @IsOptional() @IsNumber() base_imponible?: number;
  @IsOptional() @IsNumber() iva?: number;
  @IsOptional() @IsNumber() total_con_impuestos?: number;
  @IsOptional() @IsString() moneda?: string;
  @IsOptional() @IsString() metodo_pago?: string;
  @IsOptional() @IsString() fecha_pago?: string;
  @IsOptional() @IsString() estado?: string;
  @IsOptional() @IsString() archivo?: string;
  @IsOptional() @IsString() nota?: string;

  // Regla de negocio (Enrique): NO existe factura sin producto — toda factura
  // tiene >= 1 ítem. Si el OCR/escaneo no logra extraer ítems, NO crear la
  // factura (pedir reenvío con mejor definición) en lugar de guardarla vacía.
  @IsArray() @ArrayNotEmpty() @ValidateNested({ each: true }) @Type(() => CreateFacturaItemDto)
  items: CreateFacturaItemDto[];
}

export class UpdateFacturaDto {
  @IsOptional() @IsString() fecha?: string;
  @IsOptional() @IsString() numero_factura?: string;
  @IsOptional() @IsString() proveedor?: string;
  @IsOptional() @IsString() concepto?: string;
  @IsOptional() @IsNumber() base_imponible?: number;
  @IsOptional() @IsNumber() iva?: number;
  @IsOptional() @IsNumber() total_con_impuestos?: number;
  @IsOptional() @IsString() moneda?: string;
  @IsOptional() @IsString() metodo_pago?: string;
  @IsOptional() @IsString() fecha_pago?: string;
  @IsOptional() @IsString() estado?: string;
  @IsOptional() @IsString() archivo?: string;
  @IsOptional() @IsString() nota?: string;

  // UPDATE: items opcional (se puede editar solo la cabecera), pero si viene,
  // no puede ser vacío (misma regla: factura sin ítems no existe).
  @IsOptional() @IsArray() @ArrayNotEmpty() @ValidateNested({ each: true }) @Type(() => CreateFacturaItemDto)
  items?: CreateFacturaItemDto[];
}