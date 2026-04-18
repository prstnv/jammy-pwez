import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const incoming = Portal.readPortalParams();
document.getElementById('username').textContent = incoming.username;

await RAPIER.init();

// ---------- Three.js renderer / scene / camera ----------
const canvas = document.getElementById('game');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0a0514);
scene.fog = new THREE.Fog(0x0a0514, 50, 140);

const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 500);

function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
resize();
addEventListener('resize', resize);

// ---------- Lighting ----------
scene.add(new THREE.HemisphereLight(0xb6c0ff, 0x382040, 0.55));

const sun = new THREE.DirectionalLight(0xfff1d6, 1.2);
sun.position.set(20, 40, 15);
sun.castShadow = true;
sun.shadow.mapSize.set(1024, 1024);
sun.shadow.camera.left = -40;
sun.shadow.camera.right = 40;
sun.shadow.camera.top = 40;
sun.shadow.camera.bottom = -40;
scene.add(sun);

// ---------- Physics world ----------
const world = new RAPIER.World({ x: 0, y: -25, z: 0 });
world.timestep = 1 / 60;

const groundMat = new THREE.MeshLambertMaterial({ color: 0x322846, flatShading: true });
const platformMat = new THREE.MeshLambertMaterial({ color: 0x6b7a99, flatShading: true });

// Meshes the orbit camera is allowed to collide with.
const collidables = [];

function addStaticBox(size, position, material) {
  const [sx, sy, sz] = size;
  const [px, py, pz] = position;

  const mesh = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), material);
  mesh.position.set(px, py, pz);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  const body = world.createRigidBody(
    RAPIER.RigidBodyDesc.fixed().setTranslation(px, py, pz),
  );
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(sx / 2, sy / 2, sz / 2),
    body,
  );

  collidables.push(mesh);
}

addStaticBox([60, 1, 60], [0, -0.5, 0], groundMat);

// ---------- Asset loader (FBX / GLB) with matching trimesh colliders ----------
// Walks every mesh inside the loaded asset, bakes its world transform into the
// vertex positions, and creates a Rapier trimesh collider that exactly matches
// the visual geometry (so the camera and player feel the same shape they see).
const fbxLoader = new FBXLoader();
const gltfLoader = new GLTFLoader();
const _vTmp = new THREE.Vector3();

async function loadAssetWithTrimesh(url, position, opts = {}) {
  const {
    scale = 1,
    rotationY = 0,
    psxTextureFilter = true,
    alignBottom = false,    // shift the asset up so its bbox bottom sits at position.y
    textureUrl = null,      // override texture (FBX embedded paths are unreliable)
  } = opts;
  const ext = url.split('.').pop().toLowerCase();

  let root;
  if (ext === 'fbx') {
    root = await fbxLoader.loadAsync(url);
  } else if (ext === 'glb' || ext === 'gltf') {
    const gltf = await gltfLoader.loadAsync(url);
    root = gltf.scene;
  } else {
    throw new Error(`[asset] unsupported extension: ${ext}`);
  }

  root.position.set(position[0], position[1], position[2]);
  root.scale.setScalar(scale);
  root.rotation.y = rotationY;
  scene.add(root);
  root.updateMatrixWorld(true);

  // Snap bottom of bbox to position.y so the asset sits naturally on a surface.
  if (alignBottom) {
    const bbox = new THREE.Box3().setFromObject(root);
    root.position.y += position[1] - bbox.min.y;
    root.updateMatrixWorld(true);
  }

  // Manually-loaded override texture takes precedence over whatever the FBX
  // embedded (those paths are usually absolute-Windows-paths the browser can't fetch).
  let overrideTex = null;
  if (textureUrl) {
    overrideTex = await new THREE.TextureLoader().loadAsync(textureUrl);
    overrideTex.colorSpace = THREE.SRGBColorSpace;
    if (psxTextureFilter) {
      overrideTex.magFilter = THREE.NearestFilter;
      overrideTex.minFilter = THREE.NearestFilter;
      overrideTex.generateMipmaps = false;
    }
  }

  root.traverse(obj => {
    if (!obj.isMesh) return;
    obj.castShadow = true;
    obj.receiveShadow = true;

    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (overrideTex) {
        m.map = overrideTex;
        if (m.color) m.color.set(0xffffff); // don't tint the texture
      }
      if (psxTextureFilter && m.map && m.map !== overrideTex) {
        m.map.magFilter = THREE.NearestFilter;
        m.map.minFilter = THREE.NearestFilter;
        m.map.generateMipmaps = false;
      }
      m.needsUpdate = true;
    }

    collidables.push(obj);
  });

  // One trimesh collider per mesh inside the asset.
  let triCount = 0;
  root.traverse(obj => {
    if (!obj.isMesh) return;
    const geo = obj.geometry;
    const posAttr = geo.attributes.position;
    if (!posAttr) return;

    const verts = new Float32Array(posAttr.count * 3);
    for (let i = 0; i < posAttr.count; i++) {
      _vTmp.fromBufferAttribute(posAttr, i);
      _vTmp.applyMatrix4(obj.matrixWorld);
      verts[i * 3]     = _vTmp.x;
      verts[i * 3 + 1] = _vTmp.y;
      verts[i * 3 + 2] = _vTmp.z;
    }

    let indices;
    if (geo.index) {
      indices = new Uint32Array(geo.index.array);
    } else {
      indices = new Uint32Array(posAttr.count);
      for (let i = 0; i < posAttr.count; i++) indices[i] = i;
    }

    const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    world.createCollider(RAPIER.ColliderDesc.trimesh(verts, indices), body);
    triCount += indices.length / 3;
  });

  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  console.log(
    `[asset] ${url} loaded · size ${size.x.toFixed(2)} x ${size.y.toFixed(2)} x ${size.z.toFixed(2)} m · ${triCount} triangles`,
  );
  return root;
}

const platformLayout = [
  [[4, 0.8, 4],     [4,   1.5,  0]],
  [[3, 0.8, 3],     [9,   3.0, -2]],
  [[3, 0.8, 3],     [13,  5.0,  1]],
  [[2.5, 0.8, 2.5], [10,  7.0,  5]],
  [[2.5, 0.8, 2.5], [5,   9.0,  5]],
  [[3, 0.8, 3],     [0,  11.0,  2]],
  [[4, 0.8, 4],     [-5, 13.0,  0]],
  [[3.5, 0.8, 3.5], [-1, 15.5,  3]],
  [[3, 0.8, 3],     [4,  17.5,  5]],
  [[3, 0.8, 3],     [9,  19.5,  3]],
  [[2.5, 0.8, 2.5], [12, 21.5,  0]],
  [[4, 0.8, 4],     [9,  23.5, -3]],
];
for (const [size, pos] of platformLayout) addStaticBox(size, pos, platformMat);

// First loaded asset — proves the FBX/GLB pipeline + trimesh colliders.
await loadAssetWithTrimesh('assets/environment/arch.fbx', [0, 0, 8], {
  scale: 0.3,
  alignBottom: true,
  textureUrl: 'assets/environment/arch.png',
});

// ---------- Idioms ----------
// Debuff-only design. Each pick is mandatory at its arch (the player must
// choose the lesser evil) and persists until the player climbs N meters
// above the arch where they picked it. Standing still or falling back below
// the threshold does not clear it — only making vertical progress does.
//
// Shape: { id, name, tagline, effect, expireOnClimb (meters above pick Y,
//          or null = permanent), apply?(state), cleanup?(state), makeMesh() }
// `apply` runs once on pick and may stash data on `state`; `cleanup` undoes
// any side-effects (e.g. removing visual overlays) when the idiom expires.
// Frame-loop effects are inspected directly in step()/loop() by id — premature
// to abstract until we have more idioms with similar shapes.
const IDIOMS = [
  {
    id: 'windy_city',
    name: 'Windy City',
    tagline: "The wind has plans you weren't told about.",
    effect: 'Side-drift · until +15m climb',
    expireOnClimb: 15,
    apply: (state) => {
      state.windAngle = Math.random() * Math.PI * 2;
      state.windStrength = 3.2; // m/s lateral push
    },
    cleanup: () => {},
    makeMesh: () => new THREE.Mesh(
      new THREE.ConeGeometry(0.18, 0.5, 5),
      new THREE.MeshLambertMaterial({ color: 0xb6c0ff, flatShading: true }),
    ),
  },
  {
    id: 'tunnel_vision',
    name: 'Tunnel Vision',
    tagline: 'Lose the periphery. Trust the middle.',
    effect: 'Vignette · until +15m climb',
    expireOnClimb: 15,
    apply: () => document.getElementById('tunnel').classList.remove('hidden'),
    cleanup: () => document.getElementById('tunnel').classList.add('hidden'),
    makeMesh: () => new THREE.Mesh(
      new THREE.SphereGeometry(0.22, 10, 8),
      new THREE.MeshLambertMaterial({ color: 0x4a2a5a, flatShading: true }),
    ),
  },
];

// Each entry: { idiom, mesh, state, pickY (world-Y at time of pick) }
const activeIdioms = [];

// ---------- Choice Gate arches ----------
const archMat      = new THREE.MeshBasicMaterial({ color: 0xc64bff });
const archMatSpent = new THREE.MeshBasicMaterial({ color: 0x4a2a5a });
const archGeo      = new THREE.TorusGeometry(1.2, 0.15, 12, 32);

const arches = []; // each: { mesh, position, spent }

function addArch(x, y, z) {
  const mesh = new THREE.Mesh(archGeo, archMat);
  mesh.position.set(x, y, z);
  mesh.rotation.x = Math.PI / 2; // stand vertical
  scene.add(mesh);
  arches.push({ mesh, position: mesh.position, spent: false });
}

// Position arches above platforms — first ~mid-climb, second ~near-top.
addArch(10,  8.6,  5);   // above platform (10, 7, 5)
addArch(-5, 14.6,  0);   // above platform (-5, 13, 0)

// ---------- Player ----------
const PLAYER_RADIUS = 0.4;
const PLAYER_HALF_HEIGHT = 0.5;
const SPAWN = { x: 0, y: 5, z: 0 };

const playerMesh = new THREE.Mesh(
  new THREE.CapsuleGeometry(PLAYER_RADIUS, PLAYER_HALF_HEIGHT * 2, 4, 12),
  new THREE.MeshLambertMaterial({ color: 0xff4fd8, flatShading: true }),
);
playerMesh.castShadow = true;
playerMesh.receiveShadow = true;
scene.add(playerMesh);

const playerBody = world.createRigidBody(
  RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(SPAWN.x, SPAWN.y, SPAWN.z),
);
const playerCollider = world.createCollider(
  RAPIER.ColliderDesc.capsule(PLAYER_HALF_HEIGHT, PLAYER_RADIUS),
  playerBody,
);

const controller = world.createCharacterController(0.01);
controller.enableSnapToGround(0.4);
controller.setMaxSlopeClimbAngle(45 * Math.PI / 180);
controller.setMinSlopeSlideAngle(30 * Math.PI / 180);

// ---------- Input ----------
const keys = new Set();
addEventListener('keydown', e => { keys.add(e.code); });
addEventListener('keyup',   e => { keys.delete(e.code); });

// ---------- Pause / picker state (must be declared before handlers below) ----------
let paused = false;
let activeArch = null;
const pickerEl = document.getElementById('picker');
const cardsEl = document.getElementById('picker-cards');

// ---------- Orbit camera ----------
let camYaw = Math.PI;
let camPitch = 0.4;
let camDistance = 9;
const PITCH_MIN = -0.5, PITCH_MAX = 1.2;
const DIST_MIN = 3, DIST_MAX = 20;

canvas.addEventListener('click', () => {
  if (paused) return;
  if (document.pointerLockElement !== canvas) canvas.requestPointerLock();
});
addEventListener('mousemove', e => {
  if (document.pointerLockElement !== canvas) return;
  camYaw -= e.movementX * 0.003;
  camPitch += e.movementY * 0.003;
  camPitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, camPitch));
});
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  camDistance = Math.min(DIST_MAX, Math.max(DIST_MIN, camDistance + e.deltaY * 0.01));
}, { passive: false });

const camTarget = new THREE.Vector3();
const camDesired = new THREE.Vector3();
const camRaycaster = new THREE.Raycaster();

function updateCamera() {
  const p = playerBody.translation();
  camTarget.set(p.x, p.y + 0.6, p.z);

  const cosP = Math.cos(camPitch);
  const offset = new THREE.Vector3(
    Math.sin(camYaw) * cosP,
    Math.sin(camPitch),
    Math.cos(camYaw) * cosP,
  ).multiplyScalar(camDistance);
  camDesired.copy(camTarget).add(offset);

  const dir = new THREE.Vector3().subVectors(camDesired, camTarget);
  const want = dir.length();
  dir.normalize();
  camRaycaster.set(camTarget, dir);
  camRaycaster.far = want;
  const hit = camRaycaster.intersectObjects(collidables, false)[0];
  const finalDist = hit ? Math.max(0.5, hit.distance - 0.2) : want;

  camera.position.copy(camTarget).addScaledVector(dir, finalDist);
  camera.lookAt(camTarget);
}

// ---------- Movement / physics step ----------
const MOVE_SPEED = 8.5;
const JUMP_VELOCITY = 12;
const GRAVITY = 28;
let vy = 0;
let grounded = false;

const moveDir = new THREE.Vector3();
const camForward = new THREE.Vector3();
const camRight = new THREE.Vector3();

function step(dt) {
  camForward.set(-Math.sin(camYaw), 0, -Math.cos(camYaw));
  camRight.set(Math.cos(camYaw), 0, -Math.sin(camYaw));

  moveDir.set(0, 0, 0);
  if (keys.has('KeyW')) moveDir.add(camForward);
  if (keys.has('KeyS')) moveDir.sub(camForward);
  if (keys.has('KeyD')) moveDir.add(camRight);
  if (keys.has('KeyA')) moveDir.sub(camRight);
  if (moveDir.lengthSq() > 0) moveDir.normalize();

  if (grounded) {
    vy = 0;
    if (keys.has('Space')) {
      vy = JUMP_VELOCITY;
      grounded = false;
    }
  }
  vy -= GRAVITY * dt;

  // Per-frame idiom effects that touch movement go here.
  let windX = 0, windZ = 0;
  for (const a of activeIdioms) {
    if (a.idiom.id === 'windy_city') {
      windX += Math.cos(a.state.windAngle) * a.state.windStrength * dt;
      windZ += Math.sin(a.state.windAngle) * a.state.windStrength * dt;
    }
  }

  controller.computeColliderMovement(playerCollider, {
    x: moveDir.x * MOVE_SPEED * dt + windX,
    y: vy * dt,
    z: moveDir.z * MOVE_SPEED * dt + windZ,
  });
  const corrected = controller.computedMovement();
  grounded = controller.computedGrounded();
  if (grounded && vy < 0) vy = 0;

  const t = playerBody.translation();
  playerBody.setNextKinematicTranslation({
    x: t.x + corrected.x,
    y: t.y + corrected.y,
    z: t.z + corrected.z,
  });

  world.step();

  const np = playerBody.translation();
  if (np.y < -20) {
    playerBody.setNextKinematicTranslation(SPAWN);
    vy = 0;
  }
  playerMesh.position.set(np.x, np.y, np.z);
}

// ---------- Choice Gate trigger + picker UI ----------
function openPicker(arch) {
  activeArch = arch;
  paused = true;
  if (document.pointerLockElement === canvas) document.exitPointerLock();

  cardsEl.innerHTML = '';
  for (const idiom of IDIOMS) {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <div class="name"></div>
      <div class="tagline"></div>
      <div class="effect"></div>
    `;
    card.querySelector('.name').textContent = idiom.name;
    card.querySelector('.tagline').textContent = idiom.tagline;
    card.querySelector('.effect').textContent = idiom.effect;
    card.addEventListener('click', () => pickIdiom(idiom));
    cardsEl.appendChild(card);
  }
  pickerEl.classList.remove('hidden');
}

function pickIdiom(idiom) {
  const mesh = idiom.makeMesh();
  scene.add(mesh);
  const state = {};
  if (idiom.apply) idiom.apply(state);
  const pickY = playerBody.translation().y;
  activeIdioms.push({ idiom, mesh, state, pickY });

  if (activeArch) {
    activeArch.spent = true;
    activeArch.mesh.material = archMatSpent;
    activeArch = null;
  }

  pickerEl.classList.add('hidden');
  paused = false;
  // Re-engage pointer lock from this user gesture (the card click).
  canvas.requestPointerLock();
}

function expireIdioms() {
  if (activeIdioms.length === 0) return;
  const py = playerBody.translation().y;
  for (let i = activeIdioms.length - 1; i >= 0; i--) {
    const a = activeIdioms[i];
    if (a.idiom.expireOnClimb != null && py - a.pickY >= a.idiom.expireOnClimb) {
      if (a.idiom.cleanup) a.idiom.cleanup(a.state);
      scene.remove(a.mesh);
      activeIdioms.splice(i, 1);
    }
  }
}

function checkArchTriggers() {
  const p = playerBody.translation();
  for (const arch of arches) {
    if (arch.spent) continue;
    const dx = p.x - arch.position.x;
    const dy = p.y - arch.position.y;
    const dz = p.z - arch.position.z;
    if (Math.abs(dy) < 2 && dx * dx + dz * dz < 1.5 * 1.5) {
      openPicker(arch);
      return;
    }
  }
}

// ---------- Idiom orbit ----------
function updateIdiomOrbits(now) {
  if (activeIdioms.length === 0) return;
  const p = playerBody.translation();
  const t = now / 1000;
  for (let i = 0; i < activeIdioms.length; i++) {
    const a = activeIdioms[i];
    const m = a.mesh;
    const angle = t * 0.8 + (i / activeIdioms.length) * Math.PI * 2;
    const r = 1.0;
    m.position.set(
      p.x + Math.cos(angle) * r,
      p.y + 1.2 + Math.sin(t * 1.5 + i) * 0.1,
      p.z + Math.sin(angle) * r,
    );
    m.rotation.x += 0.015;
    m.rotation.y += 0.02;

    // Visual countdown: shrink from full size to ~0.4 as climb progress accumulates.
    if (a.idiom.expireOnClimb != null) {
      const climbed = Math.max(0, p.y - a.pickY);
      const remaining = Math.max(0, 1 - climbed / a.idiom.expireOnClimb);
      m.scale.setScalar(0.4 + 0.6 * remaining);
    }
  }
}

// ---------- Restart ----------
function restart() {
  playerBody.setNextKinematicTranslation(SPAWN);
  vy = 0;
  for (const a of activeIdioms) {
    if (a.idiom.cleanup) a.idiom.cleanup(a.state);
    scene.remove(a.mesh);
  }
  activeIdioms.length = 0;
  for (const arch of arches) {
    arch.spent = false;
    arch.mesh.material = archMat;
  }
  if (paused) {
    pickerEl.classList.add('hidden');
    paused = false;
    activeArch = null;
  }
}
addEventListener('keydown', e => {
  if (e.code === 'KeyR') restart();
});

// ---------- Main loop ----------
const debugEl = document.getElementById('debug');
let frames = 0, fpsAcc = 0, fps = 0;
let lastT = performance.now();

function loop(now) {
  const dt = Math.min(0.05, (now - lastT) / 1000);
  lastT = now;

  if (!paused) {
    step(dt);
    expireIdioms();
    checkArchTriggers();
  }
  updateIdiomOrbits(now);
  updateCamera();
  renderer.render(scene, camera);

  frames++;
  fpsAcc += dt;
  if (fpsAcc >= 0.5) {
    fps = Math.round(frames / fpsAcc);
    frames = 0;
    fpsAcc = 0;
  }
  const p = playerBody.translation();
  const idiomLine = activeIdioms.length === 0
    ? 'none'
    : activeIdioms.map(a => {
        if (a.idiom.expireOnClimb == null) return a.idiom.id;
        const left = Math.max(0, a.idiom.expireOnClimb - (p.y - a.pickY));
        return `${a.idiom.id}(${left.toFixed(1)}m)`;
      }).join(' ');
  debugEl.textContent =
    `pos       ${p.x.toFixed(2)}  ${p.y.toFixed(2)}  ${p.z.toFixed(2)}\n` +
    `grounded  ${grounded}\n` +
    `idioms    ${idiomLine}\n` +
    `fps       ${fps}`;

  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
