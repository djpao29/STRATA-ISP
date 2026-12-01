# WISPX Clone — Gestión para proveedores de internet (ISP/WISP)

Aplicación web para administrar un ISP: clientes, planes, servicios, facturación mensual, pagos,
soporte, routers, OLT/ONU, WhatsApp y reportes. Multiempresa (cada empresa ve solo sus datos) y con
permisos por rol.

**Stack:** Next.js 14 (App Router, Server Actions) · PostgreSQL · Prisma · NextAuth · Tailwind.

## Módulos

| Módulo | Qué hace |
| --- | --- |
| Clientes | Alta, edición, búsqueda, estados (pendiente, activo, suspendido, cancelado), ficha con servicios, facturas, pagos y tickets |
| Planes | Pestañas **Simple Queue** y **PPPoE**: nombre, descarga, subida, precio, tipo (residencial/corporativo); burst y prioridades (Simple Queue) o perfil PPP (PPPoE). Clientes activos y suspendidos por plan, búsqueda, paginación y descarga CSV. **Importar planes desde MikroTik** lee /ppp/profile (solo lectura) y crea planes PPPoE con su velocidad (precio 0: no se facturan hasta ponerles precio). **Sincronizar** aplica el plan en el MikroTik: PPPoE crea/ajusta el perfil y lo asigna al usuario PPPoE de cada cliente; Simple Queue crea/ajusta la cola de cada cliente con IP fija. Nunca borra nada en el router |
| Zonas | Ciclos de facturación por zona (Zona 15 y Zona 30 de serie, y las que crees): factura, límite de pago y corte por día del mes, facturación automática, cortes automáticos en MikroTik por falta de pago y reconexión automática al pagar, con registro y reintentos |
| Facturación | Facturas mensuales generadas por las zonas, facturas puntuales, numeración correlativa, vencimientos, anulación, impresión |
| Pagos | Registro de pagos por factura (parciales o totales), aprobación y rechazo, la factura se marca pagada sola |
| Red | Inventario de IP, MAC y PPPoE por servicio, detección de IPs duplicadas |
| Sincronización MikroTik | En Red (y desde Configuración): compara cada cliente con su router, y crea o corrige su usuario PPPoE o su cola simple. Solo marca sincronizado lo que el MikroTik confirma al releerlo; no borra nada ni toca a otros clientes. Suspender o reactivar solo si se marca la casilla |
| Routers | Alta de equipos (contraseña cifrada), prueba de conexión real a la API REST de RouterOS y VPN WireGuard: el sistema crea las claves, asigna a cada MikroTik una IP del túnel, genera el script de RouterOS 7 (repetible) y el wg0.conf del servidor, para administrar routers sin IP pública |
| Monitoreo MikroTik | Estado en tiempo real vía API REST de RouterOS 7: CPU (y por núcleo), RAM, almacenamiento, temperatura, voltaje, uptime, tráfico por interfaz (WAN, LAN, SFP/SFP+) en vivo e histórico, sesiones PPPoE, clientes conectados y desconectados, consumo por cliente (colas simples) y alertas configurables |
| OLT | Ver sección «OLT (GPON)» |
| Soporte | Tickets con prioridad, asignación, estados y comentarios |
| WhatsApp | Conexión por código QR, conversaciones, envíos, automatizaciones, cola y protección del número. Ver sección «WhatsApp por QR». También la API oficial de Meta (opcional) para las campañas |
| Reportes | Facturado vs. cobrado (12 meses), resumen por estados, mayores deudores, exportación CSV |
| Configuración | Datos de la empresa, numeración, usuarios y roles, registro de auditoría |

### Roles

| Rol | Acceso |
| --- | --- |
| Administrador | Todo |
| Gerente | Todo salvo Configuración |
| Facturación | Clientes, facturación, pagos, soporte, reportes |
| Técnico | Clientes (solo lectura), red, routers, OLT, soporte |

## Seguridad

- Contraseñas con bcrypt; política de mínimo 10 caracteres con letras y números.
- Máximo 5 intentos de login fallidos por correo cada 15 minutos.
- Sesión JWT de 8 horas; desactivar un usuario o cambiarle el rol aplica en la siguiente petición.
- Credenciales de equipos y token de WhatsApp cifrados con AES-256-GCM (`ENCRYPTION_KEY`).
- Toda consulta filtra por empresa; las acciones verifican permisos en el servidor.
- Registro de auditoría de las acciones importantes.
- Cabeceras de seguridad (HSTS, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy).
- Las variables de entorno se validan al arrancar.

## Monitoreo MikroTik

Funciona con **RouterOS 7.1 o superior** a través de su API REST oficial. Toda la comunicación con el
router se hace desde el servidor; el navegador nunca recibe credenciales.

### Preparar cada MikroTik

1. Crea un usuario **de solo lectura** para el sistema:
   ```
   /user group add name=monitoreo policy=read,api,rest-api
   /user add name=wispx group=monitoreo password=CONTRASEÑA-LARGA address=IP-DEL-SERVIDOR
   ```
2. Activa la API REST. Recomendado HTTPS, con un certificado asignado:
   ```
   /certificate add name=rest common-name=router key-usage=key-cert-sign,tls-server
   /certificate sign rest
   /ip service set www-ssl certificate=rest disabled=no address=IP-DEL-SERVIDOR/32
   ```
   Si usas HTTP (puerto 80), la contraseña viaja sin cifrar: úsalo solo en una red de gestión privada.
3. **No expongas** `www`/`www-ssl` a internet: limita `address=` a la IP del servidor.
4. En WISPX, registra el router en **Routers** (IP, puerto 443 u 80, HTTPS sí/no, usuario y contraseña) y
   pulsa **Probar conexión**: muestra modelo, versión de RouterOS y tiempo activo.

### Cómo funciona

- Un **recolector en segundo plano** (arranca con el servidor) consulta cada router según el intervalo
  configurado (60 s por defecto), con un máximo de 4 routers a la vez y nunca dos consultas simultáneas al
  mismo router (RouterOS atiende las peticiones de un usuario de una en una). Guarda el historial y evalúa
  las alertas.
- Las pantallas se actualizan solas sin recargar la página y se pausan cuando la pestaña está oculta. El
  tráfico en vivo usa `monitor-traffic` con una caché corta: varias pestañas abiertas no multiplican las
  consultas al router.
- El cliente REST **solo permite lecturas** (GET y `monitor-traffic`); cualquier otra operación se rechaza
  en el código antes de llegar al router. No desconecta ni modifica a ningún cliente.
- La **WAN** se detecta sola por la ruta por defecto la primera vez; en la tabla de interfaces puedes marcar
  WAN/LAN, qué interfaces guardan historial y cuáles generan alerta si se caen (los SFP con enlace la
  activan por defecto).
- **Clientes ISP:** se cruzan los servicios del sistema (usuario PPPoE o IP) con las sesiones activas del
  router (`/ppp/active`), la tabla ARP (IP estática/DHCP) y las colas simples (consumo por cliente).
- Datos que dependen del modelo (temperatura, voltaje, CPU por núcleo, PPP, colas) se muestran como
  "No disponible" cuando el equipo no los informa.
- **Alertas:** router sin conexión, CPU, RAM, temperatura y tiempo de respuesta por encima del límite,
  WAN o SFP caídos. Límites e intervalos en **Monitoreo → Ajustes y alertas**. Se resuelven solas al
  normalizarse.
- Con varias instancias de la app, deja el recolector activo solo en una: `MONITORING_ENABLED=false` en las demás.

## WhatsApp por QR

Todo está en **WhatsApp** (10 áreas). Usa [Baileys](https://github.com/WhiskeySockets/Baileys) (protocolo de WhatsApp Web por WebSocket): no necesita
Chromium, funciona en la imagen `node:20-slim` y corre dentro del mismo servidor Next (proceso persistente). whatsapp-web.js se descartó
porque exige un navegador completo por número (unos 300-500 MB de RAM y otra imagen).

**No es una librería oficial:** WhatsApp puede restringir el número. Los intervalos, pausas y límites reducen el riesgo, no lo eliminan.

- **Motor** (`src/lib/wa/engine.ts`): arranca con el servidor y revisa cada segundo lo que pide el panel. Un bloqueo por empresa en `job_locks`
  (30 s, renovable) garantiza una sola conexión aunque haya varias instancias. Se reconecta solo, también tras reiniciar.
  `WHATSAPP_ENABLED=true|false` lo activa o desactiva; si no está definida, sigue a `JOBS_ENABLED`.
- **Versión de WhatsApp Web:** se consulta a web.whatsapp.com antes de conectar (WhatsApp rechaza con 405 la que trae la librería). El servidor
  necesita salida a internet por 443.
- **Sesión:** credenciales, claves y QR se guardan cifrados con `ENCRYPTION_KEY` en `whatsapp_sessions` y `whatsapp_keys`. **No se incluyen en el
  respaldo**: el ZIP no lleva contraseña y la misma sesión en dos servidores rompe la vinculación. En otro servidor se escanea el QR de nuevo.
  Conversaciones, plantillas, automatizaciones, ajustes y exclusiones sí se respaldan.
- **Cola:** un mensaje a la vez, con intervalo aleatorio, pausas por tanda, horario, días y topes por hora y día. Solo a clientes propios; las
  respuestas a quien escribió no esperan el horario. Antes de enviar se vuelve a comprobar que el aviso siga siendo cierto.
- **Sin duplicados:** clave única por aviso, bloqueo del mismo texto al mismo número e identificador de WhatsApp fijado antes de enviar. Un envío
  del que no se sabe si salió (corte o reinicio) queda como fallido y **no** se repite solo.
- **Pausa automática:** por errores seguidos (configurable) o de inmediato si WhatsApp informa una restricción (463, 475, 403, 429).
- **Tras restaurar un respaldo** no se envía nada; al reanudar, la cola restaurada se cancela y las automatizaciones quedan apagadas.
- **Dos copias del sistema** (por ejemplo, local y servidor) con los mismos clientes: activa las automatizaciones solo en una.
- No se guardan grupos, estados ni canales, y los archivos recibidos solo se anotan (se ven en el teléfono).

Pruebas con base de datos (nunca sobre la real; el nombre debe contener «test»):
`TEST_DATABASE_URL=postgresql://…/wispx_wa_test npm test`

## OLT (GPON)

Huawei (MA5608T/MA5683T/MA5800), ZTE (C300/C320/C600), VSOL, Hioso (EPON), C-Data y BDCOM. GPON (ONUs por serial) y EPON (ONUs por MAC).
Cada OLT se lee cada pocos minutos (configurable en Alertas). Huawei y ZTE leen las ONUs por SNMP; VSOL, Hioso, C-Data y BDCOM por consola,
con comandos de lectura editables por OLT. SNMP v2c o v3 (MD5/SHA, DES/AES) da además modelo, firmware y tiempo encendida en todas las marcas.
Las ONUs se autorizan por Telnet o SSH con plantillas editables. En la página de cada OLT, «Probar SNMP» y «Probar consola»
(solo comandos de consulta) muestran la respuesta real del equipo para ajustar las plantillas al firmware.

El arranque usa `node --openssl-legacy-provider` (en npm run dev/start y en Docker) porque muchas OLT usan SNMP v3 con DES,
que OpenSSL 3 deshabilita por defecto.

| Sección | Qué hace |
| --- | --- |
| Dashboard | ONUs en sistema / en OLT / sin autorizar, autorizadas hoy / en el mes / total, activas, sin energía, fuera de línea y baja señal, eventos PON, actividad, gráfico anual y lista de OLTs. Se refresca solo |
| OLT | Alta y configuración (SNMP, consola, perfiles y VLAN por defecto, plantilla de comandos editable) y vista por puerto PON |
| ONU | Autorizadas (filtros, señal, cliente, modelo, plan, caja NAP), Sin autorizar (autofind, botón Autorizar), Pre-autorizar (se autoriza sola cuando la OLT la detecta) y Pendientes |
| Modelo de ONU / Planes de velocidad | Catálogos usados al autorizar (tipo de ONU de ZTE, perfiles de línea/servicio, VLAN) |
| Cajas NAP | Splitter, OLT/PON, ocupación de puertos |
| Mapa FTTH | OLT → NAP → cliente con el estado de cada ONU |
| Salud de red | Distribución de señal, peores ONUs, puertos PON y temperatura |
| Alertas | Umbrales de señal, variación y frecuencia de lectura; eventos abiertos y cerrados |
| Reports | ONUs por OLT, modelo y plan, historial y CSV |

Eventos: variación de señal, sin energía (dying gasp), LOS, PON completa caída (todas las ONUs de un puerto) y fuera de línea.
Se cierran solos cuando la ONU se normaliza. Las plantillas de autorización por marca están en `src/lib/olt/drivers.ts`;
si el firmware de tu OLT usa otros comandos, ajústala en la configuración de la OLT.

## Clientes

Grupo del menú con estas secciones:

| Sección | Qué hace |
| --- | --- |
| Lista de clientes | Búsqueda y ficha del cliente. **Nuevo cliente** en una pantalla: datos (cédula opcional, correo y teléfono secundarios), ubicación en mapa (calles, satélite o híbrido, GPS, pin arrastrable, Plus Code), y servicio: MikroTik, IP con comprobación de IP libre/MAC, leases DHCP, IPv6, interfaz LAN, WAN preferida, plan (Simple Queue o PPPoE con usuario y clave), descuento mensual, zona, modelo de router, fibra (ONU existente o nueva) o antena, «Panel + MikroTik» (crea la cola simple o el usuario PPPoE en el router) o «Solo panel», y factura de instalación proporcional o completa |
| Notificaciones push | Campañas de WhatsApp con plantillas aprobadas por Meta a clientes con deuda, cortados, activos, todos, una zona o un cliente. Los parámetros aceptan variables ({nombre}, {saldo}, {fecha_corte}, {plan}…), vista previa con el primer destinatario, envío en segundo plano con 3 reintentos, cancelación e historial por destinatario |
| Tráfico | Conexión, velocidad actual y consumo de cada cliente leídos de todos los MikroTik con monitoreo activo (solo lectura), incluidas las sesiones PPPoE sin cliente en el sistema |
| Instalaciones | Agenda de instalaciones con técnico, vistas de hoy / atrasadas / completadas; al completarla el cliente pasa de pendiente a activo |
| Mapa | Clientes con coordenadas en el mapa (OpenStreetMap), coloreados por estado, con filtros por zona y estado |
| Mapa cobro | Clientes por situación de pago (al día, pendiente, vencido, cortado) con saldo y botón "Cobrar" |
| Wifi Router | Ficha del router/ONU del cliente: marca, modelo, serie, MAC, IP, SSID y claves WiFi y de administración cifradas; ver una clave queda en la auditoría |
| Avisos en pantalla | Avisos para el personal (por rol, con fechas e importancia) que salen arriba de todas las pantallas; cada usuario puede ocultar los descartables |

Los teléfonos se convierten al formato internacional según el país de la empresa
(República Dominicana: 809/829/849 → +1).

## Finanzas

Grupo del menú con estas secciones:

| Sección | Qué hace |
| --- | --- |
| Pagos Pendientes | Clientes con saldo, antigüedad de la deuda (1-30, 31-60, 61-90, +90 días), fecha de corte, promesa vigente y botón "Cobrar" |
| Facturas | Facturación por zonas y facturas puntuales |
| Transacciones | Todos los pagos, con forma de pago y comprobante |
| Estadísticas | Reportes y exportación CSV |
| Proformas | Cotizaciones con varias líneas (cliente o prospecto), imprimibles, que se convierten en factura |
| Reporte de pagos | Pagos informados por el cliente con comprobante, pendientes de aprobar o rechazar (con motivo) |
| Comprobantes de pago | Galería de fotos/PDF adjuntos a los pagos |
| Promesas de Pago | El cliente promete pagar en una fecha (máx. 30 días): no se le corta hasta entonces y, si estaba cortado, se reconecta. Vencida sin pago → incumplida y se aplica el corte |
| Formas de Pago | Cajas y cuentas bancarias donde se cobra (se eligen al registrar pagos y gastos) |
| Cortes Automáticos | Registro de cortes y reconexiones en los routers |
| Gastos | Egresos con categoría, proveedor y comprobante |
| Contabilidad | Resumen (ingresos − gastos = utilidad, 12 meses, por forma de pago y por categoría), Libro de movimientos con saldo y exportación CSV, Categorías de gastos |
| Dashboard de cobros | Cobrado hoy / 7 días / mes, % de recuperación, cobros por día, por forma de pago, por usuario y por zona |

Los comprobantes (JPG, PNG, WEBP o PDF, máx. 5 MB) se guardan en la base de datos —entran en las copias
de seguridad— y se valida su contenido real. Solo se cargan al abrirlos; las listas nunca los traen.

## Zonas: facturación y cortes automáticos

Cada cliente pertenece a una zona (obligatorio al crearlo; se cambia desde su ficha). Una zona define:

| Campo | Zona 15 | Zona 30 |
| --- | --- | --- |
| Día de factura | 15 | 30 (en febrero, el último día) |
| Límite de pago | 15 | 30 |
| Día de corte | 20 | 5 del mes siguiente |
| Gracia | 5 días | 5 días |

Las fechas se calculan por día del mes, no sumando días: la factura del 30-nov se corta el 5-dic y la
del 30-dic el 5-ene. Si el día de pago o de corte es menor que el anterior, cae en el mes siguiente.

**Tareas programadas** (cada minuto, en el servidor, sin que nadie abra el panel):

1. **Facturación:** cuando llega el día y la hora de factura de una zona, se emite una factura por cada
   servicio activo de sus clientes activos, con el precio actual del plan. Un periodo ya facturado nunca
   se repite (restricción en la base de datos + comprobación de periodo cubierto). Un servicio instalado
   después del inicio del ciclo se factura desde el siguiente. Si el sistema arranca a mitad de un ciclo
   cuyo corte ya pasó, ese ciclo no se factura (evita cortes inmediatos al ponerlo en marcha).
2. **Vencimientos:** las facturas impagas pasan a "vencida" tras el límite de pago.
3. **Cortes:** en la fecha y hora de corte, los clientes con facturas impagas (por defecto 1) se suspenden,
   salvo los marcados como *exentos de corte*. Se vuelve a comprobar el pago justo antes de tocar el router.
4. **Reconexión:** al registrar o aprobar un pago, si ya no queda deuda que justifique el corte, el cliente
   se reconecta en el acto. Los cortes **manuales** nunca se revierten solos.
5. **Cola de acciones en el router:** si el MikroTik no responde, el corte o la reconexión queda pendiente y
   se reintenta (1, 2, 5, 10, 15, 30 min… hasta 12 veces). Los errores permanentes (usuario PPPoE
   inexistente, sin permisos) quedan como *fallidos* con botón "Reintentar". Todo queda en
   **Zonas → Registro de cortes**.

Un bloqueo en la base de datos garantiza que, con varias instancias, solo una ejecute estas tareas.
`JOBS_ENABLED=false` las desactiva en una instancia.

### Cómo se corta en el MikroTik

| Tipo de servicio | Corte | Reconexión |
| --- | --- | --- |
| PPPoE (con "Usuario PPPoE") | Se deshabilita el usuario en `/ppp secret` y se cierra su sesión activa | Se vuelve a habilitar (el cliente se reconecta solo) |
| IP estática / DHCP (con IP) | Se agrega la IP a la address-list `morosos` | Se quita de la lista |

Para que la address-list corte de verdad, el router debe tener una regla que la bloquee, por ejemplo:
```
/ip firewall filter add chain=forward src-address-list=morosos action=drop comment="WISPX: clientes cortados"
```
El nombre de la lista se puede cambiar por router (campo `suspendList`).

El usuario del MikroTik necesita, además de `read,api,rest-api`, la política **write** para aplicar cortes y sincronizar planes (perfiles PPP y colas simples).
El código solo permite estas escrituras: habilitar/deshabilitar un usuario PPP, cerrar una sesión PPP y
agregar/quitar una IP de la address-list; cualquier otra operación se rechaza antes de llegar al router.

## Desarrollo local

Requisitos: Node 20+, Docker.

```bash
cp .env.example .env          # y completa NEXTAUTH_SECRET, ENCRYPTION_KEY y SETUP_ADMIN_PASSWORD
docker compose up -d postgres # Postgres en el puerto 5434
npm install
npm run db:deploy             # aplica las migraciones
npm run setup                 # crea la empresa y el primer administrador (SETUP_* del .env)
npm run dev                   # http://localhost:3010
```

Comandos útiles:

| Comando | Para qué |
| --- | --- |
| `npm run db:migrate -- --name <cambio>` | Crear una migración tras modificar `prisma/schema.prisma` |
| `npm run db:studio` | Explorar la base de datos |
| `npm run reset-password` | Cambiar la contraseña de un usuario desde la terminal (se escribe oculta) |
| `npm test` | Tests unitarios |
| `npm run typecheck` / `npm run lint` | Revisión estática |

Si alguna vez aparece `Cannot read properties of undefined (reading 'call')`, hay dos servidores
usando la misma carpeta `.next`: deja uno solo, borra `.next` y vuelve a arrancar.

## Producción

1. En el servidor, copia el proyecto y crea `.env.production` a partir de `.env.production.example`.
   Genera `NEXTAUTH_SECRET` y `ENCRYPTION_KEY` con
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
   **Guarda `ENCRYPTION_KEY` en un lugar seguro:** sin ella no se pueden leer las credenciales guardadas.
2. Construye y arranca (aplica las migraciones automáticamente):
   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
   ```
3. Crea la empresa y el primer administrador (una sola vez):
   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.production run --rm migrate npm run setup
   ```
   Después borra `SETUP_ADMIN_PASSWORD` de `.env.production`.
4. Pon un proxy con HTTPS delante del puerto 3000. Ejemplo con Caddy (`/etc/caddy/Caddyfile`):
   ```
   isp.tudominio.com {
     reverse_proxy 127.0.0.1:3000
   }
   ```
5. Comprueba: `curl https://isp.tudominio.com/api/health` → `{"status":"ok"}`.

**Actualizar a una versión nueva:** `git pull` y repetir el paso 2.

**Despliegue en el VPS actual (173.224.122.168):** `/opt/wispx` es una copia de este repositorio. Desde el PC,
con los cambios ya en un commit:

```bash
npm run deploy   # git push a GitHub y luego wispx-deploy en el VPS
```

`wispx-deploy` (en `/usr/local/bin` del VPS) baja `main` de GitHub, reconstruye con
`docker-compose.prod.yml` + `docker-compose.override.yml` (puerto público 3010), aplica las migraciones
y espera a que la app esté sana. `.env.production` y el override viven solo en el VPS y no se tocan.
WireGuard: `wispx-wg-sync` (timer de systemd, cada minuto) regenera `/etc/wireguard/wg0.conf` con
`prisma/wg-sync.ts`.

**Backup y Restauración** (Configuración › Backup y Restauración, solo administradores): exporta todos los datos
de la empresa a un ZIP que se puede descargar e importar en otro servidor. **El ZIP no lleva contraseña**: quien lo
tenga puede leer los datos y las claves de los equipos; guárdalo en un lugar seguro. Al restaurar, las credenciales
se cifran con la `ENCRYPTION_KEY` del destino. Antes de restaurar se crea
otro respaldo; la restauración va en una sola transacción, se comprueba fila por fila y deja las tareas automáticas
en pausa hasta reanudarlas. Los archivos viven en `BACKUP_DIR` (volumen `backups_data`). Tamaño máximo de subida:
`BACKUP_MAX_MB` (2048); si hay un proxy delante, ajusta también su límite. El código, `.env` y las claves del
servidor no van en el ZIP.

**Copias de seguridad** (programarlas a diario, guardar fuera del servidor):
```bash
docker compose -f docker-compose.prod.yml exec -T db pg_dump -U wispx wispx | gzip > backup-$(date +%F).sql.gz
```

## Límites conocidos

- **MikroTik:** corta y reconecta clientes existentes, pero no crea usuarios PPPoE, colas ni reglas de
  firewall (la regla que bloquea la lista `morosos` se crea a mano una vez). Las alertas y avisos de corte
  se ven en el panel; aún no se envían por WhatsApp o correo.
- **RouterOS 6** no tiene API REST: esos equipos no se pueden monitorear (la app lo indica al probar la conexión).
- **OLT:** el inventario de ONUs es manual; no hay lectura por SNMP ni aprovisionamiento automático.
- **WhatsApp:** hay configuración y envío de prueba; los recordatorios automáticos de pago necesitan
  plantillas aprobadas por Meta y aún no están programados.
- **Facturación electrónica (SRI):** las facturas son documentos internos, no comprobantes
  electrónicos autorizados.
- **Varias instancias:** el límite de intentos de login es en memoria; con más de una instancia de la
  app hay que moverlo a Redis.
- Entre un cambio de zona y el primer ciclo de la zona nueva puede quedar un tramo sin facturar (no se
  prorratea); nunca se factura dos veces el mismo periodo.
- Las facturas puntuales (creadas a mano) no generan cortes.
