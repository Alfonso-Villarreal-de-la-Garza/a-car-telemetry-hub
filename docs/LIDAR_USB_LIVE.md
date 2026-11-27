# LiDAR en vivo por USB · ensayo del 26 de noviembre de 2026

La ampliación de banco muestra el escaneo del RPLIDAR C1 en el panel
**Lectura del LiDAR en vivo**, sin modificar rutas, referencias de Reset
ni controles del vehículo. Es una ampliación posterior al respaldo
`backup-functional-2026-11-25`; aquella etiqueta permanece intacta.

La observación física posterior en Chrome/COM8 quedó comprobada: la primera
muestra mostró 154 puntos y otra posterior 161, con secuencia creciente,
radio de 4 m y lectura reciente. La sesión terminó automáticamente a los
60 segundos y la nube desapareció tras su retención de cinco segundos.
El STM32 sigue en diagnóstico, con los motores bloqueados; el escaneo está
detenido y puede repetirse con Escanear 60 s.

El primer intento había terminado por overrun UART; la recepción del STM32
se corrigió a drenaje FIFO por lotes y pasó además una captura de 30 s con
128 nubes completas y cero errores. El protocolo L1 y la GUI no cambiaron.
Durante el ensayo se reportó una falla de lectura IMU; queda pendiente de
diagnóstico antes de combinar ambos sensores. La evidencia real se conserva
en `Tests/evidence/lidar_gui_20261126/` del repositorio de firmware.

## Conexión y uso

1. El C1 debe estar sujeto y su rotor libre. Usar el perfil STM32
   `lidar-diagnostic`, que mantiene los cuatro motores del carrito bloqueados.
2. Abrir la GUI local en Chrome/Edge y conectar directamente el USB ST-LINK
   de la NUCLEO a 230400 baudios. COM8 fue el puerto observado; puede cambiar.
3. En **Navegación**, esperar el mensaje **Escaneo USB · motores bloqueados**.
4. Pulsar **Escanear 60 s**. El firmware consulta INFO/HEALTH y, si son
   aceptables, inicia un escaneo acotado a sesenta segundos. **Detener LiDAR**
   solicita STOP antes de ese límite.
5. Elegir radio visible de 2, 4, 8 o 12 metros. El valor inicial es 12 m;
   la leyenda informa cuántos sectores quedan fuera del radio elegido.

Los únicos comandos que puede escribir esta vista son `LIDAR LIVE` y
`LIDAR STOP`, terminados en salto de línea. Para habilitar ambos botones
exige identidad completa y reciente del perfil `LIDAR_C1_DIAGNOSTIC`,
target `lidar-diagnostic`, fuente SHA-256 no nula, salidas deshabilitadas
y una pareja coherente de cuentas/control con las cuatro ruedas quietas,
válidas y sin fallos. La identidad y control vencen al segundo sin avanzar.
La vista no escribe estos comandos en ESP-NOW, Wi-Fi o demostración ni
incluye ARM, SET o ajustes de PID. La adquisición habitual sigue siendo
de solo lectura.

## Qué representan los puntos

Cada revolución completa se reduce a **180 sectores de dos grados**,
conservando la distancia no nula más cercana dentro de cada sector.
Se publican como máximo cinco revoluciones por segundo. El ángulo dibujado
es el centro del sector; esta vista no transmite todos los retornos del C1.
Distancia `q2 / 4` se expresa en milímetros.

El cero angular y la orientación pertenecen al **marco del sensor**.
El montaje angular y desplazamiento respecto al carrito siguen pendientes
de calibrar. Por ello los puntos se dibujan separados del mapa de rutas:
no se fusionan con X/Y o la IMU, no se acumula un mapa global y no se
ejecuta navegación autónoma.

Se mantiene la última revolución válida hasta cinco segundos desde la
recepción de su primer fragmento. La edad visible es del observador USB,
no una medición de latencia del sensor. Al vencer se borran los puntos;
una desconexión o cambio de arranque/probe los invalida antes. Los datos
duplicados no prolongan el plazo.

## Formato L1 y validación

```text
@L1,boot_id,probe,scan_seq,time_ms,part,3,start_bin,60,HEX*CRC16
```

`part` va de cero a dos, `start_bin = part × 60`, y `HEX` contiene exactamente
240 caracteres hexadecimales mayúsculos: sesenta distancias q2 de 16 bits.
Cero significa sector sin distancia útil. CRC-16/CCITT usa inicialización
`0xffff`, polinomio `0x1021`, sobre los caracteres entre `@` y `*`.
Las líneas quedan por debajo del límite de 512 bytes del enlace USB.

El navegador exige tres fragmentos ordenados y coherentes en un máximo de
500 ms. Rechaza CRC, geometría, metadatos o secuencias incompatibles;
ningún fragmento parcial se convierte en un escaneo visible. El render
mantiene el panel blanco sin scroll y deja intacto el editor de waypoints.

`public/lidar.js` contiene parser, ensamblador, permisos del diagnóstico y
vista SVG. Las regresiones cubren CRC, partes incompletas/duplicadas,
metadatos mezclados, reinicios, caducidad y bloqueo de comandos fuera del
USB diagnóstico. La prueba de compatibilidad del 26 de noviembre procesó
102 partes reales capturadas por el STM32, obteniendo 34 escaneos completos
sin rechazos en el parser de la GUI. Esto verifica el formato recibido;
el ensayo físico y las capturas de pantalla se guardan en el repositorio
de firmware por separado.

Esta primera conexión de puntos es **USB de banco**. El traslado de L1
por ESP-NOW y la integración dentro del firmware normal de manejo
requieren su propio presupuesto de ancho de banda y aceptación posterior.
