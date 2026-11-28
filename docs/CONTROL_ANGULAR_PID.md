# PID de ángulo

La GUI local añade **PID → Control de ángulo**. Permite ajustar una referencia
de −180° a 180°, editar ganancias angulares, activar el mantenimiento y detener.
Muestra objetivo, orientación fusionada, error y velocidad de giro. El panel
blanco conserva su distribución sin desplazamiento vertical.

**0° usa el cero de navegación existente.** Activar no lo redefine. Positivo
significa giro antihorario, hacia la izquierda. Para fijar otro origen, detener
y usar **Cero de navegación**; el botón Reset general de vista es diferente.

Los valores iniciales provisionales del STM32 son Kp 1.5, Ki 0 y Kd 0.15,
calculados con radianes y segundos. Límites editables: Kp 0.001–10, Ki/Kd 0–3.
El PID angular entrega velocidad de giro; los cuatro PID de revoluciones por
minuto producen el movimiento de cada lado. Al entrar en ±2° deja de solicitar
giro y permanece activo; corrige otra vez si el error supera 3°.

Requiere STM32 `autonomous-imu`, ESP32 del carrito v27 y receptor v4. Falta
cargar el nuevo conjunto y validarlo físicamente. El panel no habilita la
prueba sin una IMU calibrada, posición válida, carro inmóvil, lecturas nuevas
y RB mantenido con palanca centrada y A/B sueltos. No pulsar A para armar el
manejo manual durante la prueba angular.

Usar **Activar control** con un objetivo pequeño primero (+15° o −15°),
mantener RB y la pestaña visible, comprobar el sentido y detener. Después
solicitar 0° para verificar retorno al origen con una referencia física.
Cambiar objetivo o ganancias requiere detener el modo. **Detener**, soltar RB,
perder comunicación o esconder la pestaña cancela; nunca se reanuda solo.

Las ganancias se confirman por ACK y nueva telemetría H1. El panel conserva
datos hasta cinco segundos, sin prolongar el límite real de 600 ms para órdenes.
N1 y H1 deben pertenecer al mismo arranque y marco. La modalidad sigue siendo
una prueba de orientación: no activa Pure Pursuit ni navegación con LiDAR.
