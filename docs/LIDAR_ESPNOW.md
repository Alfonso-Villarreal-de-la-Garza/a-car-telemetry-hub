# LiDAR inalámbrico y creación de mapas

La GUI incorpora un transporte LiDAR independiente del canal de ruedas, PID y
supervisión del mando. El recorrido es C1 → STM32 → ESP32 del carrito → ESP-NOW
→ ESP32 receptor → USB de la computadora → GUI local. No requiere internet ni
USB conectado al carrito. El código conserva la conexión ST-LINK directa como
alternativa de banco.

Esta página describe el contrato implementado y las pruebas de software. La
carga de los tres firmwares, la convivencia física con el Xbox y la calidad del
mapa móvil necesitan sus capturas de aceptación; compilar o pasar los tests no
demuestra que esas pruebas físicas se hayan realizado.

## Operación

1. Con el carrito quieto y la IMU fija, calibrar antes de crear el mapa y comprobar
   que la orientación y P1 son válidas. Un fallo de comunicación de la IMU no se
   resuelve forzando un cero ni aceptando datos retenidos.
2. Dejar el receptor ESP32 conectado únicamente por USB, con sus pines libres,
   y seleccionar ese puerto en la GUI de localhost. El número COM puede cambiar;
   el ST-LINK de la NUCLEO es otro dispositivo.
3. En **LiDAR**, esperar capacidad y estado recientes del carrito y pulsar
   **Escanear inalámbrico** con los motores desarmados y las ruedas quietas.
   La orden no habilita motores.
4. Pulsar **Crear mapa**, indicar nombre y montaje medido del LiDAR y confirmar.
   Un montaje de cero sin medir sigue siendo una referencia provisional del
   sensor, no una calibración del centro del chasis. Crear prepara una grabación
   vacía; no exige que una nube coincida con el clic. Las nubes posteriores
   deben superar las validaciones antes de incorporarse.
5. Conducir manualmente con RB y A. Avanzar despacio y hacer pausas en los giros.
   La nube en vivo puede seguir visible aunque una vuelta sea demasiado rápida
   para incorporarla al mapa; el contador y el mensaje indican la diferencia.
6. Pulsar **Finalizar** después de al menos tres nubes útiles con celdas ocupadas,
   y **Guardar mapa** para descargar el archivo JSON. **Detener LiDAR** detiene
   solamente el escaneo; B conserva su función de detener el vehículo.

Mantener la GUI visible durante la adquisición. Su sesión renueva exclusivamente
el permiso del sensor cada segundo. Al ocultar/cerrar la página, desconectar o
perder datos frescos, deja de renovarlo: el STM32 detiene el escaneo en un máximo
de tres segundos sin una renovación válida. Al recuperar la conexión no vuelve
a iniciarse solo. El permiso y la supervisión de los motores son independientes.

Si la última lectura acaba de vencer al pulsar START, la GUI espera como máximo
1500 ms por otra lectura nueva y vuelve a validar identidad, reposo y estado
del sensor antes de enviar una sola orden. RENEW usa exclusivamente un L4
propio de menos de 1000 ms, con carrito, arranque, cliente y token coincidentes;
puede esperar hasta 500 ms por otro L4, incluso durante conducción manual.
START y los comandos de motores conservan su límite de 600 ms. Las esperas se cancelan
al ocultar o desconectar la página y no amplían la vigencia de los datos.

Esta renovación independiente requiere la corrección de eco del ESP32 del
carrito 38; versiones anteriores pueden rechazarla por la edad del core aunque
el sensor tenga estado reciente. El receptor 7 conserva una publicación LiDAR
completa mientras espera USB, para que un estado posterior no reemplace su nube.
La compilación y las pruebas host no equivalen a una prueba física del mapa.

## Paquetes y tiempos

El receptor entrega líneas JSON con `bridge: "espnow-lidar"`, sesión del receptor,
sesión del ESP32 del carrito, secuencia de publicación propia, edad de transporte
y una carga `lidar`. Esa secuencia no comparte dominio con las publicaciones
`espnow` habituales. Un paquete LiDAR no renueva ruedas, PID, posición mostrada,
contexto de comandos ni supervisión del Xbox.

- `kind: "scan"` contiene las tres partes L2 originales, tres P1 originales con
  sus edades individuales y `age_ms` desde el cierre de la vuelta.
- `kind: "status"` contiene la trama L4 con identidad STM32, secuencia, tiempo,
  flags, sesión de escaneo, token, errores y descartes.
- L4 usa CRC16 y flags de sensor inicializado, ocupado, escaneando y control
  remoto. Iniciar exige L4 reciente y un core reciente, desarmado y sin fallos.
- C1 reserva 14 para iniciar con token no nulo, 15 para detener y 16 para renovar
ese mismo token. La renovación no solicita ACK ni usa el heartbeat autónomo.

La GUI valida que la sesión del carrito y el arranque del STM32 coincidan con el
core conocido. Rechaza publicaciones antiguas, sesiones retiradas, CRC inválido,
partes mezcladas y nubes incompletas. Los duplicados no renuevan la edad visible.

La edad final suma una vez la edad del emisor y la del transporte; L2 añade una
vez media duración para obtener la edad del punto medio. Para mapear, la nube y
el testigo más reciente deben tener menos de 500 ms. Los testigos anteriores
pueden permanecer hasta dos segundos como historia, sin presentarse como pose
actual. Sus diferencias de edad deben corresponder a los tiempos originales del
STM32 respecto al cierre de la vuelta, con una tolerancia de 50 ms.

Cada nube usa una historia P1 temporal propia, de la misma fuente, arranque,
referencia y geometría. Permite asociar testigos anteriores a la pose mostrada
sin hacer retroceder esa pose ni renovar su vigencia. El mapa exige posiciones
que rodeen la adquisición, huecos de hasta 250 ms, recorrido acumulado de hasta
30 mm, giro acumulado de hasta 3° y distorsión estimada de hasta 50 mm. No se
extrapola ni se ensanchan estos límites para ocultar pérdidas. Los testigos
inválidos dejan mostrar puntos, pero no permiten integrar esa nube.

Una P1 inválida o ausente transitoria pausa la grabación y conserva las celdas
acumuladas. La pose deja de estar vigente y no se integra ninguna nube, incluso
si trae testigos atómicos válidos. Solo una P1 nueva, válida y reciente de la
misma fuente, referencia y geometría reanuda la integración. Los cambios de
fuente, arranque, referencia o conexión siguen deteniendo la grabación.

El ensayo estático del 1 de diciembre, con carrito v38 y receptor v7, guardó
un mapa de 12 nubes por ESP-NOW, sin USB en el carrito. Pasaron las 375 pruebas
de GUI. Esto valida el flujo de creación/guardado estático; el mapeo mientras
se conduce con Xbox se comprobó después en un avance lento: se guardó un mapa
de 128 nubes totales, contando reposo y recorrido. Las cuatro ruedas dieron
realimentación y no se registraron fallos en esa ventana. No se midió la
distancia física, por lo que la precisión móvil sigue pendiente de evaluación.

Estos controles no equivalen a precisión física de 50 mm. Los timestamps son
observados por el parser y no compensan cada rayo. El mapa sigue siendo una
cuadrícula de 25 × 25 m con celdas de 10 cm, creada con encoders e IMU: no es SLAM
ni evita obstáculos ni corrige todavía la navegación autónoma.
