// Loading and decoding of the static world data produced by scripts/build_data.py.

export const CLASS = { AIR: 0, SOLID: 1, WATER: 2, LAVA: 3, DECOR: 4, THIN: 5, FOLIAGE: 6, LOG: 7 };
export const SHAPE = {
  NONE: 0, CUBE: 1, CROSS: 2, WATER: 3, LAVA: 4, SLAB_BOTTOM: 5, SLAB_TOP: 6,
  THIN: 7, POST: 8, LEAVES: 9, GLASS: 10,
};

export async function inflate(response) {
  if (!response.ok) throw new Error(`HTTP ${response.status} al cargar ${response.url}`);
  const stream = response.body.pipeThrough(new DecompressionStream("deflate"));
  return new Response(stream).arrayBuffer();
}

export function decodeBitmap(base64, width, height) {
  const binary = atob(base64);
  const bits = new Uint8Array(width * height);
  for (let index = 0; index < bits.length; index += 1) {
    const byte = binary.charCodeAt(index >> 3);
    bits[index] = (byte >> (7 - (index & 7))) & 1;
  }
  return bits;
}

export class World {
  constructor(json) {
    this.json = json;
    this.map = json.map;
    this.blocks = json.blocks;
    this.biomes = json.biomes;
    this.structures = json.structures;
    const { chunkOrigin, chunkWidth, chunkHeight } = this.map;
    this.chunkPresent = decodeBitmap(this.map.chunks, chunkWidth, chunkHeight);
    this.bounds = {
      minX: chunkOrigin.x * 16,
      minZ: chunkOrigin.z * 16,
      maxX: (chunkOrigin.x + chunkWidth) * 16,
      maxZ: (chunkOrigin.z + chunkHeight) * 16,
    };
    this.tileSets = {};
    for (const [level, tiles] of Object.entries(this.map.tiles)) {
      this.tileSets[level] = new Set(tiles.map(([x, z]) => `${x},${z}`));
    }
    this.tileCache = new Map();
    this.tilePromises = new Map();
    this.biomeByIndex = [null, ...this.biomes];
  }

  hasChunk(cx, cz) {
    const { chunkOrigin, chunkWidth, chunkHeight } = this.map;
    const x = cx - chunkOrigin.x;
    const z = cz - chunkOrigin.z;
    if (x < 0 || z < 0 || x >= chunkWidth || z >= chunkHeight) return false;
    return this.chunkPresent[z * chunkWidth + x] === 1;
  }

  tileSpan(level) {
    return this.map.tileSize * (1 << level);
  }

  hasTile(level, tx, tz) {
    return this.tileSets[level]?.has(`${tx},${tz}`) ?? false;
  }

  getTile(level, tx, tz) {
    const key = `${level}/${tx},${tz}`;
    return this.tileCache.get(key) || null;
  }

  loadTile(level, tx, tz) {
    const key = `${level}/${tx},${tz}`;
    if (this.tileCache.has(key)) return Promise.resolve(this.tileCache.get(key));
    if (this.tilePromises.has(key)) return this.tilePromises.get(key);
    const size = this.map.tileSize;
    const promise = fetch(`data/surface/${level}/${tx}_${tz}.bin`)
      .then(inflate)
      .then((buffer) => {
        const count = size * size;
        const tile = {
          level, tx, tz,
          blocks: new Uint16Array(buffer, 0, count),
          heights: new Int16Array(buffer, count * 2, count),
          water: new Uint8Array(buffer, count * 4, count),
          biomes: new Uint8Array(buffer, count * 5, count),
        };
        this.tileCache.set(key, tile);
        this.tilePromises.delete(key);
        if (this.tileCache.size > 220) {
          const oldest = this.tileCache.keys().next().value;
          this.tileCache.delete(oldest);
        }
        return tile;
      })
      .catch((error) => {
        this.tilePromises.delete(key);
        throw error;
      });
    this.tilePromises.set(key, promise);
    return promise;
  }

  // Column info from the most detailed cached tile at a world position.
  columnAt(x, z, maxLevel = this.map.levels - 1) {
    for (let level = 0; level <= maxLevel; level += 1) {
      const span = this.tileSpan(level);
      const tx = Math.floor(x / span);
      const tz = Math.floor(z / span);
      const tile = this.getTile(level, tx, tz);
      if (!tile) continue;
      const step = 1 << level;
      const px = Math.floor((x - tx * span) / step);
      const pz = Math.floor((z - tz * span) / step);
      const index = pz * this.map.tileSize + px;
      const block = tile.blocks[index];
      if (!block) return { missing: true, level };
      return {
        level,
        block,
        height: tile.heights[index],
        water: tile.water[index],
        biome: this.biomeByIndex[tile.biomes[index]] || null,
      };
    }
    return null;
  }
}

export async function loadWorld() {
  const response = await fetch("data/world.json");
  if (!response.ok) throw new Error(`No se pudo cargar data/world.json (${response.status}).`);
  const json = await response.json();
  if (!json.map?.tiles || !Array.isArray(json.blocks)) {
    throw new Error("data/world.json no tiene el formato esperado. Ejecuta scripts/build_data.py.");
  }
  return new World(json);
}
