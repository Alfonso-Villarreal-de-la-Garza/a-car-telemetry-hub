# A-CAR telemetry hub

[Respaldo funcional aceptado del 25 de noviembre de 2026](docs/FUNCTIONAL_BASELINE_2026-11-25.md):
arquitectura, inicio sin internet, referencias, pruebas, evidencia y pendientes.
La revisión actual aceptada se usa en localhost con receptor ESP-NOW por USB;
la versión publicada en https://hub.kimi3d.com no debe suponerse idéntica.

La ampliación de banco posterior incorpora
[puntos LiDAR en vivo por USB](docs/LIDAR_USB_LIVE.md), con escaneos de
sesenta segundos en el perfil que bloquea los motores. La etiqueta del
respaldo anterior permanece intacta.

El apartado LiDAR incorpora [mapas y comparación en vivo](docs/MAPAS_LIDAR.md):
Crear, Finalizar, Guardar/Cargar JSON y Comparar, junto con posición X/Y relativa
al inicio o a Reset X/Y. El editor de Waypoints continúa en su propia pestaña.
La referencia se mantiene fija durante la comparación y el cero de vista no
modifica sus coordenadas guardadas. El mapa tiene una vista grande propia;
los encoders y la IMU siguen en Navegación.

El mapa admite zoom con rueda y botones +/−, arrastre y Ajustar para ver toda la
referencia. Origen centra la cámara sin poner en cero la posición ni modificar
los datos guardados.

El frente y 0° del LiDAR apuntan hacia arriba. La fila **LiDAR ΔX/ΔY** estima
el desplazamiento comparando escaneos con una referencia cruda fija, de forma
independiente de las ruedas; **Nueva referencia** fija su cero. Los valores de
**Ruedas X/Y** siguen separados. La cruz morada requiere un registro inicial
confirmado al mapa. Las lecturas antiguas se conservan cinco segundos con su
estado y luego desaparecen; el ajuste sigue siendo provisional.

Odometría presenta el carrito completo, su posición X/Y de la pose P1 del
STM32, giro relativo de la IMU, velocidad estimada y estado de control.
Navegación reúne las cuatro ruedas, ultrasónico y giro relativo de la IMU.
LiDAR contiene el mapa grande, waypoints y la lectura en vivo lateral.
El apartado PID agrega ganancias
Kp, Ki y Kd por rueda, referencia, referencia con rampa, RPM medidas,
error y duty. Error = referencia − medición.

## Configuración PID y prueba de un metro

La prueba de control angular se prepara en el firmware separado `heading-bench`,
con comandos por USB ST-LINK. Todavía no forma parte de esta GUI ni del manejo
manual con Xbox.

La tabla PID y su gráfica conservan la última lectura durante cinco segundos
desde su origen, mostrando su edad cuando deja de ser reciente. Los duplicados
no renuevan ese plazo; desconectar o cambiar de arranque borra la presentación.
Los borradores de ganancias permanecen editables durante pausas breves.
La presentación PID tolera hasta 1.5 segundos de antigüedad antes de marcar una
pausa, para evitar alternar etiquetas con la variación normal de ESP-NOW/USB.
Los avisos, columnas y espacios del panel permanecen estables; la gráfica no
reinicializa su tamaño en cada muestra. Esto no cambia el límite de 600
milisegundos para autorizar comandos ni la caducidad visual de cinco segundos.

Aplicar ganancias, Calibrar IMU y Cero de navegación requieren el receptor
ESP-NOW, las cuatro ruedas válidas y el carrito desarmado e inmóvil. Un clic de
configuración puede esperar hasta 1.5 segundos por una muestra nueva de la misma
sesión; solo se envía si cumple el límite real de 600 milisegundos. Una parada,
desconexión, cambio de sesión o vencimiento cancela la espera. Las ganancias
permitidas son de 0 a 10 y se confirman mediante respuesta del carrito y lectura
posterior; se conservan en RAM hasta reiniciar el STM32.

En **Prueba autónoma 1 m**, los requisitos aparecen visibles por separado:
IMU calibrada, IMU reciente, posición fusionada, carrito quieto y supervisión
Xbox. Calibrar con el conjunto inmóvil y horizontal; esperar a que la posición
sea válida y usar Cero de navegación antes de medir. Para iniciar, mantener RB,
dejar la palanca centrada y A/B sueltos, y pulsar Recorrer 1 m. No se habilita
el manejo manual con A para esta prueba.

El recorrido solicita 1 m a 0.10 m/s, con control y límites provisionales.
Requiere conservar RB y la pestaña visible; Detener cancela la prueba y nunca
se reanuda automáticamente. Los datos retenidos cinco segundos solo sirven
para visualizar: no autorizan iniciar ni renovar la supervisión. La precisión
real debe comprobarse con una regla sobre el piso.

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
La adquisición habitual no envía órdenes al receptor ni al vehículo.
La vista LiDAR de banco añade únicamente `LIDAR LIVE`/`LIDAR STOP` sobre
USB directo, con identidad reciente del diagnóstico de motores bloqueados;
no habilita motores ni cambia ganancias.

La estimación de antigüedad de transporte del receptor se suma a la de cada dato.
No mide esperas adicionales dentro del USB o del navegador. Las
ruedas y el estado manual vencen a un segundo. IMU y posición conservan sus
500 ms internos; la presentación retiene posición, giro IMU y velocidad
del vehículo hasta cinco segundos, con edad visible. Las secuencias
repetidas o atrasadas no renuevan lecturas.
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
lecturas. Cada flujo conserva su propio plazo de validez y presentación;
una secuencia repetida no renueva su edad. Reiniciar el ESP32 o el STM32
limpia el historial anterior.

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
actuales como cero de **esta sesión del navegador**. Requiere referencias
válidas que todavía se muestran, con edad menor de cinco segundos: cuatro
ruedas/control coherentes, posición compatible e IMU calibrada. No recalibra el
sensor, cambia las ganancias, borra diagnósticos ni envía órdenes al vehículo.
El botón «Reset» aplica el cero a X/Y, a la vista local del mapa y al
ángulo IMU mostrado en Odometría y Navegación. Las RPM continúan
siendo medidas reales. Al cambiar el origen o el arranque
de la fuente se descarta este cero local.

La posición P1 y el giro IMU de Odometría conservan su última lectura
aceptada hasta cinco segundos, con edad visible. El giro mostrado en ambos
apartados es el mismo ángulo IMU, positivo hacia la derecha; el rumbo P1
del mapa conserva su convención positiva antihoraria. La velocidad
longitudinal se estima con las cuatro RPM válidas y recientes, deshaciendo
el signo de visualización y aplicando los signos físicos de avance de la
odometría STM32. Usa la geometría P1 vigente (actualmente ruedas de 68 mm)
o 68 mm cuando solo hay ruedas válidas. No mide velocidad sobre el piso ni
compensa deslizamiento. Datos ausentes o vencidos muestran un guion; una
IMU inválida no proporciona orientación al dibujo de Odometría. `#navigation` abre
Navegación; `#sensors` conserva compatibilidad con el enlace anterior.

El mapa aplica una traslación y rotación de vista. Los waypoints conservan
sus coordenadas originales del STM32 al guardar, exportar o capturar con X;
las ediciones en el nuevo sistema de vista se convierten a esas coordenadas.
El cero pausa «Grabar X»; vuelve a habilitarlo para continuar la captura.

Como perfil alternativo histórico de banco, `drv8871-rear-pair` informa
tres lazos: LF, RF y Traseros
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

Con el firmware de navegación en ambas placas, conecta la GUI mediante el
receptor ESP-NOW por USB y activa **Grabar X**. También se conservan las
alternativas USB ST-LINK y Wi-Fi con sus perfiles compatibles.
Cada pulsación de X añade la posición
estimada del carrito en ese instante; mantener X no repite puntos. A, B, RB
y Y conservan sus funciones de manejo. La grabación comienza desactivada y
se pausa si cambian la conexión o el origen, faltan datos válidos durante
cinco segundos, se pierden
eventos o se edita la ruta. Los eventos retenidos ya observados no se
incorporan al activar la grabación.

Al activar Grabar X se toma la última pose como referencia: espera una
muestra posterior antes de pulsar X. Los eventos cuya pose sea igual o
anterior a esa referencia se descartan. Es una barrera de muestras; no una
sincronización absoluta entre los relojes de navegador, ESP32 y STM32.
La posición instantánea conserva su vencimiento de 500 ms. «Grabando X»
permanece activo entre publicaciones normales y admite hasta cinco segundos
de antigüedad de entrega; esto solo afecta a la edición de rutas. Cada W1
aceptado debe conservar su lectura original de hasta 150 ms, CRC válido,
sesión, origen y orden correctos. Las órdenes de configuración e inicio
desde la GUI mantienen su requisito de telemetría de menos de 600 ms y
la supervisión del movimiento conserva sus propios plazos. Desconectar la fuente sí pausa la
captura y reconectar no vuelve a activarla automáticamente.

El panel confirma el número del último punto añadido. Una pulsación
rechazada no crea un waypoint: muestra la causa y pide repetir X antes de
mover el carrito. Los puntos aceptados conservan el borrador del navegador;
al terminar, usa **Guardar** para la biblioteca o **Exportar** para obtener
un archivo JSON.

La lectura USB admite LF y CRLF, incluso divididos entre paquetes. Las
actualizaciones de posición modifican solo la flecha; el mapa y los puntos
se reconstruyen al editar o cambiar la vista.

La estimación usa cuatro encoders, llantas de 68 mm y separación de 200 mm,
medidas por el equipo; conserva provisionalmente 1132.1 cuentas/vuelta.
X inicial apunta al frente, Y a la izquierda y el giro positivo es antihorario.
El perfil `autonomous-imu` publica la posición fusionada de encoders e IMU;
los perfiles de odometría anteriores publican solo la estimación de ruedas.
Ambos requieren verificar distancias y giros en el piso, calibrar cada
encoder y considerar deslizamiento.
La flecha del mapa aparece con una posición aceptada de menos de cinco
segundos y origen compatible; ese plazo de presentación no concede permiso
de movimiento.

Un borrador vacío puede vincularse al origen actual. Para añadir capturas
a una ruta ya dibujada o cargada, **Alinear origen** exige confirmar que
ambos sistemas de coordenadas coinciden; no transforma ni corrige los puntos.
El JSON conserva `frame.pose_origin` cuando existe. La biblioteca y el
borrador se guardan por navegador y origen web; exporta JSON para moverlos
entre localhost, hub.kimi3d.com y la página directa del ESP32.

### Recorrido de ida y vuelta con Pure Pursuit

La sección **LiDAR → Waypoints** conserva el editor y añade
**Preparar ruta**, **Seguir ruta** y **Detener**. El recorrido usa la posición
fusionada de encoders e IMU del STM32. El LiDAR no dirige esta prueba.

1. Con una referencia de navegación válida, activa **Grabar X** y conduce
   manualmente. El primer X guarda la posición y la orientación exacta de ese
   checkpoint; los demás X guardan puntos de paso. Guarda o exporta la ruta.
2. Regresa manualmente al primer punto y pulsa **B** para desarmar la marcha manual. Preparar
   requiere estar a menos de 0.15 m del inicio y orientado hacia el primer tramo,
   con diferencia máxima de 60°. No se pone el origen en cero automáticamente.
3. Para rutas dibujadas o antiguas sin orientación inicial, sitúa el carro en
   el primer punto y pulsa **Fijar orientación inicial**. Una ruta de otro
   arranque u origen requiere la confirmación explícita **Alinear origen**;
   esa confirmación no transforma sus coordenadas.
4. Pulsa **Preparar ruta**. La GUI envía los puntos, velocidad, anticipación
   y orientación inicial, espera cada confirmación y compara el checksum que
   devuelve el STM32. La carga no mueve los motores.
5. Mantén **RB** con la palanca centrada y A/B/X sueltos. Pulsa **Seguir ruta**
   en la GUI o **LB** en el Xbox. El carro sigue los puntos de ida, gira,
   recorre la ruta en sentido inverso y recupera la orientación del primer X.
   Si la ruta ya termina a menos de 3 cm del inicio, completa esa vuelta y
   alinea el ángulo inicial, sin repetir el recorrido en sentido inverso.
   Soltar RB, pulsar B o **Detener** interrumpe la marcha.

Los inicios desde la GUI requieren mantenerla visible y envían heartbeat
cada 100 ms. Los inicios con LB dependen del mando y pueden continuar con
la GUI oculta; abrir la GUI no adopta una marcha ajena. Ambos modos conservan
las paradas del firmware por pérdida de supervisión o sensores no válidos.
No hay reinicio automático. Cada inicio exige telemetría coincidente N1/Q1
de menos de 600 ms; mostrar una última lectura durante cinco segundos no
otorga permiso de movimiento.

Se admiten 2–32 puntos dentro de ±3 m por eje, segmentos de al menos 1 mm y
longitud de ida de 0.06–5 m. Los valores iniciales son 0.08 m/s y anticipación
de 0.20 m; los rangos son 0.02–0.12 m/s y 0.10–0.50 m. El tiempo estimado
de ida y vuelta más 20 s debe caber en el límite de 180 s. La GUI bloquea
la edición y la captura con X durante la carga y el recorrido. Editar una
ruta preparada la invalida localmente y solicita retirarla del carrito,
mostrando si falta confirmar esa operación. Armar o mover manualmente también
invalida la ruta cargada en el STM32: prepara de nuevo después de volver al inicio.

Guardar, cargar, editar y conectar la GUI no arman motores. La precisión
física del recorrido y del regreso debe comprobarse en el piso; los ensayos
automatizados verifican el protocolo y las condiciones de ejecución.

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
`npm run dev` y los comandos siguientes pertenecen a la alternativa de
desarrollo/publicación Cloudflare; el panel offline descrito arriba no los requiere.
Para desarrollo, usar `npm run dev`. Para publicar, ejecutar
`npx wrangler login` y `npm run deploy`.

El Worker y el dominio están definidos en `wrangler.jsonc`.
El manejo manual corresponde al Xbox. La GUI conserva la prueba de un metro
y añade el recorrido de ida y vuelta con supervisión y configuración explícitas.
