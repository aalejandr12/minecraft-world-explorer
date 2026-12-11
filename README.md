# Tacho World 2 · World Atlas

Visor para GitHub Pages con un mapa interactivo generado desde los chunks guardados de **Tacho World 2**, la semilla Bedrock del mundo y un catálogo de sus add-ons activos. El relieve 3D usa las alturas guardadas y permite girar la cámara, acercar con la rueda o los botones y seleccionar ubicaciones.

El ZIP original y los recursos de los add-ons no se publican. El atlas exporta una muestra de altura y tipo de superficie por cada chunk guardado; no contiene las texturas originales ni genera chunks que no estén en el mundo.

## Publicar en GitHub Pages

1. Sube el contenido de esta carpeta a la rama `main`.
2. En **Settings → Pages**, selecciona **GitHub Actions** como origen.
3. GitHub Pages construye y publica el sitio al recibir los cambios de `main`.

El sitio usa rutas relativas, por lo que funciona tanto en `usuario.github.io` como en `usuario.github.io/nombre-del-repo`.

## Regenerar el mapa y la lista de add-ons

Requiere Python 3.9 o posterior. El archivo ZIP se procesa localmente y no se copia al repositorio:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python scripts/build_data.py /ruta/al/servidor.zip
```

El generador extrae temporalmente solo `worlds/Tacho World 2`, lee los paquetes referenciados por ese mundo y escribe `data/world.json`. Después, publica el archivo actualizado con un push normal.

## Qué muestra el mapa

- Solo el Overworld y los chunks que tienen datos guardados en el mundo.
- Una muestra de superficie por cada chunk guardado (16 × 16 bloques), coloreada por categoría de bloque y sombreada según la elevación.
- La semilla guardada en `level.dat`, las coordenadas X/Z y la altura aproximada al seleccionar una celda.
- Una vista de terreno 3D construida con las alturas y clases de superficie del mundo exportado; se activa al acercar a una zona de unos 450 bloques.
- Add-ons activos agrupados por paquete; los recursos de Pokémon no aparecen.
- Pines guardados solo en el almacenamiento local del navegador.

El mapa incluye todos los chunks del Overworld guardados en el ZIP; las posiciones sin datos no se pueden completar de forma fiable solo con la semilla cuando intervienen add-ons. El ZIP sí incluye texturas y definiciones de biomas, generación y estructuras, pero esta versión del atlas no las carga ni reproduce el motor de Minecraft. Las plantillas `.mcstructure` tampoco indican dónde se colocaron. Por eso el atlas lista los paquetes activos, pero no inventa coordenadas ni publica sus recursos.
