// Builds chunk meshes for the 3D view from data/voxels regions.

const SHAPE = {
  NONE: 0, CUBE: 1, CROSS: 2, WATER: 3, LAVA: 4, SLAB_BOTTOM: 5, SLAB_TOP: 6,
  THIN: 7, POST: 8, LEAVES: 9, GLASS: 10,
};
const BELOW = 0xffff;
const FACES = [
  // normal, the axis of the normal, and the four corners (in cube-local 0/1 coordinates)
  { n: [0, 1, 0], axis: 1, corners: [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]], shade: 1.0 },
  { n: [0, -1, 0], axis: 1, corners: [[0, 0, 1], [0, 0, 0], [1, 0, 0], [1, 0, 1]], shade: 0.5 },
  { n: [0, 0, -1], axis: 2, corners: [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]], shade: 0.8 },
  { n: [0, 0, 1], axis: 2, corners: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]], shade: 0.8 },
  { n: [-1, 0, 0], axis: 0, corners: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]], shade: 0.66 },
  { n: [1, 0, 0], axis: 0, corners: [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]], shade: 0.66 },
];
const AO_LEVELS = [0.5, 0.68, 0.84, 1.0];

let table = null;
let baseUrl = "";
let regionSize = 8;
let regionSet = new Set();
const chunks = new Map();
const regionPromises = new Map();
const regionOrder = [];

async function inflate(response) {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return new Response(response.body.pipeThrough(new DecompressionStream("deflate"))).arrayBuffer();
}

function loadRegion(rx, rz) {
  const key = `${rx},${rz}`;
  if (!regionSet.has(key)) return Promise.resolve();
  if (regionPromises.has(key)) return regionPromises.get(key);
  const promise = fetch(`${baseUrl}${rx}_${rz}.bin`).then(inflate).then((buffer) => {
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    let offset = 4;
    const count = view.getUint16(offset, true);
    offset += 2;
    for (let index = 0; index < count; index += 1) {
      const cx = view.getInt32(offset, true);
      const cz = view.getInt32(offset + 4, true);
      const yLo = view.getInt16(offset + 8, true);
      const ySize = view.getUint16(offset + 10, true);
      const paletteLength = view.getUint16(offset + 12, true);
      offset += 14;
      const palette = new Uint16Array(paletteLength);
      for (let entry = 0; entry < paletteLength; entry += 1) palette[entry] = view.getUint16(offset + entry * 2, true);
      offset += paletteLength * 2;
      const total = ySize * 256;
      const gids = new Uint16Array(total);
      if (paletteLength <= 256) {
        for (let cell = 0; cell < total; cell += 1) gids[cell] = palette[bytes[offset + cell]];
        offset += total;
      } else {
        for (let cell = 0; cell < total; cell += 1) gids[cell] = palette[view.getUint16(offset + cell * 2, true)];
        offset += total * 2;
      }
      chunks.set(`${cx},${cz}`, { cx, cz, yLo, ySize, gids, region: key });
    }
    regionOrder.push(key);
    if (regionOrder.length > 90) {
      const old = regionOrder.shift();
      regionPromises.delete(old);
      for (const [chunkKey, chunk] of chunks) if (chunk.region === old) chunks.delete(chunkKey);
    }
  }).catch((error) => {
    regionPromises.delete(key);
    throw error;
  });
  regionPromises.set(key, promise);
  return promise;
}

function ensureAround(cx, cz) {
  const needed = new Set();
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      needed.add(`${Math.floor((cx + dx) / regionSize)},${Math.floor((cz + dz) / regionSize)}`);
    }
  }
  return Promise.all([...needed].map((key) => {
    const [rx, rz] = key.split(",").map(Number);
    return loadRegion(rx, rz);
  }));
}

function blockAt(x, y, z) {
  const cx = Math.floor(x / 16);
  const cz = Math.floor(z / 16);
  const chunk = chunks.get(`${cx},${cz}`);
  if (!chunk) return 0;
  const localY = y - chunk.yLo;
  if (localY < 0) return BELOW;
  if (localY >= chunk.ySize) return 0;
  return chunk.gids[(localY * 16 + (z - cz * 16)) * 16 + (x - cx * 16)];
}

class Buffers {
  constructor() {
    this.position = [];
    this.uv = [];
    this.layer = [];
    this.tint = [];
    this.index = [];
    this.vertices = 0;
  }

  quad(points, uvs, layer, colors, flip = false) {
    const base = this.vertices;
    for (let corner = 0; corner < 4; corner += 1) {
      const point = points[corner];
      this.position.push(point[0], point[1], point[2]);
      this.uv.push(uvs[corner][0], uvs[corner][1]);
      this.layer.push(layer);
      const color = colors[corner];
      this.tint.push(color[0], color[1], color[2]);
    }
    if (flip) this.index.push(base + 1, base + 2, base + 3, base + 1, base + 3, base);
    else this.index.push(base, base + 1, base + 2, base, base + 2, base + 3);
    this.vertices += 4;
  }

  pack(transfer) {
    if (!this.vertices) return null;
    const result = {
      position: new Float32Array(this.position),
      uv: new Float32Array(this.uv),
      layer: new Float32Array(this.layer),
      tint: new Uint8Array(this.tint),
      index: this.vertices > 65535 ? new Uint32Array(this.index) : new Uint16Array(this.index),
    };
    transfer.push(result.position.buffer, result.uv.buffer, result.layer.buffer, result.tint.buffer, result.index.buffer);
    return result;
  }
}

function faceUv(face, x, y, z) {
  switch (face) {
    case 0: return [x, z];
    case 1: return [x, 1 - z];
    case 2: return [1 - x, 1 - y];
    case 3: return [x, 1 - y];
    case 4: return [z, 1 - y];
    default: return [1 - z, 1 - y];
  }
}

function meshChunk(cx, cz) {
  const chunk = chunks.get(`${cx},${cz}`);
  if (!chunk) return null;
  const { shape, opaque, waterish, thinHeight, faceLayer, faceTint } = table;
  const solid = new Buffers();
  const cutout = new Buffers();
  const water = new Buffers();
  const ox = cx * 16;
  const oz = cz * 16;
  const { yLo, ySize, gids } = chunk;

  const get = (x, y, z) => {
    if (x >= 0 && x < 16 && z >= 0 && z < 16) {
      const localY = y - yLo;
      if (localY < 0) return BELOW;
      if (localY >= ySize) return 0;
      return gids[(localY * 16 + z) * 16 + x];
    }
    return blockAt(ox + x, y, oz + z);
  };
  const isOpaque = (gid) => gid === BELOW || opaque[gid] === 1;
  const occludes = (gid) => gid === BELOW || opaque[gid] === 1 || shape[gid] === SHAPE.LEAVES;
  const color = (gid, face, light) => {
    const offset = (gid * 6 + face) * 3;
    return [
      Math.min(255, faceTint[offset] * light),
      Math.min(255, faceTint[offset + 1] * light),
      Math.min(255, faceTint[offset + 2] * light),
    ];
  };

  const box = (target, gid, x, y, z, x0, y0, z0, x1, y1, z1, cull, ao) => {
    for (let face = 0; face < 6; face += 1) {
      const definition = FACES[face];
      const [nx, ny, nz] = definition.n;
      const neighbour = get(x + nx, y + ny, z + nz);
      if (cull(face, neighbour)) continue;
      const points = [];
      const uvs = [];
      const colors = [];
      const levels = [];
      for (const corner of definition.corners) {
        const px = corner[0] ? x1 : x0;
        const py = corner[1] ? y1 : y0;
        const pz = corner[2] ? z1 : z0;
        points.push([x + px, y + py - 0, z + pz]);
        uvs.push(faceUv(face, px, py, pz));
        let level = 3;
        if (ao) {
          const axes = [0, 1, 2].filter((axis) => axis !== definition.axis);
          const sign = (axis) => (corner[axis] ? 1 : -1);
          const offset = (axis, amount) => [axis === 0 ? amount : 0, axis === 1 ? amount : 0, axis === 2 ? amount : 0];
          const a = offset(axes[0], sign(axes[0]));
          const b = offset(axes[1], sign(axes[1]));
          const side1 = occludes(get(x + nx + a[0], y + ny + a[1], z + nz + a[2])) ? 1 : 0;
          const side2 = occludes(get(x + nx + b[0], y + ny + b[1], z + nz + b[2])) ? 1 : 0;
          const corner3 = occludes(get(x + nx + a[0] + b[0], y + ny + a[1] + b[1], z + nz + a[2] + b[2])) ? 1 : 0;
          level = side1 && side2 ? 0 : 3 - (side1 + side2 + corner3);
        }
        levels.push(level);
        colors.push(color(gid, face, definition.shade * AO_LEVELS[level]));
      }
      const flip = levels[0] + levels[2] < levels[1] + levels[3];
      target.quad(points, uvs, faceLayer[gid * 6 + face], colors, flip);
    }
  };

  const yRealLo = yLo;
  for (let localY = 0; localY < ySize; localY += 1) {
    const y = yRealLo + localY;
    for (let z = 0; z < 16; z += 1) {
      for (let x = 0; x < 16; x += 1) {
        const gid = gids[(localY * 16 + z) * 16 + x];
        if (!gid) continue;
        const kind = shape[gid];
        if (kind === SHAPE.CUBE || kind === SHAPE.LEAVES || kind === SHAPE.GLASS) {
          const target = kind === SHAPE.CUBE ? solid : cutout;
          box(target, gid, x, y, z, 0, 0, 0, 1, 1, 1, (face, neighbour) => {
            if (isOpaque(neighbour)) return true;
            if ((kind === SHAPE.LEAVES || kind === SHAPE.GLASS) && neighbour === gid) return true;
            return false;
          }, kind !== SHAPE.GLASS);
        } else if (kind === SHAPE.SLAB_BOTTOM || kind === SHAPE.SLAB_TOP) {
          const low = kind === SHAPE.SLAB_TOP ? 0.5 : 0;
          box(solid, gid, x, y, z, 0, low, 0, 1, low + 0.5, 1, (face, neighbour) => {
            if (face === 0 && kind === SHAPE.SLAB_BOTTOM) return false;
            if (face === 1 && kind === SHAPE.SLAB_TOP) return false;
            return isOpaque(neighbour);
          }, false);
        } else if (kind === SHAPE.THIN) {
          const height = thinHeight[gid] || 0.0625;
          box(solid, gid, x, y, z, 0, 0, 0, 1, height, 1, (face, neighbour) => face !== 0 && isOpaque(neighbour), false);
        } else if (kind === SHAPE.POST) {
          box(solid, gid, x, y, z, 0.3125, 0, 0.3125, 0.6875, 1, 0.6875,
            (face, neighbour) => (face === 0 || face === 1) && isOpaque(neighbour), false);
        } else if (kind === SHAPE.CROSS) {
          const layer = faceLayer[gid * 6 + 2];
          const tint = color(gid, 2, 1);
          const colors = [tint, tint, tint, tint];
          const uvs = [[0, 1], [1, 1], [1, 0], [0, 0]];
          cutout.quad([[x + 0.15, y, z + 0.15], [x + 0.85, y, z + 0.85], [x + 0.85, y + 1, z + 0.85], [x + 0.15, y + 1, z + 0.15]], uvs, layer, colors);
          cutout.quad([[x + 0.15, y, z + 0.85], [x + 0.85, y, z + 0.15], [x + 0.85, y + 1, z + 0.15], [x + 0.15, y + 1, z + 0.85]], uvs, layer, colors);
        } else if (kind === SHAPE.LAVA) {
          const above = get(x, y + 1, z);
          const top = shape[above] === SHAPE.LAVA ? 1 : 0.875;
          box(solid, gid, x, y, z, 0, 0, 0, 1, top, 1, (face, neighbour) =>
            isOpaque(neighbour) || shape[neighbour] === SHAPE.LAVA, false);
        }
        if (waterish[gid]) {
          const above = get(x, y + 1, z);
          const top = waterish[above] ? 1 : 0.875;
          box(water, gid, x, y, z, 0, 0, 0, 1, top, 1, (face, neighbour) => {
            if (neighbour !== BELOW && waterish[neighbour]) return true;
            if (face === 0) return isOpaque(neighbour) && top === 1;
            return isOpaque(neighbour);
          }, false);
        }
      }
    }
  }
  const transfer = [];
  return {
    result: { cx, cz, solid: solid.pack(transfer), cutout: cutout.pack(transfer), water: water.pack(transfer) },
    transfer,
  };
}

self.onmessage = async (event) => {
  const message = event.data;
  if (message.type === "init") {
    table = message.table;
    baseUrl = message.baseUrl;
    regionSize = message.regionSize;
    regionSet = new Set(message.regions.map(([x, z]) => `${x},${z}`));
  } else if (message.type === "table") {
    table = message.table;
  } else if (message.type === "mesh") {
    try {
      await ensureAround(message.cx, message.cz);
      const meshed = meshChunk(message.cx, message.cz);
      if (!meshed) {
        self.postMessage({ type: "mesh", id: message.id, cx: message.cx, cz: message.cz, empty: true });
        return;
      }
      self.postMessage({ type: "mesh", id: message.id, ...meshed.result }, meshed.transfer);
    } catch (error) {
      self.postMessage({ type: "mesh", id: message.id, cx: message.cx, cz: message.cz, error: String(error) });
    }
  } else if (message.type === "block") {
    await ensureAround(Math.floor(message.x / 16), Math.floor(message.z / 16)).catch(() => {});
    const gid = blockAt(message.x, message.y, message.z);
    self.postMessage({ type: "block", id: message.id, gid: gid === BELOW ? 0 : gid });
  } else if (message.type === "surface") {
    await ensureAround(Math.floor(message.x / 16), Math.floor(message.z / 16)).catch(() => {});
    const cx = Math.floor(message.x / 16);
    const cz = Math.floor(message.z / 16);
    const chunk = chunks.get(`${cx},${cz}`);
    let height = null;
    if (chunk) {
      const lx = message.x - cx * 16;
      const lz = message.z - cz * 16;
      for (let localY = chunk.ySize - 1; localY >= 0; localY -= 1) {
        const gid = chunk.gids[(localY * 16 + lz) * 16 + lx];
        if (gid && table.shape[gid] !== SHAPE.NONE && table.shape[gid] !== SHAPE.CROSS) { height = chunk.yLo + localY; break; }
      }
    }
    self.postMessage({ type: "surface", id: message.id, height });
  }
};
