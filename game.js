import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';

const incoming = Portal.readPortalParams();
document.getElementById('username').textContent = incoming.username;

// Fetch the jam registry destination this game's portal will send players to.
// Async, returns null if registry is unreachable.
const portalTarget = await Portal.pickPortalTarget();
const portalEl = document.getElementById('portal-target');
portalEl.textContent = portalTarget ? `→ ${portalTarget.title}` : '→ no destinations yet';

await RAPIER.init();

// ---------- Three.js renderer / scene / camera ----------
const canvas = document.getElementById('game');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0a0514); // placeholder until HDR loads
// Dense fog for the forest floor — cuts visibility so the climb feels oppressive.
scene.fog = new THREE.Fog(0x0a0514, 15, 60);

// Night-sky HDR skybox. Fog still applies to scene geometry so distant trees
// fade into the dark, then the sky shows through above the fog horizon.
new RGBELoader().load('assets/environment/PSX_NIGHTSKY.hdr', (tex) => {
  tex.mapping = THREE.EquirectangularReflectionMapping;
  scene.background = tex;
});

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
// Forest mood: dim cool moonlight, weak ambient. Will likely brighten as the
// player climbs out of the canopy in upper bands.
scene.add(new THREE.HemisphereLight(0x6b78a0, 0x1a1028, 0.25));

const sun = new THREE.DirectionalLight(0xb8c2dc, 0.85);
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

// Forest floor texture tiled across the ground.
const forestGroundTex = new THREE.TextureLoader().load('assets/environment/PSX_Seamless_ForestWildGround_128px.png');
forestGroundTex.wrapS = THREE.RepeatWrapping;
forestGroundTex.wrapT = THREE.RepeatWrapping;
forestGroundTex.repeat.set(250, 250);
forestGroundTex.magFilter = THREE.NearestFilter;
forestGroundTex.minFilter = THREE.NearestFilter;
forestGroundTex.generateMipmaps = false;
forestGroundTex.colorSpace = THREE.SRGBColorSpace;

const groundMat = new THREE.MeshLambertMaterial({ map: forestGroundTex });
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

addStaticBox([500, 1, 500], [0, -0.5, 0], groundMat);

// ---------- Asset loader (FBX / GLB) with matching trimesh colliders ----------
// Walks every mesh inside the loaded asset, bakes its world transform into the
// vertex positions, and creates a Rapier trimesh collider that exactly matches
// the visual geometry (so the camera and player feel the same shape they see).
// Loading manager that fixes FBX-embedded absolute Windows paths so the FBX's
// own textures actually load.
const fbxResourceManager = new THREE.LoadingManager();
fbxResourceManager.setURLModifier((url) => {
  // Don't redirect the knight character's broken texture path — that asset
  // uses its own textureUrl override and we don't want to pollute logs.
  if (url.includes('Material_001_Diffuse')) {
    return url;
  }
  // Absolute Windows path or .fbm/ texture-bundle path: redirect to local.
  if (/^[A-Za-z]:[\\\/]/.test(url) || url.includes('.fbm/')) {
    const basename = url.split(/[\\\/]/).pop();
    const out = 'assets/environment/More-mod-dungeon/' + basename;
    console.log(`[fbx-tex] redirect: ${url} → ${out}`);
    return out;
  }
  // Log non-redirected texture requests too so we see what FBXLoader asks for.
  if (/\.(png|jpg|jpeg|tga|bmp)$/i.test(url)) {
    console.log(`[fbx-tex] passthrough: ${url}`);
  }
  return url;
});
fbxResourceManager.onError = (url) => {
  console.warn(`[fbx-tex] FAILED: ${url}`);
};
const fbxLoader = new FBXLoader(fbxResourceManager);
const gltfLoader = new GLTFLoader();
const _vTmp = new THREE.Vector3();
const _worldY = new THREE.Vector3(0, 1, 0);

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

// Placeholder gray-box layout retired — dungeon climb is built below from
// PSX_ModularDungeon library pieces. See the dungeonLayout block.

// The exit portal — walking through this arch sends the player to another jam game.
const portalArch = await loadAssetWithTrimesh('assets/environment/arch.fbx', [0, 0, 8], {
  scale: 0.3,
  alignBottom: true,
  textureUrl: 'assets/environment/arch.png',
});

let redirecting = false;
function checkPortalArchTrigger() {
  if (redirecting || !portalTarget || !portalArch) return;
  const p = playerBody.translation();
  const a = portalArch.position;
  const dx = p.x - a.x;
  const dz = p.z - a.z;
  // Horizontal-only check: arch sits centered at ~1.8m up so a Y-inclusive
  // sphere check won't fire for a grounded player. Player must walk into the
  // hole horizontally (within 1m of arch center) to trigger.
  if (dx * dx + dz * dz < 1.0 * 1.0) {
    redirecting = true;
    portalEl.textContent = `→ traveling to ${portalTarget.title}…`;
    Portal.sendPlayerThroughPortal(portalTarget.url, {
      username: incoming.username,
      color: incoming.color,
      speed: 8.5,
    });
  }
}

// ---------- Multi-asset library loader ----------
// FBX files like the forest collection contain many named meshes (trees, rocks,
// etc.) packed into one file. We load the FBX once, expose its meshes by name,
// then clone-and-place individual trees as needed.
async function loadAssetLibrary(url) {
  const ext = url.split('.').pop().toLowerCase();
  let root;
  if (ext === 'fbx') {
    root = await fbxLoader.loadAsync(url);
  } else if (ext === 'glb' || ext === 'gltf') {
    const gltf = await gltfLoader.loadAsync(url);
    root = gltf.scene;
  } else {
    throw new Error(`[lib] unsupported extension: ${ext}`);
  }
  const children = {};
  // Walk the scene tree and register each *outermost* named entity that
  // contains geometry. This handles both flat FBX hierarchies (each piece
  // is a Mesh at top level) and Blender-style nested GLB hierarchies (each
  // piece is a Group containing several sub-meshes). Without this, a "bed"
  // GLB would split into "bed_frame", "bed_mattress", etc. — each placed
  // alone is a useless fragment.
  function visit(obj) {
    if (obj.name && !/^(armature|rootnode|scene|empty)/i.test(obj.name)) {
      let hasGeo = false;
      obj.traverse(d => { if (d.isMesh) hasGeo = true; });
      if (hasGeo) {
        if (!(obj.name in children)) children[obj.name] = obj;
        return; // don't descend — this is the outermost named entity
      }
    }
    for (const c of obj.children) visit(c);
  }
  for (const c of root.children) visit(c);
  console.log(`[lib] ${url} loaded · ${Object.keys(children).length} named meshes`);
  console.log(`[lib] members:`, Object.keys(children));
  return { root, children };
}

function placeFromLibrary(lib, childName, position, opts = {}) {
  const {
    scale = 1,
    rotationY = 0,
    psxTextureFilter = true,
    alignBottom = false,
    textureUrl = null,
    overrideTexture = null,
    alphaTest = 0.5,        // crisp cutout for foliage planes; set 0 to disable
    doubleSide = true,      // foliage planes need to be visible from both sides
    forceUnlit = false,     // replace material with MeshBasicMaterial (preserves map)
    textureOffset = null,   // [x, y] — crop into texture, e.g. [0, 0]
    textureRepeat = null,   // [w, h] — region size, e.g. [0.5, 0.5] for a quarter
    triplanar = false,      // sample texture by world-position+normal, ignore mesh UVs
    triplanarScale = 0.5,   // world units per texture tile (smaller value = bigger tile)
    useNativeTextures = false, // keep each sub-mesh's own map (artist intent), just
                                // convert lit materials to MeshBasicMaterial for visibility
  } = opts;
  const original = lib.children[childName];
  if (!original) {
    console.warn(`[lib] mesh "${childName}" not found in library`);
    return null;
  }
  const mesh = original.clone(true);
  // The FBX often uses mesh-level rotation to convert Z-up authoring → Y-up
  // world. Preserve that artist rotation, but rotate around the WORLD Y axis
  // for our random variety so it works regardless of any inherited tilt.
  // Multiply our scale onto the original to keep any intentional non-uniform
  // proportions baked into the asset.
  mesh.position.set(position[0], position[1], position[2]);
  mesh.rotateOnWorldAxis(_worldY, rotationY);
  // setScalar (not multiplyScalar) so the requested scale is the absolute
  // result regardless of any baked-in scale on the source mesh.
  mesh.scale.setScalar(scale);
  scene.add(mesh);
  mesh.updateMatrixWorld(true);

  if (alignBottom) {
    const bbox = new THREE.Box3().setFromObject(mesh);
    mesh.position.y += position[1] - bbox.min.y;
    mesh.updateMatrixWorld(true);
  }

  // The cloned root may be a Mesh (FBX style, has .material) or a Group
  // (Blender GLB style, .material is undefined and real materials live on
  // sub-meshes). The traverse-based branches below handle both. The in-place
  // (else) branch only works on a single Mesh and is a fallback.
  let appliedTex = overrideTexture;
  if (textureUrl && !appliedTex) {
    appliedTex = new THREE.TextureLoader().load(textureUrl);
    appliedTex.colorSpace = THREE.SRGBColorSpace;
    if (psxTextureFilter) {
      appliedTex.magFilter = THREE.NearestFilter;
      appliedTex.minFilter = THREE.NearestFilter;
      appliedTex.generateMipmaps = false;
    }
  }

  const finalMats = mesh.material
    ? (Array.isArray(mesh.material) ? mesh.material : [mesh.material])
    : [];
  if (useNativeTextures) {
    // Walk every sub-mesh, swap each material to MeshLambertMaterial that
    // PRESERVES the existing .map. Lambert is cheap lit — faces angled toward
    // the sun read brighter, faces away read darker. Adds the face-shading
    // contrast that makes brick walls actually look 3D instead of flat-card.
    mesh.traverse(obj => {
      if (!obj.isMesh) return;
      obj.castShadow = true;
      obj.receiveShadow = true;
      const wasArray = Array.isArray(obj.material);
      const oldMats = wasArray ? obj.material : [obj.material];
      const replaced = oldMats.map(old => {
        const tex = old?.map || null;
        if (tex && psxTextureFilter) {
          tex.magFilter = THREE.NearestFilter;
          tex.minFilter = THREE.NearestFilter;
          tex.generateMipmaps = false;
        }
        const matOpts = { color: 0xffffff };
        if (tex) matOpts.map = tex;
        if (alphaTest > 0) matOpts.alphaTest = alphaTest;
        if (doubleSide) matOpts.side = THREE.DoubleSide;
        return new THREE.MeshLambertMaterial(matOpts);
      });
      obj.material = wasArray ? replaced : replaced[0];
    });
  } else if (forceUnlit) {
    // Walk the whole subtree — some named "meshes" actually contain child
    // sub-meshes, and we need to replace materials on all of them.
    // Ignore each material's existing .map (FBXs often have broken absolute
    // texture paths that 404). Only use the explicit override texture.
    mesh.traverse(obj => {
      if (!obj.isMesh) return;
      const tex = appliedTex || null;
      if (tex && psxTextureFilter) {
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
      }
      if (tex && !triplanar && textureOffset) tex.offset.set(textureOffset[0], textureOffset[1]);
      if (tex && !triplanar && textureRepeat) tex.repeat.set(textureRepeat[0], textureRepeat[1]);
      const matOpts = { color: 0xffffff };
      // For triplanar we do all sampling in the shader; never set the
      // material's `map` so Three doesn't try to do its own UV sampling.
      if (tex && !triplanar) matOpts.map = tex;
      if (alphaTest > 0) matOpts.alphaTest = alphaTest;
      if (doubleSide) matOpts.side = THREE.DoubleSide;
      const newMat = new THREE.MeshBasicMaterial(matOpts);

      if (triplanar && tex) {
        newMat.onBeforeCompile = (shader) => {
          shader.uniforms.tpTex = { value: tex };
          shader.uniforms.tpScale = { value: triplanarScale };
          shader.vertexShader = shader.vertexShader
            .replace('#include <common>', `
              #include <common>
              varying vec3 vTpWorldPos;
              varying vec3 vTpWorldNormal;
            `)
            .replace('#include <begin_vertex>', `
              #include <begin_vertex>
              vTpWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
              vTpWorldNormal = normalize(mat3(modelMatrix) * normal);
            `);
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', `
              #include <common>
              uniform sampler2D tpTex;
              uniform float tpScale;
              varying vec3 vTpWorldPos;
              varying vec3 vTpWorldNormal;
            `)
            .replace('vec4 diffuseColor = vec4( diffuse, opacity );', `
              vec3 blend = abs(vTpWorldNormal);
              blend = pow(blend, vec3(4.0));
              blend = blend / (blend.x + blend.y + blend.z + 0.00001);
              vec3 wp = vTpWorldPos * tpScale;
              vec4 cx = texture2D(tpTex, wp.zy);
              vec4 cy = texture2D(tpTex, wp.xz);
              vec4 cz = texture2D(tpTex, wp.xy);
              vec4 diffuseColor = vec4(cx.rgb * blend.x + cy.rgb * blend.y + cz.rgb * blend.z, opacity);
            `);
        };
      }

      obj.material = newMat;
    });
  } else {
    for (const m of finalMats) {
      if (appliedTex) {
        m.map = appliedTex;
        if (m.color) m.color.set(0xffffff);
      }
      if (psxTextureFilter && m.map) {
        m.map.magFilter = THREE.NearestFilter;
        m.map.minFilter = THREE.NearestFilter;
        m.map.generateMipmaps = false;
      }
      if (alphaTest > 0) {
        m.alphaTest = alphaTest;
        m.transparent = false; // alphaTest works without transparency; avoids sort issues
        m.depthWrite = true;
      }
      if (doubleSide) m.side = THREE.DoubleSide;
      m.needsUpdate = true;
    }
  }

  mesh.castShadow = true;
  mesh.receiveShadow = true;
  collidables.push(mesh);

  // Trimesh collider per sub-mesh — handles both single-Mesh assets (FBX-style)
  // and Group-of-meshes assets (Blender GLB style: a "bed" group with frame +
  // mattress + pillows as separate sub-meshes). All bodies tracked on the root
  // mesh's userData so the editor can remove them together.
  mesh.userData.bodies = [];
  mesh.traverse(obj => {
    if (!obj.isMesh) return;
    const geo = obj.geometry;
    const posAttr = geo.attributes.position;
    if (!posAttr) return;
    obj.updateMatrixWorld(true);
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
    mesh.userData.bodies.push(body);
  });
  // Backward compat alias for old code paths.
  mesh.userData.body = mesh.userData.bodies[0] || null;

  return mesh;
}

// Load the forest collection so we can pull individual trees out by name.
const forestLib = await loadAssetLibrary('assets/environment/PSX_Forest_AssetCollection_byStarkCrafts.fbx');

// Load all dungeon libraries — merged into a single name lookup. Editor palette
// points at the newest converted pack only (it has the most pieces and proper
// per-material textures embedded from Blender).
const dungeonLibA = await loadAssetLibrary('assets/environment/PSX_ModularDungeon.fbx');
const dungeonLibB = await loadAssetLibrary('assets/environment/More-mod-dungeon/ModularDungenFreeEdition.glb');
const dungeonLibC = await loadAssetLibrary('assets/environment/PSX-Dungeon/PSXDungeon.glb');
const dungeonLib = { children: { ...dungeonLibA.children, ...dungeonLibB.children, ...dungeonLibC.children } };

// Crop a sub-region of an image into a standalone tileable texture.
async function loadCroppedTexture(url, sx, sy, sw, sh) {
  const img = await new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = reject;
    i.src = url;
  });
  const c = document.createElement('canvas');
  c.width = sw; c.height = sh;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  return tex;
}

// Bottom-left quarter of the trim sheet = clean stone tile (256x256 source).
const dungeonStoneTex = await loadCroppedTexture(
  'assets/environment/ModularDungeonTrimSheet.png',
  0, 128, 128, 128,
);

// Tileable PSX stone variants from the True Colour pack — one per section
// so the climb has visual progression instead of one flat texture.
async function loadPSXTexture(url) {
  const tex = await new THREE.TextureLoader().loadAsync(url);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  return tex;
}
const tcBase = 'assets/environment/True%20Colour/';
const mmBase = 'assets/environment/More-mod-dungeon/';

// Big batch of tileable textures for variety. Adjust scales per texture so
// each looks like the right "real-world" tile size — small for fabric/wood,
// medium for stone, larger for big stones / floors.
const textureSpecs = [
  // Stone — bricks, walls, floors, general
  ['brick1',     tcBase + 'str_stonebrk1.png',  0.7],
  ['brick2',     tcBase + 'str_stonebrk3.png',  0.7],
  ['brick3',     tcBase + 'str_stonebrk5.png',  0.7],
  ['wall1',      tcBase + 'str_stonewall1.png', 0.8],
  ['wall2',      tcBase + 'str_stonewall4.png', 0.8],
  ['floor1',     tcBase + 'str_stoneflr1.png',  0.6],
  ['floor2',     tcBase + 'str_stoneflr3.png',  0.6],
  ['gen1',       tcBase + 'str_stonegen1.png',  0.7],
  ['gen2',       tcBase + 'str_stonegen4.png',  0.7],
  ['rubble',     tcBase + 'str_stonerubble.png', 0.5],
  // Wood — for furniture, beams
  ['wood1',      tcBase + 'str_rotwoodgen1.png', 0.9],
  ['wood2',      mmBase + 'wood_512.png',        0.5],
  ['wood3',      mmBase + 'wood_512_2.png',      0.5],
  // Metal — for grates, hardware
  ['metal_pan',  tcBase + 'str_metalpan1.png',   0.8],
  ['metal_grbl', tcBase + 'str_metalgrbl1.png',  0.7],
  ['metal_flr',  tcBase + 'str_metalflr1.png',   0.7],
  // Fancy materials — for furniture, banners, decoration
  ['fabric',     mmBase + '512_fabric.png',      0.6],
  ['terracotta', mmBase + 'TerraCotta_512.png',  0.5],
  ['gold',       mmBase + 'gold512.png',         0.6],
  ['concrete',   mmBase + 'concrete_512_indexed.png', 0.5],
  ['concrete_dark', mmBase + 'concrete_512_indexed_dark.png', 0.5],
  ['metal',      mmBase + 'metal_512.png',       0.5],
  ['floor_indexed', mmBase + 'Floor512_indexed.png', 0.5],
];
const loadedTextures = await Promise.all(textureSpecs.map(([, url]) => loadPSXTexture(url)));
// 'native' is a sentinel — keeps the asset's own per-mesh textures instead
// of overriding everything with a single tile (artist-intended look).
const TEX_PALETTE = { native: { tex: null, scale: 1, useNative: true } };
textureSpecs.forEach(([name, , scale], i) => {
  TEX_PALETTE[name] = { tex: loadedTextures[i], scale };
});
const TEX_NAMES = Object.keys(TEX_PALETTE);
// Aliases so existing tower section templates still work
const texBrick  = TEX_PALETTE.brick1.tex;
const texWall   = TEX_PALETTE.wall1.tex;
const texFloor  = TEX_PALETTE.floor1.tex;
const texGen    = TEX_PALETTE.gen1.tex;
const texRubble = TEX_PALETTE.rubble.tex;

// Editor piece palette — both converted GLB packs (libB + libC). Both have
// proper embedded textures. The original FBX libA is excluded because its
// materials don't render correctly without the trim-sheet override hack.
const PIECE_PALETTE = [
  ...Object.keys(dungeonLibB.children),
  ...Object.keys(dungeonLibC.children),
];
console.log(`[editor] ${PIECE_PALETTE.length} pieces available, ${TEX_NAMES.length} textures available`);

// One test piece in front-right of spawn to verify scale + texture + collider.

// ---------- Procedural tower ----------
// Section templates: each is a recipe for a stretch of platforms.
// Pieces and textures vary per section so the climb has visual progression.
// Jump constraints: max ~7m horizontal, ~2.4m vertical at our movement speeds.
const SECTION_TEMPLATES = {
  intro:     { pieces: ['RuinWall'],                  texName: 'brick1', minDxz: 3.0, maxDxz: 4.5, minDy: 1.0, maxDy: 1.7, pieceHeight: 2.0 },
  precision: { pieces: ['RuinPillar'],                texName: 'wall1',  minDxz: 3.5, maxDxz: 5.0, minDy: 1.2, maxDy: 1.9, pieceHeight: 2.0 },
  mixed:     { pieces: ['RuinWall', 'RuinPillar'],    texName: 'gen1',   minDxz: 3.2, maxDxz: 5.0, minDy: 1.1, maxDy: 1.9, pieceHeight: 2.0 },
  rubble:    { pieces: ['RuinWall', 'RuinHalfArche'], texName: 'rubble', minDxz: 3.0, maxDxz: 4.5, minDy: 1.0, maxDy: 1.8, pieceHeight: 2.0 },
  floor:     { pieces: ['RuinWall'],                  texName: 'floor1', minDxz: 3.0, maxDxz: 4.0, minDy: 1.0, maxDy: 1.5, pieceHeight: 2.0 },
};

const TOWER_PLAN = [
  ['intro', 6], ['precision', 7], ['mixed', 6], ['floor', 5], ['precision', 8],
  ['rubble', 6], ['mixed', 7], ['precision', 9], ['rubble', 6], ['mixed', 5], ['precision', 8],
];

let _twrSeed = 8675309;
function trand() { _twrSeed = (_twrSeed * 9301 + 49297) % 233280; return _twrSeed / 233280; }

// All placed platforms (procedural OR editor) live here. Each entry tracks
// everything needed to remove or serialize: { name, pos, rot, texName, mesh }.
const placedPieces = [];

function placePiece(name, pos, rot, texName) {
  const palette = TEX_PALETTE[texName] || TEX_PALETTE.native;
  // Per-library scale — Blender exports vary by source pack's units.
  let pieceScale = 1;
  if (name in dungeonLibB.children) pieceScale = 0.015;
  else if (name in dungeonLibC.children) pieceScale = 0.2;
  const opts = {
    scale: pieceScale,
    alignBottom: true,
    alphaTest: 0,
    rotationY: rot,
  };
  if (palette.useNative) {
    opts.useNativeTextures = true;
  } else {
    opts.forceUnlit = true;
    opts.doubleSide = false;
    opts.overrideTexture = palette.tex;
    opts.triplanar = true;
    opts.triplanarScale = palette.scale;
  }
  const mesh = placeFromLibrary(dungeonLib, name, pos, opts);
  const entry = { name, pos: [...pos], rot, texName, mesh };
  placedPieces.push(entry);
  return entry;
}

function generateProceduralTower() {
  let cx = 4, cy = 2, cz = 0;
  for (const [secName, count] of TOWER_PLAN) {
    const t = SECTION_TEMPLATES[secName];
    for (let i = 0; i < count; i++) {
      const dy = t.minDy + trand() * (t.maxDy - t.minDy);
      const dist = t.minDxz + trand() * (t.maxDxz - t.minDxz);
      const angle = trand() * Math.PI * 2;
      cx += Math.cos(angle) * dist;
      cz += Math.sin(angle) * dist;
      cy += dy;
      const piece = t.pieces[Math.floor(trand() * t.pieces.length)];
      placePiece(piece, [cx, cy - t.pieceHeight, cz], 0, t.texName);
    }
  }
  console.log(`[tower] generated ${placedPieces.length} procedural platforms, top y≈${cy.toFixed(1)}`);
}

// Tower auto-load DISABLED — user is building from scratch via the editor
// while the texture pipeline gets sorted out. Re-enable when ready by calling
// either generateProceduralTower() or a saved-layout loader here.
const SAVED_LAYOUT_KEY = 'jammy-tower-layout-v1';
console.log('[tower] starting empty — placedPieces: 0');

// ---------- Forest scatter ----------
// Seeded random keeps layout stable across reloads so the player can learn it.
let _seed = 1337;
function srand() {
  _seed = (_seed * 9301 + 49297) % 233280;
  return _seed / 233280;
}

// Per-member scale ranges. Calibrated against the test placement:
// PSX_Tree2 at scale=0.05 measured 1.06 x 0.93 x 0.72 m. So scale ≈ size in m.
const FOREST_MEMBERS = [
  { name: 'PSX_Tree1',     minScale: 0.50, maxScale: 0.65, weight: 8 },
  { name: 'PSX_Tree2',     minScale: 0.50, maxScale: 0.65, weight: 8 },
  { name: 'PSX_Tree3',     minScale: 0.50, maxScale: 0.65, weight: 8 },
  { name: 'PSX_Tree4',     minScale: 0.50, maxScale: 0.65, weight: 8 },
  { name: 'PSX_Treetrunk', minScale: 0.30, maxScale: 0.45, weight: 3 },
  { name: 'PSX_Rock',      minScale: 0.04, maxScale: 0.08, weight: 2 },
];
const totalWeight = FOREST_MEMBERS.reduce((s, m) => s + m.weight, 0);
function pickMember() {
  let r = srand() * totalWeight;
  for (const m of FOREST_MEMBERS) {
    r -= m.weight;
    if (r <= 0) return m;
  }
  return FOREST_MEMBERS[0];
}

const SCATTER_COUNT = 1500;
const GROUND_HALF = 150;      // scatter area; ground is much larger but fog hides anything past ~60m
const SPAWN_CLEARING = 14;    // big enough that a nearby tree's bbox can't reach spawn
for (let i = 0; i < SCATTER_COUNT; i++) {
  const x = (srand() - 0.5) * 2 * GROUND_HALF;
  const z = (srand() - 0.5) * 2 * GROUND_HALF;
  if (x * x + z * z < SPAWN_CLEARING * SPAWN_CLEARING) continue;
  const m = pickMember();
  const scale = m.minScale + srand() * (m.maxScale - m.minScale);
  placeFromLibrary(forestLib, m.name, [x, 0, z], {
    scale,
    rotationY: srand() * Math.PI * 2,
    alignBottom: true,
  });
}

// ---------- Fireflies ----------
// Small drifting amber orbs; a subset carry real PointLights for atmospheric
// glow. Confined to a smaller radius near spawn so they cluster atmospherically
// instead of being thinly spread across the (much larger) ground.
const FIREFLY_COUNT = 60;
const FIREFLY_LIT = 12;
const FIREFLY_AREA = 35;
const fireflyGeo = new THREE.SphereGeometry(0.06, 6, 6);
const fireflyMat = new THREE.MeshBasicMaterial({ color: 0xffb24a });
const fireflies = [];
for (let i = 0; i < FIREFLY_COUNT; i++) {
  const x = (srand() - 0.5) * 2 * FIREFLY_AREA;
  const z = (srand() - 0.5) * 2 * FIREFLY_AREA;
  const y = 1.2 + srand() * 3.2;

  const orb = new THREE.Mesh(fireflyGeo, fireflyMat);
  orb.position.set(x, y, z);
  scene.add(orb);

  let light = null;
  if (i < FIREFLY_LIT) {
    light = new THREE.PointLight(0xffb24a, 3, 5, 2);
    light.position.set(x, y, z);
    scene.add(light);
  }

  fireflies.push({
    orb,
    light,
    base: new THREE.Vector3(x, y, z),
    phaseX: srand() * Math.PI * 2,
    phaseY: srand() * Math.PI * 2,
    phaseZ: srand() * Math.PI * 2,
    freqX: 0.4 + srand() * 0.3,
    freqY: 0.25 + srand() * 0.15,
    freqZ: 0.4 + srand() * 0.3,
    pulsePhase: srand() * Math.PI * 2,
  });
}

function updateFireflies(now) {
  const t = now / 1000;
  for (const f of fireflies) {
    const px = f.base.x + Math.sin(t * f.freqX + f.phaseX) * 0.7;
    const py = f.base.y + Math.sin(t * f.freqY + f.phaseY) * 0.3;
    const pz = f.base.z + Math.sin(t * f.freqZ + f.phaseZ) * 0.7;
    f.orb.position.set(px, py, pz);
    const pulse = 0.7 + 0.3 * Math.sin(t * 1.4 + f.pulsePhase);
    f.orb.scale.setScalar(pulse);
    if (f.light) {
      f.light.position.set(px, py, pz);
      f.light.intensity = 2 + pulse * 2;
    }
  }
}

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

// Choice-gate arches placed at intervals up the climb.
function pickPlatformAt(targetY) {
  let best = null;
  let bestDiff = Infinity;
  for (const p of placedPieces) {
    const topY = p.pos[1] + 2; // pieceHeight ≈ 2
    const diff = Math.abs(topY - targetY);
    if (diff < bestDiff) { bestDiff = diff; best = p; }
  }
  return best;
}
for (const targetY of [25, 55, 85, 115]) {
  const p = pickPlatformAt(targetY);
  if (p) addArch(p.pos[0], p.pos[1] + 3.2, p.pos[2]);
}

// ---------- Player ----------
const PLAYER_RADIUS = 0.3; // slimmer than before to reduce edge-rolling boost
const PLAYER_HALF_HEIGHT = 0.5;
const PLAYER_TOTAL_HALF = PLAYER_HALF_HEIGHT + PLAYER_RADIUS; // capsule center → foot
const KNIGHT_FOOT_OFFSET = 0.05; // visual character has bent-knee idle, lower it so feet plant
const SPAWN = { x: 0, y: 5, z: 0 };

// Pink capsule kept around as a fallback / debug visual; hidden once the
// knight character finishes loading below.
const playerMesh = new THREE.Mesh(
  new THREE.CapsuleGeometry(PLAYER_RADIUS, PLAYER_HALF_HEIGHT * 2, 4, 12),
  new THREE.MeshLambertMaterial({ color: 0xff4fd8, flatShading: true }),
);
playerMesh.castShadow = true;
playerMesh.receiveShadow = true;
scene.add(playerMesh);

// ---------- Character model ----------
// Visual only — physics still uses the capsule collider above. This loader
// returns the root + animation handles so we can wire animations later.
async function loadCharacter(url, opts = {}) {
  const { scale = 1, textureUrl = null, psxTextureFilter = true } = opts;
  const ext = url.split('.').pop().toLowerCase();

  let root;
  let animations = [];
  if (ext === 'glb' || ext === 'gltf') {
    const gltf = await gltfLoader.loadAsync(url);
    root = gltf.scene;
    animations = gltf.animations || [];
  } else if (ext === 'fbx') {
    root = await fbxLoader.loadAsync(url);
    animations = root.animations || [];
  } else {
    throw new Error(`[char] unsupported extension: ${ext}`);
  }

  root.scale.setScalar(scale);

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
    if (!(obj.isMesh || obj.isSkinnedMesh)) return;
    obj.castShadow = true;
    obj.receiveShadow = true;
    // Replace the GLB's default (often PBR / MeshStandardMaterial) with an
    // unlit MeshBasicMaterial. PSX assets read best unlit because the lighting
    // is "baked" into the texture, and this also avoids the character going
    // pitch black in our deliberately dim forest.
    const oldMats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const newMats = oldMats.map(old => {
      const tex = overrideTex || old.map || null;
      if (tex && psxTextureFilter) {
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
      }
      return new THREE.MeshBasicMaterial({
        map: tex,
        color: 0xffffff,
        // Permissive alphaTest — character textures often have anti-aliased
        // alpha edges that 0.5 would cut into. 0.1 keeps the silhouette while
        // still discarding fully transparent pixels (e.g. visor cutouts).
        alphaTest: 0.1,
      });
    });
    obj.material = Array.isArray(obj.material) ? newMats : newMats[0];
  });

  scene.add(root);

  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  console.log(`[char] ${url} loaded · size ${size.x.toFixed(2)} x ${size.y.toFixed(2)} x ${size.z.toFixed(2)} m · ${animations.length} animations`);
  if (animations.length) console.log('[char] animation names:', animations.map(a => a.name));

  const mixer = animations.length ? new THREE.AnimationMixer(root) : null;
  return { root, mixer, animations };
}

// Trust the GLB's embedded textures — forcing knight1.png onto every material
// stomps any other textures the model uses for different body parts.
// Mixamo-rigged version of knight5 (downloaded "with skin"). The bone names
// here match the bone names referenced in the animation FBXs below, so the
// clips bind cleanly. Mixamo bakes an absolute texture path into the FBX
// that 404s in the browser, so we force the local PNG via textureUrl.
const knight = await loadCharacter('assets/characters/animations/knight5_rigged.fbx', {
  scale: 0.018, // FBX is ~100m tall in raw units → ~1.8m at this scale
  textureUrl: 'assets/characters/knight5texture.png',
});
playerMesh.visible = false; // hide the pink capsule, knight is now the visual

// ---------- Animation rig (Mixamo clips) ----------
async function loadAnimationClip(url) {
  const fbx = await fbxLoader.loadAsync(url);
  if (!fbx.animations || !fbx.animations.length) {
    console.warn(`[anim] no animations in ${url}`);
    return null;
  }
  const clip = fbx.animations[0];
  const sampleTrack = clip.tracks[0]?.name || '(no tracks)';
  console.log(`[anim] ${url}\n        → "${clip.name}" · ${clip.duration.toFixed(2)}s · ${clip.tracks.length} tracks · sample: ${sampleTrack}`);
  return clip;
}

const [idleClip, walkClip, runClip, jumpClip, fallClip, landClip] = await Promise.all([
  loadAnimationClip('assets/characters/animations/Idle.fbx'),
  loadAnimationClip('assets/characters/animations/Walking.fbx'),
  loadAnimationClip('assets/characters/animations/Running.fbx'),
  loadAnimationClip('assets/characters/animations/Jump.fbx'),
  loadAnimationClip('assets/characters/animations/Falling.fbx'),
  loadAnimationClip('assets/characters/animations/FallingToLanding.fbx'),
]);

const actions = {
  idle: idleClip ? knight.mixer.clipAction(idleClip) : null,
  walk: walkClip ? knight.mixer.clipAction(walkClip) : null,
  run:  runClip  ? knight.mixer.clipAction(runClip)  : null,
  jump: jumpClip ? knight.mixer.clipAction(jumpClip) : null,
  fall: fallClip ? knight.mixer.clipAction(fallClip) : null,
  land: landClip ? knight.mixer.clipAction(landClip) : null,
};

// One-shot animations hold their last frame after playing.
if (actions.jump) { actions.jump.setLoop(THREE.LoopOnce, 1); actions.jump.clampWhenFinished = true; }
if (actions.land) { actions.land.setLoop(THREE.LoopOnce, 1); actions.land.clampWhenFinished = true; }

let animState = 'idle';
if (actions.idle) actions.idle.play();

function setAnimState(next) {
  if (next === animState) return;
  const from = actions[animState];
  const to = actions[next];
  if (!to) {
    console.warn(`[anim] requested state "${next}" but action is null — ignoring`);
    return;
  }
  console.log(`[anim] state ${animState} → ${next}`);
  to.reset().play();
  if (from) to.crossFadeFrom(from, 0.2, true);
  animState = next;
}


// Time-based hysteresis instead of frame-by-frame grounded checks. The
// physics controller's grounded flag flickers off for a frame here and there
// when walking on uneven trimesh surfaces, which would otherwise spam land↔fall
// transitions. Air time has to exceed AIR_THRESHOLD before we treat it as a
// real jump, and a real landing requires that meaningful air time.
const AIR_THRESHOLD = 0.05;        // seconds in air before switching to jump/fall
const LAND_AIRTIME_MIN = 0.15;     // air time required to play the land clip
let airTime = 0;
function updateAnimState(dt) {
  const moving = moveDir.lengthSq() > 0.01;
  // "Grounded with positive vy" = mid-jump graze of a platform top.
  // Treat as airborne so we don't briefly flip to run and then re-trigger
  // the jump animation when we lift off again.
  if (grounded && vy <= 0) {
    airTime = 0;
    // Land animation removed — straight to idle/run on touchdown.
    setAnimState(moving ? 'run' : 'idle');
  } else {
    if (!grounded) airTime += dt;
    if (airTime > AIR_THRESHOLD) {
      if (vy > 0 && animState !== 'jump') setAnimState('jump');
      else if (vy <= 0 && animState !== 'fall') setAnimState('fall');
    }
  }
}

let knightYaw = Math.PI; // start facing same direction as initial camera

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

// ---------- Audio ----------
// Browsers block autoplay until a user gesture; the canvas-click that
// engages pointer lock also starts the music.
const music = new Audio('assets/audio/GlassFireflies-bottom.mp3');
music.loop = true;
music.volume = 0.4;
let musicStarted = false;

function loadFootstepSet(folder, prefix, count) {
  const arr = [];
  for (let i = 1; i <= count; i++) {
    const a = new Audio(`assets/audio/Footsteps/${folder}/${encodeURIComponent(prefix + ' ' + i + '.ogg')}`);
    a.volume = 0.5;
    arr.push(a);
  }
  return arr;
}
const grassFootsteps = loadFootstepSet('Grass', 'Footstep Grass', 6);
const stoneFootsteps = loadFootstepSet('Stone', 'Footstep Stone', 4);

const STEP_INTERVAL = 0.35; // seconds between footsteps while running
const GRASS_Y_THRESHOLD = 1.2; // player center Y below this → on forest ground (grass)
let stepTimer = 0;
function updateFootsteps(dt) {
  if (!grounded || moveDir.lengthSq() < 0.01) {
    stepTimer = 0; // next step fires immediately on resuming movement
    return;
  }
  stepTimer -= dt;
  if (stepTimer <= 0) {
    const py = playerBody.translation().y;
    const set = py < GRASS_Y_THRESHOLD ? grassFootsteps : stoneFootsteps;
    const sfx = set[Math.floor(Math.random() * set.length)];
    sfx.currentTime = 0;
    sfx.play().catch(() => {});
    stepTimer = STEP_INTERVAL;
  }
}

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
  if (!musicStarted) {
    music.play().catch(err => console.warn('[audio] music play failed:', err));
    musicStarted = true;
  }
  if (document.pointerLockElement !== canvas) canvas.requestPointerLock();
});

// Editor place / delete via mousedown so right-click doesn't also place.
// Skip when pointer isn't yet locked — that first click is reserved for lock-on.
canvas.addEventListener('mousedown', e => {
  if (!editState.active) return;
  if (document.pointerLockElement !== canvas) return;
  if (e.button === 0) tryPlacePiece();
  else if (e.button === 2) tryDeletePiece();
});
addEventListener('mousemove', e => {
  if (document.pointerLockElement !== canvas) return;
  if (editState.active) {
    editCam.yaw -= e.movementX * 0.003;
    editCam.pitch -= e.movementY * 0.003;
    editCam.pitch = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, editCam.pitch));
    return;
  }
  camYaw -= e.movementX * 0.003;
  camPitch += e.movementY * 0.003;
  camPitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, camPitch));
});
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  if (editState.active) {
    editState.flySpeed = Math.max(1, Math.min(60, editState.flySpeed - e.deltaY * 0.02));
    return;
  }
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
  const hit = camRaycaster.intersectObjects(collidables, true)[0];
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
let peakY = 0; // resets on landing — diagnostic for jump-height anomalies
let spaceWasHeld = false; // edge-detect Space so holding it can't auto-rejump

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

  const spaceHeld = keys.has('Space');
  const spaceJustPressed = spaceHeld && !spaceWasHeld;
  if (grounded) {
    // Only zero downward velocity (true landing). If we touched ground while
    // still moving UP (e.g. mid-jump graze of a platform top), preserve the
    // upward momentum so the jump arc continues naturally past the edge.
    if (vy < 0) vy = 0;
    if (spaceJustPressed) {
      vy = JUMP_VELOCITY;
      grounded = false;
    }
  }
  spaceWasHeld = spaceHeld;
  vy -= GRAVITY * dt;

  // Per-frame idiom effects that touch movement go here.
  let windX = 0, windZ = 0;
  for (const a of activeIdioms) {
    if (a.idiom.id === 'windy_city') {
      windX += Math.cos(a.state.windAngle) * a.state.windStrength * dt;
      windZ += Math.sin(a.state.windAngle) * a.state.windStrength * dt;
    }
  }

  // Snap-to-ground only when descending/stationary. During upward motion,
  // snap can yank the capsule down onto a platform top mid-jump → visible skip.
  if (vy > 0) controller.disableSnapToGround();
  else controller.enableSnapToGround(0.4);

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
  // Track peak Y; reset on landing so each jump's peak is its own number.
  if (!grounded) peakY = Math.max(peakY, np.y);
  else peakY = np.y;
  playerMesh.position.set(np.x, np.y, np.z);

  // Knight visual: feet at the bottom of the capsule, smoothly turning to face
  // the direction of movement (does not turn while standing still).
  if (knight && knight.root) {
    knight.root.position.set(np.x, np.y - PLAYER_TOTAL_HALF - KNIGHT_FOOT_OFFSET, np.z);
    if (moveDir.lengthSq() > 0.01) {
      const target = Math.atan2(moveDir.x, moveDir.z);
      let diff = target - knightYaw;
      while (diff > Math.PI)  diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      knightYaw += diff * Math.min(1, dt * 12);
      knight.root.rotation.y = knightYaw;
    }
    updateAnimState(dt);
    if (knight.mixer) knight.mixer.update(dt);
  }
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
  if (e.code === 'KeyR' && !editState.active) restart();
});

// ---------- Editor mode ----------
const editState = {
  active: false,
  pieceIdx: 0,
  texIdx: 0,
  rotation: 0,
  gridSnap: true,
  flySpeed: 12,
};
const editCam = {
  pos: new THREE.Vector3(),
  yaw: 0,
  pitch: 0,
};
const editorHudEl = document.getElementById('editor-hud');
const crosshairEl = document.getElementById('crosshair');
const edPieceEl = document.getElementById('ed-piece');
const edTexEl = document.getElementById('ed-tex');
const edRotEl = document.getElementById('ed-rot');
const edSnapEl = document.getElementById('ed-snap');

function refreshEditorHud() {
  edPieceEl.textContent = `${PIECE_PALETTE[editState.pieceIdx]} (${editState.pieceIdx + 1}/${PIECE_PALETTE.length})`;
  edTexEl.textContent = `${TEX_NAMES[editState.texIdx]} (${editState.texIdx + 1}/${TEX_NAMES.length})`;
  edRotEl.textContent = `${editState.rotation}`;
  edSnapEl.textContent = editState.gridSnap ? 'on (0.5m)' : 'off';
}

function toggleEditMode() {
  editState.active = !editState.active;
  if (editState.active) {
    // Snap editor camera to where the play camera was looking
    editCam.pos.copy(camera.position);
    editCam.yaw = camYaw;
    editCam.pitch = -camPitch;
    knight.root.visible = false;
    playerMesh.visible = false;
    editorHudEl.classList.remove('hidden');
    crosshairEl.classList.remove('hidden');
    refreshEditorHud();
  } else {
    knight.root.visible = true;
    editorHudEl.classList.add('hidden');
    crosshairEl.classList.add('hidden');
  }
}

const _editForward = new THREE.Vector3();
const _editRight = new THREE.Vector3();
function updateEditorCamera(dt) {
  const cy = Math.cos(editCam.yaw), sy = Math.sin(editCam.yaw);
  const cp = Math.cos(editCam.pitch), sp = Math.sin(editCam.pitch);
  _editForward.set(-sy * cp, sp, -cy * cp);
  _editRight.set(cy, 0, -sy);

  const move = new THREE.Vector3();
  if (keys.has('KeyW')) move.add(_editForward);
  if (keys.has('KeyS')) move.sub(_editForward);
  if (keys.has('KeyD')) move.add(_editRight);
  if (keys.has('KeyA')) move.sub(_editRight);
  if (keys.has('Space')) move.y += 1;
  if (keys.has('ShiftLeft')) move.y -= 1;
  if (move.lengthSq() > 0) {
    move.normalize().multiplyScalar(editState.flySpeed * dt);
    editCam.pos.add(move);
  }
  camera.position.copy(editCam.pos);
  camera.lookAt(editCam.pos.x + _editForward.x, editCam.pos.y + _editForward.y, editCam.pos.z + _editForward.z);
}

function tryPlacePiece() {
  const ray = new THREE.Raycaster();
  ray.setFromCamera({ x: 0, y: 0 }, camera);
  // Recursive — needed so Group-based pieces (their sub-meshes) register hits.
  const hits = ray.intersectObjects(collidables, true);
  if (!hits.length) return;
  const hit = hits[0];
  let { x, y, z } = hit.point;
  if (editState.gridSnap) {
    x = Math.round(x * 2) / 2;
    z = Math.round(z * 2) / 2;
    y = Math.round(y * 2) / 2;
  }
  // Lift by a hair to prevent z-fighting with the surface we're snapping onto.
  y += 0.01;
  const name = PIECE_PALETTE[editState.pieceIdx];
  const texName = TEX_NAMES[editState.texIdx];
  placePiece(name, [x, y, z], editState.rotation * Math.PI / 180, texName);
}

function tryDeletePiece() {
  const ray = new THREE.Raycaster();
  ray.setFromCamera({ x: 0, y: 0 }, camera);
  // Recursive raycast so it works for Group-based pieces (sub-meshes inside).
  const hits = ray.intersectObjects(collidables, true);
  if (!hits.length) return;
  // Hit might be a sub-mesh; walk up to find the registered piece root.
  let target = hits[0].object;
  let entry = null;
  while (target && !entry) {
    entry = placedPieces.find(p => p.mesh === target);
    target = target.parent;
  }
  if (!entry) return;
  scene.remove(entry.mesh);
  const cidx = collidables.indexOf(entry.mesh);
  if (cidx >= 0) collidables.splice(cidx, 1);
  const bodies = entry.mesh.userData.bodies || (entry.mesh.userData.body ? [entry.mesh.userData.body] : []);
  for (const b of bodies) world.removeRigidBody(b);
  const pidx = placedPieces.indexOf(entry);
  if (pidx >= 0) placedPieces.splice(pidx, 1);
}

function saveLayout() {
  const data = placedPieces.map(p => ({
    name: p.name,
    pos: p.pos,
    rot: p.rot,
    texName: p.texName,
  }));
  localStorage.setItem(SAVED_LAYOUT_KEY, JSON.stringify(data));
  console.log(`[editor] saved ${data.length} platforms to localStorage`);
  console.log('[editor] copy this JSON to bake into game.js:');
  console.log(JSON.stringify(data, null, 2));
}

addEventListener('keydown', e => {
  if (e.repeat) return;
  if (e.code === 'KeyE') toggleEditMode();
  if (!editState.active) return;
  if (e.code === 'KeyT' || e.code === 'ArrowUp') { editState.texIdx = (editState.texIdx + 1) % TEX_NAMES.length; refreshEditorHud(); }
  if (e.code === 'KeyY' || e.code === 'ArrowDown') { editState.texIdx = (editState.texIdx - 1 + TEX_NAMES.length) % TEX_NAMES.length; refreshEditorHud(); }
  if (e.code === 'BracketRight' || e.code === 'ArrowRight') { editState.pieceIdx = (editState.pieceIdx + 1) % PIECE_PALETTE.length; refreshEditorHud(); }
  if (e.code === 'BracketLeft' || e.code === 'ArrowLeft') { editState.pieceIdx = (editState.pieceIdx - 1 + PIECE_PALETTE.length) % PIECE_PALETTE.length; refreshEditorHud(); }
  if (e.code === 'KeyR') { editState.rotation = (editState.rotation + 90) % 360; refreshEditorHud(); }
  if (e.code === 'KeyG') { editState.gridSnap = !editState.gridSnap; refreshEditorHud(); }
  if (e.code === 'KeyS') saveLayout();
  if (e.code.startsWith('Digit')) {
    const n = parseInt(e.code.slice(5), 10);
    if (n >= 1 && n <= Math.min(9, PIECE_PALETTE.length)) {
      editState.pieceIdx = n - 1;
      refreshEditorHud();
    }
  }
});

// Suppress browser context menu so right-click can be used for delete.
canvas.addEventListener('contextmenu', e => e.preventDefault());

// ---------- Main loop ----------
const debugEl = document.getElementById('debug');
let frames = 0, fpsAcc = 0, fps = 0;
let lastT = performance.now();

function loop(now) {
  const dt = Math.min(0.05, (now - lastT) / 1000);
  lastT = now;

  if (editState.active) {
    updateEditorCamera(dt);
  } else {
    if (!paused) {
      step(dt);
      expireIdioms();
      checkArchTriggers();
      checkPortalArchTrigger();
      updateFootsteps(dt);
    }
    updateIdiomOrbits(now);
    updateCamera();
  }
  updateFireflies(now);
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
    `vy        ${vy.toFixed(2)}\n` +
    `peakY     ${peakY.toFixed(2)}\n` +
    `anim      ${animState}\n` +
    `idioms    ${idiomLine}\n` +
    `fps       ${fps}`;

  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
