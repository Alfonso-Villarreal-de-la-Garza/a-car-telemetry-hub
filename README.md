# A-CAR telemetry hub

Interfaz de odometría, sensores y supervisión PID en
https://hub.kimi3d.com.

El apartado Telemetría conserva el panel blanco de cuatro ruedas,
ultrasónico, rumbo y dos vistas LiDAR. El apartado PID agrega ganancias
Kp, Ki y Kd por rueda, referencia, referencia con rampa, RPM medidas,
error y duty. Error = referencia − medición.

El navegador recibe las tramas USB mediante Web Serial en Chrome o Edge.
Los datos de USB permanecen en el navegador. El sitio de Cloudflare
distribuye los archivos de la interfaz y esta versión usa adquisición local.
La vista del ESP32 requiere el endpoint de telemetría correspondiente.

La navegación entre apartados conserva la conexión USB. La demostración
está identificada como datos simulados. Las lecturas que faltan o vencen
se muestran con un guion.

El firmware `drv8871-rear-pair` informa tres lazos: LF, RF y Traseros
(LB+RB). El PID trasero usa el promedio explícito de las dos velocidades;
Telemetría conserva las cuatro ruedas por separado. La ganancia y la
salida traseras corresponden a un solo driver compartido. Puede revisarse
la vista con datos simulados abriendo `/?demo=rear-pair#pid` y pulsando
Demostración. Este modo no envía comandos a la tarjeta.

## Firmware

El firmware está en
https://github.com/Alfonso-Villarreal-de-la-Garza/a-car-firmware.
La etiqueta `before-kimi3d-hub` conserva el estado anterior a la separación.
La vista PID necesita la línea adicional `pid` documentada en ese repositorio.
Con versiones anteriores, la telemetría existente sigue disponible.

## Desarrollo y publicación

Instalar dependencias con `npm ci` y ejecutar `npm run check`.
Para desarrollo, usar `npm run dev`. Para publicar, ejecutar
`npx wrangler login` y `npm run deploy`.

El Worker y el dominio están definidos en `wrangler.jsonc`.
La interfaz no contiene órdenes de armado o movimiento del motor.
