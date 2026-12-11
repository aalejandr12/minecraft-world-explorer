import { loadWorld } from "./data.js";
import { TextureManager } from "./textures.js";
import { Map2D } from "./map2d.js";
import { View3D } from "./view3d.js";

const AUTO_3D_SPAN = 300;
const PIN_KEY = "tacho-world2-pins";
const SETTINGS_KEY = "tacho-world2-settings";
const PACK_COLORS = ["#7fd1ff", "#ff9f6e", "#c792ff", "#7ee08a", "#ff7eb6", "#ffd36e", "#6ee7d8", "#b4c7ff", "#ff6f6f", "#d0e86e"];
const ICON_RULES = [
  [/village|aldea|house|camp|cabin|hut|shack|outpost|puesto|campamento/i, "⌂"],
  [/dungeon|mazmorra|well/i, "☠"],
  [/mine|mina|digsite/i, "⛏"],
  [/trial|desafío|arena|chamber/i, "⚔"],
  [/tower|torre|monastery|castle|fortaleza|stronghold/i, "♜"],
  [/temple|templo|pyramid|sanctuary|ruin|ruina|athena/i, "▲"],
  [/portal|rift/i, "◉"],
  [/treasure|tesoro|book|cofre/i, "✕"],
  [/ship|barco|naufragio|atlantis/i, "⚓"],
  [/waystone|lair|spawner|city|ciudad/i, "✦"],
];

const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);
const fmt = (value) => Math.round(value).toLocaleString("es-MX");

const state = {
  world: null,
  textures: null,
  map: null,
  view: null,
  mode: "2d",
  panel: null,
  selected: null,
  hoverMarker: null,
  pins: [],
  types: new Map(),
  settings: { layer: "biomes", hillshade: true, grid: true, outlines: true, labels: true, auto3d: true, renderDistance: 10 },
  markers: [],
  pointers: new Map(),
  modeSwitchedAt: 0,
};
const MODE_GRACE_MS = 600;
const inGrace = () => performance.now() - state.modeSwitchedAt < MODE_GRACE_MS;
window.explorer = state;

function loadSettings() {
  try {
    Object.assign(state.settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}"));
  } catch { /* defaults */ }
}

function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); } catch { /* private mode */ }
}

function loadPins() {
  try {
    const saved = JSON.parse(localStorage.getItem(PIN_KEY) || "[]");
    state.pins = Array.isArray(saved) ? saved.filter((pin) => Number.isFinite(pin.x) && Number.isFinite(pin.z)) : [];
  } catch {
    state.pins = [];
  }
}

function savePins() {
  try {
    localStorage.setItem(PIN_KEY, JSON.stringify(state.pins));
    return true;
  } catch {
    return false;
  }
}

function setLoading(text) {
  const element = $("#loading");
  if (!text) { element.hidden = true; return; }
  element.hidden = false;
  $("#loading-text").textContent = text;
}

function prettyBlock(gid) {
  const block = state.world.blocks[gid];
  if (!block) return "—";
  const name = block.name.split(":")[1] || block.name;
  const label = name.replace(/[._]+/g, " ").replace(/^\w/, (char) => char.toUpperCase());
  return block.packName ? `${label} · ${block.packName}` : label;
}

function iconFor(name) {
  for (const [pattern, icon] of ICON_RULES) if (pattern.test(name)) return icon;
  return "◆";
}

// ------------------------------------------------------------------ structures

function setupStructures() {
  const packColors = new Map([["minecraft", "#f2c14e"]]);
  let colorIndex = 0;
  const counts = new Map();
  const typeKey = (item) => `${item.pack}|${item.name}`;
  for (const item of state.world.structures) {
    counts.set(typeKey(item), (counts.get(typeKey(item)) || 0) + 1);
    if (!packColors.has(item.pack)) packColors.set(item.pack, PACK_COLORS[colorIndex++ % PACK_COLORS.length]);
  }
  state.packColors = packColors;
  const savedTypes = state.settings.types || {};
  for (const item of state.world.structures) {
    const key = typeKey(item);
    if (!state.types.has(key)) {
      const count = counts.get(key);
      state.types.set(key, {
        key, pack: item.pack, packName: item.packName, type: item.type, name: item.name, count,
        icon: iconFor(item.name), color: packColors.get(item.pack),
        enabled: key in savedTypes ? savedTypes[key] : count <= 60,
      });
    }
  }
  state.markers = state.world.structures.map((item, index) => ({
    ...item,
    id: index,
    key: `s${index}`,
    typeKey: typeKey(item),
    icon: state.types.get(typeKey(item)).icon,
    color: packColors.get(item.pack),
    priority: (item.pack === "minecraft" ? 0 : 1000) - Math.min(counts.get(typeKey(item)), 999),
  }));
  // Draw order: rare types (and add-ons) last so they end on top and win collisions.
  state.drawOrder = [...state.markers].sort((a, b) => a.priority - b.priority);
}

function persistTypes() {
  state.settings.types = Object.fromEntries([...state.types.values()].map((type) => [type.key, type.enabled]));
  saveSettings();
}

function visibleMarkers(ordered = false) {
  const source = ordered ? state.drawOrder : state.markers;
  const list = source.filter((marker) => state.types.get(marker.typeKey)?.enabled);
  for (const pin of state.pins) {
    list.push({ ...pin, key: `p${pin.x},${pin.z},${pin.name}`, icon: "⚑", color: "#ffffff", isPin: true, priority: 5000 });
  }
  return list;
}

function markerSurfaceY(marker) {
  if (marker.surfaceY !== undefined) return marker.surfaceY;
  const column = state.world.columnAt(marker.x, marker.z, 0);
  if (column && !column.missing) {
    marker.surfaceY = Math.max(column.height + 1, marker.box ? Math.min(marker.box[4], column.height + 12) : column.height + 1);
    return marker.surfaceY;
  }
  return marker.box ? marker.box[4] : (marker.y ?? 64);
}

function drawOverlay(context) {
  const map = state.map;
  const markers = visibleMarkers(true);
  const radius = map.zoom < 0.05 ? 7 : map.zoom < 0.25 ? 9 : 11;
  context.save();
  if (state.settings.outlines && map.zoom >= 0.35) {
    context.lineWidth = 1.5;
    context.setLineDash([5, 4]);
    context.globalAlpha = 0.85;
    for (const marker of markers) {
      if (!marker.box) continue;
      const [x0, y0] = map.worldToScreen(marker.box[0], marker.box[2]);
      const [x1, y1] = map.worldToScreen(marker.box[3] + 1, marker.box[5] + 1);
      if (x1 < 0 || y1 < 0 || x0 > map.width || y0 > map.height) continue;
      context.strokeStyle = marker.color;
      context.strokeRect(x0, y0, x1 - x0, y1 - y0);
    }
    context.setLineDash([]);
    context.globalAlpha = 1;
  }
  // Highest priority first for collision tests; then draw back to front.
  const cell = radius * 2 + 2;
  const occupied = new Map();
  const full = [];
  const dots = [];
  const special = (marker) => marker.isPin || state.selected?.key === marker.key || state.hoverMarker?.key === marker.key;
  const collides = (gx, gy, sx, sy) => {
    for (let oy = -1; oy <= 1; oy += 1) {
      for (let ox = -1; ox <= 1; ox += 1) {
        const list = occupied.get(`${gx + ox},${gy + oy}`);
        if (list && list.some(([px, py]) => Math.hypot(px - sx, py - sy) < cell * 0.92)) return true;
      }
    }
    return false;
  };
  for (let index = markers.length - 1; index >= 0; index -= 1) {
    const marker = markers[index];
    const [sx, sy] = map.worldToScreen(marker.x + 0.5, marker.z + 0.5);
    if (sx < -20 || sy < -20 || sx > map.width + 20 || sy > map.height + 20) continue;
    const gx = Math.floor(sx / cell);
    const gy = Math.floor(sy / cell);
    if (special(marker) || !collides(gx, gy, sx, sy)) {
      const key = `${gx},${gy}`;
      if (!occupied.has(key)) occupied.set(key, []);
      occupied.get(key).push([sx, sy]);
      full.push({ marker, sx, sy });
    } else dots.push({ marker, sx, sy });
  }
  for (const { marker, sx, sy } of dots) {
    context.beginPath();
    context.arc(sx, sy, 2.6, 0, Math.PI * 2);
    context.fillStyle = marker.color;
    context.fill();
    context.lineWidth = 1;
    context.strokeStyle = "rgba(10, 14, 12, .8)";
    context.stroke();
  }
  const placed = [];
  for (let index = full.length - 1; index >= 0; index -= 1) {
    const { marker, sx, sy } = full[index];
    const selected = state.selected?.key === marker.key;
    const hovered = state.hoverMarker?.key === marker.key;
    const r = selected || hovered ? radius + 2 : radius;
    context.beginPath();
    context.arc(sx, sy, r, 0, Math.PI * 2);
    context.fillStyle = marker.color;
    context.fill();
    context.lineWidth = selected ? 3 : 2;
    context.strokeStyle = selected ? "#ffffff" : "rgba(10, 14, 12, .9)";
    context.stroke();
    context.fillStyle = "#121212";
    context.font = `700 ${Math.round(r * 1.05)}px system-ui, sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(marker.icon, sx, sy + 0.5);
    placed.push({ marker, sx, sy, r });
    if (state.settings.labels && map.zoom >= 0.6) {
      context.font = "700 11px system-ui, sans-serif";
      context.textAlign = "center";
      context.textBaseline = "top";
      const label = marker.name;
      const width = context.measureText(label).width + 10;
      context.fillStyle = "rgba(10, 14, 12, .78)";
      context.fillRect(sx - width / 2, sy + r + 3, width, 16);
      context.fillStyle = "#e8eee7";
      context.fillText(label, sx, sy + r + 5);
    }
  }
  state.placedMarkers = placed;
  context.restore();
}

function markerAt(px, py) {
  let best = null;
  let bestDistance = Infinity;
  for (const item of state.placedMarkers || []) {
    const distance = Math.hypot(item.sx - px, item.sy - py);
    if (distance <= item.r + 4 && distance < bestDistance) { best = item.marker; bestDistance = distance; }
  }
  return best;
}

function renderMarkerElement(marker) {
  const element = document.createElement("div");
  element.className = "marker3d";
  element.innerHTML = `<span class="marker-icon" style="background:${marker.color}">${escapeHtml(marker.icon)}</span><span>${escapeHtml(marker.name)}</span>`;
  element.addEventListener("click", () => selectMarker(marker));
  return element;
}

// ------------------------------------------------------------------ selection / detail card

function selectMarker(marker, center = false) {
  state.selected = marker;
  const card = $("#detail-card");
  if (!marker) { card.hidden = true; state.map.requestDraw(); return; }
  const size = marker.box ? `${marker.box[3] - marker.box[0] + 1} × ${marker.box[5] - marker.box[2] + 1} bloques · Y ${marker.box[1]} a ${marker.box[4]}` : "";
  const packBadge = marker.isPin ? "" : marker.pack === "minecraft"
    ? `<span class="badge vanilla">Minecraft</span>` : `<span class="badge">${escapeHtml(marker.packName)}</span>`;
  card.innerHTML = `
    <h3><span class="marker-icon" style="background:${marker.color}">${escapeHtml(marker.icon)}</span>${escapeHtml(marker.name)}
      <button type="button" class="detail-close" data-action="close" aria-label="Cerrar">×</button></h3>
    <p>${packBadge} X ${fmt(marker.x)} · Z ${fmt(marker.z)}${size ? `<br>${escapeHtml(size)}` : ""}${marker.source ? `<br>Fuente: ${escapeHtml(marker.source)}${marker.detail ? ` · ${escapeHtml(marker.detail)}` : ""}` : ""}</p>
    <div class="detail-actions">
      <button type="button" class="primary-button" data-action="view3d">Ver en 3D</button>
      <button type="button" class="secondary-button" data-action="copy">Copiar /tp</button>
      ${marker.isPin ? `<button type="button" class="secondary-button" data-action="unpin">Quitar pin</button>` : `<button type="button" class="secondary-button" data-action="pin">Guardar pin</button>`}
    </div>`;
  card.hidden = false;
  if (center) goTo(marker.x, marker.z);
  state.map.requestDraw();
}

function selectLocation(location) {
  const marker = {
    key: `loc${location.x},${location.z}`,
    name: location.label || "Ubicación",
    x: location.x, z: location.z, y: location.y,
    icon: "⌖", color: "#c8f169", isLocation: true,
    source: location.detail || "",
  };
  selectMarker(marker);
}

$("#detail-card").addEventListener("click", async (event) => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  const marker = state.selected;
  if (!action || !marker) return;
  if (action === "close") selectMarker(null);
  else if (action === "view3d") enter3D(marker.x, marker.z, 90);
  else if (action === "copy") {
    const y = marker.isLocation ? (marker.y ?? 80) + 1 : markerSurfaceY(marker) + 1;
    await copyText(`/tp @s ${marker.x} ${y} ${marker.z}`, "Comando copiado");
  } else if (action === "pin") {
    const name = window.prompt("Nombre del pin:", marker.name);
    if (name) {
      state.pins.push({ name: name.trim() || marker.name, x: marker.x, z: marker.z, y: marker.y ?? null, kind: "pin" });
      if (!savePins()) toast("No se pudo guardar el pin en este navegador.");
      if (state.panel === "pins") renderPanel();
      state.map.requestDraw();
    }
  } else if (action === "unpin") {
    state.pins = state.pins.filter((pin) => !(pin.x === marker.x && pin.z === marker.z && pin.name === marker.name));
    savePins();
    selectMarker(null);
    if (state.panel === "pins") renderPanel();
  }
});

let toastTimer = 0;
function toast(text) {
  setLoading(text);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => setLoading(null), 1800);
}

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    window.prompt("Copia el texto:", text);
  }
}

// ------------------------------------------------------------------ position card

function updatePosition(x, z, extra = {}) {
  const world = state.world;
  const column = world.columnAt(Math.floor(x), Math.floor(z));
  const biome = extra.biome || column?.biome;
  if (column?.missing || (!column && !extra.y)) {
    $("#position-biome").textContent = column?.missing ? "Sin datos guardados" : "Cargando…";
  } else {
    let biomeName = biome ? biome.name : "—";
    if (biome?.packName) biomeName += ` · ${biome.packName}`;
    $("#position-biome").textContent = biomeName;
  }
  const y = extra.y ?? column?.height;
  $("#position-coords").textContent = `X ${fmt(x)} · Y ${y ?? "—"} · Z ${fmt(z)}`;
  let blockText = "";
  if (extra.gid) blockText = prettyBlock(extra.gid);
  else if (column && !column.missing) {
    blockText = prettyBlock(column.block);
    if (column.water) blockText = `Agua (${column.water} de profundidad) sobre ${blockText.toLowerCase()}`;
  }
  $("#position-block").textContent = blockText;
}

function updateScale() {
  const map = state.map;
  const blocksPer100 = 100 / map.zoom;
  const magnitude = 10 ** Math.floor(Math.log10(blocksPer100));
  const nice = [1, 2, 5, 10].map((value) => value * magnitude).find((value) => value >= blocksPer100 * 0.6) || magnitude * 10;
  $("#scale-line").style.width = `${nice * map.zoom}px`;
  $("#scale-label").textContent = `${fmt(nice)} bloques`;
  const span = map.visibleSpan();
  const distance = $("#three-d-distance");
  if (state.mode === "2d" && state.settings.auto3d && span > AUTO_3D_SPAN && span < AUTO_3D_SPAN * 12) {
    distance.textContent = `3D en ${fmt(span - AUTO_3D_SPAN)} bloques`;
  } else distance.textContent = "";
}

// ------------------------------------------------------------------ 2D interaction

function setupMapInteraction() {
  const canvas = $("#map2d");
  const map = state.map;
  let drag = null;
  let pinchDistance = 0;

  canvas.addEventListener("pointerdown", (event) => {
    canvas.setPointerCapture(event.pointerId);
    state.pointers.set(event.pointerId, [event.offsetX, event.offsetY]);
    if (state.pointers.size === 1) drag = { x: event.offsetX, y: event.offsetY, moved: 0 };
    if (state.pointers.size === 2) {
      const [a, b] = [...state.pointers.values()];
      pinchDistance = Math.hypot(a[0] - b[0], a[1] - b[1]);
    }
  });
  canvas.addEventListener("pointermove", (event) => {
    const previous = state.pointers.get(event.pointerId);
    if (previous) state.pointers.set(event.pointerId, [event.offsetX, event.offsetY]);
    if (state.pointers.size === 2) {
      const [a, b] = [...state.pointers.values()];
      const distance = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinchDistance) map.zoomAt(distance / pinchDistance, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
      pinchDistance = distance;
      afterMapChange();
      return;
    }
    if (drag && previous) {
      const dx = event.offsetX - drag.x;
      const dy = event.offsetY - drag.y;
      drag.moved += Math.abs(dx) + Math.abs(dy);
      drag.x = event.offsetX;
      drag.y = event.offsetY;
      if (drag.moved > 3) canvas.classList.add("dragging");
      map.panBy(dx, dy);
      afterMapChange(false);
      return;
    }
    const marker = markerAt(event.offsetX, event.offsetY);
    const tooltip = $("#tooltip");
    if (marker !== state.hoverMarker) {
      state.hoverMarker = marker;
      map.requestDraw();
    }
    if (marker) {
      tooltip.hidden = false;
      tooltip.innerHTML = `<strong>${escapeHtml(marker.name)}</strong><small>${escapeHtml(marker.isPin ? "Pin guardado" : marker.packName)} · X ${fmt(marker.x)} Z ${fmt(marker.z)}</small>`;
      tooltip.style.left = `${Math.min(event.offsetX + 14, map.width - 270)}px`;
      tooltip.style.top = `${event.offsetY + 14}px`;
      canvas.style.cursor = "pointer";
    } else {
      tooltip.hidden = true;
      canvas.style.cursor = "";
    }
    const [wx, wz] = map.screenToWorld(event.offsetX, event.offsetY);
    updatePosition(wx, wz);
  });
  const end = (event) => {
    state.pointers.delete(event.pointerId);
    if (state.pointers.size < 2) pinchDistance = 0;
    canvas.classList.remove("dragging");
    if (drag && drag.moved < 4 && event.type === "pointerup") {
      const marker = markerAt(event.offsetX, event.offsetY);
      if (marker) selectMarker(marker);
      else {
        const [wx, wz] = map.screenToWorld(event.offsetX, event.offsetY);
        const column = state.world.columnAt(Math.floor(wx), Math.floor(wz));
        if (column && !column.missing) {
          selectLocation({
            x: Math.floor(wx), z: Math.floor(wz), y: column.height,
            label: column.biome?.name || "Ubicación",
            detail: prettyBlock(column.block),
          });
        } else selectMarker(null);
      }
    }
    if (state.pointers.size === 0) drag = null;
    scheduleHashUpdate();
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => { $("#tooltip").hidden = true; });
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    if (inGrace()) return;
    const factor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0018));
    map.zoomAt(factor, event.offsetX, event.offsetY);
    afterMapChange();
  }, { passive: false });
  canvas.addEventListener("dblclick", (event) => {
    map.zoomAt(2, event.offsetX, event.offsetY);
    afterMapChange();
  });
  canvas.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 200 : 60;
    if (event.key === "ArrowLeft") map.panBy(step, 0);
    else if (event.key === "ArrowRight") map.panBy(-step, 0);
    else if (event.key === "ArrowUp") map.panBy(0, step);
    else if (event.key === "ArrowDown") map.panBy(0, -step);
    else if (event.key === "+" || event.key === "=") map.zoomAt(1.4);
    else if (event.key === "-") map.zoomAt(1 / 1.4);
    else return;
    event.preventDefault();
    afterMapChange();
  });
}

function afterMapChange(maybe3d = true) {
  updateScale();
  scheduleHashUpdate();
  if (maybe3d && state.mode === "2d" && state.settings.auto3d && state.map.visibleSpan() <= AUTO_3D_SPAN) {
    enter3D(state.map.centerX, state.map.centerZ);
  }
  const hint = $("#hint");
  if (state.mode === "2d" && !state.settings.auto3d && state.map.visibleSpan() < 900) {
    hint.hidden = false;
    $("#hint-text").textContent = "Esta zona se puede ver en 3D";
  } else if (state.mode === "2d" && state.settings.auto3d && state.map.visibleSpan() < 1400 && state.map.visibleSpan() > AUTO_3D_SPAN) {
    hint.hidden = false;
    $("#hint-text").textContent = "Acércate para verlo en 3D";
  } else hint.hidden = true;
}

function goTo(x, z, zoom = null) {
  if (state.mode === "3d") {
    enter3D(x, z, state.view.state().distance);
    return;
  }
  state.map.centerX = x;
  state.map.centerZ = z;
  if (zoom) state.map.zoom = zoom;
  else state.map.zoom = Math.max(state.map.zoom, Math.min(state.map.height / (AUTO_3D_SPAN * 1.6), 1));
  state.map.requestDraw();
  afterMapChange(false);
}

// ------------------------------------------------------------------ 3D

async function enter3D(x, z, distance = null, yaw = null) {
  if (!state.view) return;
  const wasActive = state.mode === "3d";
  if (!wasActive) state.modeSwitchedAt = performance.now();
  state.mode = "3d";
  document.body.classList.add("mode-3d");
  $("#mode-pill").textContent = "3D";
  $("#hint").hidden = true;
  $("#tooltip").hidden = true;
  $("#three-d-distance").textContent = "";
  const map = state.map;
  const span = distance ?? Math.min(map.visibleSpan(), AUTO_3D_SPAN);
  try {
    setLoading("Preparando 3D…");
    const tileLevel0 = state.world.tileSpan(0);
    await state.world.loadTile(0, Math.floor(x / tileLevel0), Math.floor(z / tileLevel0)).catch(() => null);
    await state.view.enter({ x, z, distance: wasActive ? span : span * 1.05, yaw: yaw ?? (wasActive ? state.view.state().yaw : 0) });
  } catch (error) {
    console.error(error);
    state.mode = "2d";
    document.body.classList.remove("mode-3d");
    $("#mode-pill").textContent = "2D";
    setLoading(null);
    $("#map-error").hidden = false;
    $("#map-error").innerHTML = `<div><strong>No se pudo iniciar el 3D</strong>${escapeHtml(error.message)}<br><br><button class="secondary-button" onclick="this.closest('.map-error').hidden=true">Volver al mapa</button></div>`;
    return;
  }
  scheduleHashUpdate();
}

function exit3D(view) {
  if (state.mode !== "3d") return;
  state.mode = "2d";
  state.modeSwitchedAt = performance.now();
  document.body.classList.remove("mode-3d");
  state.view.exit();
  $("#mode-pill").textContent = "2D";
  $("#compass-needle").style.transform = "";
  const map = state.map;
  map.centerX = view.x;
  map.centerZ = view.z;
  map.zoom = Math.min(map.width, map.height) / (AUTO_3D_SPAN * 1.9);
  map.requestDraw();
  setLoading(null);
  afterMapChange(false);
}

function setupView3D() {
  state.view = new View3D($("#view3d"), state.world, state.textures, {
    markerLayer: $("#markers3d"),
    onExit: (view) => { if (!inGrace()) exit3D(view); },
    onYaw: (yaw) => { $("#compass-needle").style.transform = `rotate(${-yaw}rad)`; },
    onMove: () => scheduleHashUpdate(),
    onLoading: (missing, total) => {
      if (state.mode !== "3d") return;
      if (missing > 0) setLoading(`Cargando terreno 3D… ${Math.max(0, total - missing)}/${total} chunks`);
      else setLoading(null);
    },
    onHover: (hit) => {
      if (!hit) return;
      updatePosition(hit.x, hit.z, { y: hit.y, gid: hit.gid });
    },
    onPick: (hit) => {
      const column = state.world.columnAt(hit.x, hit.z);
      selectLocation({
        x: hit.x, z: hit.z, y: hit.y,
        label: prettyBlock(hit.gid),
        detail: `Y ${hit.y}${column?.biome ? ` · ${column.biome.name}` : ""}`,
      });
    },
  });
  state.view.renderDistance = state.settings.renderDistance;
  // Swallow leftover wheel momentum right after switching from 2D, so it does not bounce back.
  $("#view3d").addEventListener("wheel", (event) => {
    if (inGrace()) { event.preventDefault(); event.stopPropagation(); }
  }, { capture: true, passive: false });
  state.view.setMarkers(() => visibleMarkers().map((marker) => {
    marker.surfaceY = markerSurfaceY(marker);
    return marker;
  }), renderMarkerElement);
}

// ------------------------------------------------------------------ URL state

let hashTimer = 0;
function scheduleHashUpdate() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(() => {
    const params = new URLSearchParams();
    if (state.mode === "3d" && state.view?.active) {
      const view = state.view.state();
      params.set("x", Math.round(view.x));
      params.set("z", Math.round(view.z));
      params.set("d", Math.round(view.distance));
      params.set("yaw", view.yaw.toFixed(2));
      params.set("mode", "3d");
    } else {
      params.set("x", Math.round(state.map.centerX));
      params.set("z", Math.round(state.map.centerZ));
      params.set("zoom", state.map.zoom.toFixed(4));
    }
    if (state.settings.layer !== "biomes") params.set("layer", state.settings.layer);
    history.replaceState(null, "", `#${params}`);
  }, 250);
}

function applyHash() {
  const params = new URLSearchParams(location.hash.slice(1) || location.search.slice(1));
  const x = Number(params.get("x"));
  const z = Number(params.get("z"));
  if (!params.has("x") || !Number.isFinite(x) || !Number.isFinite(z)) return false;
  if (params.get("layer") === "terrain") {
    state.settings.layer = "terrain";
    state.map.setLayer("terrain");
  }
  if (params.get("mode") === "3d") {
    state.map.centerX = x;
    state.map.centerZ = z;
    state.map.zoom = Math.min(state.map.width, state.map.height) / (AUTO_3D_SPAN * 1.9);
    enter3D(x, z, Number(params.get("d")) || 120, Number(params.get("yaw")) || 0);
    return true;
  }
  const zoom = Number(params.get("zoom"));
  state.map.centerX = x;
  state.map.centerZ = z;
  if (Number.isFinite(zoom) && zoom > 0) state.map.zoom = Math.min(zoom, Math.min(state.map.width, state.map.height) / (AUTO_3D_SPAN * 1.05));
  state.map.requestDraw();
  return true;
}

// ------------------------------------------------------------------ panels

const PANEL_TITLES = {
  biomes: "Biomas", structures: "Estructuras", search: "Buscar", pins: "Pines",
  display: "Vista", goto: "Ir a coordenadas", addons: "Add-ons del mundo",
};

function openPanel(name) {
  state.panel = state.panel === name ? null : name;
  document.querySelectorAll(".rail-button").forEach((button) => button.classList.toggle("active", button.dataset.panel === state.panel));
  $("#panel").hidden = !state.panel;
  if (state.panel) renderPanel();
}

function packLabel(pack, packName) {
  return pack === "minecraft" ? `<span class="badge vanilla">Minecraft</span>` : `<span class="badge">${escapeHtml(packName || "Add-on")}</span>`;
}

function renderPanel() {
  const body = $("#panel-body");
  $("#panel-title").textContent = PANEL_TITLES[state.panel] || "";
  if (!state.world) { body.innerHTML = "<p>Cargando…</p>"; return; }
  const renderers = {
    biomes: renderBiomesPanel, structures: renderStructuresPanel, search: renderSearchPanel,
    pins: renderPinsPanel, display: renderDisplayPanel, goto: renderGotoPanel, addons: renderAddonsPanel,
  };
  renderers[state.panel]?.(body);
}

function renderBiomesPanel(body) {
  const biomes = state.world.biomes.map((biome, index) => ({ ...biome, index: index + 1 }));
  const groups = new Map();
  for (const biome of biomes) {
    const key = biome.pack === "minecraft" ? "Minecraft" : biome.packName || "Add-ons (sin identificar)";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(biome);
  }
  const total = biomes.reduce((sum, biome) => sum + biome.columns, 0) || 1;
  body.innerHTML = `
    <p>Bioma de la superficie de cada columna guardada. Haz clic para resaltarlo en el mapa.</p>
    <div class="segmented" style="margin-bottom:10px">
      <button type="button" data-layer="biomes" class="${state.settings.layer === "biomes" ? "active" : ""}">Biomas</button>
      <button type="button" data-layer="terrain" class="${state.settings.layer === "terrain" ? "active" : ""}">Terreno</button>
    </div>
    <input class="panel-input" id="biome-filter" placeholder="Filtrar biomas…" autocomplete="off">
    ${state.map.highlightBiome !== null ? `<div class="panel-section">Resaltado activo <button type="button" data-clear-highlight>Quitar</button></div>` : ""}
    <div id="biome-groups">
    ${[...groups.entries()].map(([group, list]) => `
      <div class="panel-section">${escapeHtml(group)} <span>${list.length}</span></div>
      <div class="row-list">
        ${list.sort((a, b) => b.columns - a.columns).map((biome) => `
          <button type="button" class="row ${state.map.highlightBiome === biome.index ? "active" : ""}" data-biome="${biome.index}" data-name="${escapeHtml(biome.name.toLowerCase())}">
            <span class="swatch" style="background:${biome.color}"></span>
            <span class="label"><strong>${escapeHtml(biome.name)}${biome.uncertain ? `<span class="badge warn">sin confirmar</span>` : ""}</strong>
              <small>${escapeHtml(biome.key)}</small></span>
            <span class="count">${(biome.columns / total * 100).toFixed(biome.columns / total < 0.01 ? 2 : 1)}%</span>
          </button>`).join("")}
      </div>`).join("")}
    </div>
    <p class="panel-note" style="margin-top:14px">Los biomas de add-ons (Biomes O' Plenty, Ocean Biomes) se guardan con números asignados por el servidor. Se identifican por los bloques que generan; los que no se pudieron confirmar llevan “probable”.</p>`;
}

function renderStructuresPanel(body) {
  const packs = new Map();
  for (const type of state.types.values()) {
    if (!packs.has(type.pack)) packs.set(type.pack, { name: type.pack === "minecraft" ? "Minecraft" : type.packName, color: type.color, types: [] });
    packs.get(type.pack).types.push(type);
  }
  const ordered = [...packs.entries()].sort((a, b) => (a[0] === "minecraft" ? -1 : b[0] === "minecraft" ? 1 : a[1].name.localeCompare(b[1].name)));
  const total = state.world.structures.length;
  const addonTotal = state.world.structures.filter((item) => item.pack !== "minecraft").length;
  body.innerHTML = `
    <p>${fmt(total)} estructuras encontradas en los chunks guardados, ${fmt(addonTotal)} de add-ons. Las ubicaciones salen del propio mundo: cajas de estructuras guardadas, aldeas registradas, cofres sin abrir y spawners.</p>
    <div class="panel-section">Mostrar <span><button type="button" data-all="1">Todas</button> · <button type="button" data-all="0">Ninguna</button></span></div>
    ${ordered.map(([pack, info]) => {
      const enabled = info.types.filter((type) => type.enabled).length;
      const count = info.types.reduce((sum, type) => sum + type.count, 0);
      return `<details class="pack-group" ${pack === "minecraft" || ordered.length < 6 ? "open" : ""}>
        <summary><input type="checkbox" data-pack="${escapeHtml(pack)}" ${enabled === info.types.length ? "checked" : ""} aria-label="Mostrar todo ${escapeHtml(info.name)}">
          <span class="pack-dot" style="background:${info.color}"></span>${escapeHtml(info.name)}<span class="count">${count}</span></summary>
        <div class="row-list">
          ${info.types.sort((a, b) => b.count - a.count).map((type) => `
            <label class="row">
              <input type="checkbox" data-type="${escapeHtml(type.key)}" ${type.enabled ? "checked" : ""}>
              <span class="marker-icon" style="background:${type.color}">${escapeHtml(type.icon)}</span>
              <span class="label"><strong>${escapeHtml(type.name)}</strong></span>
              <button type="button" class="count" data-list="${escapeHtml(type.key)}" title="Ver la lista" style="background:none;border:0">${type.count} ›</button>
            </label>`).join("")}
        </div>
      </details>`;
    }).join("")}
    <div id="structure-list"></div>`;
}

function renderStructureList(typeKey) {
  const container = $("#structure-list");
  if (!container) return;
  const type = state.types.get(typeKey);
  const [cx, cz] = currentCenter();
  const items = state.markers.filter((marker) => marker.typeKey === typeKey)
    .sort((a, b) => Math.hypot(a.x - cx, a.z - cz) - Math.hypot(b.x - cx, b.z - cz));
  container.innerHTML = `<div class="panel-section">${escapeHtml(type.name)} · más cercanas</div>
    <div class="row-list">${items.slice(0, 200).map((marker) => `
      <button type="button" class="row" data-marker="${marker.id}">
        <span class="marker-icon" style="background:${marker.color}">${escapeHtml(marker.icon)}</span>
        <span class="label"><strong>X ${fmt(marker.x)} · Z ${fmt(marker.z)}</strong><small>${fmt(Math.hypot(marker.x - cx, marker.z - cz))} bloques · ${escapeHtml(marker.source)}</small></span>
      </button>`).join("")}</div>`;
  container.scrollIntoView({ behavior: "smooth", block: "start" });
}

function currentCenter() {
  if (state.mode === "3d" && state.view?.active) {
    const view = state.view.state();
    return [view.x, view.z];
  }
  return [state.map.centerX, state.map.centerZ];
}

function renderSearchPanel(body) {
  body.innerHTML = `
    <p>Busca estructuras (vanilla o de add-ons), add-ons o biomas por nombre.</p>
    <input class="panel-input" id="search-input" placeholder="Ej. torre, well dungeon, aldea, bayou…" autocomplete="off">
    <div id="search-results" class="row-list" style="margin-top:10px"></div>`;
  const input = $("#search-input");
  input.focus();
  input.addEventListener("input", () => runSearch(input.value));
}

function runSearch(query) {
  const results = $("#search-results");
  const text = query.trim().toLowerCase();
  if (text.length < 2) { results.innerHTML = ""; return; }
  const [cx, cz] = currentCenter();
  const structures = state.markers
    .filter((marker) => `${marker.name} ${marker.packName} ${marker.type}`.toLowerCase().includes(text))
    .sort((a, b) => Math.hypot(a.x - cx, a.z - cz) - Math.hypot(b.x - cx, b.z - cz))
    .slice(0, 60);
  const biomes = state.world.biomes
    .map((biome, index) => ({ ...biome, index: index + 1 }))
    .filter((biome) => `${biome.name} ${biome.key}`.toLowerCase().includes(text));
  results.innerHTML = [
    ...biomes.map((biome) => `
      <button type="button" class="row" data-biome-go="${biome.index}">
        <span class="swatch" style="background:${biome.color}"></span>
        <span class="label"><strong>${escapeHtml(biome.name)}</strong><small>Bioma · ${escapeHtml(biome.packName || "Minecraft")}</small></span>
      </button>`),
    ...structures.map((marker) => `
      <button type="button" class="row" data-marker="${marker.id}">
        <span class="marker-icon" style="background:${marker.color}">${escapeHtml(marker.icon)}</span>
        <span class="label"><strong>${escapeHtml(marker.name)}</strong><small>${escapeHtml(marker.packName)} · ${fmt(Math.hypot(marker.x - cx, marker.z - cz))} bloques</small></span>
      </button>`),
  ].join("") || `<p class="panel-note">Sin resultados.</p>`;
}

function renderPinsPanel(body) {
  body.innerHTML = `
    <p>Los pines se guardan solo en este navegador. Selecciona un punto o una estructura y pulsa “Guardar pin”.</p>
    <div class="row-list">
      ${state.pins.length ? state.pins.map((pin, index) => `
        <div class="row">
          <span class="marker-icon" style="background:#fff">⚑</span>
          <button type="button" class="label" data-pin="${index}" style="background:none;border:0;text-align:left;padding:0">
            <strong>${escapeHtml(pin.name)}</strong><small>X ${fmt(pin.x)} · Z ${fmt(pin.z)}</small></button>
          <button type="button" class="icon-button" data-pin-remove="${index}" aria-label="Eliminar ${escapeHtml(pin.name)}">×</button>
        </div>`).join("") : `<p class="panel-note">Todavía no hay pines.</p>`}
    </div>`;
}

function renderDisplayPanel(body) {
  const textures = state.textures;
  const addonCount = textures?.addonTextureCount() ?? 0;
  body.innerHTML = `
    <div class="panel-section">Capa del mapa</div>
    <div class="segmented">
      <button type="button" data-layer="biomes" class="${state.settings.layer === "biomes" ? "active" : ""}">Biomas</button>
      <button type="button" data-layer="terrain" class="${state.settings.layer === "terrain" ? "active" : ""}">Terreno</button>
    </div>
    <div class="panel-section">Mapa</div>
    <label class="option"><input type="checkbox" data-setting="hillshade" ${state.settings.hillshade ? "checked" : ""}> Sombreado de relieve</label>
    <label class="option"><input type="checkbox" data-setting="grid" ${state.settings.grid ? "checked" : ""}> Cuadrícula de chunks al acercar</label>
    <label class="option"><input type="checkbox" data-setting="outlines" ${state.settings.outlines ? "checked" : ""}> Contorno real de las estructuras</label>
    <label class="option"><input type="checkbox" data-setting="labels" ${state.settings.labels ? "checked" : ""}> Nombres de estructuras al acercar</label>
    <div class="panel-section">3D</div>
    <label class="option"><input type="checkbox" data-setting="auto3d" ${state.settings.auto3d ? "checked" : ""}> Cambiar a 3D al acercar</label>
    <div class="range-row">Distancia
      <input type="range" min="5" max="16" step="1" value="${state.settings.renderDistance}" data-setting="renderDistance">
      <output id="render-distance">${state.settings.renderDistance} chunks</output></div>
    <div class="panel-section">Texturas</div>
    <p class="panel-note">Las texturas de Minecraft se cargan del repositorio oficial de Mojang (bedrock-samples ${escapeHtml(state.world.json.textures.version)}).
      Los bloques de add-ons (${fmt(addonCount)} texturas) se muestran con su color medio porque sus texturas no se publican.</p>
    <p class="panel-note">${textures?.addonTexturesLoaded ? "✓ Usando las texturas reales de los add-ons guardadas en este navegador." : "En tu computadora puedes usar las texturas reales: abre el ZIP del servidor. Se lee aquí mismo y no se sube a ningún sitio."}</p>
    <label class="secondary-button" style="display:inline-flex;align-items:center;cursor:pointer">Abrir ZIP del servidor…
      <input type="file" id="addon-zip" accept=".zip,application/zip" hidden></label>
    ${textures?.addonTexturesLoaded ? `<button type="button" class="secondary-button" id="forget-addon" style="margin-left:6px">Olvidar</button>` : ""}
    <div class="feedback" id="addon-feedback"></div>`;
}

function renderGotoPanel(body) {
  const [cx, cz] = currentCenter();
  body.innerHTML = `
    <p>Escribe coordenadas X / Z del mundo para centrarlas.</p>
    <form class="tool-form" id="goto-form">
      <label>X<input class="panel-input" id="goto-x" type="number" step="1" value="${Math.round(cx)}" required></label>
      <label>Z<input class="panel-input" id="goto-z" type="number" step="1" value="${Math.round(cz)}" required></label>
      <label class="option full" style="flex-direction:row"><input type="checkbox" id="goto-3d"> Abrir en 3D</label>
      <button type="submit" class="primary-button full">Ir</button>
    </form>
    <div class="feedback" id="goto-feedback"></div>
    <div class="panel-section">Límites del mundo guardado</div>
    <p class="panel-note">X ${fmt(state.world.bounds.minX)} … ${fmt(state.world.bounds.maxX)} · Z ${fmt(state.world.bounds.minZ)} … ${fmt(state.world.bounds.maxZ)}<br>${fmt(state.world.map.chunkCount)} chunks guardados.</p>`;
}

function renderAddonsPanel(body) {
  const structureCounts = new Map();
  for (const item of state.world.structures) structureCounts.set(item.pack, (structureCounts.get(item.pack) || 0) + 1);
  const biomeCounts = new Map();
  for (const biome of state.world.biomes) if (biome.pack) biomeCounts.set(biome.pack, (biomeCounts.get(biome.pack) || 0) + 1);
  const addons = state.world.json.addons;
  body.innerHTML = `
    <p>${addons.length} add-ons activos en ${escapeHtml(state.world.json.world.name)} (los paquetes de Pokémon se omiten).</p>
    ${addons.map((addon) => {
      const structures = structureCounts.get(addon.id) || 0;
      const biomes = biomeCounts.get(addon.id) || 0;
      const type = addon.types.length > 1 ? "Comportamiento + recursos" : addon.types[0] === "behavior" ? "Comportamiento" : "Recursos";
      return `<div class="addon-card">
        <span class="pack-dot" style="width:10px;height:10px;border-radius:50%;background:${state.packColors.get(addon.id) || "#56635b"}"></span>
        <span class="label"><strong title="${escapeHtml(addon.name)}">${escapeHtml(addon.name)}</strong>
          <small>${type}${addon.versions[0] ? ` · v${escapeHtml(addon.versions[0])}` : ""}${structures ? ` · ${structures} estructuras` : ""}${biomes ? ` · ${biomes} biomas` : ""}</small></span>
        ${structures ? `<button type="button" class="secondary-button" data-addon-structures="${escapeHtml(addon.id)}">Ver</button>` : ""}
      </div>`;
    }).join("")}`;
}

function setupPanels() {
  document.querySelectorAll(".rail-button").forEach((button) => button.addEventListener("click", () => openPanel(button.dataset.panel)));
  $("#panel-close").addEventListener("click", () => openPanel(null));
  const body = $("#panel-body");
  body.addEventListener("input", (event) => {
    if (event.target.id === "biome-filter") {
      const text = event.target.value.trim().toLowerCase();
      body.querySelectorAll("[data-biome]").forEach((row) => { row.hidden = text && !row.dataset.name.includes(text); });
    } else if (event.target.dataset.setting === "renderDistance") {
      $("#render-distance").textContent = `${event.target.value} chunks`;
    }
  });
  body.addEventListener("change", async (event) => {
    const target = event.target;
    if (target.dataset.type) {
      state.types.get(target.dataset.type).enabled = target.checked;
      persistTypes();
      state.map.requestDraw();
      state.view?.clearMarkers();
      renderPanel();
    } else if (target.dataset.pack) {
      for (const type of state.types.values()) if (type.pack === target.dataset.pack) type.enabled = target.checked;
      persistTypes();
      state.map.requestDraw();
      state.view?.clearMarkers();
      renderPanel();
    } else if (target.dataset.setting) {
      const key = target.dataset.setting;
      state.settings[key] = target.type === "checkbox" ? target.checked : Number(target.value);
      saveSettings();
      applySettings();
    } else if (target.id === "addon-zip" && target.files[0]) {
      await loadAddonZip(target.files[0]);
    }
  });
  body.addEventListener("submit", (event) => {
    event.preventDefault();
    if (event.target.id === "goto-form") {
      const x = Number($("#goto-x").value);
      const z = Number($("#goto-z").value);
      const feedback = $("#goto-feedback");
      if (!Number.isFinite(x) || !Number.isFinite(z)) { feedback.textContent = "Coordenadas no válidas."; return; }
      const inside = state.world.hasChunk(Math.floor(x / 16), Math.floor(z / 16));
      feedback.textContent = inside ? "Ubicación centrada." : "Esa ubicación no tiene chunks guardados; se centra igualmente.";
      if ($("#goto-3d").checked && inside) enter3D(x, z, 100);
      else goTo(x, z);
      selectLocation({ x: Math.round(x), z: Math.round(z), label: "Coordenadas", detail: "" });
    }
  });
  body.addEventListener("click", async (event) => {
    const target = event.target.closest("button, [data-biome]");
    if (!target) return;
    if (target.dataset.layer) {
      state.settings.layer = target.dataset.layer;
      saveSettings();
      state.map.setLayer(state.settings.layer);
      if (state.mode === "3d") exit3D(state.view.state());
      renderPanel();
    } else if (target.dataset.biome) {
      const index = Number(target.dataset.biome);
      state.map.setHighlight(state.map.highlightBiome === index ? null : index);
      if (state.map.highlightBiome !== null && state.settings.layer !== "biomes") {
        state.settings.layer = "biomes";
        state.map.setLayer("biomes");
      }
      if (state.mode === "3d") exit3D(state.view.state());
      renderPanel();
    } else if (target.hasAttribute("data-clear-highlight")) {
      state.map.setHighlight(null);
      renderPanel();
    } else if (target.dataset.all) {
      for (const type of state.types.values()) type.enabled = target.dataset.all === "1";
      persistTypes();
      state.map.requestDraw();
      state.view?.clearMarkers();
      renderPanel();
    } else if (target.dataset.list) {
      event.preventDefault();
      renderStructureList(target.dataset.list);
    } else if (target.dataset.marker) {
      const marker = state.markers[Number(target.dataset.marker)];
      const type = state.types.get(marker.typeKey);
      if (!type.enabled) { type.enabled = true; persistTypes(); }
      selectMarker(marker, true);
    } else if (target.dataset.biomeGo) {
      const biome = state.world.biomes[Number(target.dataset.biomeGo) - 1];
      const [cx, cz] = currentCenter();
      const nearest = [...biome.samples].sort((a, b) => Math.hypot(a[0] - cx, a[1] - cz) - Math.hypot(b[0] - cx, b[1] - cz))[0];
      if (nearest) {
        state.map.setHighlight(Number(target.dataset.biomeGo));
        if (state.mode === "3d") exit3D(state.view.state());
        goTo(nearest[0], nearest[1], Math.min(state.map.width, state.map.height) / 1400);
      }
    } else if (target.dataset.pin) {
      const pin = state.pins[Number(target.dataset.pin)];
      selectMarker({ ...pin, key: `p${pin.x},${pin.z},${pin.name}`, icon: "⚑", color: "#ffffff", isPin: true }, true);
    } else if (target.dataset.pinRemove) {
      state.pins.splice(Number(target.dataset.pinRemove), 1);
      savePins();
      state.map.requestDraw();
      state.view?.clearMarkers();
      renderPanel();
    } else if (target.dataset.addonStructures) {
      for (const type of state.types.values()) type.enabled = type.pack === target.dataset.addonStructures;
      persistTypes();
      state.map.requestDraw();
      state.view?.clearMarkers();
      openPanel("structures");
    } else if (target.id === "forget-addon") {
      await state.textures.forgetAddonTextures();
      toast("Texturas de add-ons olvidadas; se aplicará al recargar.");
    }
  });
}

async function loadAddonZip(file) {
  const feedback = $("#addon-feedback");
  feedback.classList.remove("error");
  feedback.textContent = "Leyendo el ZIP…";
  try {
    const result = await state.textures.loadAddonZip(file, (done, total) => { feedback.textContent = `Extrayendo texturas… ${done}/${total}`; });
    if (!result.found) {
      feedback.classList.add("error");
      feedback.textContent = "Ese ZIP no contiene las texturas de los add-ons de este mundo.";
      return;
    }
    feedback.textContent = `✓ ${result.found} de ${result.total} texturas de add-ons cargadas.`;
    state.map.invalidate();
    state.view?.refreshTextures();
  } catch (error) {
    console.error(error);
    feedback.classList.add("error");
    feedback.textContent = `No se pudo leer el ZIP: ${error.message}`;
  }
}

function applySettings() {
  const map = state.map;
  map.hillshade = state.settings.hillshade;
  map.showGrid = state.settings.grid;
  map.invalidate();
  if (state.view) state.view.setRenderDistance(state.settings.renderDistance);
  afterMapChange(false);
}

// ------------------------------------------------------------------ controls

function setupControls() {
  $("#zoom-in").addEventListener("click", () => {
    if (state.mode === "3d") state.view.zoomBy(1 / 1.35);
    else { state.map.zoomAt(1.5); afterMapChange(); }
  });
  $("#zoom-out").addEventListener("click", () => {
    if (state.mode === "3d") state.view.zoomBy(1.35);
    else { state.map.zoomAt(1 / 1.5); afterMapChange(); }
  });
  $("#reset-view").addEventListener("click", () => {
    if (state.mode === "3d") exit3D(state.view.state());
    state.map.fitWorld();
    afterMapChange(false);
  });
  $("#compass").addEventListener("click", () => state.view?.rotateNorth());
  $("#mode-pill").addEventListener("click", () => {
    if (state.mode === "3d") exit3D(state.view.state());
    else enter3D(state.map.centerX, state.map.centerZ, Math.min(state.map.visibleSpan(), 200));
  });
  $("#mode-pill").style.cursor = "pointer";
  $("#mode-pill").title = "Cambiar entre 2D y 3D";
  $("#hint-action").addEventListener("click", () => enter3D(state.map.centerX, state.map.centerZ, Math.min(state.map.visibleSpan(), 220)));
  $("#fullscreen").addEventListener("click", async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await $("#stage").requestFullscreen();
    } catch (error) {
      toast("La pantalla completa no está disponible.");
    }
  });
  $("#screenshot").addEventListener("click", () => {
    const link = document.createElement("a");
    link.download = `tacho-world-2-${state.mode}.png`;
    link.href = state.mode === "3d" ? state.view.screenshot() : state.map.snapshot();
    link.click();
  });
  $("#copy-seed").addEventListener("click", () => copyText(state.world.json.world.seed, "Semilla copiada"));
  $("#share-view").addEventListener("click", () => {
    scheduleHashUpdate();
    setTimeout(() => copyText(location.href, "Enlace de esta vista copiado"), 300);
  });
  const resize = () => {
    state.map.resize();
    state.view?.resize();
    updateScale();
  };
  window.addEventListener("resize", resize);
  document.addEventListener("fullscreenchange", () => setTimeout(resize, 50));
}

// ------------------------------------------------------------------ boot

async function boot() {
  loadSettings();
  loadPins();
  try {
    state.world = await loadWorld();
  } catch (error) {
    console.error(error);
    setLoading(null);
    $("#map-error").hidden = false;
    $("#map-error").innerHTML = `<div><strong>No se pudieron cargar los datos del mundo</strong>${escapeHtml(error.message)}</div>`;
    return;
  }
  const world = state.world;
  $("#seed-value").textContent = world.json.world.seed;
  $("#seed-meta").textContent = `${world.json.world.edition} · ${fmt(world.map.chunkCount)} chunks`;
  $("#world-name").textContent = world.json.world.name;
  document.title = `${world.json.world.name} — World Explorer`;

  state.textures = new TextureManager(world);
  state.map = new Map2D($("#map2d"), world, state.textures);
  state.map.layer = state.settings.layer;
  state.map.hillshade = state.settings.hillshade;
  state.map.showGrid = state.settings.grid;
  state.map.overlay = drawOverlay;
  state.map.fitWorld();
  setupStructures();
  setupMapInteraction();
  setupPanels();
  setupControls();
  setupView3D();
  updateScale();
  const restored = applyHash();
  if (!restored) setLoading("Cargando texturas de Minecraft…");

  state.textures.init((done, total) => {
    if (state.mode === "2d") setLoading(`Cargando texturas de Minecraft… ${done}/${total}`);
  }).then(() => {
    state.map.invalidate();
    if (state.view?.ready) state.view.refreshTextures();
    if (state.mode === "2d") setLoading(null);
  }).catch((error) => {
    console.error(error);
    setLoading(null);
  });
  if (state.panel) renderPanel();
}

boot();
