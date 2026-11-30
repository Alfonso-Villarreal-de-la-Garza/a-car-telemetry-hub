# A-CAR telemetry hub

**Candidato actual cargado:** ESP32 34 y STM32 compatible solicitan hasta
264 revoluciones por minuto en rectas largas, equivalentes al 80 % de 330
y aproximadamente 0.94 m/s con llantas nominales de 68 mm. Frenan antes de
cada checkpoint y conservan aproximación lenta, giro detenido, tolerancias
y protecciones. La carga y el arranque desarmado están verificados, pero
los primeros intentos LB se detuvieron durante la alineación por un conflicto
`DIAGNOSTIC_LIMIT` en el despacho STM32. La corrección r3 distingue el propietario
autónomo Xbox del diagnóstico USB y aplica el límite real de giro. Ya pasó
62 suites portables y 325 pruebas GUI, fue cargada y verificada en reposo.
El 29 de noviembre el equipo confirmó que una figura nueva corta de cuatro
puntos terminó, con aproximadamente 1–2 pulgadas (2.54–5.08 cm) de desfase
físico final; no especificó el ángulo físico. Las ventanas pasivas `RUNNING`
y `COMPLETE` son parciales, con intervalos sin datos, y solo un checkpoint
tiene testigo telemétrico. No demuestran todos los puntos ni velocidad
física al 80 % o precisión de ruta larga. La captura continua fiable en la
GUI sigue pendiente: el primer intento del día, cancelado con B ante un
obstáculo, no se capturó porque el panel estaba desconectado. Ese intento
se mantiene separado de la figura nueva completada.

El circuito anterior de 0.25 m/s sí completó físicamente la figura de cinco
puntos y recuperó el ángulo inicial; el equipo informó aproximadamente una
pulgada de desplazamiento final. Ese respaldo aceptado se conserva aparte.
Ambos perfiles parten del último checkpoint, llegan al primero, recorren
todos en orden y terminan en el inicio con su ángulo guardado.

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
al inicio o a Reset X/Y. El visor de Waypoints continúa en su propia pestaña.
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

La GUI inicia una captura automáticamente al conectar USB. Para descargarla,
abre **Más opciones → Guardar captura de prueba**. Conserva las líneas reales
recibidas del receptor, normalizadas a LF; no es una captura byte por byte
del puerto. El límite es 32 MiB o 250 000 líneas; al alcanzarlo se detiene
el registro y continúa la visualización. Descargar o desconectar conserva
la captura de esa sesión. Una conexión USB nueva reemplaza la anterior:
guarda antes de recargar o reconectar. Cerrar o recargar la página pierde
el registro que todavía no se haya descargado. La incorporación del
registrador pasó las 325 pruebas Node completas y la revisión de sintaxis.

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
una secuencia repetida no renueva su edad. Los historiales de telemetría se
separan por arranque. La ruta RAM del STM32 sobrevive a la reconexión del
ESP32 y de la GUI; se explica más abajo.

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
ruedas/control coherentes, posición compatible e IMU calibrada. El carrito
debe estar desarmado y sin un recorrido autónomo activo. No recalibra el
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

El mapa aplica una traslación y rotación de vista. Los puntos del recorrido
conservan sus coordenadas originales en el STM32. Este Reset visual no borra
la ruta ni cambia su orientación de regreso. **Menu** en el Xbox es la
operación independiente que calibra y fija una nueva referencia de navegación;
requiere una ruta vacía y el carrito quieto.

Mientras el visor conserva una ruta del Xbox con puntos, Reset queda
bloqueado, incluso si el cierre todavía está pendiente o se interrumpen los
datos. Primero vacía la ruta con **View + X** y calibra con **Menu**. Una
instantánea válida que confirme la ruta vacía habilita de nuevo el Reset
visual, sujeto a sus requisitos de lecturas y carrito desarmado.

Como perfil alternativo histórico de banco, `drv8871-rear-pair` informa
tres lazos: LF, RF y Traseros
(LB+RB). El PID trasero usa el promedio explícito de las dos velocidades;
Navegación conserva las cuatro ruedas por separado. La ganancia y la
salida traseras corresponden a un solo driver compartido. Puede revisarse
la vista con datos simulados abriendo `/?demo=rear-pair#pid` y pulsando
Demostración. Este modo no envía comandos a la tarjeta.

## Recorrido con Xbox y visor de Waypoints

La operación actual se realiza desde el Xbox. **LiDAR → Waypoints** muestra
la ruta que guarda el STM32, la posición estimada del carrito y su orientación.
La GUI no tiene controles para añadir, modificar, arrastrar o borrar puntos,
importar o exportar rutas, grabar X, preparar una ruta ni iniciar su ejecución.
Los únicos botones del visor ajustan la cámara: **Ajustar vista**, **+** y **−**.
La rueda acerca o aleja y arrastrar desplaza la vista; ninguna de esas acciones
cambia los puntos. El panel conserva el fondo blanco y la disposición sin scroll.

### Rutas largas y avisos de solo lectura

La ampliación para el STM32 y ESP32 revisión 31 admite **32 puntos**, coordenadas
de **±100 m por eje**, hasta **200 m de polilínea enseñada** y un **cierre directo
de hasta 100 m**. Estos son límites del perfil, no precisión acreditada ni una
prueba física de recorridos largos. Requiere cargar ambos firmwares compatibles;
el receptor USB revisión 4 conserva el mismo protocolo.

El visor muestra **N/32 puntos confirmados** únicamente cuando llega una
instantánea autoritativa completa y válida. Una respuesta X aceptada no suma
puntos por su cuenta. Un rechazo se presenta como **X rechazado**, con el
motivo y la cantidad realmente confirmada. Los motivos nuevos distinguen
**fuera del área de ±100 m** y **longitud enseñada superior a 200 m**. El aviso
permanece durante las pausas de telemetría hasta otro evento, un borrado
confirmado o un cambio de referencia; repetir el mismo W1 no revive un aviso
retirado ni añade puntos.

El consejo de LB es solo una observación: puede mostrar que falta un segundo
punto, que el cierre excede 100 m, que el carrito está a más de 15 cm del último
punto, que la palanca/botones no están listos o que faltan sensores/mando
vigentes. Los códigos de diagnóstico del último LB distinguen estos casos y
separan una solicitud enviada de un inicio confirmado por el carrito. El
vencimiento de permiso puede admitir una nueva solicitud LB explícita; otros
fallos de navegación permanecen bloqueados. No se añade ningún botón de inicio
ni se envían órdenes desde estos avisos.

Las observaciones se conservan **cinco segundos** para evitar alternar textos
con la cadencia de ESP-NOW. Siempre dicen «última observación»; cuando vencen
se indica que se están confirmando condiciones. Ni los datos retenidos ni el
mapa autorizan movimiento: se conservan las guardas estrictas del STM32/ESP32
y los 600 ms para los comandos ya existentes de la GUI.

**Ajustar vista** incluye la ruta y el robot si su pose es reciente y pertenece
al mismo marco. Waypoints permite radio de cámara hasta 200 m y centro hasta
±250 m, con cuadrícula de densidad acotada. El zoom y los límites propios del
LiDAR continúan en 25 m; ampliar la cámara no cambia datos ni límites de control.

`snapshot.boot.esp_version` identifica la revisión del ESP32. Si falta o es
menor que 31, aparece **Firmware pendiente de actualizar** y no se anuncia el
límite ampliado de 200 m como activo. Recibir versión 31 tampoco sustituye
cargar el STM32 compatible ni una comprobación física. La ruta antigua sigue
visible como respaldo aunque su firmware esté pendiente.

### Controles y secuencia de uso

| Control | Acción actual |
| --- | --- |
| RB mantenido + pulsar A | Habilitar manejo manual; RB es su interruptor de presencia. |
| Palanca izquierda | Avance, reversa y giro durante el manejo manual. |
| X, soltándolo entre pulsaciones | Guardar un punto directamente en el STM32. El primero guarda también la orientación inicial. |
| LB, con palanca centrada, desde el último punto | Detener manual, trasladarse al primer punto y recorrer el circuito completo. Requiere ESP32 33 y STM32 compatible; no exige RB ni una acción de la GUI. |
| B o una segunda pulsación de LB | Detener el recorrido automático. No se reanuda por sí solo. |
| Menu mantenido 2 s | Solicitar calibración de la IMU y un nuevo cero de navegación, con el carrito quieto y la ruta vacía. |
| View + X mantenidos aproximadamente 1 s | Vaciar la ruta con el carrito detenido y la palanca centrada; conserva la pose. |

1. Deja la IMU fija al chasis, el carrito horizontal e inmóvil y el mando
   conectado. Con la ruta vacía, mantén **Menu** dos segundos y espera la
   calibración y la referencia de navegación válidas. Para repetir este
   comienzo con una ruta existente, vacíala antes con **View + X**.
2. Conduce con **RB + A**. Pulsa **X** en el inicio y en cada posición que
   quieras guardar. La respuesta indica si el punto se aceptó o por qué se
   rechazó; si falla, repite la pulsación antes de mover el carrito. Registra
   al menos dos puntos para una prueba; una figura requiere al menos tres
   puntos no colineales, sin que se imponga ese mínimo a las pruebas de banco.
3. Termina en el **último punto guardado**, suelta la palanca al centro y
   pulsa **LB**. El programa revoca la marcha manual y espera la quietud
   antes de iniciar el traslado. No vuelvas manualmente al primer punto.
4. El carro se orienta hacia el inicio, recorre el **tramo directo del último
   punto al primero**. Después recorre **P1 → P2 → … → Pn → P1** y solo al
   terminar recupera la orientación guardada con el primer X. La GUI distingue
   el traslado inicial y el circuito; el índice de tramo incluye el cierre.
   Todos los tramos deben estar libres de obstáculos: el LiDAR todavía no
   interviene en esta navegación.
5. **B**, otra pulsación de **LB**, mover la palanca o perder la supervisión del mando
   interrumpen el movimiento. El circuito no depende de mantener RB ni de
   conservar visible o conectada la GUI.

Antes de capturar puntos, confirma una IMU calibrada y una pose fusionada
válida. Pulsar Menu o recibir su confirmación no demuestra que la calibración
haya terminado: comprueba la telemetría resultante (`I1`: flags 31,
calibración 2 y fallo 0; `P1`: válido). Si todavía aparece «IMU sin calibrar»,
espera la calibración válida antes de enseñar la ruta.

La edad del último evento HID indica cuándo la aplicación recibió un nuevo
evento del mando; no mide por sí sola la vigencia del enlace Bluetooth.
Un botón mantenido puede seguir pulsado mientras esa edad aumenta. La
revisión 30 candidata separa ambos criterios para gestos y supervisión
autónoma, y todavía requiere comprobarlos físicamente.

El candidato recorre todos los puntos en orden de captura, sin invertir la
polilínea ni saltar a otro tramo en un cruce. El mapa representa esa secuencia
en **verde**, con flechas; la **línea punteada** N→1 se utiliza en el traslado
inicial y en el cierre final. Identifica inicio, último punto y orientación
inicial. El conector es virtual: no añade un punto 33 a la lista.

La pose fusionada usa los cuatro encoders y el giroscopio Bosch BMI088.
Se conservan las medidas del equipo: llantas de 68 mm, separación de 200 mm
y conversión provisional de 1132.1 cuentas por vuelta. Las coordenadas están
en metros respecto al origen de navegación: X hacia el frente inicial,
Y a su izquierda y giro positivo antihorario. La vista representa el frente
hacia arriba. La precisión física debe comprobarse sobre el piso; la pose
estimada no compensa por sí sola el deslizamiento ni la deriva del giroscopio.

### Ruta autoritativa y reconexión

El perfil ampliado conserva hasta **32 puntos en RAM**, con coordenadas limitadas
a ±100 metros por eje y 200 m enseñados; el conector último→primero conserva
su límite de 100 m. La distancia ejecutada es `L_enseñada + 2*L_conector`,
hasta 400 m; este es un techo de telemetría, no un aumento de coordenadas,
cantidad de puntos o permisos. El presupuesto usa la distancia completa y
conserva el máximo de 1800 s. El seguidor y la supervisión deciden la admisión.
El conjunto anterior seguía limitado a ±3 m y 5 m enseñados y necesita una
actualización para usar el nuevo alcance. La ruta no pertenece a una
pestaña ni al ESP32: conducir, detenerse o reconectar el ESP32 o la GUI no la
borra. Reiniciar o quitar alimentación al STM32 pierde esa RAM. La GUI no
importa automáticamente ningún borrador anterior.

El ESP32 publica una **instantánea completa y atómica** en `snapshot.route`,
con los puntos, cantidad, orientación inicial, revisión, secuencia, tiempo,
identidad de arranque/origen/sesión y antigüedad. R1/V1 transportan la ruta
entre STM32 y ESP32. El receptor y el visor verifican su integridad; el visor
comprueba FNV-1a de 32 bits antes de reemplazar el mapa. El checksum usa
palabras de 32 bits en orden little-endian:
`boot_id, frame_seq, car_session, revision, count, home_heading_mdeg, flags`
y después cada par X/Y en milímetros; los valores negativos usan complemento
a dos. `seq`, `time_ms` y `age_ms` son observaciones de frescura y no forman
parte del checksum.

Así, conectar la GUI después de enseñar los puntos recupera la lista completa,
sin reproducir pulsaciones X ni activar un conmutador de grabación. W1 informa
solo la última respuesta autoritativa a X: no reconstruye la ruta. Sus
identificadores de orden no tienen que ser consecutivos.

Si se interrumpen los datos o falta una instantánea completa, el visor
conserva la **última ruta recibida**, marcada como antigua, y la última
posición conocida. No representa ese respaldo visual como datos actuales.
Una instantánea nueva válida con cantidad cero sí muestra la ruta vacía,
porque confirma el borrado en el carrito. Los datos corruptos, atrasados o
de referencias retiradas no sustituyen la ruta válida.

Cerrar la GUI, cambiar de pestaña o desconectar el receptor no envía STOP ni
heartbeat a una misión del Xbox. La prueba de un metro iniciada por esta GUI
conserva su supervisión propia y su parada al perderla. Los límites de
configuración y movimiento siguen en el STM32; conservar datos visibles no
autoriza una orden de movimiento.

### Respaldo del editor anterior

El editor anterior y sus pruebas permanecen en el repositorio, pero ya no
se montan en la interfaz. La biblioteca y el borrador locales, incluido el
respaldo recuperado de seis puntos, permanecen intactos: el visor actual
no los lee, modifica ni carga en el STM32. Las instrucciones antiguas de
**Grabar X**, **Guardar/Exportar**, **Preparar ruta** y **Seguir ruta**
corresponden a esa etapa y ya no son el procedimiento operativo.

## Firmware

El firmware está en
https://github.com/Alfonso-Villarreal-de-la-Garza/a-car-firmware.
La etiqueta `before-kimi3d-hub` conserva el estado anterior a la separación.
El conjunto de firmware del flujo actual es:

| Equipo | Perfil o revisión |
| --- | --- |
| STM32 | `autonomous-imu`, circuito completo cargado y arranque detenido verificado; figura física pendiente. |
| ESP32 del carrito | Revisión 33 cargada y arranque verificado; transporte ESP-NOW, traslado inicial y vuelta completa. |
| ESP32 receptor USB | Revisión 4, puente ESP-NOW hacia la GUI local. |

La GUI no necesita guardar o cargar una ruta para iniciar desde el Xbox.
La vista PID conserva su línea `pid`, sus ganancias ajustables y la prueba
de un metro por separado. Con firmware anterior, la telemetría compatible
puede seguir apareciendo; eso no demuestra que incluya el flujo Xbox actual.

## Desarrollo y publicación

Instalar dependencias con `npm ci` y ejecutar `npm run check`.
Las pruebas de conversión, diagnóstico, rutas y transporte inalámbrico se
ejecutan con `npm test`.
`npm run dev` y los comandos siguientes pertenecen a la alternativa de
desarrollo/publicación Cloudflare; el panel offline descrito arriba no los requiere.
Para desarrollo, usar `npm run dev`. Para publicar, ejecutar
`npx wrangler login` y `npm run deploy`.

El Worker y el dominio están definidos en `wrangler.jsonc`.
El manejo manual y el cierre autónomo del recorrido corresponden al Xbox.
Waypoints es un visor; el panel PID conserva la configuración de ganancias
y su prueba independiente de un metro.
