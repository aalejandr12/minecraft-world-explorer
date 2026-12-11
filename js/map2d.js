// 2D map renderer: draws the surface tiles (top block or biome colours, with relief shading).

const BACKGROUND = "#0b100d";
const WATER = [52, 96, 196];

function hexToRgb(hex) {
  const value = parseInt(String(hex).replace("#", ""), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

export class Map2D {
  constructor(canvas, world, textures) {
    this.canvas = canvas;
    this.context = canvas.getContext("2d");
    this.world = world;
    this.textures = textures;
    this.centerX = (world.bounds.minX + world.bounds.maxX) / 2;
    this.centerZ = (world.bounds.minZ + world.bounds.maxZ) / 2;
    this.zoom = 0.1;
    this.minZoom = 1 / 48;
    this.maxZoom = 12;
    this.layer = "biomes";
    this.hillshade = true;
    this.showGrid = true;
    this.highlightBiome = null;
    this.rendered = new Map();
    this.frame = 0;
    this.overlay = null;
    this.biomeColors = [[0, 0, 0], ...world.biomes.map((biome) => hexToRgb(biome.color))];
    this.oceanLike = new Set([0, ...world.biomes
      .map((biome, index) => (/ocean|river|beach|shore/.test(biome.key) ? index + 1 : -1))
      .filter((index) => index >= 0)]);
    this.resize();
  }

  resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const width = this.canvas.clientWidth || 1;
    const height = this.canvas.clientHeight || 1;
    this.ratio = ratio;
    this.width = width;
    this.height = height;
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(height * ratio);
    this.requestDraw();
  }

  fitWorld() {
    const { minX, maxX, minZ, maxZ } = this.world.bounds;
    this.centerX = (minX + maxX) / 2;
    this.centerZ = (minZ + maxZ) / 2;
    this.zoom = Math.min(this.width / (maxX - minX), this.height / (maxZ - minZ)) * 0.92;
    this.minZoom = Math.min(this.zoom * 0.5, 1 / 48);
    this.requestDraw();
  }

  worldToScreen(x, z) {
    return [(x - this.centerX) * this.zoom + this.width / 2, (z - this.centerZ) * this.zoom + this.height / 2];
  }

  screenToWorld(px, py) {
    return [(px - this.width / 2) / this.zoom + this.centerX, (py - this.height / 2) / this.zoom + this.centerZ];
  }

  panBy(dx, dy) {
    this.centerX -= dx / this.zoom;
    this.centerZ -= dy / this.zoom;
    this.requestDraw();
  }

  zoomAt(factor, px = this.width / 2, py = this.height / 2) {
    const [wx, wz] = this.screenToWorld(px, py);
    this.zoom = Math.max(this.minZoom, Math.min(this.maxZoom, this.zoom * factor));
    this.centerX = wx - (px - this.width / 2) / this.zoom;
    this.centerZ = wz - (py - this.height / 2) / this.zoom;
    this.requestDraw();
  }

  visibleSpan() {
    return Math.min(this.width, this.height) / this.zoom;
  }

  setLayer(layer) {
    this.layer = layer;
    this.rendered.clear();
    this.requestDraw();
  }

  setHighlight(index) {
    this.highlightBiome = index;
    this.rendered.clear();
    this.requestDraw();
  }

  invalidate() {
    this.rendered.clear();
    this.requestDraw();
  }

  requestDraw() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }

  level() {
    const blocksPerPixel = 1 / (this.zoom * this.ratio);
    return Math.max(0, Math.min(this.world.map.levels - 1, Math.floor(Math.log2(Math.max(1, blocksPerPixel)))));
  }

  renderTile(tile) {
    const key = `${this.layer}|${this.highlightBiome}|${this.hillshade}|${this.textures.version}|${tile.level}/${tile.tx},${tile.tz}`;
    const cached = this.rendered.get(key);
    if (cached) return cached;
    const size = this.world.map.tileSize;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    const image = context.createImageData(size, size);
    const pixels = image.data;
    const { blocks, heights, water, biomes } = tile;
    const colors = this.textures.mapColors;
    const step = 1 << tile.level;
    const terrain = this.layer === "terrain";
    const highlight = this.highlightBiome;
    for (let row = 0; row < size; row += 1) {
      for (let column = 0; column < size; column += 1) {
        const index = row * size + column;
        const block = blocks[index];
        const target = index * 4;
        if (!block) { pixels[target + 3] = 0; continue; }
        const height = heights[index];
        const north = row > 0 && blocks[index - size] ? heights[index - size] : height;
        const west = column > 0 && blocks[index - 1] ? heights[index - 1] : height;
        const depth = water[index];
        let r; let g; let b;
        if (terrain) {
          r = colors[block * 3]; g = colors[block * 3 + 1]; b = colors[block * 3 + 2];
          if (depth > 0) {
            const clarity = Math.max(0, 0.42 - depth * 0.05);
            const dark = 1 - Math.min(depth, 24) / 60;
            r = (WATER[0] * (1 - clarity) + r * clarity) * dark;
            g = (WATER[1] * (1 - clarity) + g * clarity) * dark;
            b = (WATER[2] * (1 - clarity) + b * clarity) * dark;
          }
        } else {
          const color = this.biomeColors[biomes[index]] || [90, 90, 90];
          r = color[0]; g = color[1]; b = color[2];
          if (depth > 0 && !this.oceanLike.has(biomes[index])) {
            r = r * 0.45 + WATER[0] * 0.55; g = g * 0.45 + WATER[1] * 0.55; b = b * 0.45 + WATER[2] * 0.55;
          }
        }
        if (this.hillshade && depth === 0) {
          const slope = ((height - north) + (height - west) * 0.6) / step;
          const shade = terrain
            ? Math.max(0.72, Math.min(1.22, 1 + slope * 0.07))
            : Math.max(0.84, Math.min(1.12, 1 + slope * 0.035));
          r *= shade; g *= shade; b *= shade;
        }
        if (highlight !== null && biomes[index] !== highlight) {
          const gray = (r + g + b) / 3;
          r = gray * 0.32 + 6; g = gray * 0.32 + 9; b = gray * 0.32 + 8;
        }
        pixels[target] = r; pixels[target + 1] = g; pixels[target + 2] = b; pixels[target + 3] = 255;
      }
    }
    context.putImageData(image, 0, 0);
    this.rendered.set(key, canvas);
    if (this.rendered.size > 260) this.rendered.delete(this.rendered.keys().next().value);
    return canvas;
  }

  drawLevel(level, context, fallbackOnly = false) {
    const span = this.world.tileSpan(level);
    const [minX, minZ] = this.screenToWorld(0, 0);
    const [maxX, maxZ] = this.screenToWorld(this.width, this.height);
    let missing = false;
    for (let tz = Math.floor(minZ / span); tz <= Math.floor(maxZ / span); tz += 1) {
      for (let tx = Math.floor(minX / span); tx <= Math.floor(maxX / span); tx += 1) {
        if (!this.world.hasTile(level, tx, tz)) continue;
        const tile = this.world.getTile(level, tx, tz);
        if (!tile) {
          missing = true;
          if (!fallbackOnly) {
            this.world.loadTile(level, tx, tz).then(() => this.requestDraw()).catch((error) => console.error(error));
          }
          continue;
        }
        const [sx, sy] = this.worldToScreen(tx * span, tz * span);
        const size = span * this.zoom;
        context.drawImage(this.renderTile(tile), sx, sy, size, size);
      }
    }
    return missing;
  }

  draw() {
    const context = this.context;
    context.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    context.fillStyle = BACKGROUND;
    context.fillRect(0, 0, this.width, this.height);
    context.imageSmoothingEnabled = false;
    const level = this.level();
    // Draw coarser cached levels first so the map never flashes while detail loads.
    for (let coarse = this.world.map.levels - 1; coarse > level; coarse -= 1) this.drawLevel(coarse, context, true);
    this.drawLevel(level, context);
    if (this.showGrid && this.zoom >= 1.5) this.drawGrid(context);
    this.overlay?.(context);
  }

  drawGrid(context) {
    const [minX, minZ] = this.screenToWorld(0, 0);
    const [maxX, maxZ] = this.screenToWorld(this.width, this.height);
    context.save();
    context.strokeStyle = "rgba(0, 0, 0, .18)";
    context.lineWidth = 1;
    context.beginPath();
    for (let x = Math.floor(minX / 16) * 16; x <= maxX; x += 16) {
      const [sx] = this.worldToScreen(x, 0);
      context.moveTo(Math.round(sx) + 0.5, 0);
      context.lineTo(Math.round(sx) + 0.5, this.height);
    }
    for (let z = Math.floor(minZ / 16) * 16; z <= maxZ; z += 16) {
      const [, sy] = this.worldToScreen(0, z);
      context.moveTo(0, Math.round(sy) + 0.5);
      context.lineTo(this.width, Math.round(sy) + 0.5);
    }
    context.stroke();
    context.restore();
  }

  snapshot() {
    return this.canvas.toDataURL("image/png");
  }
}
