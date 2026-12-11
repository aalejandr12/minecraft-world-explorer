# Tacho World 2 · World Atlas

Visor para GitHub Pages con un mapa interactivo generado desde los chunks guardados de **Tacho World 2**, la semilla Bedrock del mundo y un catálogo de sus add-ons activos. El relieve 3D usa las alturas guardadas y permite girar la cámara, acercar con la rueda o los botones y seleccionar ubicaciones.

El ZIP original no se publica: el atlas contiene únicamente una muestra compacta de la altura y el tipo de bloque de superficie, con un punto cada 3 × 3 chunks. Los paquetes identificados como Pokémon/Pokedrock se excluyen.

## Publicar en GitHub Pages

1. Sube el contenido de esta carpeta a un repositorio nuevo, en la rama `main`.
2. En **Settings → Pages**, selecciona **GitHub Actions** como origen.
3. El workflow `.github/workflows/pages.yml` publica el sitio después de cada push a `main`. También se puede iniciar manualmente desde **Actions → Deploy World Atlas → Run workflow**.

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
- Un punto de superficie por cada chunk guardado (16 × 16 bloques), coloreado por el bloque superior y sombreado según la elevación.
- La semilla guardada en `level.dat`, las coordenadas X/Z y la altura aproximada al seleccionar una celda.
- Una vista de terreno 3D construida con las alturas y clases de superficie del mundo exportado; se activa al acercar a una zona de unos 450 bloques.
- Add-ons activos agrupados por paquete; los recursos de Pokémon no aparecen.
- Pines guardados solo en el almacenamiento local del navegador.

El mapa incluye todos los chunks del Overworld que están guardados en el mundo del ZIP; las áreas que nunca se generaron no existen en los datos y no se pueden completar de forma fiable solo con la semilla. Aunque el ZIP incluye add-ons como **Better Structures**, no contiene un índice de coordenadas de las estructuras generadas. Por eso el atlas lista esos paquetes, pero no inventa marcadores para estructuras cuyas ubicaciones no se pueden verificar.
