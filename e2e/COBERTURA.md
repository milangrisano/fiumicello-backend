# Cobertura de la suite e2e — Fiumicello

Mapa de qué verifica `smoke.mjs` hoy. **Este archivo debe reflejar SIEMPRE el
100% de la cobertura real** — actualizarlo en la misma tanda en que se añaden
checks (Regla de ORO). Si ves "falta X" aquí y la suite ya lo cubre, es un
error de desactualización: corregirlo.

**Estado actual: 364 checks** (última corrida: 364/364 ✅).

La suite golpea el stack real `:test` por nginx (http://frontend/api →
backend), crea usuarios/ventas/pedidos temporales y los limpia al final. Sin
intervención humana: al final "x/y PASSED" + exit code.

## Cómo correr
```
cd /opt/data/proyectos/fiumicello/backend
./e2e/run-smoke.sh          # usa fiumicello-backend (instala socket.io-client)
```
Exit 0 = todo pasa. Exit 1 = fallos (los lista).

---

## Mapa por módulo — cobertura REAL hoy

### ✅ SEGURIDAD / AUTH / VALIDACIÓN (Fase 0 y SEGURIDAD AUTH+NEGOCIO)
| Módulo | Qué verifica |
|---|---|
| auth/login | login OK, clave mala→401, DTO campo extra→400, rate-limit 429 con backoff |
| públicas | /health, /carta sin token→200 |
| permisos | deny 403 sin token, superadmin bypass, cocinero deny facturas, cocina:ver, mis-permisos |
| DTOs | caja, ventas(item), facturas, roles → 400 campo extra (forbidNonWhitelisted) |
| seguridad /archivos | 401 sin token; Swagger 401/200 |
| OCR | 403 sin token, 403 JWT humano (blindaje) |
| usuarios | desactivar→login 401, reactivar→login 200, pendientes, aprobar, asignar rol |
| SEGURIDAD AUTH (Tanda 2) | 403 sin token en TODOS los endpoints protegidos (auth+negocio), públicos verificados, permisos por rol (cocinero), reglas sensibles: superadmin no creable/renombrable, roles base no eliminables, passwordActual 401, verify-code válido/incorrecto/expirado, revocación de token de servicio |
| SEGURIDAD NEGOCIO | 403 sin token en facturas/comprobantes/ventas/pedidos/caja/resumenes/gastos/carta-admin; permisos finos por rol (cocinero sin carta:editar, sin ventas, sin resumenes, sin caja) |

### ✅ AUTH COMPLETO (Fase 1)
| Módulo | Qué verifica |
|---|---|
| FASE 1A | register→verify→estado pendiente→aprobar→login |
| FASE 1B | refresh (cookie rotación) + logout (revoca session) |
| FASE 1C | forgot-password → reset-password (con el token del correo) |
| FASE 1D | cambiar-contraseña (auto-grant) |
| FASE 1E | tokens de servicio: generar (superadmin) → usar → revocar → ya NO autentica |

### ✅ FACTURAS (Fase 2A–2E)
| Qué verifica |
|---|
| POST /facturas válido → 201 (proveedor, fecha, numero, total, items) |
| POST /facturas SIN items → 400; items vacío → 400 (REGRESIÓN 0.18.11 — regla: no existe factura sin producto) |
| Consolidación de INFORMACIÓN en duplicados (REGRESIÓN 0.18.12): factura sin ítems + reemplazo in place de ítems sin duplicar fila |
| Resumen contable EXPRESA medio de pago (REGRESIÓN 0.18.13): ventas_por_medio (desglose por medio real, incluida división de cuenta) + ventas_detalle (medio(s) por venta); suma desglose = monto del período |
| Resumen contable: MONTO por medio en venta dividida (REGRESIÓN 0.18.14): pagos_detalle [{medio,monto}] por venta — 2 entradas para división, suma = total de la venta |
| GET /facturas (filtros) → 200 lista; GET :id con items |
| POST duplicado (mismo numero+fecha) → 409 ya_existia |
| PUT /facturas/:id → 200 edita |
| DELETE → soft-delete: no aparece en GET, fila persiste |

### ✅ COMPROBANTES (Fase 2F–2G)
| Qué verifica |
|---|
| POST /comprobantes válido → 201 |
| GET listar / GET :id |
| Dedup referencia+total → 409 |
| PUT editar |
| DELETE soft-delete |

### ✅ CAJA / PEDIDOS / VENTAS (Fase 3 + NEGOCIO A/B + DIVISIÓN)
| Módulo | Qué verifica |
|---|---|
| FASE 3A | abrir turno caja → 201; GET activo |
| FASE 3B | movimientos caja: egreso/ingreso (con autorización de ingreso) |
| FASE 3C | arqueo: incluye puedeCerrar, turno sigue abierto |
| FASE 3D | crear pedido (mesa/para_llevar/domicilio) → 201; GET :id |
| FASE 3D-BIS | subtotal item = precio_unitario × cantidad en TODOS los items; total = suma subtotales |
| FASE 3E | pedido cocina: agregar items, cambiar estado cocina (preparando), GET cola |
| FASE 3F | cobrar pedido → 201; pedido ya no abierta; se creó venta asociada |
| FASE 3G | ventas directas + formas-pago CRUD (crear, listar, desactivar sin borrar, editar SOLO nombre con activo:null — REGRESIÓN 0.18.3) |
| FASE 3H | cierre de turno; arqueo no cuadra (faltante) → bloqueo; cerrar con faltante → 4xx |
| ANULACIÓN | solicitar-anulacion (cajero), motivo persistido, aprobar con password (aprobador), password inválida → 401, dup → 400, aprobar con cocinero → 403 |
| VENTAS (NEGOCIO B) | POST venta → 201; GET :id; PATCH anular; anular dup; DELETE (solo superadmin), DELETE con cocinero → 403; formas-pago DELETE; propinas pago/listar |
| **DIVISIÓN DE CUENTA (REGRESIÓN 0.18.10)** | cobrar con pagos[] de 2 medios → 201; venta creada; 2 filas en pagos_pedido; suma partes = total; suma != total → 400 (pedido nuevo abierto) |
| **COBRO PARTE A PARTE (REGRESIÓN 0.18.16)** | POST /pedidos/:id/pagar UNA parte → 201; tras la 1ª parte el pedido SIGUE abierta (retomable) con venta creada; obtener() expone total_pagado y pendiente; NO se pueden agregar ítems a cuenta en cobro → 403; la cuenta SE CIERRA (facturada) con la última parte; 2 pagos registrados |
| **PAGOS EN VENTAS (REGRESIÓN 0.18.18)** | GET /ventas/:id trae `pagos_detalle` (medios REALES desde pagos_pedido, incl. división — alimenta la columna "Pago" de la vista Por comanda); 2 medios con monto en venta dividida |
| **ARRAQUE SANO DEL BACKEND (REGRESIÓN 0.18.18, reforzada)** | Un build/arranque roto (UnknownDependenciesException en un módulo, runtime) NO responde JSON del backend: nginx da 502/HTML o versión vacía. Checks: /health expone versión no vacía; 2ª llamada consistente 200; respuesta es JSON del backend (no 502/HTML de nginx) |
| **COBRO SIMPLE CON MEDIO (REGRESIÓN 0.18.19)** | El cobro simple (id_forma_pago directo, sin dividir) debe registrar forma_pago_nombre en la venta — antes el frontend mandaba id_forma_pago=null siempre → la venta quedaba sin medio (guion en la columna Pago de Por comanda). Check: cobro simple → 201 + venta guarda el medio |
| **ZONA HORARIA EN RESUMENES (fix de la PRUEBA 0.18.19)** | El contable filtra por America/Bogota (UTC-5), no UTC. El runner calculaba fechaHoy con `toISOString().slice(0,10)` (UTC): pasada la medianoche UTC la venta se fechaba en Bogotá con fecha anterior y el rango consultado quedaba vacío → 4 fallos falsos (ventas_por_medio=[], ventas_detalle=[]). Fix: fechaHoy con Intl.DateTimeFormat timeZone America/Bogota (mismo patrón de date-utils.ts). Siempre calcular la fecha del período en la ZONA DEL BACKEND, no UTC |
| **COCINA LIMPIA AL ABRIR TURNO NUEVO (REGRESIÓN 0.18.21)** | Decisión Enrique: un turno nuevo no debe mostrar comandas del turno anterior. En `TurnosCajaService.abrir()` se marcan `retirada` (fuera de la cola cocina) todas las comandas en estados activos (recibida/preparando/lista); persisten en BD (no afecta venta ni caja). Checks: pedido creado queda `recibida` → abrir turno → queda `retirada`. Requiere cajero temporal con permiso caja:abrir |
| **COMPRAS DEL DÍA EN CIERRE DE TURNO (REGRESIÓN 0.18.22)** | Regla Enrique: las 24h del día calendario son hábiles para las compras de ese turno (sin importar la hora del cierre). El arqueo (`GET /caja/:id/arqueo`) debe incluir `comprasDelDia` (facturas de compra del día calendario del turno: proveedor + egreso de caja del turno: concepto, cada uno con monto) y `totalCompras`. Checks: arqueo trae comprasDelDia array + totalCompras; incluye los egresos del turno; totalCompras = suma de comprasDelDia |
| ENTREGAR | crear para_llevar, cobrar, entregar → 201, estado final entregada; entregar YA entregado → 403 (REGRESIÓN 0.18.7) |

### ✅ RESUMENES / GASTOS / ROLES / CARTA ADMIN (Fase 4 + NEGOCIO C)
| Módulo | Qué verifica |
|---|---|
| FASE 4A | resumen contable devuelve totales/items/kpis |
| FASE 4B | listado resumen |
| FASE 4C | gastos: resumen / por-categoría / total (con resumenes:ver) |
| FASE 4D | roles: catálogo + permisos |
| FASE 4E | roles CRUD: crear/actualizar/eliminar; reglas sensibles (superadmin no creable/renombrable, roles base no eliminables) |
| FASE 4F | carta admin: crear categoría+item → aparece en GET /carta público; toggle activo |
| FASE 4G | resúmenes: asignar/clasificar comprobante |
| NEGOCIO C | carta admin CRUD + toggle + resúmenes casos positivos |

### ✅ ESCANEO (Fase 5A/5B + ESCANEO)
| Qué verifica |
|---|
| FASE 5A | calidad OCR (blur / Capa 1) — casos calibrados con decidirCalidad() |
| FASE 5B | funciones puras de resolución: decidirCalidad / esMejor / resolverArchivo (determinista, sin IA) |
| ESCANEO | previsualizar (subir imagen + bbox) → validaciones; confirmar (guarda + crea registro) |

### ✅ TIEMPO REAL / WEBSOCKET (Fase 6A)
| Qué verifica |
|---|
| handshake /socket.io → 200 y NÚCLEO Socket.IO (no HTML) |
| content-type NO es text/html (nginx no devuelve la app) |
| POST /comprobantes → 201 (dispara evento realtime) |
| REGRESIÓN: gateway expone emitPedidoActualizado + pedidos.service lo invoca + 'pedido:actualizado' |
| **Cliente WS real**: socket.io-client conecta al nginx, cobra y entrega un para_llevar y confirma que `pedido:actualizado` llega AL SOCKET en vivo (al cobrar pagada_pendiente, al entregar entregada) |

---

## Reglas del juego
- **Antes de bumpear/desplegar → correr la suite.** Si algo nuevo del código no
  está en la suite, añadir SU check primero (Regla de ORO).
- **Este COBERTURA.md se actualiza en la MISMA tanda** en que se añaden checks —
  nunca debe quedar desactualizado respecto a smoke.mjs.
- Cada `check()` llama a la API real contra `:test` (nginx→backend).
- Datos temporales (usuarios, facturas, pedidos, ventas, pagos de prueba) →
  crear con `psql()` y limpiar (incluye ventas huérfanas que crea el cobrar).
- Respetar el rate-limit de login (429 → backoff, no marcar como fallo).
- Los checks NO hardcodean ids de BD (p. ej. id_producto: 48): obtener el id
  real desde la API (GET /carta) — portable entre réplicas.
- Los cambios de UI pura no suman check API (no hay endpoint que los pruebe);
  la protección va al skill. Los fixes de backend SIEMPRE suman check.
