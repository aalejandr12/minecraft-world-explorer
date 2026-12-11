// Block textures: vanilla ones come from Mojang's official bedrock-samples repository
// (pinned to the world's version); add-on blocks use their average colours, or their real
// textures when the user opens the server ZIP locally (nothing is uploaded).

import { CLASS, SHAPE } from "./data.js";
import { ZipReader } from "./zip.js";

const TILE = 16;
const CACHE_NAME = "tacho-world2-textures-v1";
const ADDON_CACHE_PREFIX = "addon-texture/";
const GRASS_TINT = [145, 189, 89];
const FOLIAGE_TINT = [119, 171, 47];
const WATER_TINT = [63, 118, 228];
const FACE_NAMES = ["up", "down", "north", "south", "west", "east"];

const BLOCK_ALIASES = {
  grass_block: "grass",
  flowing_water: "water",
  flowing_lava: "lava",
  lit_redstone_ore: "redstone_ore",
  lit_deepslate_redstone_ore: "deepslate_redstone_ore",
  lit_furnace: "furnace",
  lit_smoker: "smoker",
  lit_blast_furnace: "blast_furnace",
  lit_pumpkin: "lit_pumpkin",
  wall_banner: "standing_banner",
};

const GRASS_TINTED = new Set([
  "grass_block", "short_grass", "tall_grass", "fern", "large_fern", "bush", "reeds", "sugar_cane",
]);
const FOLIAGE_TINTED = {
  oak_leaves: FOLIAGE_TINT, jungle_leaves: FOLIAGE_TINT, acacia_leaves: FOLIAGE_TINT,
  dark_oak_leaves: FOLIAGE_TINT, mangrove_leaves: [141, 177, 39], vine: FOLIAGE_TINT,
  birch_leaves: [128, 167, 85], spruce_leaves: [97, 153, 97], waterlily: [32, 128, 48],
  leaves: FOLIAGE_TINT, leaves2: FOLIAGE_TINT,
};

function stripJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    let out = "";
    let inString = false;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        out += char;
        if (char === "\\") { out += text[index + 1]; index += 1; } else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') { inString = true; out += char; continue; }
      if (char === "/" && text[index + 1] === "/") {
        const end = text.indexOf("\n", index);
        index = end < 0 ? text.length : end - 1;
        continue;
      }
      if (char === "/" && text[index + 1] === "*") {
        const end = text.indexOf("*/", index + 2);
        index = end < 0 ? text.length : end + 1;
        continue;
      }
      out += char;
    }
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
  }
}

async function cachedFetch(url) {
  let cache = null;
  try {
    cache = await caches.open(CACHE_NAME);
    const hit = await cache.match(url);
    if (hit) return hit;
  } catch {
    cache = null;
  }
  const response = await fetch(url, { mode: "cors" });
  if (response.ok && cache) {
    try { await cache.put(url, response.clone()); } catch { /* storage full or unavailable */ }
  }
  return response;
}

export function decodeTga(buffer) {
  const data = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const idLength = data[0];
  const colorMapType = data[1];
  const type = data[2];
  const colorMapLength = view.getUint16(5, true);
  const colorMapDepth = data[7];
  const width = view.getUint16(12, true);
  const height = view.getUint16(14, true);
  const bpp = data[16];
  const descriptor = data[17];
  if (![2, 3, 10, 11].includes(type) || colorMapType) throw new Error(`TGA no soportado (tipo ${type})`);
  let offset = 18 + idLength + colorMapLength * Math.ceil(colorMapDepth / 8);
  const bytes = bpp >> 3;
  const pixels = new Uint8ClampedArray(width * height * 4);
  const total = width * height;
  const readPixel = (target) => {
    if (bytes === 1) {
      const value = data[offset];
      pixels[target] = value; pixels[target + 1] = value; pixels[target + 2] = value; pixels[target + 3] = 255;
    } else {
      pixels[target] = data[offset + 2];
      pixels[target + 1] = data[offset + 1];
      pixels[target + 2] = data[offset];
      pixels[target + 3] = bytes === 4 ? data[offset + 3] : 255;
    }
    offset += bytes;
  };
  if (type === 2 || type === 3) {
    for (let index = 0; index < total; index += 1) readPixel(index * 4);
  } else {
    let index = 0;
    while (index < total) {
      const header = data[offset];
      offset += 1;
      const count = (header & 0x7f) + 1;
      if (header & 0x80) {
        const start = index * 4;
        readPixel(start);
        for (let repeat = 1; repeat < count && index + repeat < total; repeat += 1) {
          pixels.copyWithin((index + repeat) * 4, start, start + 4);
        }
      } else {
        for (let repeat = 0; repeat < count && index + repeat < total; repeat += 1) readPixel((index + repeat) * 4);
      }
      index += count;
    }
  }
  if (!(descriptor & 0x20)) {
    const row = width * 4;
    const swap = new Uint8ClampedArray(row);
    for (let y = 0; y < height >> 1; y += 1) {
      const top = y * row;
      const bottom = (height - 1 - y) * row;
      swap.set(pixels.subarray(top, top + row));
      pixels.copyWithin(top, bottom, bottom + row);
      pixels.set(swap, bottom);
    }
  }
  return { width, height, pixels };
}

function toTile(width, height, pixels) {
  // First animation frame (top square), resampled to 16 x 16 with box filtering.
  const size = Math.min(width, height);
  const out = new Uint8ClampedArray(TILE * TILE * 4);
  const scale = size / TILE;
  for (let y = 0; y < TILE; y += 1) {
    for (let x = 0; x < TILE; x += 1) {
      let r = 0; let g = 0; let b = 0; let a = 0; let weight = 0;
      const x0 = Math.floor(x * scale);
      const y0 = Math.floor(y * scale);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * scale));
      const y1 = Math.max(y0 + 1, Math.floor((y + 1) * scale));
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const source = (sy * width + sx) * 4;
          const alpha = pixels[source + 3];
          r += pixels[source] * alpha; g += pixels[source + 1] * alpha; b += pixels[source + 2] * alpha;
          a += alpha; weight += 1;
        }
      }
      const target = (y * TILE + x) * 4;
      if (a > 0) {
        out[target] = r / a; out[target + 1] = g / a; out[target + 2] = b / a;
      }
      out[target + 3] = a / weight;
    }
  }
  return out;
}

async function decodeImage(blob, isTga) {
  if (isTga) {
    const image = decodeTga(await blob.arrayBuffer());
    return toTile(image.width, image.height, image.pixels);
  }
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0);
  const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
  bitmap.close?.();
  return toTile(canvas.width, canvas.height, pixels);
}

function averageColor(tile) {
  let r = 0; let g = 0; let b = 0; let weight = 0;
  for (let index = 0; index < tile.length; index += 4) {
    const alpha = tile[index + 3];
    if (alpha < 24) continue;
    r += tile[index] * alpha; g += tile[index + 1] * alpha; b += tile[index + 2] * alpha; weight += alpha;
  }
  return weight ? [r / weight, g / weight, b / weight] : null;
}

function saturation([r, g, b]) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max ? (max - min) / max : 0;
}

function hashColor(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  return [90 + (hash & 0x5f), 90 + ((hash >> 8) & 0x5f), 80 + ((hash >> 16) & 0x4f)];
}

function parseHex(hex) {
  const value = parseInt(String(hex).replace("#", "").slice(0, 6), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function proceduralTile(color, shape, seed) {
  const tile = new Uint8ClampedArray(TILE * TILE * 4);
  let state = seed >>> 0 || 1;
  const random = () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return ((state >>> 0) % 1000) / 1000;
  };
  for (let y = 0; y < TILE; y += 1) {
    for (let x = 0; x < TILE; x += 1) {
      const index = (y * TILE + x) * 4;
      const shade = 0.84 + random() * 0.3;
      let alpha = 255;
      if (shape === SHAPE.CROSS) {
        const blade = (x * 7 + seed) % 5 === 0 || (x * 3 + seed) % 7 === 0;
        alpha = blade && y > (x * 13 + seed) % 9 ? 255 : 0;
      } else if (shape === SHAPE.LEAVES && random() < 0.22) {
        alpha = 0;
      }
      tile[index] = color[0] * shade; tile[index + 1] = color[1] * shade; tile[index + 2] = color[2] * shade;
      tile[index + 3] = alpha;
    }
  }
  return tile;
}

export class TextureManager {
  constructor(world) {
    this.world = world;
    this.base = world.json.textures.base;
    const count = world.blocks.length;
    this.count = count;
    this.layers = [new Uint8ClampedArray(TILE * TILE * 4).fill(255)];
    this.layerByKey = new Map();
    this.faceLayer = new Uint16Array(count * 6);
    this.faceTint = new Uint8Array(count * 6 * 3).fill(255);
    this.shape = new Uint8Array(count);
    this.opaque = new Uint8Array(count);
    this.waterish = new Uint8Array(count);
    this.thinHeight = new Float32Array(count);
    this.mapColors = new Uint8Array(count * 3);
    this.unresolved = [];
    this.addonSlots = [];
    this.addonTexturesLoaded = false;
    this.version = 0;
  }

  async init(onProgress = () => {}) {
    const blocks = this.world.blocks;
    let vanillaBlocks = {};
    let terrain = {};
    try {
      const [blocksResponse, terrainResponse] = await Promise.all([
        cachedFetch(`${this.base}blocks.json`),
        cachedFetch(`${this.base}textures/terrain_texture.json`),
      ]);
      vanillaBlocks = stripJson(await blocksResponse.text());
      terrain = stripJson(await terrainResponse.text()).texture_data || {};
    } catch (error) {
      console.warn("No se pudieron cargar las definiciones de texturas de Mojang; se usarán colores.", error);
    }

    const requests = new Map();
    const blockFaces = [];
    for (let gid = 0; gid < blocks.length; gid += 1) {
      const block = blocks[gid];
      this.shape[gid] = block.shape ?? SHAPE.CUBE;
      this.opaque[gid] = block.shape === SHAPE.CUBE ? 1 : 0;
      this.waterish[gid] = block.class === CLASS.WATER || block.wl ? 1 : 0;
      if (block.shape === SHAPE.THIN) {
        const match = /\[h(\d)\]/.exec(block.key);
        this.thinHeight[gid] = match ? (Number(match[1]) + 1) / 8 : 1 / 16;
      }
      const name = block.name.split(":")[1] || block.name;
      const namespace = block.name.split(":")[0];
      const faces = new Array(6).fill(null);
      if (namespace === "minecraft" && block.shape !== SHAPE.NONE) {
        const entry = vanillaBlocks[name] || vanillaBlocks[BLOCK_ALIASES[name]] || null;
        let textures = entry?.textures;
        if (!entry && terrain[name]) textures = name;
        if (textures) {
          for (let face = 0; face < 6; face += 1) {
            const faceName = FACE_NAMES[face];
            let short = typeof textures === "string" ? textures
              : textures[faceName] || (face >= 2 ? textures.side : null) || textures.side || textures.up || textures.down;
            if (!short) continue;
            let item = terrain[short]?.textures;
            if (Array.isArray(item)) item = item[0];
            let path = typeof item === "string" ? item : item?.path;
            if (!path) continue;
            const overlay = typeof item === "object" && item?.overlay_color ? GRASS_TINT : null;
            const key = `v:${path}${overlay ? "+o" : ""}`;
            requests.set(key, { kind: "vanilla", path, overlay });
            faces[face] = key;
          }
        } else if (block.class !== CLASS.AIR) {
          this.unresolved.push(block.name);
        }
      }
      blockFaces.push(faces);
    }

    // Download the vanilla textures in parallel (cached by the browser afterwards).
    const entries = [...requests.entries()];
    let done = 0;
    const results = new Map();
    const worker = async () => {
      while (entries.length) {
        const [key, request] = entries.pop();
        try {
          let response = await cachedFetch(`${this.base}${request.path}.png`);
          let tga = false;
          if (!response.ok) {
            response = await cachedFetch(`${this.base}${request.path}.tga`);
            tga = true;
          }
          if (response.ok) {
            const tile = await decodeImage(await response.blob(), tga);
            if (request.overlay) {
              for (let index = 0; index < tile.length; index += 4) {
                const mask = 1 - tile[index + 3] / 255;
                for (let channel = 0; channel < 3; channel += 1) {
                  tile[index + channel] *= 1 - mask + mask * request.overlay[channel] / 255;
                }
                tile[index + 3] = 255;
              }
            }
            results.set(key, tile);
          }
        } catch (error) {
          console.debug("Textura no disponible", request.path, error);
        }
        done += 1;
        if (done % 20 === 0) onProgress(done, requests.size);
      }
    };
    await Promise.all(Array.from({ length: 12 }, worker));
    onProgress(requests.size, requests.size);

    // Assign texture layers, tints and map colours.
    for (let gid = 0; gid < blocks.length; gid += 1) {
      const block = blocks[gid];
      const name = block.name.split(":")[1] || block.name;
      const isVanilla = block.name.startsWith("minecraft:");
      const faces = blockFaces[gid];
      let topColor = null;
      const tint = GRASS_TINTED.has(name) ? GRASS_TINT : FOLIAGE_TINTED[name] || null;
      if (block.class === CLASS.WATER) {
        for (let face = 0; face < 6; face += 1) this.setTint(gid, face, WATER_TINT);
      }
      if (isVanilla && faces.some(Boolean)) {
        for (let face = 0; face < 6; face += 1) {
          const key = faces[face] || faces[0] || faces.find(Boolean);
          const tile = results.get(key);
          if (!tile) continue;
          this.faceLayer[gid * 6 + face] = this.layerFor(key, tile);
          const faceTint = tint && !(name === "grass_block" && face !== 0) ? tint : null;
          if (faceTint) this.setTint(gid, face, faceTint);
          if (face === 0) {
            const average = averageColor(tile);
            if (average) topColor = faceTint ? average.map((value, channel) => value * faceTint[channel] / 255) : average;
          }
        }
      }
      if (!isVanilla || !faces.some((key) => key && results.has(key))) {
        this.assignAddonOrFallback(gid, block, tint);
        topColor = topColor || this.fallbackColor(block);
      }
      if (block.class === CLASS.WATER) topColor = WATER_TINT;
      if (block.class === CLASS.LAVA) topColor = [212, 96, 22];
      topColor = topColor || this.fallbackColor(block);
      this.mapColors.set(topColor.map((value) => Math.max(0, Math.min(255, Math.round(value)))), gid * 3);
    }
    if (this.unresolved.length) console.info("Bloques sin textura vanilla:", this.unresolved);
    await this.restoreAddonTextures();
    this.version += 1;
  }

  fallbackColor(block) {
    if (block.map) return parseHex(block.map);
    const colors = block.colors ? Object.values(block.colors) : [];
    if (colors.length) {
      const preferred = block.colors.up || block.colors["*"] || colors[0];
      let color = preferred.slice();
      if ((block.class === CLASS.FOLIAGE || block.shape === SHAPE.CROSS) && saturation(color) < 0.1) {
        color = color.map((value, channel) => value * FOLIAGE_TINT[channel] / 255);
      }
      return color;
    }
    return hashColor(block.name);
  }

  setTint(gid, face, rgb) {
    this.faceTint.set(rgb, (gid * 6 + face) * 3);
  }

  layerFor(key, tile) {
    let layer = this.layerByKey.get(key);
    if (layer === undefined) {
      layer = this.layers.length;
      this.layers.push(tile);
      this.layerByKey.set(key, layer);
    }
    return layer;
  }

  assignAddonOrFallback(gid, block, tint) {
    const colors = block.colors || {};
    const faceColor = (faceName) => {
      const value = colors[faceName] || (faceName !== "up" && faceName !== "down" ? colors.side : null) ||
        colors["*"] || Object.values(colors)[0];
      if (value) {
        let color = value.slice();
        if ((block.class === CLASS.FOLIAGE || block.shape === SHAPE.CROSS) && saturation(color) < 0.1) {
          color = color.map((channel, index) => channel * (tint || FOLIAGE_TINT)[index] / 255);
        }
        return color;
      }
      return this.fallbackColor(block);
    };
    const texPaths = block.tex || {};
    for (let face = 0; face < 6; face += 1) {
      const faceName = FACE_NAMES[face];
      const color = faceColor(faceName);
      const path = texPaths[faceName] || (face >= 2 ? texPaths.side : null) || texPaths["*"] || Object.values(texPaths)[0];
      // One layer per add-on texture file (or per colour and shape when there is none): GPUs
      // usually allow only 2048 layers in a texture array.
      const quantized = color.map((value) => Math.round(value / 8) * 8).join(",");
      const key = path ? `a:${path}:${block.shape}` : `p:${block.shape}:${quantized}`;
      const seed = [...key].reduce((total, char) => total * 31 + char.charCodeAt(0), 7) >>> 0;
      const layer = this.layerByKey.get(key) ?? this.layerFor(key, proceduralTile(color, block.shape, seed));
      this.faceLayer[gid * 6 + face] = layer;
      if (path) this.addonSlots.push({ layer, path, gid, face, shape: block.shape, block });
    }
  }

  atlasData(maxLayers = Infinity) {
    const depth = Math.min(this.layers.length, maxLayers);
    if (depth < this.layers.length) {
      console.warn(`El atlas tiene ${this.layers.length} texturas y la GPU admite ${maxLayers}; se recorta.`);
    }
    const data = new Uint8Array(TILE * TILE * 4 * depth);
    for (let index = 0; index < depth; index += 1) data.set(this.layers[index], index * TILE * TILE * 4);
    return { data, width: TILE, height: TILE, depth };
  }

  blockTable() {
    return {
      shape: this.shape,
      opaque: this.opaque,
      waterish: this.waterish,
      thinHeight: this.thinHeight,
      faceLayer: this.faceLayer,
      faceTint: this.faceTint,
    };
  }

  blockInfo(gid) {
    return this.world.blocks[gid] || null;
  }

  addonTextureCount() {
    return new Set(this.addonSlots.map((slot) => slot.path)).size;
  }

  applyAddonTile(slot, tile) {
    const block = slot.block;
    const average = averageColor(tile);
    let pixels = tile;
    if (average && saturation(average) < 0.1 && (block.class === CLASS.FOLIAGE || block.shape === SHAPE.CROSS)) {
      this.setTint(slot.gid, slot.face, FOLIAGE_TINT);
    }
    this.layers[slot.layer] = pixels;
  }

  async restoreAddonTextures() {
    if (!this.addonSlots.length) return false;
    let cache;
    try { cache = await caches.open(CACHE_NAME); } catch { return false; }
    const tiles = new Map();
    for (const path of new Set(this.addonSlots.map((slot) => slot.path))) {
      const hit = await cache.match(new URL(ADDON_CACHE_PREFIX + path, location.href).href);
      if (!hit) continue;
      try {
        tiles.set(path, await decodeImage(await hit.blob(), path.endsWith(".tga")));
      } catch { /* ignore broken cache entries */ }
    }
    for (const slot of this.addonSlots) {
      const tile = tiles.get(slot.path);
      if (tile) this.applyAddonTile(slot, tile);
    }
    this.addonTexturesLoaded = tiles.size > 0;
    return tiles.size > 0;
  }

  async loadAddonZip(file, onProgress = () => {}) {
    const zip = await ZipReader.open(file);
    const paths = [...new Set(this.addonSlots.map((slot) => slot.path))];
    let cache = null;
    try { cache = await caches.open(CACHE_NAME); } catch { cache = null; }
    const tiles = new Map();
    let done = 0;
    for (const path of paths) {
      const blob = await zip.read(path);
      if (blob) {
        try {
          tiles.set(path, await decodeImage(blob, path.endsWith(".tga")));
          if (cache) await cache.put(new URL(ADDON_CACHE_PREFIX + path, location.href).href, new Response(blob));
        } catch (error) {
          console.debug("Textura de add-on no legible", path, error);
        }
      }
      done += 1;
      if (done % 25 === 0) onProgress(done, paths.length);
    }
    for (const slot of this.addonSlots) {
      const tile = tiles.get(slot.path);
      if (tile) this.applyAddonTile(slot, tile);
    }
    this.addonTexturesLoaded = tiles.size > 0;
    this.version += 1;
    return { found: tiles.size, total: paths.length };
  }

  async forgetAddonTextures() {
    try {
      const cache = await caches.open(CACHE_NAME);
      const keys = await cache.keys();
      await Promise.all(keys.filter((request) => request.url.includes(ADDON_CACHE_PREFIX)).map((request) => cache.delete(request)));
    } catch { /* nothing cached */ }
  }
}
