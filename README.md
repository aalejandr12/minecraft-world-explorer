# Tacho World 2 · World Atlas

Visor estático para GitHub Pages con un mapa de superficie generado desde los chunks explorados de **Tacho World 2** y un catálogo de sus add-ons activos. El mapa se inclina en 3D al desplazarse; también se puede activar desde el botón **Profundidad**.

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
- Un punto de superficie por cada celda de 3 × 3 chunks (48 × 48 bloques), coloreado por el bloque superior y sombreado según la elevación.
- Las coordenadas X/Z y la altura aproximada al seleccionar una celda.
- Add-ons activos agrupados por paquete; los recursos de Pokémon no aparecen.

El mapa representa terreno ya guardado en el mundo; las zonas sin chunks no se generan a partir de una semilla.
