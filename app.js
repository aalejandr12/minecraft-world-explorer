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
const mapCanvas = document.querySelector("#world-map");
const mapContext = mapCanvas.getContext("2d", { alpha: false });
const mapSheet = document.querySelector("#map-sheet");
const mapViewport = document.querySelector("#map-viewport");
const mapEmpty = document.querySelector("#map-empty");
const addonList = document.querySelector("#addon-list");
const searchInput = document.querySelector("#addon-search");
let worldData;
let currentFilter = "all";
let zoom = 1;
let forceDepth = false;
let heights;
let terrain;
let present;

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
  document.querySelector("#chunk-count").textContent = worldData.map.chunkCount.toLocaleString("es-MX");
  document.querySelector("#height-range").textContent =
    `${surfaceMinY}–${surfaceMaxY}`;
  document.querySelector("#map-bounds").textContent =
    `X ${worldData.map.chunkOrigin.x * 16} … ${(worldData.map.chunkOrigin.x + width * worldData.map.chunkStep) * 16}  /  Z ${worldData.map.chunkOrigin.z * 16} … ${(worldData.map.chunkOrigin.z + height * worldData.map.chunkStep) * 16}`;
  document.querySelector("#map-scale-label").textContent =
    `${worldData.map.chunkStep} CHUNKS = ${worldData.map.chunkStep * 16} BLOQUES`;
  mapEmpty.hidden = true;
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

function setZoom(nextZoom) {
  zoom = Math.max(0.7, Math.min(1.8, nextZoom));
  mapSheet.style.setProperty("--map-scale", zoom.toFixed(2));
  document.querySelector("#zoom-value").textContent = `${Math.round(zoom * 100)}%`;
}

function showCoordinates(event) {
  if (!worldData?.map || !present) return;
  const bounds = mapCanvas.getBoundingClientRect();
  const x = Math.floor(((event.clientX - bounds.left) / bounds.width) * worldData.map.width);
  const y = Math.floor(((event.clientY - bounds.top) / bounds.height) * worldData.map.height);
  if (x < 0 || y < 0 || x >= worldData.map.width || y >= worldData.map.height) return;
  const index = y * worldData.map.width + x;
  if (!present[index]) {
    if (event.type === "click") {
      document.querySelector("#surface-info").textContent = "Este chunk no tiene datos guardados.";
    }
    return;
  }

  const chunkX = worldData.map.chunkOrigin.x + x * worldData.map.chunkStep;
  const chunkZ = worldData.map.chunkOrigin.z + (worldData.map.height - 1 - y) * worldData.map.chunkStep;
  const blockX = chunkX * 16 + 8;
  const blockZ = chunkZ * 16 + 8;
  const target = document.querySelector("#coordinates");
  target.innerHTML = `X <b>${blockX.toLocaleString("es-MX")}</b> <span>/</span> Z <b>${blockZ.toLocaleString("es-MX")}</b>`;
  document.querySelector("#surface-info").textContent =
    `Y ${heights[index]} · ${TERRAIN_LABELS[terrain[index]] || "Superficie"}`;
}

function updateDepth() {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduceMotion) {
    mapSheet.style.setProperty("--map-tilt", "0deg");
    return;
  }
  if (forceDepth) {
    mapSheet.style.setProperty("--map-tilt", "48deg");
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
    decodeMap(worldData.map);
    drawMap();
    renderAddons();
    document.querySelector("#addon-count").textContent = worldData.addons.length.toString().padStart(2, "0");
    document.querySelector("#stack-addon-count").textContent = `${worldData.addons.length} capas`;
    document.querySelector("#world-label").textContent = worldData.world.name.toUpperCase();
    document.querySelector("#header-world").textContent = worldData.world.name.toUpperCase();
  } catch (error) {
    console.error(error);
    addonList.innerHTML = `<div class="empty-state"><strong>No se pudieron cargar los datos</strong><span>${escapeHtml(error.message)}</span></div>`;
    mapEmpty.hidden = false;
  }
}

document.querySelector("#zoom-in").addEventListener("click", () => setZoom(zoom + 0.15));
document.querySelector("#zoom-out").addEventListener("click", () => setZoom(zoom - 0.15));
document.querySelector("#reset-view").addEventListener("click", () => {
  setZoom(1);
  forceDepth = false;
  document.querySelector("#view-toggle").setAttribute("aria-pressed", "false");
  updateDepth();
});
document.querySelector("#view-toggle").addEventListener("click", (event) => {
  forceDepth = !forceDepth;
  event.currentTarget.setAttribute("aria-pressed", String(forceDepth));
  updateDepth();
});
mapCanvas.addEventListener("click", showCoordinates);
mapCanvas.addEventListener("mousemove", showCoordinates);
searchInput.addEventListener("input", renderAddons);
document.querySelectorAll(".filter-tab").forEach((button) => {
  button.addEventListener("click", () => {
    currentFilter = button.dataset.filter;
    document.querySelectorAll(".filter-tab").forEach((tab) => tab.classList.toggle("active", tab === button));
    renderAddons();
  });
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
