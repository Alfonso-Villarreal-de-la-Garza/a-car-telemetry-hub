# A-CAR telemetry hub

Interfaz de odometría, sensores y supervisión PID en
https://hub.kimi3d.com.

Odometría presenta el carrito completo, su posición X/Y y rumbo de la pose
P1 del STM32, velocidad estimada y estado de control. Navegación reúne las
cuatro ruedas, ultrasónico, giro relativo de la IMU y las dos vistas LiDAR
con mapa y waypoints. El apartado PID agrega ganancias
Kp, Ki y Kd por rueda, referencia, referencia con rampa, RPM medidas,
error y duty. Error = referencia − medición.

El navegador recibe las tramas USB mediante Web Serial en Chrome o Edge.
Los datos de USB permanecen en el navegador. El sitio de Cloudflare
distribuye los archivos de la interfaz y conserva esta adquisición local.

## Panel local sin internet

Con Node instalado, ejecutar `npm run offline` desde este directorio y abrir
`http://127.0.0.1:8766` en Chrome o Edge. El servidor usa solo la biblioteca
estándar de Node, escucha únicamente en loopback y sirve los archivos locales;
no requiere instalar paquetes ni ejecutar Wrangler.

«Conectar USB» permite seleccionar el receptor ESP-NOW o el ST-LINK a
230400 baudios. El receptor transmite un JSON por línea con
`bridge: "espnow"`, `receiver_session`, `publication_sequence`, `transport_age_ms` y `snapshot` de
schema 1. La cabecera identifica esa fuente como «ESP-NOW · USB». Las líneas
JSON se limitan a 4352 bytes y la fragmentación del puerto tiene un búfer
acotado de 4608; el formato anterior de ST-LINK conserva su límite de 512.
No se envían órdenes al receptor ni al vehículo desde la adquisición.

La estimación de antigüedad de transporte del receptor se suma a la de cada dato.
No mide esperas adicionales dentro del USB o del navegador. Las
ruedas y el estado manual vencen a un segundo, IMU y posición conservan sus
500 ms propios, y las secuencias repetidas o atrasadas no renuevan lecturas.
Cambiar el arranque de emisor o receptor invalida las referencias locales;
una línea malformada no prolonga el estado conectado.

Con el perfil alternativo de firmware Wi-Fi también puede usarse la interfaz sin USB: conectar la computadora o
teléfono a la red Wi-Fi del carrito y abrir http://192.168.4.1. El botón
«Wi-Fi del carrito» del hub abre ese panel local; requiere estar conectado
a la red del vehículo. No requiere internet. El ESP32 sirve la interfaz
y un endpoint de solo lectura, `/api/telemetry`, consultado aproximadamente
cinco veces por segundo. No se agregan órdenes de movimiento a la GUI.

HTTP se mantiene activo mientras se comprueba una nueva conexión WebSocket.
El cambio requiere dos segundos de datos vigentes y secuencias que avancen;
una conexión breve no reinicia los reintentos rápidos. Si vuelve a fallar,
los intentos se espacian hasta diez segundos. Los límites de antigüedad de
los sensores siguen aplicándose en ambos transportes.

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

## IMU y cero de referencias

El panel muestra el giro relativo del giroscopio Bosch BMI088 mediante
tramas I1 con CRC, identificación de arranque/origen y vigencia independiente
de las ruedas. Un giro positivo indica derecha; uno negativo, izquierda.
No es rumbo magnético ni una fusión con la odometría. La calibración actual
es provisional hasta fijar la IMU sobre una base estable.

«Poner referencias en cero» fija el giro, la posición y las cuentas/vueltas
actuales como cero de **esta sesión del navegador**. Requiere datos válidos
y recientes de las cuatro ruedas, la posición y la IMU. No recalibra el
sensor, cambia las ganancias, borra diagnósticos ni envía órdenes al vehículo.
El botón «Reset» aplica ese cero también a X/Y y rumbo de Odometría,
usando la misma traslación y rotación local del mapa. Las RPM continúan
siendo medidas reales. Al cambiar el origen o el arranque
de la fuente se descarta este cero local.

La posición y el rumbo de Odometría se muestran solo mientras P1 está
vigente. Su giro es positivo en sentido antihorario; el giro relativo de
la IMU conserva su convención positiva hacia la derecha. La velocidad
longitudinal se estima con las cuatro RPM válidas y recientes, deshaciendo
el signo de visualización y aplicando los signos físicos de avance de la
odometría STM32. Usa la geometría P1 vigente (actualmente ruedas de 68 mm)
o 68 mm cuando solo hay ruedas válidas. No mide velocidad sobre el piso ni
compensa deslizamiento. Datos ausentes o vencidos muestran un guion, y una
pose inválida oculta la orientación del dibujo. `#navigation` abre
Navegación; `#sensors` conserva compatibilidad con el enlace anterior.

El mapa aplica una traslación y rotación de vista. Los waypoints conservan
sus coordenadas originales del STM32 al guardar, exportar o capturar con X;
las ediciones en el nuevo sistema de vista se convierten a esas coordenadas.
El cero pausa «Grabar X»; vuelve a habilitarlo para continuar la captura.

El firmware `drv8871-rear-pair` informa tres lazos: LF, RF y Traseros
(LB+RB). El PID trasero usa el promedio explícito de las dos velocidades;
Navegación conserva las cuatro ruedas por separado. La ganancia y la
salida traseras corresponden a un solo driver compartido. Puede revisarse
la vista con datos simulados abriendo `/?demo=rear-pair#pid` y pulsando
Demostración. Este modo no envía comandos a la tarjeta.

## Editor de waypoints y rutas

El panel del mapa incluye un editor de rutas para preparar el recorrido de
Pure Pursuit. Se usa una cuadrícula local en **metros**: X crece hacia la
derecha, Y hacia arriba y el origen está en `(0, 0)`. Las coordenadas
pertenecen al mapa local; no son posiciones GPS ni píxeles de la pantalla.

El editor permite marcar puntos, arrastrarlos a otra posición, borrar el
punto seleccionado y cambiar el orden del recorrido. Los números de los
puntos indican el orden; la línea que los une representa la ruta deseada.
Las operaciones del editor conservan la conexión de telemetría y el panel
blanco de escritorio en la misma página.

Hay dos formas de conservar una ruta:

- Guardarla en el navegador para volver a seleccionarla desde la biblioteca
  local de rutas. Ese almacenamiento pertenece al navegador y al origen de
  la página; la biblioteca del hub y la del ESP32 son independientes.
- Descargarla como archivo JSON e importarla después, incluso desde otro
  navegador, computadora o celular. Esta es también la forma de trasladar
  una ruta del hub público al panel local del carrito.

Una ruta guardada necesita al menos dos puntos distintos. Se admiten hasta
256 puntos, coordenadas entre −1000 y 1000 metros y archivos JSON de hasta
256 KiB. Dos puntos consecutivos no pueden tener la misma posición.
Los datos incompatibles se rechazan, incluida una versión o referencia de
mapa diferente.

Formato del archivo:

```json
{
  "schema": "acar-route",
  "version": 1,
  "name": "Recorrido de prueba",
  "frame": {
    "id": "local-map",
    "units": "m",
    "origin": "start"
  },
  "points": [
    { "x": 0, "y": 0 },
    { "x": 2, "y": 0 },
    { "x": 2, "y": 1 }
  ]
}
```

El archivo conserva el orden de los puntos, el nombre, las unidades y la
referencia. Tras reiniciar la odometría o cambiar el origen del mapa,
hay que volver a alinear la posición y el rumbo del carrito con la ruta
antes de utilizarla físicamente. Guardar el JSON no recupera esa alineación
por sí mismo.

### Captura desde Xbox

Con el firmware de navegación nuevo en ambas placas, conecta la GUI por USB
ST-LINK o Wi-Fi y activa **Grabar X**. Cada pulsación de X añade la posición
estimada del carrito en ese instante; mantener X no repite puntos. A, B, RB
y Y conservan sus funciones de manejo. La grabación comienza desactivada y
se pausa si cambian la conexión o el origen, vencen los datos, se pierden
eventos o se edita la ruta. Los eventos retenidos ya observados no se
incorporan al activar la grabación.

Al activar Grabar X se toma la última pose como referencia: espera una
muestra posterior antes de pulsar X. Los eventos cuya pose sea igual o
anterior a esa referencia se descartan. Es una barrera de muestras; no una
sincronización absoluta entre los relojes de navegador, ESP32 y STM32.
La navegación conserva su propio vencimiento de 500 ms aunque falte una
muestra de las otras lecturas. Desconectar la fuente sí pausa la captura.

La lectura USB admite LF y CRLF, incluso divididos entre paquetes. Las
actualizaciones de posición modifican solo la flecha; el mapa y los puntos
se reconstruyen al editar o cambiar la vista.

La estimación usa cuatro encoders, llantas de 68 mm y separación de 200 mm,
medidas por el equipo; conserva provisionalmente 1132.1 cuentas/vuelta.
X inicial apunta al frente, Y a la izquierda y el giro positivo es antihorario.
Es odometría relativa de ruedas, sin fusión de la IMU: requiere verificar
distancias y giros en el piso, calibrar cada encoder y considerar deslizamiento.
La flecha solo aparece con posición vigente y origen compatible.

Un borrador vacío puede vincularse al origen actual. Para añadir capturas
a una ruta ya dibujada o cargada, **Alinear origen** exige confirmar que
ambos sistemas de coordenadas coinciden; no transforma ni corrige los puntos.
El JSON conserva `frame.pose_origin` cuando existe. La biblioteca y el
borrador se guardan por navegador y origen web; exporta JSON para moverlos
entre localhost, hub.kimi3d.com y la página directa del ESP32.

Esta etapa edita y almacena rutas. La ejecución de Pure Pursuit se integrará
con posición, rumbo y control de velocidad validados. Guardar, cargar o
editar puntos no arma motores ni envía órdenes de movimiento.

## Firmware

El firmware está en
https://github.com/Alfonso-Villarreal-de-la-Garza/a-car-firmware.
La etiqueta `before-kimi3d-hub` conserva el estado anterior a la separación.
La vista PID necesita la línea adicional `pid` documentada en ese repositorio.
Con versiones anteriores, la telemetría existente sigue disponible.

## Desarrollo y publicación

Instalar dependencias con `npm ci` y ejecutar `npm run check`.
Las pruebas de conversión, diagnóstico, rutas y transporte inalámbrico se
ejecutan con `npm test`.
Para desarrollo, usar `npm run dev`. Para publicar, ejecutar
`npx wrangler login` y `npm run deploy`.

El Worker y el dominio están definidos en `wrangler.jsonc`.
La interfaz no contiene órdenes de armado o movimiento del motor.
