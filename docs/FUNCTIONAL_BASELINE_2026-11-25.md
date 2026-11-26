# A-CAR: respaldo funcional de la GUI

**Fecha de aceptación del equipo:** 25 de noviembre de 2026.

**Código funcional de referencia:** [`cd843dd7354b8fb1af648961f5d59b93363f12cf`](https://github.com/Alfonso-Villarreal-de-la-Garza/a-car-telemetry-hub/commit/cd843dd7354b8fb1af648961f5d59b93363f12cf).

**Etiqueta del respaldo:** `backup-functional-2026-11-25`.

**Uso actual:** panel local de la computadora, receptor ESP-NOW por USB y carrito sin cable de datos hacia la computadora.

El equipo aceptó esta interfaz como su mejor respaldo funcional actual. La
recepción real, las vistas de odometría y navegación y el botón Reset se
comprobaron en la computadora. Esta aceptación corresponde al alcance
documentado aquí; no significa que la navegación autónoma esté terminada.

## 1. Arquitectura actual

```text
Encoders y Bosch BMI088
        ↓
STM32 NUCLEO-H753ZI · adquisición y control de motores
        ↓ UART de la PCB
ESP32 del carrito · mando Xbox y emisor ESP-NOW v23
        ↓ enlace ESP-NOW, sin router ni internet
ESP32 extra · receptor v2 · USB a la computadora
        ↓ puerto serie, 230400 baudios
Chrome/Edge · Web Serial · GUI servida en http://127.0.0.1:8766
```

El receptor extra quedó conectado únicamente por USB, con todos sus pines
libres y sin unir EN a GND. Se observó como **COM9**; Windows puede asignarle
otro número después. El servidor local sirve archivos: el navegador abre el
puerto y procesa los datos. La GUI no envía órdenes de armado, movimiento o
cambio de ganancias al carrito.

El repositorio contiene también el transporte Wi-Fi directo del ESP32 y la
publicación en `hub.kimi3d.com`. Son alternativas conservadas; **la revisión
actual aceptada se ejecuta en localhost mediante el receptor ESP-NOW**. La
versión del dominio no debe suponerse igual a este respaldo. El modo ESP-NOW
del carrito tampoco sirve por sí mismo la página local de la computadora.

## 2. Inicio de una sesión

1. Alimentar el carrito como en el montaje validado. La NUCLEO usa la
   alimentación externa de la PCB con JP2 en EXT; el USB del receptor no
   alimenta el carrito ni sustituye su batería.
2. Conectar el ESP32 receptor extra solo por su USB de datos. Mantener sus
   pines libres: ya no se usa como puente de programación hacia la PCB.
3. Desde este repositorio, ejecutar `npm run offline`, o directamente:

   ```powershell
   node tools/offline-server.mjs
   ```

4. Abrir `http://127.0.0.1:8766` en Chrome o Edge y pulsar **Conectar**.
   Seleccionar el puerto del receptor, observado como COM9.
5. Comprobar la cabecera **ESP-NOW · USB** y el avance de las lecturas.
   El mensaje de Xbox desconectado es compatible con recibir telemetría:
   indica que el manejo permanece deshabilitado.
6. Para comprobar Reset, dejar el carrito quieto y esperar posición,
   cuatro ruedas y ángulo válido de una IMU calibrada. Pulsar **Reset**.

El servidor usa únicamente la biblioteca estándar de Node y escucha en
`127.0.0.1:8766`. Con Node instalado y los archivos del repositorio presentes,
no necesita descargar paquetes, iniciar Wrangler, conectarse al dominio ni
disponer de internet. Si el servidor ya está abierto, se reutiliza esa
página; no se inicia una segunda instancia en el mismo puerto.

## 3. Qué muestra cada apartado

| Apartado | Contenido y significado |
|---|---|
| Odometría | Carrito visto desde arriba, posición X/Y, velocidad longitudinal estimada y giro relativo de la IMU. X/Y provienen de la odometría de ruedas P1; el ángulo visible usa la misma IMU que Navegación. |
| Navegación | Cuatro encoders con RPM, vueltas, cuentas, estados A/B, errores y barras; ultrasónico frontal; giro IMU; mapa con editor de rutas; lectura LiDAR en vivo. |
| PID | Referencia, referencia con rampa, velocidad medida, error, salida y ganancias por lazo cuando la telemetría correspondiente está disponible. Es supervisión, no ajuste remoto. |
| Menú ⋮ | Acciones secundarias, demostración y diagnóstico de la adquisición. La demostración se identifica como simulada. |

La interfaz es blanca y mantiene el contenido de cada apartado dentro de la
misma página. La revisión se verificó sin scroll en **1280×720, 1366×768 y
1920×1080**; esto no garantiza idéntica distribución en cualquier pantalla.

Las barras usan **330 revoluciones por minuto = 100 %**. Ese porcentaje es
una escala visual de velocidad; no implica que el motor reciba ese mismo
porcentaje de potencia ni que 330 sea alcanzable en cualquier condición.
La conversión de banco es **1132.1 cuentas por vuelta del eje de salida**,
obtenida de 11 321 cuentas en diez vueltas manuales del conjunto ensayado.
La odometría configura llantas de **68 mm** y separación de **200 mm**,
medidas por el equipo. La calibración individual y los ensayos sobre el piso
siguen pendientes.

## 4. Retención de lecturas y Reset

La posición P1, el giro IMU válido y la velocidad del vehículo conservan su
última lectura aceptada durante **cinco segundos**, con antigüedad visible.
Después se borran. Una repetición del mismo mensaje no renueva su edad ni
revive una lectura vencida. Una desconexión, una fuente diferente o un
cambio de arranque/origen invalidan las referencias correspondientes.

La retención visual no convierte una muestra vieja en una medición nueva.
Las comprobaciones internas de posición e IMU y la captura con X conservan
su límite de **500 milisegundos**. Las ruedas y el estado manual tienen sus
propias comprobaciones, incluido el vencimiento de presentación de un
segundo en la adquisición ESP-NOW.

**Reset fija un cero local de esta sesión del navegador** para X/Y, el giro
visible en ambos apartados y las cuentas/vueltas de las cuatro ruedas. Usa
los registros originales válidos que todavía se muestran, con edad menor
de cinco segundos, y exige una IMU calibrada, identidad de fuente/arranque
compatible y un par coherente y visible de ruedas/control. No utiliza una
copia oculta de ruedas ya vencidas ni una IMU que dejó de mostrar ángulo.
Si hay una ruta, su origen debe ser compatible antes de aplicar el cero.

El cero transforma la vista. **No modifica** las mediciones originales,
las coordenadas guardadas o exportadas de las rutas, las RPM, las ganancias,
el PID ni la antigüedad original de las muestras. Tampoco recalibra la IMU,
borra diagnósticos, reinicia placas o envía órdenes al carrito. Pausa
**Grabar X**: debe habilitarse otra vez para continuar capturando puntos.
Una recarga de la página o una sesión nueva descartan este cero local.

El 25 de noviembre se pulsó Reset en la GUI real por COM9: X/Y pasaron de
`0.05 / 0.46 m` a `0.00 / 0.00 m`; ambos ángulos pasaron de `+173.6°` a
`0°`; las cuatro cuentas y vueltas quedaron en cero. Las RPM conservaron
`0.00`, con el carrito quieto y desarmado. Las lecturas continuaron llegando.
Una deriva pequeña del ángulo después del cero es distinta de un fallo del
botón: la IMU conserva una calibración provisional y no tiene referencia
magnética absoluta.

## 5. Waypoints y rutas

El editor permite añadir, mover, borrar y reordenar puntos; introducir sus
coordenadas; deshacer cambios; desplazar o ajustar el mapa; guardar y cargar
una biblioteca local; e importar/exportar JSON. Las coordenadas están en
metros. La biblioteca pertenece al navegador y al origen de la página:
localhost, el dominio y el panel Wi-Fi directo tienen almacenamientos
independientes. Exportar JSON permite trasladar una ruta entre ellos.

Una ruta guardada requiere al menos dos puntos distintos. Se permiten hasta
256 puntos, coordenadas entre −1000 y 1000 metros y archivos de hasta
256 KiB. Los formatos o referencias incompatibles se rechazan. El JSON
conserva el marco original y, cuando existe, su identidad `pose_origin`.

**Grabar X** habilita la captura de la posición actual estimada al pulsar X
en Xbox. Una pulsación produce un evento; mantener X no repite puntos. La
grabación comienza desactivada y se pausa ante pérdida de vigencia, conexión
u origen, edición, eventos perdidos o Reset. La biblioteca y el código de
eventos están implementados; falta repetir la aceptación física de X con
Xbox y ESP-NOW funcionando simultáneamente. Editar una ruta no ejecuta
Pure Pursuit ni arma motores.

## 6. Código y validación

| Archivo | Responsabilidad |
|---|---|
| `public/index.html` | Estructura blanca, estilos, pestañas e instrumentos. |
| `public/app.js` | Conexión, coordinación de telemetría y presentación, Reset y vistas del vehículo. |
| `public/espnow.js` | Validación de envolturas del receptor USB, sesiones, secuencias y edad del transporte. |
| `public/telemetry.js`, `public/pid.js` | Lecturas por rueda y mensajes de control/PID. |
| `public/imu.js` | Validez de I1, calibración informada y referencia relativa del ángulo. |
| `public/navigation.js` | Posición P1 y captura de eventos de navegación. |
| `public/routes.js`, `public/waypoints.js` | Formato de rutas, edición, biblioteca y transformaciones locales. |
| `public/wireless.js`, `public/diagnostics.js` | Transporte Wi-Fi alternativo y diagnóstico. |
| `tools/offline-server.mjs` | Servidor local sin dependencias externas. |
| `tests/` | Pruebas automatizadas de formatos, tiempos, sesiones, rutas y Reset. |

Comprobaciones de esta revisión: **144 pruebas automatizadas aprobadas** y
**15 comprobaciones headless aprobadas**, con Reset sobre lecturas de unos
600 milisegundos, conservación de datos/edades y las tres resoluciones.
Las comprobaciones headless usan datos sintéticos y se distinguen de la
prueba real por COM9. El flujo de CI del código funcional aprobó
`npm run check` y `npm test`:
[ejecución 45758452790](https://github.com/Alfonso-Villarreal-de-la-Garza/a-car-telemetry-hub/actions/runs/45758452790).

Para repetir las pruebas del repositorio con Node:

```powershell
npm run check
npm test
```

La evidencia completa se conserva en el repositorio de firmware,
[`Tests/evidence/gui_reset_20261125/`](https://github.com/Alfonso-Villarreal-de-la-Garza/a-car-firmware/tree/backup-functional-2026-11-25/Tests/evidence/gui_reset_20261125):
`live_reset.json` contiene el antes/después real; `live_reset.jpg`, la
captura; `results.json`, las 15 comprobaciones sintéticas y hashes;
`check-layout.cjs`, su procedimiento; y `github_ci.json`, el resultado de CI.

## 7. Límites y siguiente integración

- El BMI088 aporta acelerómetro y giroscopio, no magnetómetro. El giro
  visible es relativo; el montaje actual y la calibración siguen siendo
  provisionales. No hay fusión de IMU con la odometría P1.
- La recepción ESP-NOW v23 se aceptó en un ensayo estacionario con Xbox
  apagado: 215 mensajes válidos en 45 segundos, sin huecos de publicación y
  separación máxima de recepción del host de 249.8 milisegundos. No es una
  medición de latencia de radio ni aceptación de manejo continuo con Xbox.
- El ultrasonido y las dos vistas LiDAR conservan su espacio; no hay aún
  mediciones de distancia o escaneo LiDAR aceptadas en esta versión.
- Faltan montaje/calibración final de la IMU, verificación de distancias y
  giros sobre el piso, ajuste y ensayos de los lazos de velocidad, aceptación
  de X/Y con Xbox y ESP-NOW simultáneos, y ejecución de Pure Pursuit.
- Esta documentación congela el estado funcional: las mejoras siguientes
  deben conservar esta revisión y su evidencia como punto de retorno.
