const TERRAIN_COLORS = {
  0: [17, 26, 22],
  1: [88, 132, 78],
  2: [46, 111, 121],
  3: [159, 133, 87],
  4: [168, 193, 184],
  5: [101, 111, 101],
  6: [62, 102, 69],
  7: [164, 174, 88],
};

const TERRAIN_LABELS = {
  1: "Vegetación",
  2: "Agua",
  3: "Arena",
  4: "Nieve / hielo",
  5: "Roca",
  6: "Follaje",
  7: "Bloque de add-on",
};

const ICONS = ["▥", "◈", "⌁", "✳", "▧", "⌂", "◇", "▦"];
const MAX_ZOOM = 32;
const ZOOM_FACTOR = 1.2;
const TERRAIN_DETAIL_DISTANCE = 450;
const mapCanvas = document.querySelector("#world-map");
const mapContext = mapCanvas.getContext("2d", { alpha: false });
const terrainCanvas = document.querySelector("#world-3d");
const terrainContext = terrainCanvas.getContext("2d", { alpha: false });
const mapSheet = document.querySelector("#map-sheet");
const mapViewport = document.querySelector("#map-viewport");
const mapEmpty = document.querySelector("#map-empty");
const addonList = document.querySelector("#addon-list");
const searchInput = document.querySelector("#addon-search");
let worldData;
let currentFilter = "all";
let zoom = 1;
let forceDepth = false;
let depthOverride = null;
let heights;
let terrain;
let present;
let baseMapImage;
let selectedLocation = null;
let activeTool = "biomes";
let showPins = true;
let showStructureMarkers = true;
let pins = [];
let pinStorageError = null;
let panX = 0;
let panY = 0;
let pointerStart = null;
let didDrag = false;
let cameraYaw = -0.62;
let cameraPitch = 0.78;
let cameraTarget = null;
let cameraPointer = null;
let terrainHitTiles = [];
let terrainRenderFrame = 0;

function decodeBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function decodeMap(map) {
  const heightBytes = decodeBase64(map.heights);
  const view = new DataView(heightBytes.buffer);
  heights = new Int16Array(map.width * map.height);
  for (let index = 0; index < heights.length; index += 1) {
    heights[index] = view.getInt16(index * 2, false);
  }
  terrain = decodeBase64(map.terrain);
  present = decodeBase64(map.present);
}

function shadeColor(color, amount) {
  return color.map((channel) => Math.max(0, Math.min(255, Math.round(channel * amount))));
}

function drawMap() {
  if (!worldData?.map) return;
  const { width, height, surfaceMinY, surfaceMaxY } = worldData.map;
  const image = mapContext.createImageData(width, height);
  const heightSpan = Math.max(1, surfaceMaxY - surfaceMinY);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const pixel = index * 4;
      if (!present[index]) {
        image.data[pixel] = 18;
        image.data[pixel + 1] = 27;
        image.data[pixel + 2] = 22;
        image.data[pixel + 3] = 255;
        continue;
      }

      const currentHeight = heights[index];
      const left = x > 0 && present[index - 1] ? heights[index - 1] : currentHeight;
      const above = y > 0 && present[index - width] ? heights[index - width] : currentHeight;
      const slope = (currentHeight - left) * 0.012 + (above - currentHeight) * 0.009;
      const relief = (currentHeight - surfaceMinY) / heightSpan;
      const light = Math.max(0.72, Math.min(1.2, 0.94 + slope + relief * 0.13));
      const color = shadeColor(TERRAIN_COLORS[terrain[index]] || TERRAIN_COLORS[0], light);
      image.data[pixel] = color[0];
      image.data[pixel + 1] = color[1];
      image.data[pixel + 2] = color[2];
      image.data[pixel + 3] = 255;
    }
  }

  mapCanvas.width = width;
  mapCanvas.height = height;
  mapContext.putImageData(image, 0, 0);
  baseMapImage = image;
  drawMapMarkers();
  document.querySelector("#chunk-count").textContent = worldData.map.chunkCount.toLocaleString("es-MX");
  document.querySelector("#height-range").textContent =
    `${surfaceMinY}–${surfaceMaxY}`;
  document.querySelector("#map-bounds").textContent =
    `X ${worldData.map.chunkOrigin.x * 16} … ${(worldData.map.chunkOrigin.x + width * worldData.map.chunkStep) * 16}  /  Z ${worldData.map.chunkOrigin.z * 16} … ${(worldData.map.chunkOrigin.z + height * worldData.map.chunkStep) * 16}`;
  const savedAreaPercent = worldData.map.sampledChunkCount / (width * height) * 100;
  document.querySelector("#map-coverage").textContent =
    `· ${savedAreaPercent.toLocaleString("es-MX", { maximumFractionDigits: 1 })}% DEL RECTÁNGULO CON DATOS`;
  const chunkUnit = worldData.map.chunkStep === 1 ? "CHUNK" : "CHUNKS";
  document.querySelector("#map-scale-label").textContent =
    `${worldData.map.chunkStep} ${chunkUnit} = ${worldData.map.chunkStep * 16} BLOQUES`;
  mapEmpty.hidden = true;
}

function renderTerrain3d() {
  if (!forceDepth || !worldData?.map || !terrainCanvas.clientWidth) return;
  const { width, height, chunkOrigin, chunkStep, surfaceMinY, surfaceMaxY } = worldData.map;
  const pixelRatio = cameraPointer ? 1 : Math.min(window.devicePixelRatio || 1, 1.5);
  const canvasWidth = terrainCanvas.clientWidth;
  const canvasHeight = terrainCanvas.clientHeight;
  terrainCanvas.width = Math.round(canvasWidth * pixelRatio);
  terrainCanvas.height = Math.round(canvasHeight * pixelRatio);
  terrainContext.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  terrainContext.fillStyle = "#121b16";
  terrainContext.fillRect(0, 0, canvasWidth, canvasHeight);

  const cosine = Math.cos(cameraYaw);
  const sine = Math.sin(cameraYaw);
  const pitchCosine = Math.cos(cameraPitch);
  const pitchSine = Math.sin(cameraPitch);
  const centerX = cameraTarget?.x ?? (width - 1) / 2;
  const centerZ = cameraTarget?.z ?? (height - 1) / 2;
  const verticalScale = chunkStep * 16;
  const maxElevation = Math.max(1, (surfaceMaxY - surfaceMinY) / verticalScale);
  const extentX = Math.abs(cosine) * width + Math.abs(sine) * height;
  const extentZ = Math.abs(sine) * width + Math.abs(cosine) * height;
  const projectedHeight = extentZ * pitchCosine + maxElevation * pitchSine;
  const scale = Math.min(canvasWidth * 0.88 / extentX, canvasHeight * 0.78 / projectedHeight) * zoom;
  const viewRadiusX = canvasWidth / Math.max(2 * scale, 0.001);
  const viewRadiusZ = canvasHeight / Math.max(2 * scale * pitchCosine, 0.001) +
    maxElevation * pitchSine / Math.max(pitchCosine, 0.001);
  const marginX = Math.abs(cosine) * viewRadiusX + Math.abs(sine) * viewRadiusZ + 2;
  const marginZ = Math.abs(sine) * viewRadiusX + Math.abs(cosine) * viewRadiusZ + 2;
  const minColumn = Math.max(0, Math.floor(centerX - marginX));
  const maxColumn = Math.min(width - 1, Math.ceil(centerX + marginX));
  const centerRow = height - 1 - centerZ;
  const minRow = Math.max(0, Math.floor(centerRow - marginZ));
  const maxRow = Math.min(height - 1, Math.ceil(centerRow + marginZ));
  const renderStride = Math.max(cameraPointer ? 2 : 1, Math.ceil(1.5 / scale));
  const project = (x, z, elevation) => {
    const centeredX = x - centerX;
    const centeredZ = z - centerZ;
    const rotatedX = centeredX * cosine - centeredZ * sine;
    const rotatedZ = centeredX * sine + centeredZ * cosine;
    return {
      x: canvasWidth / 2 + rotatedX * scale,
      y: canvasHeight * 0.53 + (rotatedZ * pitchCosine - elevation * pitchSine) * scale,
    };
  };
  const polygon = (points, color) => {
    terrainContext.beginPath();
    terrainContext.moveTo(points[0].x, points[0].y);
    for (let index = 1; index < points.length; index += 1) {
      terrainContext.lineTo(points[index].x, points[index].y);
    }
    terrainContext.closePath();
    terrainContext.fillStyle = color;
    terrainContext.fill();
  };
  const tiles = [];
  terrainHitTiles = [];

  const firstRow = Math.floor(minRow / renderStride) * renderStride;
  const firstColumn = Math.floor(minColumn / renderStride) * renderStride;
  for (let row = firstRow; row <= maxRow; row += renderStride) {
    for (let column = firstColumn; column <= maxColumn; column += renderStride) {
      const tileWidth = Math.min(renderStride, width - column);
      const tileHeight = Math.min(renderStride, height - row);
      const tileArea = tileWidth * tileHeight;
      let sampleCount = 0;
      let heightTotal = 0;
      let index = -1;

      for (let sampleRow = row; sampleRow < row + tileHeight; sampleRow += 1) {
        for (let sampleColumn = column; sampleColumn < column + tileWidth; sampleColumn += 1) {
          const sampleIndex = sampleRow * width + sampleColumn;
          if (!present[sampleIndex]) continue;
          if (index < 0) index = sampleIndex;
          sampleCount += 1;
          heightTotal += heights[sampleIndex];
        }
      }

      if (sampleCount < Math.ceil(tileArea / 2)) continue;
      const elevation = Math.max(0, (heightTotal / sampleCount - surfaceMinY) / verticalScale);
      const x = column + (tileWidth - 1) / 2;
      const z = height - 1 - (row + (tileHeight - 1) / 2);
      const left = column > 0 && present[index - 1] ? heights[index - 1] : heights[index];
      const above = row > 0 && present[index - width] ? heights[index - width] : heights[index];
      const slope = ((heights[index] - left) + (above - heights[index])) / verticalScale;
      const light = Math.max(0.7, Math.min(1.18, 0.92 + slope * 0.08 + elevation * 0.025));
      tiles.push({
        index,
        column,
        row,
        sampleColumn: index % width,
        sampleRow: Math.floor(index / width),
        tileWidth,
        tileHeight,
        x,
        z,
        elevation,
        depth: x * sine + z * cosine + elevation,
        color: shadeColor(TERRAIN_COLORS[terrain[index]] || TERRAIN_COLORS[0], light),
      });
    }
  }

  tiles.sort((first, second) => first.depth - second.depth);
  for (const tile of tiles) {
    const corners = [
      [tile.x - tile.tileWidth / 2, tile.z - tile.tileHeight / 2],
      [tile.x + tile.tileWidth / 2, tile.z - tile.tileHeight / 2],
      [tile.x + tile.tileWidth / 2, tile.z + tile.tileHeight / 2],
      [tile.x - tile.tileWidth / 2, tile.z + tile.tileHeight / 2],
    ];
    const points = corners.map(([cornerX, cornerZ]) =>
      project(cornerX, cornerZ, tile.elevation));
    for (let edge = 0; edge < 4; edge += 1) {
      const neighborColumn = tile.column + (edge === 1 ? tile.tileWidth : edge === 3 ? -tile.tileWidth : 0);
      const neighborRow = tile.row + (edge === 0 ? tile.tileHeight : edge === 2 ? -tile.tileHeight : 0);
      if (neighborColumn < 0 || neighborColumn >= width || neighborRow < 0 || neighborRow >= height) continue;
      const neighborIndex = neighborRow * width + neighborColumn;
      if (!present[neighborIndex] || heights[neighborIndex] >= heights[tile.index]) continue;
      const lower = Math.max(0, (heights[neighborIndex] - surfaceMinY) / verticalScale);
      const next = (edge + 1) % 4;
      const side = [
        points[edge],
        points[next],
        project(...corners[next], lower),
        project(...corners[edge], lower),
      ];
      polygon(side, `rgb(${shadeColor(tile.color, 0.58).join(",")})`);
    }
    polygon(points, `rgb(${tile.color.join(",")})`);
    if (scale >= 2) {
      terrainContext.lineWidth = 0.25;
      terrainContext.strokeStyle = "rgba(8, 14, 10, .22)";
      terrainContext.stroke();
    }
    terrainHitTiles.push({ column: tile.sampleColumn, row: tile.sampleRow, points });
  }

  const markers = [];
  if (showPins) markers.push(...pins);
  if (showStructureMarkers && Array.isArray(worldData.structures)) {
    markers.push(...worldData.structures);
  }
  if (selectedLocation) markers.push({ ...selectedLocation, kind: "selected" });
  for (const marker of markers) {
    const gridX = (marker.x / 16 - chunkOrigin.x) / chunkStep;
    const gridZ = (marker.z / 16 - chunkOrigin.z) / chunkStep;
    if (gridX < 0 || gridZ < 0 || gridX >= width || gridZ >= height) continue;
    const point = project(gridX, gridZ, Math.max(0, ((marker.y || surfaceMinY) - surfaceMinY) / verticalScale) + 0.15);
    terrainContext.beginPath();
    terrainContext.arc(point.x, point.y, marker.kind === "selected" ? 5 : 4, 0, Math.PI * 2);
    terrainContext.fillStyle = marker.kind === "structure" ? "#ffcf70" :
      marker.kind === "selected" ? "#c8f169" : "#f5f5e8";
    terrainContext.fill();
    terrainContext.lineWidth = 1.5;
    terrainContext.strokeStyle = "#18231d";
    terrainContext.stroke();
  }
}

function scheduleTerrainRender() {
  if (terrainRenderFrame) return;
  terrainRenderFrame = window.requestAnimationFrame(() => {
    terrainRenderFrame = 0;
    renderTerrain3d();
  });
}

function setDepthMode(enabled, manual = false) {
  if (manual) depthOverride = enabled;
  if (forceDepth === enabled) return;
  if (!worldData?.map) {
    forceDepth = enabled;
    mapViewport.classList.toggle("is-3d", forceDepth);
    document.querySelector("#view-toggle").setAttribute("aria-pressed", String(forceDepth));
    return;
  }
  const { width, height, chunkOrigin, chunkStep } = worldData.map;
  let target = null;
  if (enabled) {
    if (selectedLocation) {
      target = {
        x: (selectedLocation.x / 16 - chunkOrigin.x) / chunkStep,
        z: (selectedLocation.z / 16 - chunkOrigin.z) / chunkStep,
      };
    } else {
      const mapBounds = mapCanvas.getBoundingClientRect();
      const viewportBounds = mapViewport.getBoundingClientRect();
      if (mapBounds.width && mapBounds.height) {
        const centerColumn = (viewportBounds.left + viewportBounds.width / 2 - mapBounds.left) /
          mapBounds.width * width;
        const centerRow = (viewportBounds.top + viewportBounds.height / 2 - mapBounds.top) /
          mapBounds.height * height;
        target = {
          x: Math.max(0, Math.min(width - 1, centerColumn)),
          z: height - 1 - Math.max(0, Math.min(height - 1, centerRow)),
        };
      }
    }
  } else {
    target = cameraTarget || { x: (width - 1) / 2, z: (height - 1) / 2 };
  }
  if (enabled && target) target = nearestPresentTarget(target);
  forceDepth = enabled;
  mapViewport.classList.toggle("is-3d", forceDepth);
  if (target) {
    cameraTarget = target;
    if (!forceDepth) {
      centerOn({
        x: (chunkOrigin.x + target.x * chunkStep) * 16 + 8,
        z: (chunkOrigin.z + (height - 1 - target.z) * chunkStep) * 16 + 8,
      });
    }
  }
  document.querySelector("#view-toggle").setAttribute("aria-pressed", String(forceDepth));
  renderToolPanel(activeTool);
  drawMapMarkers();
  updateDepth();
}

function nearestPresentTarget(target) {
  const { width, height } = worldData.map;
  const targetRow = height - 1 - target.z;
  let nearest = target;
  let nearestDistance = Infinity;

  for (let index = 0; index < present.length; index += 1) {
    if (!present[index]) continue;
    const column = index % width;
    const row = Math.floor(index / width);
    const distance = (column - target.x) ** 2 + (row - targetRow) ** 2;
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = { x: column, z: height - 1 - row };
    }
  }
  return nearest;
}

function isInsidePolygon(point, polygon) {
  let inside = false;
  for (let index = 0, previous = polygon.length - 1; index < polygon.length; previous = index, index += 1) {
    const currentPoint = polygon[index];
    const previousPoint = polygon[previous];
    const crosses = (currentPoint.y > point.y) !== (previousPoint.y > point.y) &&
      point.x < ((previousPoint.x - currentPoint.x) * (point.y - currentPoint.y)) /
        (previousPoint.y - currentPoint.y) + currentPoint.x;
    if (crosses) inside = !inside;
  }
  return inside;
}

function selectTerrainAt(event) {
  if (didDrag) {
    didDrag = false;
    return;
  }
  const bounds = terrainCanvas.getBoundingClientRect();
  const point = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  for (let index = terrainHitTiles.length - 1; index >= 0; index -= 1) {
    const tile = terrainHitTiles[index];
    if (isInsidePolygon(point, tile.points)) {
      const location = getLocationAt(tile.column, tile.row);
      updateSelectedLocation(location);
      centerOn(location);
      return;
    }
  }
  document.querySelector("#surface-info").textContent = "Este chunk no tiene datos guardados.";
}

function drawMapMarkers() {
  if (!worldData?.map) return;
  if (baseMapImage) mapContext.putImageData(baseMapImage, 0, 0);
  const { width, height, chunkOrigin, chunkStep } = worldData.map;
  const markers = [];
  if (showPins) markers.push(...pins);
  if (showStructureMarkers && Array.isArray(worldData.structures)) {
    markers.push(...worldData.structures);
  }
  if (selectedLocation) markers.push({ ...selectedLocation, kind: "selected" });

  for (const marker of markers) {
    const x = ((marker.x / 16 - chunkOrigin.x) / chunkStep) * width;
    const y = (height - 1 - (marker.z / 16 - chunkOrigin.z) / chunkStep) * height;
    if (x < 0 || y < 0 || x >= width || y >= height) continue;
    mapContext.beginPath();
    mapContext.arc(x, y, 2.8, 0, Math.PI * 2);
    mapContext.fillStyle = marker.kind === "structure" ? "#ffcf70" :
      marker.kind === "selected" ? "#c8f169" : "#f5f5e8";
    mapContext.fill();
    mapContext.lineWidth = 1;
    mapContext.strokeStyle = "#18231d";
    mapContext.stroke();
  }
  scheduleTerrainRender();
}

function getLocationAt(x, y) {
  const chunkX = worldData.map.chunkOrigin.x + x * worldData.map.chunkStep;
  const chunkZ = worldData.map.chunkOrigin.z + (worldData.map.height - 1 - y) * worldData.map.chunkStep;
  const index = y * worldData.map.width + x;
  return {
    x: chunkX * 16 + 8,
    y: heights[index],
    z: chunkZ * 16 + 8,
    terrain: TERRAIN_LABELS[terrain[index]] || "Superficie",
  };
}

function centerOn(location) {
  if (forceDepth) {
    cameraTarget = {
      x: (location.x / 16 - worldData.map.chunkOrigin.x) / worldData.map.chunkStep,
      z: (location.z / 16 - worldData.map.chunkOrigin.z) / worldData.map.chunkStep,
    };
    scheduleTerrainRender();
    return;
  }
  const canvasBounds = mapCanvas.getBoundingClientRect();
  const viewportBounds = mapViewport.getBoundingClientRect();
  const pointX = canvasBounds.left + ((location.x / 16 - worldData.map.chunkOrigin.x) /
    (worldData.map.width * worldData.map.chunkStep)) * canvasBounds.width;
  const pointY = canvasBounds.top + (1 - (location.z / 16 - worldData.map.chunkOrigin.z) /
    (worldData.map.height * worldData.map.chunkStep)) * canvasBounds.height;
  panX += viewportBounds.left + viewportBounds.width / 2 - pointX;
  panY += viewportBounds.top + viewportBounds.height / 2 - pointY;
  mapSheet.style.setProperty("--map-x", `${panX}px`);
  mapSheet.style.setProperty("--map-y", `${panY}px`);
}

function updateSelectedLocation(location) {
  selectedLocation = location;
  document.querySelector("#coordinates").innerHTML =
    `X <b>${location.x.toLocaleString("es-MX")}</b> <span>/</span> Z <b>${location.z.toLocaleString("es-MX")}</b>`;
  document.querySelector("#surface-info").textContent =
    `Y ${location.y} · ${location.terrain}`;
  document.querySelector("#copy-coordinates").disabled = false;
  document.querySelector("#save-pin").disabled = false;
  drawMapMarkers();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function renderAddons() {
  if (!worldData) return;
  const query = searchInput.value.trim().toLocaleLowerCase();
  const visible = worldData.addons.filter((addon) => {
    const matchesText = addon.name.toLocaleLowerCase().includes(query);
    const matchesType = currentFilter === "all" || addon.types.includes(currentFilter);
    return matchesText && matchesType;
  });

  if (!visible.length) {
    addonList.innerHTML = `<div class="empty-state"><strong>No encontramos add-ons</strong><span>Prueba otra búsqueda o filtro.</span></div>`;
    return;
  }

  addonList.innerHTML = visible.map((addon, index) => {
    const typeLabel = addon.types.length > 1
      ? "Comportamiento + recursos"
      : addon.types[0] === "behavior" ? "Comportamiento" : "Recursos";
    const version = addon.versions.length ? `v${escapeHtml(addon.versions[0])}` : "Activo";
    const icon = ICONS[(index + addon.name.length) % ICONS.length];
    return `<article class="addon-card">
      <span class="addon-icon" aria-hidden="true">${icon}</span>
      <span class="addon-info"><strong title="${escapeHtml(addon.name)}">${escapeHtml(addon.name)}</strong><small>${typeLabel} · ${version}</small></span>
      <span class="addon-badge">ACTIVO</span>
    </article>`;
  }).join("");
}

function renderPinsList() {
  const list = document.querySelector("#saved-pins");
  if (!list) return;
  if (!pins.length) {
    list.innerHTML = `<p class="tool-note">Todavía no guardas ubicaciones. Selecciona un punto del mapa y pulsa “Guardar pin”.</p>`;
    return;
  }
  list.innerHTML = pins.map((pin, index) => `
    <div class="saved-pin">
      <button type="button" class="pin-go" data-pin-index="${index}">
        <strong>${escapeHtml(pin.name)}</strong>
        <small>X ${pin.x.toLocaleString("es-MX")} · Z ${pin.z.toLocaleString("es-MX")}</small>
      </button>
      <button type="button" class="pin-remove" data-pin-index="${index}" aria-label="Eliminar ${escapeHtml(pin.name)}">×</button>
    </div>
  `).join("");
}

function renderToolPanel(tool) {
  const panel = document.querySelector("#tool-panel");
  activeTool = tool;
  document.querySelectorAll(".map-tool").forEach((button) => {
    const active = button.dataset.tool === tool;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  if (tool === "biomes") {
    panel.hidden = true;
    panel.innerHTML = "";
    return;
  }

  panel.hidden = false;
  if (!worldData) {
    panel.innerHTML = `<p class="tool-note">Cargando datos del mundo…</p>`;
    return;
  }
  if (tool === "structures") {
    const generationPacks = worldData.addons.filter((addon) =>
      /structure|biome|cave|dimension|ocean|better on bedrock/i.test(addon.name));
    const structures = Array.isArray(worldData.structures) ? worldData.structures : [];
    panel.innerHTML = `
      <div class="tool-panel-heading"><div><strong>Estructuras y generación de add-ons</strong>
        <p>El ZIP incluye recursos y reglas de add-ons; el atlas aún no ejecuta esos generadores.</p></div>
        <span>${structures.length} UBICACIONES</span></div>
      ${structures.length
        ? `<div class="structure-list">${structures.map((item) => `
            <button type="button" class="structure-entry" data-x="${item.x}" data-z="${item.z}">
              <strong>${escapeHtml(item.name)}</strong><small>X ${item.x} · Z ${item.z}</small>
            </button>`).join("")}</div>`
        : `<p class="tool-note">Las plantillas de estructuras no indican dónde se colocaron en este mundo. El atlas muestra solo coordenadas verificadas; puedes guardar ubicaciones encontradas en Pines.</p>`}
      <div class="generation-pack-list">
        <span class="tool-subheading">ADD-ONS DE GENERACIÓN DETECTADOS</span>
        ${generationPacks.length
          ? generationPacks.map((addon) => `<span>${escapeHtml(addon.name)}</span>`).join("")
          : `<span>No se identificaron add-ons de generación.</span>`}
      </div>`;
  } else if (tool === "find") {
    panel.innerHTML = `
      <div class="tool-panel-heading"><div><strong>Buscar superficie</strong>
        <p>El mapa contiene clases de superficie muestreadas, no datos de bioma.</p></div></div>
      <form class="tool-form" id="find-form">
        <label for="surface-search">Tipo de terreno</label>
        <select id="surface-search">
          ${Object.entries(TERRAIN_LABELS).map(([id, label]) => `<option value="${id}">${escapeHtml(label)}</option>`).join("")}
        </select>
        <button type="submit">Buscar en el mapa</button>
        <span class="tool-feedback" id="find-feedback" role="status"></span>
      </form>`;
  } else if (tool === "pins") {
    panel.innerHTML = `
      <div class="tool-panel-heading"><div><strong>Ubicaciones guardadas</strong>
        <p>Los pines se guardan en este navegador; no se suben al mundo.</p></div>
        <button type="button" id="save-selected-pin" ${selectedLocation ? "" : "disabled"}>Guardar punto seleccionado</button></div>
      ${pinStorageError ? `<p class="tool-warning">No se pudo acceder al almacenamiento local: ${escapeHtml(pinStorageError)}</p>` : ""}
      <div class="saved-pins" id="saved-pins"></div>`;
    renderPinsList();
  } else if (tool === "display") {
    panel.innerHTML = `
      <div class="tool-panel-heading"><div><strong>Visualización</strong>
        <p>El terreno 3D se activa al acercar a unos 450 bloques. Usa el control para fijar una vista manual; Centrar restaura el modo automático.</p></div></div>
      <div class="tool-options">
        <label><input id="toggle-pins" type="checkbox" ${showPins ? "checked" : ""}> Pines guardados</label>
        <label><input id="toggle-structures" type="checkbox" ${showStructureMarkers ? "checked" : ""}> Estructuras con coordenadas</label>
        <label><input id="toggle-depth" type="checkbox" ${forceDepth ? "checked" : ""}> Vista 3D</label>
      </div>`;
  } else if (tool === "goto") {
    panel.innerHTML = `
      <div class="tool-panel-heading"><div><strong>Ir a coordenadas</strong>
        <p>Introduce una ubicación X/Z para centrarla en el mapa guardado.</p></div></div>
      <form class="tool-form" id="goto-form">
        <label for="goto-x">X</label><input id="goto-x" inputmode="numeric" type="number" step="1" required>
        <label for="goto-z">Z</label><input id="goto-z" inputmode="numeric" type="number" step="1" required>
        <button type="submit">Centrar</button>
        <span class="tool-feedback" id="goto-feedback" role="status"></span>
      </form>`;
  }
}

function loadPins() {
  try {
    const saved = JSON.parse(localStorage.getItem("tacho-world2-pins") || "[]");
    if (!Array.isArray(saved) || saved.some((pin) =>
      typeof pin.name !== "string" || !Number.isFinite(pin.x) || !Number.isFinite(pin.z))) {
      throw new Error("El formato de pines guardados no es válido.");
    }
    pins = saved;
  } catch (error) {
    pinStorageError = error.message;
    console.error("No se pudieron leer los pines guardados.", error);
    pins = [];
  }
}

function persistPins() {
  try {
    localStorage.setItem("tacho-world2-pins", JSON.stringify(pins));
    pinStorageError = null;
    return true;
  } catch (error) {
    pinStorageError = error.message;
    console.error("No se pudieron guardar los pines.", error);
    return false;
  }
}

function savePin(name, location) {
  const label = name.trim();
  if (!location) return;
  if (!label) {
    document.querySelector("#surface-info").textContent = "Escribe un nombre para guardar el pin.";
    return;
  }
  pins.push({
    name: label,
    x: location.x,
    z: location.z,
    y: location.y,
    kind: "pin",
  });
  if (!persistPins()) {
    pins.pop();
    document.querySelector("#surface-info").textContent = "No se pudo guardar el pin en este navegador.";
  }
  drawMapMarkers();
  renderToolPanel(activeTool);
}

function findSurface(typeId) {
  for (let index = 0; index < terrain.length; index += 1) {
    if (present[index] && terrain[index] === Number(typeId)) {
      const x = index % worldData.map.width;
      const y = Math.floor(index / worldData.map.width);
      const location = getLocationAt(x, y);
      updateSelectedLocation(location);
      centerOn(location);
      return true;
    }
  }
  return false;
}

function setZoom(nextZoom) {
  zoom = Math.max(0.7, Math.min(MAX_ZOOM, nextZoom));
  mapSheet.style.setProperty("--map-scale", zoom.toFixed(2));
  document.querySelector("#zoom-value").textContent = `${Math.round(zoom * 100)}%`;
  if (depthOverride === null && worldData?.map) setDepthMode(zoom >= getDetailZoom());
  scheduleTerrainRender();
}

function getDetailZoom() {
  const { width, height, chunkStep } = worldData.map;
  return Math.max(1.35,
    Math.max(width, height) * chunkStep * 16 / TERRAIN_DETAIL_DISTANCE);
}

function showCoordinates(event) {
  if (!worldData?.map || !present) return;
  if (didDrag) {
    didDrag = false;
    return;
  }
  const bounds = mapCanvas.getBoundingClientRect();
  const x = Math.floor(((event.clientX - bounds.left) / bounds.width) * worldData.map.width);
  const y = Math.floor(((event.clientY - bounds.top) / bounds.height) * worldData.map.height);
  if (x < 0 || y < 0 || x >= worldData.map.width || y >= worldData.map.height) return;
  const index = y * worldData.map.width + x;
  if (!present[index]) {
    document.querySelector("#surface-info").textContent = "Este chunk no tiene datos guardados.";
    return;
  }

  updateSelectedLocation(getLocationAt(x, y));
}

function updateDepth() {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (forceDepth) return;
  if (reduceMotion) {
    mapSheet.style.setProperty("--map-tilt", "0deg");
    return;
  }

  const stage = document.querySelector("#map-scrolly");
  const rect = stage.getBoundingClientRect();
  const progress = Math.max(0, Math.min(
    1,
    (window.innerHeight * 0.8 - rect.top) / (rect.height + window.innerHeight * 0.25),
  ));
  mapSheet.style.setProperty("--map-tilt", `${(progress * 48).toFixed(1)}deg`);
}

async function loadWorld() {
  try {
    const response = await fetch("data/world.json");
    if (!response.ok) throw new Error(`No se pudo cargar data/world.json (${response.status}).`);
    worldData = await response.json();
    if (!worldData.map || !Array.isArray(worldData.addons)) {
      throw new Error("El archivo data/world.json no tiene el formato esperado.");
    }
    if (!/^-?\d+$/.test(worldData.world.seed)) {
      throw new Error("El archivo data/world.json no contiene una semilla Bedrock válida.");
    }
    loadPins();
    decodeMap(worldData.map);
    mapViewport.classList.toggle("is-3d", forceDepth);
    drawMap();
    if (depthOverride === null) setDepthMode(zoom >= getDetailZoom());
    renderAddons();
    document.querySelector("#addon-count").textContent = worldData.addons.length.toString().padStart(2, "0");
    document.querySelector("#stack-addon-count").textContent = `${worldData.addons.length} capas`;
    document.querySelector("#world-label").textContent = worldData.world.name.toUpperCase();
    document.querySelector("#header-world").textContent = worldData.world.name.toUpperCase();
    document.querySelector("#seed-value").textContent =
      BigInt(worldData.world.seed).toLocaleString("es-MX");
    document.querySelector("#seed-edition").textContent = worldData.world.edition.toUpperCase();
    document.querySelector(".selected-world small").textContent =
      `${worldData.world.dimension === "minecraft:overworld" ? "Overworld" : worldData.world.dimension} · ${worldData.world.edition}`;
    renderToolPanel(activeTool);
    const sharedView = new URLSearchParams(window.location.search);
    const sharedX = Number(sharedView.get("x"));
    const sharedZ = Number(sharedView.get("z"));
    if (sharedView.get("seed") === worldData.world.seed &&
        Number.isSafeInteger(sharedX) && Number.isSafeInteger(sharedZ)) {
      const cellX = Math.round((sharedX / 16 - worldData.map.chunkOrigin.x) / worldData.map.chunkStep);
      const cellY = Math.round(worldData.map.height - 1 -
        (sharedZ / 16 - worldData.map.chunkOrigin.z) / worldData.map.chunkStep);
      if (cellX >= 0 && cellY >= 0 && cellX < worldData.map.width && cellY < worldData.map.height &&
          present[cellY * worldData.map.width + cellX]) {
        const location = getLocationAt(cellX, cellY);
        location.x = sharedX;
        location.z = sharedZ;
        updateSelectedLocation(location);
        centerOn(location);
      }
    }
  } catch (error) {
    console.error(error);
    addonList.innerHTML = `<div class="empty-state"><strong>No se pudieron cargar los datos</strong><span>${escapeHtml(error.message)}</span></div>`;
    mapEmpty.hidden = false;
  }
}

document.querySelector("#zoom-in").addEventListener("click", () => setZoom(zoom * ZOOM_FACTOR));
document.querySelector("#zoom-out").addEventListener("click", () => setZoom(zoom / ZOOM_FACTOR));
document.querySelector("#reset-view").addEventListener("click", () => {
  depthOverride = null;
  setZoom(1);
  panX = 0;
  panY = 0;
  cameraYaw = -0.62;
  cameraPitch = 0.78;
  cameraTarget = null;
  mapSheet.style.setProperty("--map-x", "0px");
  mapSheet.style.setProperty("--map-y", "0px");
  document.querySelector("#view-toggle").setAttribute("aria-pressed", String(forceDepth));
  renderToolPanel(activeTool);
  drawMapMarkers();
  updateDepth();
});
document.querySelector("#view-toggle").addEventListener("click", (event) => {
  setDepthMode(!forceDepth, true);
});
mapCanvas.addEventListener("click", showCoordinates);
mapCanvas.addEventListener("pointerdown", (event) => {
  pointerStart = { x: event.clientX, y: event.clientY, panX, panY };
  didDrag = false;
  mapCanvas.setPointerCapture(event.pointerId);
});
mapCanvas.addEventListener("pointermove", (event) => {
  if (!pointerStart || !(event.buttons & 1)) return;
  const deltaX = event.clientX - pointerStart.x;
  const deltaY = event.clientY - pointerStart.y;
  if (Math.abs(deltaX) + Math.abs(deltaY) > 4) didDrag = true;
  panX = pointerStart.panX + deltaX;
  panY = pointerStart.panY + deltaY;
  mapSheet.style.setProperty("--map-x", `${panX}px`);
  mapSheet.style.setProperty("--map-y", `${panY}px`);
});
mapCanvas.addEventListener("pointerup", () => {
  pointerStart = null;
  window.setTimeout(() => { didDrag = false; }, 120);
});
mapCanvas.addEventListener("pointercancel", () => { pointerStart = null; });
mapCanvas.addEventListener("keydown", (event) => {
  const step = event.shiftKey ? 90 : 35;
  if (event.key === "ArrowLeft") panX += step;
  else if (event.key === "ArrowRight") panX -= step;
  else if (event.key === "ArrowUp") panY += step;
  else if (event.key === "ArrowDown") panY -= step;
  else if (event.key === "+" || event.key === "=") setZoom(zoom * ZOOM_FACTOR);
  else if (event.key === "-") setZoom(zoom / ZOOM_FACTOR);
  else return;
  event.preventDefault();
  mapSheet.style.setProperty("--map-x", `${panX}px`);
  mapSheet.style.setProperty("--map-y", `${panY}px`);
});
terrainCanvas.addEventListener("click", selectTerrainAt);
terrainCanvas.addEventListener("pointerdown", (event) => {
  cameraPointer = {
    x: event.clientX,
    y: event.clientY,
    yaw: cameraYaw,
    pitch: cameraPitch,
  };
  didDrag = false;
  terrainCanvas.setPointerCapture(event.pointerId);
});
terrainCanvas.addEventListener("pointermove", (event) => {
  if (!cameraPointer || !(event.buttons & 1)) return;
  const deltaX = event.clientX - cameraPointer.x;
  const deltaY = event.clientY - cameraPointer.y;
  if (Math.abs(deltaX) + Math.abs(deltaY) > 4) didDrag = true;
  cameraYaw = cameraPointer.yaw + deltaX * 0.008;
  cameraPitch = Math.max(0.35, Math.min(1.25, cameraPointer.pitch + deltaY * 0.005));
  scheduleTerrainRender();
});
terrainCanvas.addEventListener("pointerup", () => {
  const didMove = didDrag;
  cameraPointer = null;
  if (didMove) scheduleTerrainRender();
  window.setTimeout(() => { didDrag = false; }, 120);
});
terrainCanvas.addEventListener("pointercancel", () => { cameraPointer = null; });
terrainCanvas.addEventListener("keydown", (event) => {
  if (event.key === "+" || event.key === "=") setZoom(zoom * ZOOM_FACTOR);
  else if (event.key === "-") setZoom(zoom / ZOOM_FACTOR);
  else if (event.key.toLowerCase() === "n") cameraYaw = -0.62;
  else if (event.key === "ArrowLeft") cameraYaw -= 0.08;
  else if (event.key === "ArrowRight") cameraYaw += 0.08;
  else if (event.key === "ArrowUp") cameraPitch = Math.max(0.35, cameraPitch - 0.06);
  else if (event.key === "ArrowDown") cameraPitch = Math.min(1.25, cameraPitch + 0.06);
  else if (event.key === "Enter") {
    const centerX = terrainCanvas.clientWidth / 2;
    const centerY = terrainCanvas.clientHeight / 2;
    const tile = [...terrainHitTiles].reverse().find((candidate) =>
      isInsidePolygon({ x: centerX, y: centerY }, candidate.points));
    if (tile) updateSelectedLocation(getLocationAt(tile.column, tile.row));
    event.preventDefault();
    return;
  } else return;
  event.preventDefault();
  scheduleTerrainRender();
});
mapViewport.addEventListener("wheel", (event) => {
  event.preventDefault();
  setZoom(zoom * (event.deltaY < 0 ? ZOOM_FACTOR : 1 / ZOOM_FACTOR));
}, { passive: false });
window.addEventListener("resize", scheduleTerrainRender);
searchInput.addEventListener("input", renderAddons);
document.querySelectorAll(".filter-tab").forEach((button) => {
  button.addEventListener("click", () => {
    currentFilter = button.dataset.filter;
    document.querySelectorAll(".filter-tab").forEach((tab) => tab.classList.toggle("active", tab === button));
    renderAddons();
  });
});

document.querySelectorAll(".map-tool").forEach((button) => {
  button.addEventListener("click", () => renderToolPanel(button.dataset.tool));
});

document.querySelector("#tool-panel").addEventListener("submit", (event) => {
  event.preventDefault();
  if (event.target.id === "find-form") {
    const typeId = document.querySelector("#surface-search").value;
    const feedback = document.querySelector("#find-feedback");
    feedback.textContent = findSurface(typeId)
      ? "Se encontró una superficie guardada."
      : "No hay muestras de ese tipo en el mapa.";
  } else if (event.target.id === "goto-form") {
    const x = Number(document.querySelector("#goto-x").value);
    const z = Number(document.querySelector("#goto-z").value);
    const feedback = document.querySelector("#goto-feedback");
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(z)) {
      feedback.textContent = "Escribe coordenadas enteras válidas.";
      return;
    }
    const cellX = Math.round((x / 16 - worldData.map.chunkOrigin.x) / worldData.map.chunkStep);
    const cellY = Math.round(worldData.map.height - 1 -
      (z / 16 - worldData.map.chunkOrigin.z) / worldData.map.chunkStep);
    if (cellX < 0 || cellY < 0 || cellX >= worldData.map.width || cellY >= worldData.map.height ||
        !present[cellY * worldData.map.width + cellX]) {
      feedback.textContent = "Esa ubicación no tiene terreno guardado en el mapa.";
      return;
    }
    const location = getLocationAt(cellX, cellY);
    location.x = x;
    location.z = z;
    updateSelectedLocation(location);
    centerOn(location);
    feedback.textContent = "Ubicación centrada.";
  }
});

document.querySelector("#tool-panel").addEventListener("change", (event) => {
  if (event.target.id === "toggle-pins") {
    showPins = event.target.checked;
    drawMapMarkers();
  } else if (event.target.id === "toggle-structures") {
    showStructureMarkers = event.target.checked;
    drawMapMarkers();
  } else if (event.target.id === "toggle-depth") {
    setDepthMode(event.target.checked, true);
  }
});

document.querySelector("#tool-panel").addEventListener("click", (event) => {
  const saveButton = event.target.closest("#save-selected-pin");
  if (saveButton && selectedLocation) {
    const name = window.prompt("Nombre para este pin:", `X ${selectedLocation.x} · Z ${selectedLocation.z}`);
    if (name !== null) savePin(name, selectedLocation);
    return;
  }
  const structure = event.target.closest(".structure-entry");
  if (structure) {
    const location = {
      x: Number(structure.dataset.x),
      z: Number(structure.dataset.z),
      y: 0,
      terrain: "Estructura",
    };
    updateSelectedLocation(location);
    centerOn(location);
    return;
  }
  const pinButton = event.target.closest(".pin-go");
  if (pinButton) {
    const pin = pins[Number(pinButton.dataset.pinIndex)];
    updateSelectedLocation({ ...pin, y: pin.y || 0, terrain: "Pin guardado" });
    centerOn(pin);
    return;
  }
  const removeButton = event.target.closest(".pin-remove");
  if (removeButton) {
    const index = Number(removeButton.dataset.pinIndex);
    const [removed] = pins.splice(index, 1);
    if (!persistPins()) pins.splice(index, 0, removed);
    drawMapMarkers();
    renderToolPanel(activeTool);
  }
});

document.querySelector("#save-pin").addEventListener("click", () => {
  if (!selectedLocation) return;
  const name = window.prompt("Nombre para este pin:", `X ${selectedLocation.x} · Z ${selectedLocation.z}`);
  if (name !== null) savePin(name, selectedLocation);
});
document.querySelector("#copy-coordinates").addEventListener("click", async () => {
  if (!selectedLocation) return;
  try {
    await navigator.clipboard.writeText(`${selectedLocation.x} ${selectedLocation.y} ${selectedLocation.z}`);
    document.querySelector("#surface-info").textContent = "Coordenadas copiadas.";
  } catch (error) {
    console.error("No se pudieron copiar las coordenadas.", error);
    document.querySelector("#surface-info").textContent = "El navegador no permitió copiar las coordenadas.";
  }
});
document.querySelector("#copy-seed").addEventListener("click", async () => {
  if (!worldData) return;
  try {
    await navigator.clipboard.writeText(worldData.world.seed);
    document.querySelector("#seed-value").textContent = "SEMILLA COPIADA";
    window.setTimeout(() => {
      document.querySelector("#seed-value").textContent =
        BigInt(worldData.world.seed).toLocaleString("es-MX");
    }, 1400);
  } catch (error) {
    console.error("No se pudo copiar la semilla.", error);
    document.querySelector("#surface-info").textContent = "El navegador no permitió copiar la semilla.";
  }
});
document.querySelector("#share-view").addEventListener("click", async () => {
  if (!worldData) return;
  const sharedUrl = new URL(window.location.href);
  sharedUrl.searchParams.set("seed", worldData.world.seed);
  if (selectedLocation) {
    sharedUrl.searchParams.set("x", String(selectedLocation.x));
    sharedUrl.searchParams.set("z", String(selectedLocation.z));
  } else {
    sharedUrl.searchParams.delete("x");
    sharedUrl.searchParams.delete("z");
  }
  try {
    await navigator.clipboard.writeText(sharedUrl.toString());
    document.querySelector("#surface-info").textContent = "Enlace de esta vista copiado.";
  } catch (error) {
    console.error("No se pudo copiar el enlace de esta vista.", error);
    document.querySelector("#surface-info").textContent = "El navegador no permitió copiar el enlace.";
  }
});
document.querySelector("#save-picture").addEventListener("click", () => {
  const link = document.createElement("a");
  link.download = "tacho-world-2-mapa.png";
  link.href = (forceDepth ? terrainCanvas : mapCanvas).toDataURL("image/png");
  link.click();
});
document.querySelector("#fullscreen-map").addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await mapViewport.requestFullscreen();
  } catch (error) {
    console.error("No se pudo cambiar el modo de pantalla completa.", error);
    document.querySelector("#surface-info").textContent = "La pantalla completa no está disponible en este navegador.";
  }
});

let scrollFrame = 0;
window.addEventListener("scroll", () => {
  if (scrollFrame) return;
  scrollFrame = window.requestAnimationFrame(() => {
    updateDepth();
    scrollFrame = 0;
  });
}, { passive: true });

loadWorld();
