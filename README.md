# A-CAR telemetry hub

Interfaz de odometría, sensores y supervisión PID en
https://hub.kimi3d.com.

El apartado Telemetría conserva el panel blanco de cuatro ruedas,
ultrasónico, rumbo y dos vistas LiDAR. El apartado PID agrega ganancias
Kp, Ki y Kd por rueda, referencia, referencia con rampa, RPM medidas,
error y duty. Error = referencia − medición.

El navegador recibe las tramas USB mediante Web Serial en Chrome o Edge.
Los datos de USB permanecen en el navegador. El sitio de Cloudflare
distribuye los archivos de la interfaz y conserva esta adquisición local.

También puede usarse la misma interfaz sin USB: conectar la computadora o
teléfono a la red Wi-Fi del carrito y abrir http://192.168.4.1. El botón
«Wi-Fi del carrito» del hub abre ese panel local; requiere estar conectado
a la red del vehículo. No requiere internet. El ESP32 sirve la interfaz
y un endpoint de solo lectura, `/api/telemetry`, consultado aproximadamente
cinco veces por segundo. No se agregan órdenes de movimiento a la GUI.

La respuesta reúne cuentas, estados A/B, errores de encoder, revoluciones
por minuto, vueltas, salida PWM, referencias y ganancias del controlador.
El estado de conexión del Xbox y de habilitación del STM32 se muestra en
la cabecera. Los sensores que todavía no transmiten datos permanecen sin
lecturas. Si una muestra supera un segundo de antigüedad o deja de avanzar
su secuencia, se eliminan las lecturas y el panel indica que no hay datos
recientes. Reiniciar el ESP32 o el STM32 limpia el historial anterior.

El hub público con HTTPS abre el panel HTTP local en otra pestaña; no
intenta consultar una dirección privada HTTP desde la página HTTPS.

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
Las pruebas de conversión y de transporte inalámbrico se ejecutan con
`node --test tests/telemetry.test.js tests/wireless.test.js`.
Para desarrollo, usar `npm run dev`. Para publicar, ejecutar
`npx wrangler login` y `npm run deploy`.

El Worker y el dominio están definidos en `wrangler.jsonc`.
La interfaz no contiene órdenes de armado o movimiento del motor.
