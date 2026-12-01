# Mapas y localización LiDAR

La pestaña **LiDAR → Mapa LiDAR** permite crear, guardar y cargar una cuadrícula de ocupación. Con un mapa fijo cargado, busca automáticamente la posición y orientación del **sensor LiDAR** comparando nubes nuevas con las superficies guardadas. No necesita colocar el carrito en el origen ni confirmar manualmente una pose inicial.

La interfaz sigue blanca y sin scroll. Encoders e IMU conservan Navegación; Waypoints conserva el visor de rutas.

La integración inalámbrica nueva se describe en [LiDAR por ESP-NOW](LIDAR_ESPNOW.md).
Usa un canal separado con poses originales asociadas a cada nube, conserva las
edades de los datos y no modifica la autorización del mando. La conexión directa
USB descrita abajo sigue disponible para banco; las observaciones históricas no
certifican por sí solas la nueva convivencia inalámbrica.

## Candidato USB L2 — 30 de noviembre de 2026

El perfil STM32 **`autonomous-lidar`** añade adquisición LiDAR al firmware de manejo, sin activar motores al iniciar un escaneo. La GUI lo identifica exclusivamente como `4DRV8874_AUTONOMOUS_LIDAR`. **Escanear 60 s** exige identidad reciente, control desarmado, salidas en cero y ruedas quietas; **Detener LiDAR** sigue disponible con identidad válida reciente aunque el carrito esté moviéndose. Ninguno de estos comandos arma motores.

La primera ampliación se comprobó por **USB ST-LINK directo**, observado como COM8, a 230400 baudios. El receptor de entonces solo transportaba la telemetría ESP-NOW habitual. El nuevo contrato inalámbrico añade las nubes por separado; necesita firmware compatible en STM32, ESP32 del carrito y receptor. No modifica las ganancias ni añade corrección LiDAR a Pure Pursuit.

### Tiempo del escaneo y asociación con P1

El formato nuevo conserva los 180 sectores y tres partes, añadiendo duración:

```text
@L2,boot,probe,seq,time_ms,duration_ms,part,3,start_bin,60,HEX*CRC16
```

`time_ms` es el punto medio calculado entre los dos límites de revolución observados por el procesamiento del STM32; `duration_ms` admite de 1 a 1000 ms. No son marcas temporales por punto ni mediciones exactas del instante óptico. Las tres partes deben compartir duración e identidad; no se mezclan con partes L1.

Para acumular una nube L2, la GUI conserva hasta **dos segundos o 64 poses P1**. Interpola en el tiempo del STM32, con el arco angular más corto, y exige poses que rodeen inicio, punto medio y final de la vuelta. No extrapola ni mezcla fuente, arranque, referencia o geometría del vehículo. Un hueco entre poses mayor de 250 ms bloquea la integración.

Si falta la pose posterior, se retiene solamente una nube pendiente, sustituible por otra más nueva. Su plazo conserva la primera recepción e incluye media duración conocida de la vuelta; los duplicados no lo renuevan. Una pose inválida, desconexión o cambio de referencia descarta los testigos pendientes. Poner la vista en cero también vacía la historia temporal, sin mover el mapa guardado.

### Límites de movimiento y montaje

L2 usa la pose interpolada del punto medio. **No compensa el movimiento de cada rayo**. Para evitar integrar una vuelta demasiado deformada, exige simultáneamente:

- Recorrido estimado durante la vuelta de hasta 30 mm, contando movimientos de ida y vuelta.
- Giro acumulado estimado de hasta 3°.
- Distorsión estimada de hasta 50 mm, considerando la traslación y el giro respecto al punto medio, el retorno útil más lejano hasta 12 m y el desplazamiento del LiDAR respecto al carrito.

El último criterio utiliza `traslación_máxima + 2 × (rango_máximo + distancia_del_montaje) × sin(giro_máximo / 2)`. Una misma rotación puede aceptarse con obstáculos cercanos y rechazarse con retornos lejanos. Al superar los límites, la GUI pide detenerse o enseñar más despacio; conserva el mapa sin insertar esa nube.

Estos son límites calculados con P1 y tiempos observados, **no una garantía de precisión de 50 mm**. No corrigen deslizamiento ni movimientos que los encoders y la orientación no hayan medido. El desplazamiento y el cero angular del montaje deben medirse físicamente; marcar la casilla de confirmación no constituye calibración. Los archivos nuevos conservan la duración de la primera y última nube, los contadores L1/L2 y los límites de asociación temporal. Los mapas L1 anteriores siguen siendo compatibles; L1 conserva su tiempo de cierre y se identifica como referencia estática.

### Comprobación física y bloqueo actual

La captura USB real solicitada de diez segundos entregó **108 partes L2 válidas y 36 nubes completas**, sin partes incompatibles, duplicados ni huecos de secuencia publicados. Las duraciones observadas fueron de 75 a 106 ms y las nubes tuvieron de 157 a 172 sectores con retorno. El sensor informó 79 revoluciones recibidas, cero errores/overruns de su UART y parada solicitada con `quiet=1`; se publican solamente algunas vueltas. Los 62 registros de control observados mantuvieron las cuatro salidas en cero, los cuatro encoders válidos y cero fallos de motores.

Esta captura confirma recepción y formato, **no precisión de distancia ni plazos de entrega del host**: el registro no contiene tiempos de llegada por línea. La cadencia de aproximadamente 4.64 nubes/s se calcula exclusivamente con los timestamps del STM32, entre la primera y última nube completa. El contador del enlace de control ya era uno y no aumentó durante la captura; no se confunde con los cero errores de la UART del LiDAR.

**En esa primera captura la IMU no estaba disponible**: se observaron `flags=0`, calibración 0, fallo 2 y SDA en bajo, por lo que P1 fue inválida. Una sesión posterior recuperó el bus mediante RETRY explícito y completó la calibración con P1 válida. Esto no certifica todos los encendidos futuros: crear un mapa sigue exigiendo una referencia válida y reciente. No se ha validado todavía un mapa móvil físico ni SLAM. El análisis local original está en `build/lidar-mapping-20261130/live-10s-analysis.json` del repositorio de firmware.

## Localizar en un mapa cargado

1. Abrir `http://127.0.0.1:8766/#lidar` en Chrome o Edge.
2. Conectar el **ST-LINK de la NUCLEO**, a 230400 baudios, para la prueba USB. Para el canal inalámbrico, seleccionar el receptor ESP32 y seguir [su procedimiento](LIDAR_ESPNOW.md); L1 sigue siendo exclusivamente de banco.
3. Pulsar **Cargar mapa** y elegir **Último guardado** o un archivo JSON.
4. Con el rotor libre y el carrito inmóvil, pulsar **Escanear 60 s**. El perfil diagnóstico mantiene bloqueadas las cuatro salidas de motores.
5. Esperar **Localizado** en **Posición en mapa · LiDAR**. X, Y y Giro usan las coordenadas originales del archivo. El marcador morado y su nube corresponden a la estimación aceptada.

La búsqueda, ambigüedad y pérdida se indican explícitamente. Una coincidencia dudosa no produce una pose nueva. **Relocalizar** repite la búsqueda global: no cambia el mapa, no mueve el carrito y no define un cero.

## Tres referencias distintas

- **Posición en mapa · LiDAR**: posición y giro del sensor dentro del mapa fijo. Usa solamente cuadrícula y nubes; no utiliza P1, encoders, IMU ni `map.origin` como estimación inicial.
- **Ruedas X/Y**: odometría P1 del STM32. **Cero ruedas** cambia su referencia visual. **Alinear ruedas** es la alternativa manual para comparar mediante odometría; no es necesaria para localizar mediante LiDAR.
- **Δ LiDAR**: desplazamiento respecto a una primera nube fija, independiente del mapa. **Cero Δ**, antes «Nueva referencia», vuelve a fijar ese origen relativo. No identifica la posición dentro del mapa cargado.

Los ceros de ruedas y Δ no desplazan el mapa ni la pose global. El Reset general mantiene sus comprobaciones de ruedas e IMU y tampoco convierte la localización global en cero. Las rutas conservan sus coordenadas: esta localización todavía no alimenta Pure Pursuit ni el STM32.

## Ejes y montaje

En el archivo, +X apunta al frente del origen del mapa y +Y a su izquierda; el giro es positivo antihorario. En pantalla el frente/0° se dibuja hacia arriba. Zoom y desplazamiento de cámara no modifican coordenadas.

La fila principal informa la posición del **sensor**. Convertirla al centro del carrito requiere medir su desplazamiento y orientación respecto al chasis. Los ceros de montaje de la primera prueba fueron provisionales; aceptar la configuración no demuestra una calibración física. El equipo confirmó vista libre de 360°.

## Crear y conservar mapas

1. Fijar el sensor y mantener el entorno quieto. Para la primera referencia estática, marcar posición y orientación en el piso.
2. Esperar nube y pose P1 recientes. **Crear mapa** abre nombre y montaje; el botón final explica cualquier requisito pendiente.
3. Capturar unos 20 segundos. **Finalizar** congela la cuadrícula y activa la localización independiente; no detiene el rotor.
4. **Guardar mapa** descarga JSON y conserva una copia local cuando el navegador lo permite. Guardar antes de crear otra referencia.

La construcción acumula evidencia usando encoders y no corrige por sí misma deslizamiento ni deriva. La localización posterior usa una cuadrícula congelada y no mueve ni añade obstáculos: no es SLAM. **Comparar ruedas** conserva la comparación manual anterior y requiere alinear P1; es distinta de la búsqueda automática.

Formato `acar.lidar-map/v1`: 25 × 25 m, celdas de 10 cm, libre/ocupado/desconocido, montaje, origen P1 y metadatos. Máximo 1 MB. Una carga inválida conserva el mapa abierto. Sectores sin retorno no despejan espacio. Guardar requiere al menos tres nubes integradas y celdas ocupadas.

## Cálculo y confianza

La búsqueda explora posiciones libres y orientaciones de todo el mapa, refina varias hipótesis y comprueba distancias a superficies, cobertura, consistencia de rayos y geometría observable. Se exigen varias nubes nuevas coherentes y separación entre hipótesis. Pasillos uniformes o habitaciones repetidas pueden dejar la ubicación ambigua.

El cálculo corre en un Worker: un trabajo activo y una nube pendiente reemplazable. No acumula datos viejos ni bloquea el dibujo o la recepción serie. Cambiar mapa, fuente o arranque invalida hipótesis anteriores. Una respuesta atrasada no revive la pose.

Una estimación deja de ser reciente a los 500 ms. La última pose aceptada se conserva como antigua hasta cinco segundos y después aparecen guiones. Datos duplicados o inválidos no renuevan su edad. La nube del marcador pertenece al escaneo aceptado, no a otro paquete pendiente.

La resolución y el residuo del ajuste no equivalen a precisión física. Validar traslación y giro exige marcas externas, varias posiciones y repeticiones. El ensayo manual de 20 cm informado por el equipo corresponde al estimador relativo anterior; no valida por sí solo esta localización global.

## Zoom

Rueda del mouse: zoom bajo el cursor. Arrastrar: mover cámara. Con el mapa enfocado funcionan **+ / −**, flechas y **Home**. **Ajustar** encuadra las celdas observadas; **Origen** centra la cámara sin modificar la pose. Radio visible: 0.25 a 25 m.

## Verificación y límites

Ejecutar `npm test` y `npm run check` desde `telemetry_hub`. Desde la raíz, `node tools/check_lidar_mapping_headless.cjs` usa Chrome aislado y puerto simulado para comprobar Worker real, pose no nula, rechazo de ambigüedad, ceros, zoom y ausencia de scroll. Sus capturas son sintéticas, no evidencia de precisión física.

Los rangos físicos grabados se conservan aparte. Construir una referencia suponiendo pose estática cero comprueba consistencia del software; esa suposición no proporciona posición global medida. Sigue siendo necesaria una prueba física con mapa cargado y poses externas conocidas.

La revisión se sirve en localhost, sin internet. El flujo histórico L1 utiliza el perfil diagnóstico existente; la adquisición temporal L2 requiere el perfil STM32 `autonomous-lidar` descrito arriba. Las versiones cargadas en ESP32 y dominio no cambian al editar el panel. Los mapas físicos y capturas del entorno permanecen locales, fuera del repositorio público. El respaldo `backup-functional-2026-11-25` sigue intacto.
