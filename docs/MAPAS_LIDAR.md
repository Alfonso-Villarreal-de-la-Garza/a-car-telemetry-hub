# Mapas LiDAR y posición relativa en la GUI

La pestaña principal **LiDAR → Mapa LiDAR** permite crear una referencia, congelarla,
guardarla como archivo JSON, cargarla y compararla con escaneos nuevos. La pestaña
contigua **Waypoints** conserva el editor de rutas. La lectura polar del LiDAR
sigue en el panel inferior. La distribución principal es blanca y conserva el
espacio de los encoders y la IMU en Navegación. El mapa ocupa la mayor parte del
apartado LiDAR; la lectura en vivo queda en una columna lateral.

## Zoom y desplazamiento del mapa

- La rueda del mouse acerca o aleja manteniendo fijo el punto bajo el cursor.
- **+ / −** cambia la escala desde el centro de la vista.
- Arrastrar el mapa desplaza la vista; en pantalla táctil se puede arrastrar con
  un dedo y utilizar los botones de zoom.
- **Ajustar** encuadra todas las celdas observadas y el origen. También se aplica
  al cargar un mapa, para mostrarlo completo.
- **Origen** centra la vista en X/Y cero sin cambiar la escala ni la posición
  estimada del carrito.
- Con el mapa enfocado, **+ / −**, las flechas y **Home** permiten acercar,
  desplazar y ajustar la vista desde el teclado.

El radio visible se limita entre 0.25 y 25 m. El selector Radio conserva sus
valores rápidos y muestra la escala libre al usar la rueda. El zoom no modifica
la cuadrícula, el archivo JSON, X/Y, la comparación ni las referencias de las
rutas. Acercar una celda de 10 cm no aumenta su resolución física.

## Prueba que puede repetir el equipo

1. Fijar el LiDAR con el rotor libre. Dejar el carrito quieto en una posición y
   orientación marcadas en el piso. Usar objetos que crucen el plano del láser.
2. Abrir `http://127.0.0.1:8766/#lidar` en Chrome o Edge y conectar el
   **ST-LINK de la NUCLEO**, a 230400 baudios. El flujo actual de nubes LiDAR
   requiere USB directo; el receptor ESP-NOW aún no transporta esas nubes.
3. Pulsar **Escanear 60 s** y esperar puntos recientes y posición P1 válida.
   **Crear mapa** abre los datos del montaje: nombre, desplazamiento X/Y del
   sensor y orientación de su cero angular respecto al frente del carrito.
   Confirmar esos valores para empezar a acumular los siguientes escaneos.
   Un cero escrito como aproximación no demuestra una calibración física.
4. Mantener el entorno fijo y capturar aproximadamente 20 segundos. Pulsar
   **Finalizar** para congelar la referencia. **Guardar mapa** descarga el JSON
   y, cuando está disponible, conserva una copia local del navegador.
5. Pulsar **Comparar** mientras siguen llegando escaneos nuevos. Si terminó el
   plazo del LiDAR, volver a pulsar **Escanear 60 s**. La comparación no actualiza
   los obstáculos guardados. Añadir una caja, comprobar el cambio y retirarla.
6. Para repetir otro día, usar **Cargar mapa**. Si cambió el arranque o la
   referencia de odometría, colocar el carrito exactamente en la posición y
   orientación originales y pulsar **Ubicar inicio**. Confirmar esto registra
   el mapa contra la pose actual; no estima automáticamente dónde está el carro.

Los botones de mapas trabajan dentro del navegador. Las únicas órdenes serie
siguen siendo `LIDAR LIVE` y `LIDAR STOP`, desde los botones de escaneo existentes
y con su comprobación de perfil diagnóstico. No se envían órdenes de movimiento.
El perfil actual bloquea las cuatro salidas de motores. Esta integración no carga
firmware ni cambia la alimentación o el cableado del carrito.

## Qué representan X e Y y qué hace Reset

Las cifras de posición se obtienen de **P1, la odometría de los encoders**. Son
relativas a la primera pose válida de la conexión o a la pose retenida al pulsar
**Reset X/Y**. El eje X sigue el avance en ese origen y el eje Y apunta a su
izquierda; la gráfica usa X hacia la derecha e Y hacia arriba. El marcador del
mapa utiliza el giro de esa misma odometría, positivo antihorario.

Reset X/Y cambia únicamente la referencia de visualización del panel de mapa.
La cuadrícula, sus puntos superpuestos y el marcador se transforman juntos; el
JSON del mapa y las rutas mantienen sus coordenadas originales. Funciona sin
necesitar que la IMU esté calibrada. El **Reset general** conserva sus requisitos
previos de ruedas, pose e IMU compatibles y también actualiza el cero de este
panel cuando puede aplicarse.

La pose mostrada se retiene como máximo cinco segundos, indicando su edad. Un
reset sobre una lectura retenida no la convierte en nueva. Integrar o comparar
requiere pose y escaneo de menos de 500 ms, mismo arranque/fuente y tiempos STM32
separados como máximo 250 ms. Una secuencia repetida no renueva la vigencia.

Si las ruedas giran con el carrito levantado, la odometría puede cambiar aunque
el cuerpo no se desplace. No hay medida absoluta de posición ni corrección del
deslizamiento; el giro IMU que aparece en los otros paneles sigue separado.

## Referencia guardada y comparación

- Cuadrícula acotada de 25 × 25 m, celdas de 0.10 m, centrada en el origen del
  mapa. Estados: libre, ocupado o desconocido/incierto.
- Fuente L1: 180 sectores de 2°, retorno más cercano por sector. El cero de un
  sector sin retorno no despeja espacio. El montaje confirmado transforma los
  rayos al carrito y la pose P1 los sitúa en el mapa.
- Cada escaneo aporta evidencia por celda, con prioridad a impactos sobre rayos
  libres del mismo escaneo y acumulación limitada. Se necesitan al menos tres
  escaneos y celdas ocupadas para guardar una referencia útil.
- El formato `acar.lidar-map/v1` conserva origen P1, geometría, montaje, ejes,
  identificadores de primer/último escaneo y parámetros. El archivo admite como
  máximo 1 MB. Cargar un archivo inválido deja intacto el mapa abierto.
- Los puntos nuevos se clasifican como coincidentes, distintos o sin referencia.
  Se muestran cobertura conocida, coincidencias respecto a todos los puntos y
  distancia mediana a centros de celdas ocupadas. La tolerancia inicial de 20 cm
  y el mínimo de cobertura del 50% son provisionales.
- La última nube o comparación se conserva cinco segundos con edad indicada;
  después desaparece. El mapa guardado permanece. Desconectar detiene la
  creación/comparación y exige revisar la ubicación inicial al reconectar.

Este es un mapa por acumulación usando odometría. No implementa SLAM,
relocalización automática ni fusión IMU. Primero se valida quieto y con
movimientos cortos medidos. La precisión dependerá del montaje, la escala y la
deriva de odometría; una cuadrícula de 10 cm no garantiza esa precisión física.

El ejemplo anterior `Reports/LidarMapTest/map_test.json` usa el esquema de ensayo
grabado y un marco exclusivo del sensor. No se acepta como referencia de vehículo
sin conversión/alineación; para estas pruebas crear y guardar un mapa nuevo
desde la GUI. La etiqueta del respaldo funcional anterior permanece intacta.

## Verificación de software

### Desplazamiento calculado por LiDAR

El mapa muestra dos fuentes distintas: **Ruedas X/Y** viene de la pose P1
del STM32; **LiDAR ΔX/ΔY** se obtiene registrando escaneos crudos contra un
primer escaneo fijo. El segundo cálculo no usa encoders ni IMU. Su origen es
el sensor en esa referencia: X positivo hacia delante y Y positivo hacia la
izquierda. En pantalla, 0° apunta arriba; 90° a la derecha.

El primer escaneo adecuado establece la referencia inicial. **Nueva referencia**
fija de nuevo el cero con un escaneo reciente y geometría suficiente. La
estimación separa traslación y giro; rechaza poca coincidencia, paredes o
pasillos no observables, pasos excesivos y datos vencidos. Tras perder el
seguimiento o cambiar de fuente/arranque se necesita una referencia nueva.
La última estimación se conserva hasta cinco segundos, marcada como antigua;
después muestra guiones. El residuo y el porcentaje de coincidencia describen
el ajuste, no la precisión absoluta del sensor.

La referencia cruda vive en la sesión del navegador y es distinta del JSON
del mapa de ocupación. La cruz morada se dibuja en el mapa solo si, al fijar
esa referencia, existían una alineación confirmada y una pose P1 reciente.
La pose P1 sirve una sola vez para registrar ese origen; las actualizaciones
posteriores de ruedas no alimentan el cálculo LiDAR. Sin ese registro solo
se muestran los desplazamientos relativos del sensor.

Para crear un mapa, el botón superior siempre permite abrir la configuración.
El botón final explica y mantiene los requisitos: nombre, montaje confirmado,
posición válida y nube recientes. Fijar una referencia LiDAR no sustituye esos
requisitos del mapa de ocupación.

La validación automática incluye 12 pruebas del estimador, cinco de su
integración en la vista, 199 pruebas Node en total y 30 comprobaciones de
navegador. La repetición de 250 nubes reales tomadas en reposo produjo 247
estimaciones aceptadas y dos rechazadas, además de la referencia inicial;
la desviación máxima respecto al cero inicial fue de aproximadamente 11 mm
en X y 9 mm en Y.
Esto comprueba repetibilidad de ese registro, no precisión de movimiento.
El equipo confirmó una prueba manual medida de 20 cm con indicación LiDAR de
20 cm. Solo se considera el ensayo con distancia externa medida. Faltan
repeticiones y validación de Y.

Objetos que viajen con el sensor, poca superficie fija visible y la reducción
del flujo a sectores de 2° pueden sesgar el registro. Es estimación local
provisional: no SLAM, localización global ni entrada del controlador del STM32.

### Comprobaciones del panel

`npm test` y `npm run check` se ejecutan desde `telemetry_hub`. El ensayo del
navegador `node tools/check_lidar_mapping_headless.cjs`, desde la raíz, usa un
puerto simulado en una instancia aislada de Chrome, sin conexión física al
carrito. El resultado y las capturas quedan en
`build/lidar-mapping-qa/`.

La revisión actual pasó 199 pruebas Node (incluidas 17 del motor de mapas,
9 de la cámara y 12 del desplazamiento LiDAR), 30 comprobaciones del flujo
en navegador; las 33 regresiones del editor de rutas pertenecen a la revisión anterior.
Se comprobó ausencia de scroll y controles recortados a 1280 × 720 y
1440 × 900. El lienzo del mapa mide aproximadamente 943 × 401 y 1070 × 581
píxeles, respectivamente. La evidencia automática usa datos simulados; el primer
mapa físico provisional se guarda por separado en el equipo del usuario.
La versión está disponible en localhost;
el dominio y la GUI embebida del ESP32 conservan sus versiones previamente cargadas.
