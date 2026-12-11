// 3D terrain view (three.js). Chunks are meshed in a worker and drawn with a texture array.

const SKY = 0x9cc3ec;
const ENTER_TILT = 0.62;

const vertexShader = /* glsl */ `
  in float layer;
  in vec3 tint;
  out vec2 vUv;
  out float vLayer;
  out vec3 vTint;
  out float vDepth;
  void main() {
    vUv = uv;
    vLayer = layer;
    vTint = tint;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vDepth = -mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const fragmentShader = /* glsl */ `
  precision highp sampler2DArray;
  uniform sampler2DArray atlas;
  layout(location = 0) out highp vec4 outColor;
  uniform float alphaCut;
  uniform float opacity;
  uniform vec3 fogColor;
  uniform float fogNear;
  uniform float fogFar;
  in vec2 vUv;
  in float vLayer;
  in vec3 vTint;
  in float vDepth;
  void main() {
    vec4 texel = texture(atlas, vec3(vUv, vLayer));
    if (texel.a < alphaCut) discard;
    vec3 color = texel.rgb * vTint;
    float fog = smoothstep(fogNear, fogFar, vDepth);
    outColor = vec4(mix(color, fogColor, fog), opacity);
  }
`;

export class View3D {
  constructor(container, world, textures, callbacks) {
    this.container = container;
    this.world = world;
    this.textures = textures;
    this.callbacks = callbacks;
    this.meshes = new Map();
    this.pending = new Map();
    this.queue = [];
    this.active = false;
    this.ready = false;
    this.requestId = 0;
    this.replies = new Map();
    this.radius = 9;
    this.renderDistance = 10;
    this.exitDistance = 520;
    this.lastHover = 0;
    this.markerElements = new Map();
  }

  init() {
    if (!this.initPromise) this.initPromise = this.setup().catch((error) => { this.initPromise = null; throw error; });
    return this.initPromise;
  }

  async setup() {
    const THREE = await import("three");
    const { MapControls } = await import("three/addons/controls/MapControls.js");
    this.THREE = THREE;
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(SKY);
    this.container.appendChild(renderer.domElement);
    this.renderer = renderer;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.5, 2400);
    this.controls = new MapControls(this.camera, renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = false;
    this.controls.maxPolarAngle = 1.38;
    this.controls.minDistance = 6;
    this.controls.maxDistance = 900;
    this.controls.zoomSpeed = 1.2;
    this.group = new THREE.Group();
    this.scene.add(this.group);
    // Dark floor under chunks that were never saved, so they read as empty voids, like in 2D.
    const maxVoids = (2 * 16 + 1) ** 2;
    this.voids = new THREE.InstancedMesh(
      new THREE.PlaneGeometry(16, 16).rotateX(-Math.PI / 2).translate(8, 0, 8),
      new THREE.MeshBasicMaterial({ color: 0x0d120f }),
      maxVoids,
    );
    this.voids.count = 0;
    this.voids.frustumCulled = false;
    this.scene.add(this.voids);
    this.voidMatrix = new THREE.Matrix4();
    this.buildMaterials();

    this.worker = new Worker(new URL("./mesher.worker.js", import.meta.url), { type: "module" });
    this.worker.onmessage = (event) => this.onWorkerMessage(event.data);
    this.worker.postMessage({
      type: "init",
      table: this.textures.blockTable(),
      baseUrl: new URL("data/voxels/", location.href).href,
      regionSize: this.world.map.voxelRegion,
      regions: this.world.map.voxelRegions,
    });

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    const element = renderer.domElement;
    element.addEventListener("pointermove", (event) => this.onPointerMove(event));
    element.addEventListener("pointerdown", (event) => { this.downAt = [event.clientX, event.clientY]; });
    element.addEventListener("pointerup", (event) => {
      if (!this.downAt) return;
      const moved = Math.hypot(event.clientX - this.downAt[0], event.clientY - this.downAt[1]);
      this.downAt = null;
      if (moved < 5) this.pick(event, true);
    });
    element.addEventListener("pointerleave", () => this.callbacks.onHover?.(null));
    this.controls.addEventListener("change", () => this.onCameraChange());
    window.addEventListener("resize", () => this.resize());
    this.resize();
    this.ready = true;
  }

  buildMaterials() {
    const THREE = this.THREE;
    const gl = this.renderer.getContext();
    const atlas = this.textures.atlasData(gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS));
    const texture = new THREE.DataArrayTexture(atlas.data, atlas.width, atlas.height, atlas.depth);
    texture.format = THREE.RGBAFormat;
    texture.type = THREE.UnsignedByteType;
    texture.magFilter = THREE.NearestFilter;
    texture.minFilter = THREE.NearestMipmapLinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    texture.needsUpdate = true;
    this.atlas?.dispose();
    this.atlas = texture;
    const make = (options) => new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader,
      uniforms: {
        atlas: { value: texture },
        alphaCut: { value: options.alphaCut },
        opacity: { value: options.opacity ?? 1 },
        fogColor: { value: new THREE.Color(SKY) },
        fogNear: { value: 200 },
        fogFar: { value: 340 },
      },
      transparent: !!options.transparent,
      depthWrite: !options.transparent,
      side: options.side ?? THREE.FrontSide,
    });
    const old = this.materials;
    this.materials = {
      solid: make({ alphaCut: 0.02 }),
      cutout: make({ alphaCut: 0.45, side: THREE.DoubleSide }),
      water: make({ alphaCut: 0.0, opacity: 0.74, transparent: true }),
    };
    if (old) {
      for (const entry of this.meshes.values()) {
        for (const mesh of entry.objects) mesh.material = this.materials[mesh.userData.pass];
      }
      Object.values(old).forEach((material) => material.dispose());
    }
  }

  refreshTextures() {
    if (!this.ready) return;
    this.buildMaterials();
    this.worker.postMessage({ type: "table", table: this.textures.blockTable() });
    this.remeshAll();
  }

  setRenderDistance(chunksRadius) {
    this.renderDistance = chunksRadius;
    this.updateChunks();
  }

  remeshAll() {
    for (const [key, entry] of this.meshes) {
      entry.objects.forEach((mesh) => { this.group.remove(mesh); mesh.geometry.dispose(); });
      this.meshes.delete(key);
    }
    this.pending.clear();
    this.queue = [];
    this.updateChunks();
  }

  resize() {
    if (!this.renderer) return;
    const width = this.container.clientWidth || 1;
    const height = this.container.clientHeight || 1;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  async enter({ x, z, distance, yaw = 0, y = null }) {
    await this.init();
    this.container.hidden = false;
    this.active = true;
    this.resize();
    const groundY = y ?? (await this.surfaceHeight(x, z)) ?? 70;
    const clamped = Math.min(distance, this.exitDistance * 0.92);
    this.controls.target.set(x, groundY, z);
    const tilt = ENTER_TILT;
    this.camera.position.set(
      x + Math.sin(yaw) * Math.sin(tilt) * clamped,
      groundY + Math.cos(tilt) * clamped,
      z + Math.cos(yaw) * Math.sin(tilt) * clamped,
    );
    this.camera.lookAt(this.controls.target);
    this.controls.update();
    this.updateChunks(true);
    this.loop();
  }

  exit() {
    this.active = false;
    this.container.hidden = true;
    for (const element of this.markerElements.values()) element.remove();
    this.markerElements.clear();
  }

  loop() {
    if (!this.active) return;
    requestAnimationFrame(() => this.loop());
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.updateMarkers();
  }

  state() {
    const target = this.controls.target;
    const offset = this.camera.position.clone().sub(target);
    return {
      x: target.x, y: target.y, z: target.z,
      distance: offset.length(),
      yaw: Math.atan2(offset.x, offset.z),
    };
  }

  onCameraChange() {
    if (!this.active) return;
    const { distance, yaw } = this.state();
    const fogFar = Math.max(160, this.renderDistance * 16 * 0.96);
    for (const material of Object.values(this.materials)) {
      material.uniforms.fogFar.value = fogFar + distance * 0.6;
      material.uniforms.fogNear.value = fogFar * 0.55 + distance * 0.5;
    }
    this.callbacks.onMove?.(this.state());
    if (distance > this.exitDistance) {
      this.callbacks.onExit?.(this.state());
      return;
    }
    this.callbacks.onYaw?.(yaw);
    clearTimeout(this.chunkTimer);
    this.chunkTimer = setTimeout(() => this.updateChunks(), 80);
  }

  updateChunks(immediate = false) {
    if (!this.active || !this.ready) return;
    const { x, z } = this.controls.target;
    const centerX = Math.floor(x / 16);
    const centerZ = Math.floor(z / 16);
    const radius = this.renderDistance;
    const wanted = [];
    let voids = 0;
    for (let dz = -radius; dz <= radius; dz += 1) {
      for (let dx = -radius; dx <= radius; dx += 1) {
        const distance = Math.hypot(dx, dz);
        if (distance > radius + 0.5) continue;
        const cx = centerX + dx;
        const cz = centerZ + dz;
        if (!this.world.hasChunk(cx, cz)) {
          if (voids < this.voids.instanceMatrix.count) {
            this.voids.setMatrixAt(voids, this.voidMatrix.makeTranslation(cx * 16, this.voidHeight(cx, cz), cz * 16));
            voids += 1;
          }
          continue;
        }
        wanted.push({ cx, cz, distance });
      }
    }
    this.voids.count = voids;
    this.voids.instanceMatrix.needsUpdate = true;
    wanted.sort((first, second) => first.distance - second.distance);
    const wantedKeys = new Set(wanted.map(({ cx, cz }) => `${cx},${cz}`));
    for (const [key, entry] of this.meshes) {
      const [cx, cz] = key.split(",").map(Number);
      if (Math.hypot(cx - centerX, cz - centerZ) > radius + 3) {
        entry.objects.forEach((mesh) => { this.group.remove(mesh); mesh.geometry.dispose(); });
        this.meshes.delete(key);
      }
    }
    this.queue = wanted.filter(({ cx, cz }) => {
      const key = `${cx},${cz}`;
      return !this.meshes.has(key) && !this.pending.has(key);
    });
    this.pump();
    const missing = wanted.filter(({ cx, cz }) => !this.meshes.has(`${cx},${cz}`)).length;
    this.callbacks.onLoading?.(missing, wanted.length);
    void immediate;
  }

  // Height for the dark floor of an unsaved chunk: a bit below the lowest saved neighbour edge.
  voidHeight(cx, cz) {
    let lowest = Infinity;
    for (let index = 0; index < 16; index += 3) {
      for (const [x, z] of [
        [cx * 16 - 1, cz * 16 + index], [cx * 16 + 16, cz * 16 + index],
        [cx * 16 + index, cz * 16 - 1], [cx * 16 + index, cz * 16 + 16],
      ]) {
        const column = this.world.columnAt(x, z, 1);
        if (column && !column.missing) lowest = Math.min(lowest, column.height - column.water);
      }
    }
    return Number.isFinite(lowest) ? lowest - 6 : this.controls.target.y - 10;
  }

  pump() {
    while (this.pending.size < 6 && this.queue.length) {
      const { cx, cz } = this.queue.shift();
      const key = `${cx},${cz}`;
      const id = ++this.requestId;
      this.pending.set(key, id);
      this.worker.postMessage({ type: "mesh", id, cx, cz });
    }
  }

  onWorkerMessage(message) {
    if (message.type === "mesh") {
      const key = `${message.cx},${message.cz}`;
      if (this.pending.get(key) !== message.id) return;
      this.pending.delete(key);
      if (!message.error && !message.empty) this.addChunk(message);
      else this.meshes.set(key, { objects: [] });
      this.pump();
      if (!this.pending.size && !this.queue.length) this.callbacks.onLoading?.(0, 0);
      else if (this.requestId % 6 === 0) {
        const total = this.queue.length + this.pending.size;
        this.callbacks.onLoading?.(total, total + this.meshes.size);
      }
    } else if (this.replies.has(message.id)) {
      this.replies.get(message.id)(message);
      this.replies.delete(message.id);
    }
  }

  addChunk(message) {
    const THREE = this.THREE;
    const objects = [];
    for (const pass of ["solid", "cutout", "water"]) {
      const data = message[pass];
      if (!data) continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(data.position, 3));
      geometry.setAttribute("uv", new THREE.BufferAttribute(data.uv, 2));
      geometry.setAttribute("layer", new THREE.BufferAttribute(data.layer, 1));
      geometry.setAttribute("tint", new THREE.BufferAttribute(data.tint, 3, true));
      geometry.setIndex(new THREE.BufferAttribute(data.index, 1));
      geometry.computeBoundingSphere();
      geometry.computeBoundingBox();
      const mesh = new THREE.Mesh(geometry, this.materials[pass]);
      mesh.position.set(message.cx * 16, 0, message.cz * 16);
      mesh.userData.pass = pass;
      mesh.renderOrder = pass === "water" ? 2 : 0;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      this.group.add(mesh);
      objects.push(mesh);
    }
    this.meshes.set(`${message.cx},${message.cz}`, { objects });
  }

  ask(message) {
    return new Promise((resolve) => {
      const id = ++this.requestId;
      this.replies.set(id, resolve);
      this.worker.postMessage({ ...message, id });
    });
  }

  async surfaceHeight(x, z) {
    const column = this.world.columnAt(Math.floor(x), Math.floor(z), 0);
    if (column && !column.missing) return column.height;
    if (!this.worker) return null;
    const reply = await this.ask({ type: "surface", x: Math.floor(x), z: Math.floor(z) });
    return reply.height;
  }

  async blockAt(x, y, z) {
    const reply = await this.ask({ type: "block", x, y, z });
    return reply.gid;
  }

  intersect(event) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const candidates = [];
    for (const entry of this.meshes.values()) {
      for (const mesh of entry.objects) if (mesh.userData.pass !== "water") candidates.push(mesh);
    }
    const hits = this.raycaster.intersectObjects(candidates, false);
    if (!hits.length) return null;
    const hit = hits[0];
    const normal = hit.face?.normal || new this.THREE.Vector3(0, 1, 0);
    const point = hit.point.clone().addScaledVector(normal, -0.02);
    return { x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) };
  }

  async pick(event, select) {
    const position = this.intersect(event);
    if (!position) return;
    const gid = await this.blockAt(position.x, position.y, position.z);
    if (select) this.callbacks.onPick?.({ ...position, gid });
  }

  onPointerMove(event) {
    const now = performance.now();
    if (now - this.lastHover < 90 || event.buttons) return;
    this.lastHover = now;
    const position = this.intersect(event);
    if (!position) { this.callbacks.onHover?.(null); return; }
    this.blockAt(position.x, position.y, position.z).then((gid) => this.callbacks.onHover?.({ ...position, gid }));
  }

  setMarkers(markers, render) {
    this.markerSource = markers;
    this.renderMarker = render;
  }

  updateMarkers() {
    const layer = this.callbacks.markerLayer;
    if (!layer || !this.markerSource) return;
    const THREE = this.THREE;
    const { x: tx, z: tz } = this.controls.target;
    const limit = this.renderDistance * 16;
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    const seen = new Set();
    const vector = new THREE.Vector3();
    for (const marker of this.markerSource()) {
      if (Math.abs(marker.x - tx) > limit || Math.abs(marker.z - tz) > limit) continue;
      vector.set(marker.x + 0.5, (marker.surfaceY ?? marker.y ?? 64) + 2.5, marker.z + 0.5).project(this.camera);
      if (vector.z > 1 || vector.x < -1.1 || vector.x > 1.1 || vector.y < -1.1 || vector.y > 1.1) continue;
      const key = marker.key;
      seen.add(key);
      let element = this.markerElements.get(key);
      if (!element) {
        element = this.renderMarker(marker);
        layer.appendChild(element);
        this.markerElements.set(key, element);
      }
      element.style.left = `${((vector.x + 1) / 2) * width}px`;
      element.style.top = `${((1 - vector.y) / 2) * height}px`;
    }
    for (const [key, element] of this.markerElements) {
      if (!seen.has(key)) { element.remove(); this.markerElements.delete(key); }
    }
  }

  clearMarkers() {
    for (const element of this.markerElements.values()) element.remove();
    this.markerElements.clear();
  }

  rotateNorth() {
    if (!this.active) return;
    const { distance } = this.state();
    const target = this.controls.target;
    const tilt = Math.min(this.controls.getPolarAngle(), 1.2);
    this.camera.position.set(target.x, target.y + Math.cos(tilt) * distance, target.z + Math.sin(tilt) * distance);
    this.controls.update();
  }

  zoomBy(factor) {
    if (!this.active) return;
    const target = this.controls.target;
    const offset = this.camera.position.clone().sub(target).multiplyScalar(factor);
    this.camera.position.copy(target).add(offset);
    this.controls.update();
  }

  screenshot() {
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL("image/png");
  }
}
