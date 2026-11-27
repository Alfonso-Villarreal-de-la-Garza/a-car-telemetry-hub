# Mapas y localización LiDAR

La pestaña **LiDAR → Mapa LiDAR** permite crear, guardar y cargar una cuadrícula de ocupación. Con un mapa fijo cargado, busca automáticamente la posición y orientación del **sensor LiDAR** comparando nubes nuevas con las superficies guardadas. No necesita colocar el carrito en el origen ni confirmar manualmente una pose inicial.

La interfaz sigue blanca y sin scroll. Encoders e IMU conservan Navegación; Waypoints conserva el editor de rutas.

## Localizar en un mapa cargado

1. Abrir `http://127.0.0.1:8766/#lidar` en Chrome o Edge.
2. Conectar el **ST-LINK de la NUCLEO**, a 230400 baudios. Las nubes L1 necesitan USB directo; el receptor ESP-NOW todavía no las transporta.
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

La revisión se sirve en localhost, sin internet. No necesita modificar el firmware STM32. Las versiones cargadas en ESP32 y dominio no cambian al editar el panel. Los mapas físicos y capturas del entorno permanecen locales, fuera del repositorio público. El respaldo `backup-functional-2026-11-25` sigue intacto.