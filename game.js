import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';

// Jam portal protocol — read incoming player state and async-fetch a random
// outbound destination from the registry.
const incoming = Portal.readPortalParams();
document.getElementById('username').textContent = incoming.username;
const LOBBY_URL = 'https://callumhyoung.github.io/gamejam1-lobby/';
let randomPortalTarget = null;
Portal.pickPortalTarget().then(t => { randomPortalTarget = t; });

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
const _worldX = new THREE.Vector3(1, 0, 0);
const _worldY = new THREE.Vector3(0, 1, 0);
const _worldZ = new THREE.Vector3(0, 0, 1);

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
    rotationX = 0,
    rotationZ = 0,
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
    preserveNonUniformScale = false, // multiply by original.scale instead of setScalar
                                      // (only needed when artist baked non-uniform scale)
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
  mesh.rotateOnWorldAxis(_worldX, rotationX);
  mesh.rotateOnWorldAxis(_worldZ, rotationZ);
  // setScalar gives clean absolute size in most cases. preserveNonUniformScale
  // is the opt-in for libraries that baked artist-intended non-uniform scale.
  const os = original.scale;
  const nonUniform = Math.abs(os.x - os.y) > 0.001 || Math.abs(os.y - os.z) > 0.001;
  if (preserveNonUniformScale && nonUniform) {
    mesh.scale.set(os.x * scale, os.y * scale, os.z * scale);
  } else {
    mesh.scale.setScalar(scale);
  }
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
      // Some low-poly packs (castle, certain props) bake color per-vertex
      // instead of using textures. Preserve vertex colors when the geometry
      // has them so those assets aren't rendered flat-white.
      const hasVertexColors = !!obj.geometry?.attributes?.color;
      const wasArray = Array.isArray(obj.material);
      const oldMats = wasArray ? obj.material : [obj.material];
      const replaced = oldMats.map(old => {
        const tex = old?.map || null;
        if (tex && psxTextureFilter) {
          tex.magFilter = THREE.NearestFilter;
          tex.minFilter = THREE.NearestFilter;
          tex.generateMipmaps = false;
        }
        // Preserve the original material's color when there's no texture (and
        // no vertex colors) — color-only materials had their color thrown away
        // before, leaving castle pieces flat-white.
        let baseColor = 0xffffff;
        if (!tex && !hasVertexColors && old?.color) baseColor = old.color.getHex();
        const matOpts = { color: baseColor };
        if (tex) matOpts.map = tex;
        if (hasVertexColors) matOpts.vertexColors = true;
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

// Load all environment libraries — merged into a single name lookup.
const dungeonLibA = await loadAssetLibrary('assets/environment/PSX_ModularDungeon.fbx');
const dungeonLibB = await loadAssetLibrary('assets/environment/More-mod-dungeon/ModularDungenFreeEdition.glb');
const dungeonLibC = await loadAssetLibrary('assets/environment/PSX-Dungeon/PSXDungeon.glb');
const dungeonLibD = await loadAssetLibrary('assets/environment/FloatingIsland/FloatingIsland.glb');
const dungeonLibE = await loadAssetLibrary('assets/environment/DarkFantasyHorror/DarkFantasyHorror1.glb');
const dungeonLibF = await loadAssetLibrary('assets/environment/DarkFantasyHorror/DarkFantasyHorror2.glb');
const dungeonLibG = await loadAssetLibrary('assets/environment/More-mod-dungeon/DamagedDungeon.glb');
const dungeonLibSkel = await loadAssetLibrary('assets/environment/DarkFantasyHorror/Skeleton1.glb');
const dungeonLibSword = await loadAssetLibrary('assets/environment/DarkFantasyHorror/Sword1.glb');
const dungeonLibTrees = await loadAssetLibrary('assets/environment/Trees/TreesForest.glb');
const dungeonLibCastle1 = await loadAssetLibrary('assets/environment/Castle/Castles_and_Forts.glb');
const dungeonLibCastle2 = await loadAssetLibrary('assets/environment/Castle/castle.glb');
const dungeonLibBooks = await loadAssetLibrary('assets/environment/Books/Books.glb');
const dungeonLibGothic = await loadAssetLibrary('assets/environment/Gothic%20Furniture/GothicFurniture.glb');
const dungeonLibAssets = await loadAssetLibrary('assets/environment/More-mod-dungeon/Assets.glb');
const dungeonLibDracula = await loadAssetLibrary('assets/environment/DraculaAssets/Medieval_Dracula_Assets.glb');
const dungeonLibDoor = await loadAssetLibrary('assets/environment/More-mod-dungeon/Door.glb');
const dungeonLibCottage = await loadAssetLibrary('assets/environment/Homes/Cottage.glb');
const dungeonLib = { children: {
  ...dungeonLibDoor.children,
  ...dungeonLibA.children,
  ...dungeonLibB.children,
  ...dungeonLibC.children,
  ...dungeonLibD.children,
  ...dungeonLibE.children,
  ...dungeonLibF.children,
  ...dungeonLibG.children,
  ...dungeonLibSkel.children,
  ...dungeonLibSword.children,
  ...dungeonLibTrees.children,
  ...dungeonLibCastle1.children,
  ...dungeonLibCastle2.children,
  ...dungeonLibBooks.children,
  ...dungeonLibGothic.children,
  ...dungeonLibAssets.children,
  ...dungeonLibDracula.children,
  ...dungeonLibDoor.children,
  ...dungeonLibCottage.children,
} };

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
  ...Object.keys(dungeonLibCottage.children),
  ...Object.keys(dungeonLibDoor.children),
  ...Object.keys(dungeonLibB.children),
  ...Object.keys(dungeonLibC.children),
  ...Object.keys(dungeonLibD.children),
  ...Object.keys(dungeonLibE.children),
  ...Object.keys(dungeonLibF.children),
  ...Object.keys(dungeonLibG.children),
  ...Object.keys(dungeonLibSkel.children),
  ...Object.keys(dungeonLibSword.children),
  ...Object.keys(dungeonLibTrees.children),
  ...Object.keys(dungeonLibCastle1.children),
  ...Object.keys(dungeonLibCastle2.children),
  // Books, gothic, extra dungeon, and Dracula assets at the bottom.
  // Filter out individual books — keep only bookshelves.
  ...Object.keys(dungeonLibBooks.children).filter(n => n.toLowerCase().startsWith('bookshelf')),
  ...Object.keys(dungeonLibGothic.children),
  ...Object.keys(dungeonLibAssets.children),
  ...Object.keys(dungeonLibDracula.children),
];
console.log(`[lib] Books.glb: ${Object.keys(dungeonLibBooks.children).length} pieces`);

// libB pieces have wildly inconsistent hidden parent transforms — no reliable
// auto-normalize. Flat default scale, user tunes per-piece with +/- in editor.
// Log first 5 books' native bbox sizes so we can pick a sensible scale.
for (const name of Object.keys(dungeonLibBooks.children).slice(0, 5)) {
  const m = dungeonLibBooks.children[name];
  const bbox = new THREE.Box3().setFromObject(m);
  const sz = bbox.getSize(new THREE.Vector3());
  console.log(`[book] ${name}: ${sz.x.toFixed(3)} x ${sz.y.toFixed(3)} x ${sz.z.toFixed(3)} m (native)`);
}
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

// ---------- Editor lights ----------
// Each entry: { type, pos, color, intensity, distance, flicker, pulseHz, pulseDepth,
//               light (THREE.PointLight), marker (wireframe), flame (Sprite|null), baseIntensity }
const placedLights = [];
let selectedLight = null;
const lightMarkersGroup = new THREE.Group();
lightMarkersGroup.visible = false; // markers visible in edit mode only
scene.add(lightMarkersGroup);

// Subtle wireframe marker — findable but doesn't masquerade as a real light source.
const _lightMarkerGeo = new THREE.IcosahedronGeometry(0.08, 0);
function _markerMat(colorHex, selected) {
  return new THREE.MeshBasicMaterial({
    color: colorHex,
    wireframe: true,
    transparent: true,
    opacity: selected ? 1.0 : 0.55,
  });
}

// Procedural candle-flame texture: radial gradient white→yellow→orange→transparent.
const _flameTexture = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(32, 38, 1, 32, 38, 30);
  g.addColorStop(0.00, 'rgba(255,255,240,1)');
  g.addColorStop(0.25, 'rgba(255,220,120,0.95)');
  g.addColorStop(0.55, 'rgba(255,140,40,0.55)');
  g.addColorStop(1.00, 'rgba(255,80,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
})();

function _makeFlameSprite(colorHex) {
  const mat = new THREE.SpriteMaterial({
    map: _flameTexture,
    color: colorHex,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const s = new THREE.Sprite(mat);
  s.scale.set(0.25, 0.35, 1);
  return s;
}

function _buildThreeLight(entry) {
  if (entry.type === 'spot') {
    const spread = THREE.MathUtils.degToRad(entry.spreadDeg ?? 30);
    const light = new THREE.SpotLight(entry.color, entry.intensity, entry.distance, spread, 0.4, 2);
    const target = new THREE.Object3D();
    const n = entry.normal || [0, -1, 0];
    target.position.set(entry.pos[0] + n[0], entry.pos[1] + n[1], entry.pos[2] + n[2]);
    scene.add(target);
    light.target = target;
    light.userData.target = target;
    light.position.set(entry.pos[0], entry.pos[1], entry.pos[2]);
    return light;
  }
  // point + candle both use PointLight; candle just adds the flame sprite.
  const light = new THREE.PointLight(entry.color, entry.intensity, entry.distance);
  light.position.set(entry.pos[0], entry.pos[1], entry.pos[2]);
  return light;
}

function _disposeThreeLight(light) {
  if (light.userData?.target) scene.remove(light.userData.target);
  scene.remove(light);
}

function placeLight(pos, opts = {}) {
  const entry = {
    type:       opts.type       ?? 'point',
    pos:        [...pos],
    normal:     opts.normal     ?? [0, -1, 0],
    color:      opts.color      ?? 0xffd6a0,
    intensity:  opts.intensity  ?? 1.0,
    distance:   opts.distance   ?? 10,
    spreadDeg:  opts.spreadDeg  ?? 30,
    flicker:    opts.flicker    ?? 0,
    pulseHz:    opts.pulseHz    ?? 0,
    pulseDepth: opts.pulseDepth ?? 0,
  };
  entry.light = _buildThreeLight(entry);
  entry.baseIntensity = entry.intensity;
  entry.marker = new THREE.Mesh(_lightMarkerGeo, _markerMat(entry.color, false));
  entry.marker.position.set(pos[0], pos[1], pos[2]);
  entry.marker.userData.lightEntry = entry;
  entry.flame = null;
  if (entry.type === 'candle') _attachFlame(entry);
  scene.add(entry.light);
  lightMarkersGroup.add(entry.marker);
  placedLights.push(entry);
  scheduleAutosave?.();
  return entry;
}

function _attachFlame(entry) {
  if (entry.flame) return;
  entry.flame = _makeFlameSprite(entry.color);
  entry.flame.position.copy(entry.light.position);
  scene.add(entry.flame);
}

function _detachFlame(entry) {
  if (!entry.flame) return;
  scene.remove(entry.flame);
  entry.flame.material.dispose();
  entry.flame = null;
}

function applyLightProps(entry) {
  // Swap THREE.Light implementation if the type changed (e.g. point → spot).
  const wantSpot = entry.type === 'spot';
  const isSpot = entry.light?.isSpotLight;
  if (wantSpot !== !!isSpot) {
    if (entry.light) _disposeThreeLight(entry.light);
    entry.light = _buildThreeLight(entry);
    scene.add(entry.light);
  }
  entry.light.color.setHex(entry.color);
  entry.light.distance = entry.distance;
  if (entry.light.isSpotLight) {
    entry.light.angle = THREE.MathUtils.degToRad(entry.spreadDeg);
    // Re-aim the spot at pos + normal.
    const t = entry.light.userData.target;
    const n = entry.normal;
    t.position.set(entry.pos[0] + n[0], entry.pos[1] + n[1], entry.pos[2] + n[2]);
  }
  entry.baseIntensity = entry.intensity;
  entry.marker.material.color.setHex(entry.color);
  if (entry.flame) entry.flame.material.color.setHex(entry.color);
  if (entry.type === 'candle') _attachFlame(entry);
  else _detachFlame(entry);
}

function setSelectedLight(entry) {
  if (selectedLight && selectedLight.marker) {
    selectedLight.marker.material.opacity = 0.55;
  }
  selectedLight = entry;
  if (entry && entry.marker) {
    entry.marker.material.opacity = 1.0;
  }
  refreshLightingPanel();
}

function deleteLight(entry) {
  const i = placedLights.indexOf(entry);
  if (i < 0) return;
  _disposeThreeLight(entry.light);
  lightMarkersGroup.remove(entry.marker);
  _detachFlame(entry);
  placedLights.splice(i, 1);
  if (selectedLight === entry) setSelectedLight(null);
  scheduleAutosave?.();
}

function clearLights() {
  for (const e of placedLights) {
    _disposeThreeLight(e.light);
    lightMarkersGroup.remove(e.marker);
    _detachFlame(e);
  }
  placedLights.length = 0;
  setSelectedLight(null);
}

// Per-frame flicker + pulse animation. Called from the main loop.
const _flickerSeed = new WeakMap();
function updateLightAnimation(now) {
  for (const e of placedLights) {
    let mul = 1;
    if (e.pulseHz > 0 && e.pulseDepth > 0) {
      const cosv = Math.cos(now * e.pulseHz * Math.PI * 2);
      mul *= 1 - e.pulseDepth * (0.5 - 0.5 * cosv);
    }
    if (e.flicker > 0) {
      let seed = _flickerSeed.get(e);
      if (seed === undefined) { seed = Math.random() * 1000; _flickerSeed.set(e, seed); }
      const t = now + seed;
      const noise =
        Math.sin(t * 17.0) * 0.5 +
        Math.sin(t * 23.7) * 0.3 +
        Math.sin(t * 41.3) * 0.2;
      mul *= 1 - e.flicker * (0.5 - 0.5 * noise);
    }
    e.light.intensity = e.baseIntensity * mul;
    if (e.flame) {
      const s = 0.22 + 0.08 * mul;
      e.flame.scale.set(s, s * 1.4, 1);
      e.flame.material.opacity = 0.65 + 0.35 * mul;
    }
  }
}

function placePiece(name, pos, rot, texName, scaleMod, rotX, rotZ) {
  const palette = TEX_PALETTE[texName] || TEX_PALETTE.native;
  // Per-library default scale — Blender exports vary by source pack's units.
  let pieceScale = 1;
  if (name in dungeonLibB.children) pieceScale = 0.015;
  else if (name in dungeonLibC.children) pieceScale = 0.2;
  else if (name in dungeonLibD.children) {
    pieceScale = 0.2;
    // Floating-island bridges/poles/ropes export at 1/5 the visible size
    // of the rocks; bump them so they read at the right scale by default.
    const lower = name.toLowerCase();
    if (['bridge', 'plank', 'rope', 'pole'].some(k => lower.includes(k))) {
      pieceScale *= 5;
    }
  }
  else if (name in dungeonLibE.children) pieceScale = 1.0;
  else if (name in dungeonLibF.children) pieceScale = 1.0;
  else if (name in dungeonLibG.children) pieceScale = 1.0;
  else if (name in dungeonLibSkel.children) pieceScale = 1.0;
  else if (name in dungeonLibSword.children) pieceScale = 1.0;
  else if (name in dungeonLibTrees.children) pieceScale = 1.0;
  else if (name in dungeonLibCastle1.children) pieceScale = 1.0;
  else if (name in dungeonLibCastle2.children) pieceScale = 1.0;
  // Books default ~1m tall so they're usable as jumping pieces; user can
  // scale up further per-placement with +.
  else if (name in dungeonLibBooks.children) {
    // Books smaller default than bookshelves so they're usable as small platforms.
    pieceScale = name.toLowerCase().startsWith('bookshelf') ? 1.0 : 0.5;
  }
  else if (name in dungeonLibGothic.children) pieceScale = 1.0;
  else if (name in dungeonLibAssets.children) pieceScale = 1.0;
  else if (name in dungeonLibDracula.children) pieceScale = 0.5;
  else if (name in dungeonLibDoor.children) pieceScale = 1.0;
  else if (name in dungeonLibCottage.children) pieceScale = 1.0;
  // Per-piece overrides for outliers (a single Blender artist's mis-scale).
  const PIECE_OVERRIDES = { Cube031: 8 };
  if (PIECE_OVERRIDES[name]) pieceScale *= PIECE_OVERRIDES[name];
  // Only Assets.glb has artist-intended non-uniform scale that we need to
  // preserve (otherwise floor-tiles in there get smooshed). Other packs use
  // pure setScalar so libB's mixed pre-baked scales don't go giant.
  const preserveNonUniformScale = name in dungeonLibAssets.children;
  const opts = {
    scale: pieceScale * (scaleMod || 1),
    alignBottom: true,
    // 0.5 so foliage with alpha-cutout textures (vines, leaves) renders as
    // proper cutouts instead of opaque blocks. Solid stone has alpha=1 so
    // this threshold doesn't affect it.
    alphaTest: 0.5,
    rotationY: rot,
    rotationX: rotX || 0,
    rotationZ: rotZ || 0,
    preserveNonUniformScale,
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
  const entry = {
    name, pos: [...pos], rot,
    rotX: rotX || 0, rotZ: rotZ || 0,
    texName, scaleMod: scaleMod || 1,
    mesh,
  };
  placedPieces.push(entry);
  scheduleAutosave?.();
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

// ---------- Personal firefly companion (F to toggle in play mode) ----------
const personalFireflyMesh = new THREE.Mesh(
  new THREE.SphereGeometry(0.08, 8, 6),
  new THREE.MeshBasicMaterial({ color: 0xffd87a }),
);
const personalFireflyLight = new THREE.PointLight(0xffd87a, 4, 9, 2);
personalFireflyMesh.visible = false;
personalFireflyLight.visible = false;
scene.add(personalFireflyMesh);
scene.add(personalFireflyLight);
let companionFireflyOn = false;

function updatePersonalFirefly(now) {
  if (!companionFireflyOn) return;
  const p = playerBody.translation();
  const t = now / 1000;
  // Slow drift relative to the player so it feels alive.
  const offX = Math.sin(t * 1.4) * 0.6;
  const offZ = Math.cos(t * 1.4) * 0.6;
  const offY = 1.4 + Math.sin(t * 2.2) * 0.12;
  personalFireflyMesh.position.set(p.x + offX, p.y + offY, p.z + offZ);
  personalFireflyLight.position.copy(personalFireflyMesh.position);
  // Subtle pulse
  const pulse = 0.85 + 0.15 * Math.sin(t * 3);
  personalFireflyMesh.scale.setScalar(pulse);
  personalFireflyLight.intensity = 3 + pulse * 2;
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
// Reverted to FBX — Blender's GLB export changes bone names/structure and
// breaks the Mixamo animation binding. FBX preserves the Mixamo skeleton
// the animations were authored against.
const knight = await loadCharacter('assets/characters/animations/knight5_rigged.fbx', {
  scale: 0.018,
  textureUrl: 'assets/characters/Material_001_Diffuse.png',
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
  // Standing on a moving platform counts as grounded for animation — Rapier's
  // grounded flag flickers on kinematic surfaces and would constantly retrigger
  // the fall animation while riding.
  const stableGrounded = grounded || !!_carryEntry;
  if (stableGrounded && vy <= 0) {
    airTime = 0;
    const isWalking = keys.has('ShiftLeft') || keys.has('ShiftRight');
    setAnimState(moving ? (isWalking ? 'walk' : 'run') : 'idle');
  } else {
    if (!stableGrounded) airTime += dt;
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
// 70° slope cap — PSX "stairs" are usually one steep inclined plane, not
// block steps. 70° lets ramp-shaped stair meshes be climbable as slopes.
controller.setMaxSlopeClimbAngle(70 * Math.PI / 180);
controller.setMinSlopeSlideAngle(75 * Math.PI / 180);
// Modest autostep for genuinely block-shaped low obstacles. Most stair
// climbing comes from the slope cap above, not this.
controller.enableAutostep(0.5, 0.05, true);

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
// Game-handled keys: when pointer is locked we suppress default browser
// behavior so combos like Shift+letter, Tab, Space-scroll, etc. don't
// accidentally interfere with play.
const GAME_KEYS = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyG',
  'KeyM', 'KeyN', 'KeyF', 'KeyV', 'KeyP', 'KeyI', 'KeyJ', 'KeyK', 'KeyL',
  'KeyU', 'KeyO', 'Space', 'ShiftLeft', 'ShiftRight', 'Tab',
  'BracketLeft', 'BracketRight', 'Equal', 'Minus',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5',
  'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0',
]);
addEventListener('keydown', e => {
  if (document.pointerLockElement === canvas && GAME_KEYS.has(e.code)) e.preventDefault();
  keys.add(e.code);
});
addEventListener('keyup', e => {
  if (document.pointerLockElement === canvas && GAME_KEYS.has(e.code)) e.preventDefault();
  keys.delete(e.code);
});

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
  if (editState.lightMode) {
    if (e.button === 0) tryPlaceOrSelectLight();
    else if (e.button === 2) tryDeleteLightAt();
  } else {
    if (e.button === 0) tryPlacePiece();
    else if (e.button === 2) tryDeletePiece();
  }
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
// Movement constants are mutable so the dev tuning panel can adjust them live.
let MOVE_SPEED = 8.5;
let JUMP_VELOCITY = 12;
let GRAVITY = 28;

// Restore saved tuning values from localStorage if present.
const TUNE_KEY = 'jammy-tune-v1';
try {
  const saved = JSON.parse(localStorage.getItem(TUNE_KEY) || 'null');
  if (saved) {
    if (typeof saved.move === 'number') MOVE_SPEED = saved.move;
    if (typeof saved.jump === 'number') JUMP_VELOCITY = saved.jump;
    if (typeof saved.gravity === 'number') GRAVITY = saved.gravity;
  }
} catch {}

// Wire the tuning panel inputs.
const tuneMoveEl = document.getElementById('tune-move');
const tuneJumpEl = document.getElementById('tune-jump');
const tuneGravityEl = document.getElementById('tune-gravity');
tuneMoveEl.value = MOVE_SPEED;
tuneJumpEl.value = JUMP_VELOCITY;
tuneGravityEl.value = GRAVITY;
function persistTune() {
  localStorage.setItem(TUNE_KEY, JSON.stringify({ move: MOVE_SPEED, jump: JUMP_VELOCITY, gravity: GRAVITY }));
}
tuneMoveEl.addEventListener('input', () => { MOVE_SPEED = parseFloat(tuneMoveEl.value) || MOVE_SPEED; persistTune(); });
tuneJumpEl.addEventListener('input', () => { JUMP_VELOCITY = parseFloat(tuneJumpEl.value) || JUMP_VELOCITY; persistTune(); });
tuneGravityEl.addEventListener('input', () => { GRAVITY = parseFloat(tuneGravityEl.value) || GRAVITY; persistTune(); });
let vy = 0;
let grounded = false;
let peakY = 0; // resets on landing — diagnostic for jump-height anomalies
let spaceWasHeld = false; // edge-detect Space so holding it can't auto-rejump

// Horizontal velocity tracked separately from input so air-control can lerp
// gradually toward input rather than snapping (commits the player to their
// jump direction with only mild mid-air adjustment).
let velX = 0, velZ = 0;

// Coyote time + jump buffer + variable jump-cut tunables.
let coyoteTimer = 0;
let jumpBufferTimer = 0;
const COYOTE_DURATION = 0.10;          // s after walking off a ledge to still allow jump
const JUMP_BUFFER_DURATION = 0.15;     // s before landing where a Space-press will queue a jump
const JUMP_CUT_FACTOR = 0.45;          // releasing Space mid-ascent cuts upward velocity to this
const AIR_CONTROL_RATE = 1.4;          // 1/s — how fast air-velocity drifts toward input (lower = more committed)
const WALK_FACTOR = 0.4;               // hold Shift in play mode to walk at this fraction of speed

const moveDir = new THREE.Vector3();
const camForward = new THREE.Vector3();
const camRight = new THREE.Vector3();

// Carrying: the player rides whichever animated piece is under their feet.
// Detection MUST happen before updateAnimatedPieces moves meshes — otherwise
// Snapshot which animated entry the player is on, captured once per frame at
// the START of updateAnimatedPieces (before meshes move for this frame).
// step() reads the entry's _frameDelta after the per-piece math has filled it in.
let _carryEntry = null;
function snapshotCarryEntry() {
  // Rapier raycast against the actual physics colliders — hits the convex
  // hull exactly (not the bbox). Ray starts 0.01m BELOW the player capsule's
  // bottom (so it doesn't immediately hit the player itself with solid=true)
  // and casts down 0.6m to find any platform underneath.
  const t = playerBody.translation();
  const ray = new RAPIER.Ray(
    { x: t.x, y: t.y - PLAYER_TOTAL_HALF - 0.01, z: t.z },
    { x: 0, y: -1, z: 0 },
  );
  const hit = world.castRay(ray, 0.6, true);
  if (!hit) { _carryEntry = null; return; }
  const hitCollider = hit.collider;
  for (const e of placedPieces) {
    if (!e.animate) continue;
    const bodies = e.mesh.userData.bodies;
    if (!bodies) continue;
    for (const b of bodies) {
      const n = b.numColliders();
      for (let i = 0; i < n; i++) {
        if (b.collider(i) === hitCollider) { _carryEntry = e; return; }
      }
    }
  }
  _carryEntry = null;
}
function getCarryDelta() {
  return (_carryEntry && _carryEntry._frameDelta) || null;
}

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
  const spaceJustReleased = !spaceHeld && spaceWasHeld;

  // Tick timers
  if (spaceJustPressed) jumpBufferTimer = JUMP_BUFFER_DURATION;
  else jumpBufferTimer = Math.max(0, jumpBufferTimer - dt);
  if (grounded) coyoteTimer = COYOTE_DURATION;
  else coyoteTimer = Math.max(0, coyoteTimer - dt);

  // Snap rising velocity to zero on solid landing (was-grounded with negative vy).
  if (grounded && vy < 0) vy = 0;

  // Jump (with coyote + buffer): fire if we're grounded OR within coyote window
  // AND a recent Space press is still buffered.
  if ((grounded || coyoteTimer > 0) && jumpBufferTimer > 0) {
    vy = JUMP_VELOCITY;
    jumpBufferTimer = 0;
    coyoteTimer = 0;
    grounded = false;
  }

  // Variable jump height: cut upward momentum on Space release while ascending.
  if (spaceJustReleased && vy > 0) vy *= JUMP_CUT_FACTOR;

  spaceWasHeld = spaceHeld;
  vy -= GRAVITY * dt;

  // Horizontal velocity: instant on ground, lerp toward input in air.
  // "On a moving platform" counts as grounded for input — Rapier's grounded
  // detection flickers on kinematic surfaces, which would strand the player.
  const isWalking = keys.has('ShiftLeft') || keys.has('ShiftRight');
  const speedNow = isWalking ? MOVE_SPEED * WALK_FACTOR : MOVE_SPEED;
  const targetVX = moveDir.x * speedNow;
  const targetVZ = moveDir.z * speedNow;
  const onMovingPlatform = !!_carryEntry;
  if (grounded || onMovingPlatform) {
    velX = targetVX;
    velZ = targetVZ;
  } else {
    const factor = Math.min(1, AIR_CONTROL_RATE * dt);
    velX += (targetVX - velX) * factor;
    velZ += (targetVZ - velZ) * factor;
  }

  // Per-frame idiom effects that touch movement go here.
  let windX = 0, windZ = 0;
  for (const a of activeIdioms) {
    if (a.idiom.id === 'windy_city') {
      windX += Math.cos(a.state.windAngle) * a.state.windStrength * dt;
      windZ += Math.sin(a.state.windAngle) * a.state.windStrength * dt;
    }
  }

  // Carry: get this-frame's platform delta (snapshotted before mesh moves).
  const carry = getCarryDelta();

  // Autostep disabled while on a kinematic platform — it causes visible
  // bobbing as the controller "steps over" the per-frame Y change.
  if (_carryEntry) controller.disableAutostep();
  else controller.enableAutostep(0.5, 0.05, true);

  // Snap-to-ground only when descending/stationary. During upward motion,
  // snap can yank the capsule down onto a platform top mid-jump → visible skip.
  if (vy > 0) controller.disableSnapToGround();
  else controller.enableSnapToGround(0.4);

  controller.computeColliderMovement(playerCollider, {
    x: velX * dt + windX,
    y: vy * dt,
    z: velZ * dt + windZ,
  });
  const corrected = controller.computedMovement();
  grounded = controller.computedGrounded();
  if (grounded && vy < 0) vy = 0;

  const t = playerBody.translation();
  // On a moving platform AND not jumping: fully bypass the controller and
  // ride the platform's per-frame delta directly (X, Y, Z). The controller
  // sneaks in small non-zero corrections (incl. snap-to-ground bobbing) that
  // accumulate into drift on horizontal sliders and bobbing on descents.
  // Trade-off: walls along the platform won't block horizontal movement.
  // When jumping (vy > 0), use the standard path so the jump arc is clean.
  const onPlatform = _carryEntry && vy <= 0;
  let targetX, targetY, targetZ;
  if (onPlatform) {
    // Snap feet exactly to the platform's top each frame. This fixes both
    // "floating above the surface" (when bypass kicks in mid-fall) and
    // "can't jump" (controller sees player flush with surface → grounded=true).
    const e = _carryEntry;
    const off = e._bboxCenterOffset || { x: 0, y: 0, z: 0 };
    const lo = e._lastOffset || { x: 0, y: 0, z: 0 };
    const halfH = e._bboxHalfExtents ? e._bboxHalfExtents.y : 0;
    const platformTop = e.pos[1] + off.y + lo.y + halfH;
    targetX = t.x + velX * dt + windX + (carry ? carry.x : 0);
    targetY = platformTop + PLAYER_TOTAL_HALF;
    targetZ = t.z + velZ * dt + windZ + (carry ? carry.z : 0);
    // Rotation carry: if the platform spins around Y this frame, rotate the
    // player's position around the platform's center by the same delta. Also
    // rotate the player's facing so they don't visually slip on the surface.
    // X/Z rotations (flip / pendulum) would tip the player over — skip those.
    if (e._frameAngleDelta && e._rotationAxis === 'y') {
      const dA = e._frameAngleDelta;
      const cx = e.pos[0] + off.x + lo.x;
      const cz = e.pos[2] + off.z + lo.z;
      const px = targetX - cx;
      const pz = targetZ - cz;
      const cd = Math.cos(dA), sd = Math.sin(dA);
      targetX = cx + px * cd + pz * sd;
      targetZ = cz + -px * sd + pz * cd;
      knightYaw += dA;
    }
    if (vy < 0) vy = 0; // riding = grounded equivalent
  } else {
    targetX = t.x + corrected.x;
    targetY = t.y + corrected.y + (carry && carry.y > 0 ? carry.y : 0);
    targetZ = t.z + corrected.z;
  }
  playerBody.setNextKinematicTranslation({ x: targetX, y: targetY, z: targetZ });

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
  world.step(); // apply teleport immediately or step() will overwrite with old-pos + delta
  vy = 0;
  velX = 0;
  velZ = 0;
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
  if (e.code === 'KeyF' && !editState.active) {
    companionFireflyOn = !companionFireflyOn;
    personalFireflyMesh.visible = companionFireflyOn;
    personalFireflyLight.visible = companionFireflyOn;
  }
});

// ---------- Editor mode ----------
const editState = {
  active: false,
  pieceIdx: 0,
  texIdx: 0,
  rotation: 0,           // Y axis (degrees)
  rotationX: 0,          // X axis (degrees) — lay flat on ground via 90 here
  rotationZ: 0,          // Z axis (degrees)
  scaleMod: 1.0,         // user-controlled multiplier on top of per-library scale
  gridSnap: true,
  flySpeed: 12,
  menuOpen: false,
  freePlace: false,      // place at fixed distance in front of camera (no surface snap)
  freePlaceDist: 4,      // meters in front of camera when freePlace is on
  lightMode: false,      // when true, click places lights instead of pieces
};
let lastPlacedEntry = null; // most recent placement; nudge keys (IJKLUO) move this
const editCam = {
  pos: new THREE.Vector3(),
  yaw: 0,
  pitch: 0,
};
const editorHudEl = document.getElementById('editor-hud');
const crosshairEl = document.getElementById('crosshair');
const pieceMenuEl = document.getElementById('piece-menu');
const edPieceEl = document.getElementById('ed-piece');
const edTexEl = document.getElementById('ed-tex');
const edRotEl = document.getElementById('ed-rot');
const edScaleEl = document.getElementById('ed-scale');
const edSnapEl = document.getElementById('ed-snap');

// ---------- Admin gate ----------
// Editor (E key, Ctrl+S, drag-drop level loading) is locked behind admin mode
// so visitors arriving via the jam portal can't accidentally edit the level.
// Press Enter, type "adminmode", press Enter again. Persists in localStorage.
const ADMIN_KEY = 'jammy-admin';
const ADMIN_CODE = 'adminmode';
// Auto-grant admin to any browser that already has a saved layout — that's
// the level creator, not a portal visitor. Visitors arrive with empty
// localStorage and have to type the code to claim admin.
let isAdmin = localStorage.getItem(ADMIN_KEY) === '1'
              || localStorage.getItem('jammy-tower-layout-v1') !== null;
if (isAdmin) localStorage.setItem(ADMIN_KEY, '1');
const adminPromptEl = document.getElementById('admin-prompt');
const adminInputEl = document.getElementById('admin-input');

// Hide developer HUD elements (debug info, live tuning panel) for non-admin
// visitors. The editor HUD is already gated behind isAdmin via E key.
function applyAdminHudVisibility() {
  const display = isAdmin ? '' : 'none';
  const dbg = document.getElementById('debug');
  const tune = document.getElementById('tune-panel');
  if (dbg) dbg.style.display = display;
  if (tune) tune.style.display = display;
}
applyAdminHudVisibility();

function openAdminPrompt() {
  adminPromptEl.classList.remove('hidden');
  adminInputEl.value = '';
  adminInputEl.focus();
}
function closeAdminPrompt() {
  adminPromptEl.classList.add('hidden');
  adminInputEl.blur();
}
adminInputEl.addEventListener('keydown', e => {
  e.stopPropagation(); // keep game keys from firing while typing
  if (e.code === 'Enter') {
    if (adminInputEl.value === ADMIN_CODE) {
      isAdmin = true;
      localStorage.setItem(ADMIN_KEY, '1');
      applyAdminHudVisibility();
      console.log('[admin] unlocked — E now toggles editor, Ctrl+S saves');
    }
    closeAdminPrompt();
    e.preventDefault();
  } else if (e.code === 'Escape') {
    closeAdminPrompt();
    e.preventDefault();
  }
});

// ---------- Pause menu (settings) ----------
const VOL_MUSIC_KEY = 'jammy-vol-music';
const VOL_FOOT_KEY  = 'jammy-vol-foot';
const pauseMenuEl   = document.getElementById('pause-menu');
const volMusicEl    = document.getElementById('vol-music');
const volFootEl     = document.getElementById('vol-foot');
const volMusicValEl = document.getElementById('vol-music-val');
const volFootValEl  = document.getElementById('vol-foot-val');
let _pauseMenuOpen = false;

const _allFootsteps = [...grassFootsteps, ...stoneFootsteps];
function setMusicVolume(v) {
  music.volume = v;
  volMusicEl.value = v;
  volMusicValEl.textContent = (v * 100).toFixed(0) + '%';
  localStorage.setItem(VOL_MUSIC_KEY, String(v));
}
function setFootVolume(v) {
  for (const a of _allFootsteps) a.volume = v;
  volFootEl.value = v;
  volFootValEl.textContent = (v * 100).toFixed(0) + '%';
  localStorage.setItem(VOL_FOOT_KEY, String(v));
}
// Restore persisted volumes (or use defaults).
const _savedMusic = localStorage.getItem(VOL_MUSIC_KEY);
const _savedFoot  = localStorage.getItem(VOL_FOOT_KEY);
setMusicVolume(_savedMusic !== null ? parseFloat(_savedMusic) : 0.4);
setFootVolume( _savedFoot  !== null ? parseFloat(_savedFoot)  : 0.5);
volMusicEl.addEventListener('input', () => setMusicVolume(parseFloat(volMusicEl.value)));
volFootEl .addEventListener('input', () => setFootVolume( parseFloat(volFootEl.value)));

function openPauseMenu() {
  _pauseMenuOpen = true;
  pauseMenuEl.classList.remove('hidden');
  if (document.pointerLockElement === canvas) document.exitPointerLock();
  // Drop all currently-held movement keys so the player doesn't walk while paused.
  keys.clear();
}
function closePauseMenu() {
  _pauseMenuOpen = false;
  pauseMenuEl.classList.add('hidden');
}
// Engaging pointer lock (canvas click) auto-closes the pause menu so the
// player goes straight back to play.
document.addEventListener('pointerlockchange', () => {
  if (document.pointerLockElement === canvas && _pauseMenuOpen) closePauseMenu();
});

// ---------- Lighting panel UI ----------
const lightingPanelEl = document.getElementById('lighting-panel');
const lpTypeEl       = document.getElementById('lp-type');
const lpColorsEl     = document.getElementById('lp-colors');
const lpIntensityEl  = document.getElementById('lp-intensity');
const lpDistanceEl   = document.getElementById('lp-distance');
const lpFlickerEl    = document.getElementById('lp-flicker');
const lpPulseHzEl    = document.getElementById('lp-pulseHz');
const lpPulseDepthEl = document.getElementById('lp-pulseDepth');
const lpSpreadEl     = document.getElementById('lp-spread');
const lpSpreadRowEl  = document.getElementById('lp-spread-row');
const lpIntensityValEl  = document.getElementById('lp-intensity-val');
const lpDistanceValEl   = document.getElementById('lp-distance-val');
const lpFlickerValEl    = document.getElementById('lp-flicker-val');
const lpPulseHzValEl    = document.getElementById('lp-pulseHz-val');
const lpPulseDepthValEl = document.getElementById('lp-pulseDepth-val');
const lpSpreadValEl     = document.getElementById('lp-spread-val');

const COLOR_PRESETS = [
  ['warm white',  0xffd6a0],
  ['candle',      0xffaa55],
  ['torch',       0xff7733],
  ['amber',       0xffaa44],
  ['blood red',   0xaa1111],
  ['red',         0xff4444],
  ['bright yellow', 0xffff00],
  ['soft yellow', 0xffee88],
  ['white',       0xffffff],
  ['cool white',  0xddeeff],
  ['blue',        0x4477ff],
  ['cyan',        0x66ffff],
  ['ghost green', 0x88ff99],
  ['magic purple', 0xaa66ff],
  ['hot pink',    0xff44cc],
];

// Build color-swatch buttons once.
for (const [name, hex] of COLOR_PRESETS) {
  const sw = document.createElement('div');
  sw.className = 'swatch';
  sw.title = name;
  sw.style.background = '#' + hex.toString(16).padStart(6, '0');
  sw.dataset.color = String(hex);
  sw.addEventListener('click', () => {
    if (!selectedLight) return;
    selectedLight.color = hex;
    applyLightProps(selectedLight);
    refreshLightingPanel();
    scheduleAutosave?.();
  });
  lpColorsEl.appendChild(sw);
}

function _bindSlider(el, valEl, prop, fmt) {
  el.addEventListener('input', () => {
    if (!selectedLight) return;
    selectedLight[prop] = parseFloat(el.value);
    applyLightProps(selectedLight);
    if (valEl) valEl.textContent = fmt(selectedLight[prop]);
    scheduleAutosave?.();
  });
}
_bindSlider(lpIntensityEl,  lpIntensityValEl,  'intensity',  v => v.toFixed(2));
_bindSlider(lpDistanceEl,   lpDistanceValEl,   'distance',   v => v.toFixed(1));
_bindSlider(lpFlickerEl,    lpFlickerValEl,    'flicker',    v => v.toFixed(2));
_bindSlider(lpPulseHzEl,    lpPulseHzValEl,    'pulseHz',    v => v.toFixed(2));
_bindSlider(lpPulseDepthEl, lpPulseDepthValEl, 'pulseDepth', v => v.toFixed(2));
_bindSlider(lpSpreadEl,     lpSpreadValEl,     'spreadDeg',  v => v.toFixed(0) + '°');

lpTypeEl.addEventListener('change', () => {
  if (!selectedLight) return;
  selectedLight.type = lpTypeEl.value;
  // Candle preset = nudge flicker up if user hasn't set one.
  if (selectedLight.type === 'candle' && selectedLight.flicker === 0) {
    selectedLight.flicker = 0.45;
  }
  applyLightProps(selectedLight);
  refreshLightingPanel();
  scheduleAutosave?.();
});

function refreshLightingPanel() {
  const show = editState.active && editState.lightMode;
  lightingPanelEl.classList.toggle('hidden', !show);
  if (!show || !selectedLight) {
    // Disable controls when nothing selected (still visible so user knows where it is).
    [lpTypeEl, lpIntensityEl, lpDistanceEl, lpFlickerEl, lpPulseHzEl, lpPulseDepthEl]
      .forEach(el => { if (el) el.disabled = !show ? false : true; });
    return;
  }
  [lpTypeEl, lpIntensityEl, lpDistanceEl, lpFlickerEl, lpPulseHzEl, lpPulseDepthEl]
    .forEach(el => { el.disabled = false; });
  lpTypeEl.value         = selectedLight.type;
  lpIntensityEl.value    = selectedLight.intensity;
  lpDistanceEl.value     = selectedLight.distance;
  lpFlickerEl.value      = selectedLight.flicker;
  lpPulseHzEl.value      = selectedLight.pulseHz;
  lpPulseDepthEl.value   = selectedLight.pulseDepth;
  lpSpreadEl.value       = selectedLight.spreadDeg;
  lpIntensityValEl.textContent  = selectedLight.intensity.toFixed(2);
  lpDistanceValEl.textContent   = selectedLight.distance.toFixed(1);
  lpFlickerValEl.textContent    = selectedLight.flicker.toFixed(2);
  lpPulseHzValEl.textContent    = selectedLight.pulseHz.toFixed(2);
  lpPulseDepthValEl.textContent = selectedLight.pulseDepth.toFixed(2);
  lpSpreadValEl.textContent     = selectedLight.spreadDeg.toFixed(0) + '°';
  // Spread row only matters for spot lights.
  lpSpreadRowEl.style.display = selectedLight.type === 'spot' ? '' : 'none';
  // Highlight the active color swatch.
  for (const sw of lpColorsEl.children) {
    sw.classList.toggle('active', Number(sw.dataset.color) === selectedLight.color);
  }
}

// Off-screen renderer for menu thumbnails. Separate WebGL context so it
// doesn't interfere with the main canvas. Each piece gets rendered once
// against a neutral background, captured as a data URL, cached on the menu.
const thumbRenderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
thumbRenderer.setSize(128, 128);
thumbRenderer.setClearColor(0x1a0d2a, 1);

function makeThumbnail(name) {
  const original = dungeonLib.children[name];
  if (!original) return null;
  const clone = original.clone(true);
  // Convert PBR/Phong materials to Lambert (preserve maps) so dim ambient
  // doesn't render the thumbnail black.
  clone.traverse(obj => {
    if (!obj.isMesh) return;
    const oldMats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const replaced = oldMats.map(old => {
      const tex = old?.map || null;
      const mo = { color: 0xffffff };
      if (tex) mo.map = tex;
      return new THREE.MeshLambertMaterial(mo);
    });
    obj.material = Array.isArray(obj.material) ? replaced : replaced[0];
  });
  const tScene = new THREE.Scene();
  tScene.add(clone);
  tScene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 1.2));
  const tSun = new THREE.DirectionalLight(0xffffff, 1.0);
  tSun.position.set(2, 4, 3);
  tScene.add(tSun);
  const bbox = new THREE.Box3().setFromObject(clone);
  const size = bbox.getSize(new THREE.Vector3());
  const center = bbox.getCenter(new THREE.Vector3());
  const radius = Math.max(size.length() * 0.6, 0.5);
  const tCam = new THREE.PerspectiveCamera(40, 1, 0.01, radius * 20);
  tCam.position.set(center.x + radius * 1.2, center.y + radius * 0.9, center.z + radius * 1.2);
  tCam.lookAt(center);
  thumbRenderer.render(tScene, tCam);
  return thumbRenderer.domElement.toDataURL();
}

// Build piece-menu list once with thumbnails.
const _menuItems = [];
const _thumbT0 = performance.now();
PIECE_PALETTE.forEach((name, i) => {
  const el = document.createElement('div');
  el.className = 'item';
  let dataUrl = null;
  try { dataUrl = makeThumbnail(name); } catch (err) { console.warn('[thumb]', name, err); }
  if (dataUrl) {
    const img = document.createElement('img');
    img.src = dataUrl;
    el.appendChild(img);
  }
  const span = document.createElement('span');
  span.textContent = name;
  el.appendChild(span);
  el.addEventListener('click', () => {
    editState.pieceIdx = i;
    refreshEditorHud();
  });
  pieceMenuEl.appendChild(el);
  _menuItems.push(el);
});
console.log(`[editor] generated ${_menuItems.length} menu thumbnails in ${(performance.now() - _thumbT0).toFixed(0)}ms`);
// Free the offscreen renderer's GPU resources — we don't need it after this.
thumbRenderer.dispose();

function refreshEditorHud() {
  edPieceEl.textContent = editState.lightMode
    ? `*** LIGHT MODE *** click=place light, right-click=delete (${placedLights.length} placed)`
    : `${PIECE_PALETTE[editState.pieceIdx]} (${editState.pieceIdx + 1}/${PIECE_PALETTE.length})`;
  edTexEl.textContent = `${TEX_NAMES[editState.texIdx]} (${editState.texIdx + 1}/${TEX_NAMES.length})`;
  edRotEl.textContent = `Y${editState.rotation} X${editState.rotationX} Z${editState.rotationZ}`;
  edScaleEl.textContent = editState.scaleMod.toFixed(2);
  edSnapEl.textContent = editState.gridSnap ? 'on (0.5m)' : 'off';
  // Sync menu highlight + scroll active into view if menu is visible.
  _menuItems.forEach((el, i) => el.classList.toggle('active', i === editState.pieceIdx));
  if (editState.menuOpen) _menuItems[editState.pieceIdx]?.scrollIntoView({ block: 'nearest' });
}

function toggleEditMode() {
  editState.active = !editState.active;
  lightMarkersGroup.visible = editState.active;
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
    editState.lightMode = false;
    setSelectedLight(null);
    refreshLightingPanel();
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
  let placePoint;
  if (editState.freePlace) {
    // Fixed distance in front of the camera — lets you place mid-air.
    placePoint = ray.ray.origin.clone().addScaledVector(ray.ray.direction, editState.freePlaceDist);
  } else {
    const hits = ray.intersectObjects(collidables, true);
    if (!hits.length) return;
    placePoint = hits[0].point;
  }
  let { x, y, z } = placePoint;
  if (editState.gridSnap) {
    x = Math.round(x * 2) / 2;
    z = Math.round(z * 2) / 2;
    y = Math.round(y * 2) / 2;
  }
  // Tiny y bias for surface placement only — avoids z-fighting with floors.
  if (!editState.freePlace) y += 0.01;
  const name = PIECE_PALETTE[editState.pieceIdx];
  const texName = TEX_NAMES[editState.texIdx];
  lastPlacedEntry = placePiece(
    name, [x, y, z],
    editState.rotation * Math.PI / 180,
    texName, editState.scaleMod,
    editState.rotationX * Math.PI / 180,
    editState.rotationZ * Math.PI / 180,
  );
}

function tryPlaceOrSelectLight() {
  const ray = new THREE.Raycaster();
  ray.setFromCamera({ x: 0, y: 0 }, camera);
  const markerHits = ray.intersectObjects(lightMarkersGroup.children, false);
  if (markerHits.length) {
    const entry = markerHits[0].object.userData.lightEntry;
    if (entry) { setSelectedLight(entry); return; }
  }
  let pos, normal;
  if (editState.freePlace) {
    pos = ray.ray.origin.clone().addScaledVector(ray.ray.direction, editState.freePlaceDist);
    normal = ray.ray.direction.clone().negate();
  } else {
    const hits = ray.intersectObjects(collidables, true);
    if (!hits.length) return;
    const n = hits[0].face?.normal?.clone() || new THREE.Vector3(0, 1, 0);
    n.transformDirection(hits[0].object.matrixWorld).normalize();
    pos = hits[0].point.clone().addScaledVector(n, 0.15);
    normal = n;
  }
  const seed = selectedLight || { type: 'point', color: 0xffd6a0, intensity: 1.0, distance: 10, flicker: 0, pulseHz: 0, pulseDepth: 0, spreadDeg: 30 };
  const entry = placeLight([pos.x, pos.y, pos.z], {
    type: seed.type, color: seed.color, intensity: seed.intensity,
    distance: seed.distance, flicker: seed.flicker, pulseHz: seed.pulseHz, pulseDepth: seed.pulseDepth,
    spreadDeg: seed.spreadDeg, normal: [normal.x, normal.y, normal.z],
  });
  setSelectedLight(entry);
}

function tryDeleteLightAt() {
  const ray = new THREE.Raycaster();
  ray.setFromCamera({ x: 0, y: 0 }, camera);
  const hits = ray.intersectObjects(lightMarkersGroup.children, false);
  if (!hits.length) return;
  const entry = hits[0].object.userData.lightEntry;
  if (entry) deleteLight(entry);
}

// Build (or rebuild) physics bodies for a placed entry.
// Fixed: per-submesh trimesh in WORLD coords, body at origin. Faithful collision.
// Kinematic: a single CUBOID collider sized to the mesh's bounding box, sized
// to the bbox center. Trimesh on kinematic bodies causes the character
// controller to hitch as edges slide under the capsule — cuboid is smooth.
// Trade-off: collider is approximate for non-cuboid shapes (fine for moving
// platforms; the visual mesh stays accurate either way).
function _buildBodies(entry, kinematic) {
  const oldBodies = entry.mesh.userData.bodies || [];
  for (const b of oldBodies) world.removeRigidBody(b);
  entry.mesh.userData.bodies = [];

  if (kinematic) {
    entry.mesh.updateMatrixWorld(true);
    const bbox = new THREE.Box3().setFromObject(entry.mesh);
    const size = bbox.getSize(new THREE.Vector3());
    const center = bbox.getCenter(new THREE.Vector3());
    entry._bboxCenterOffset = {
      x: center.x - entry.pos[0],
      y: center.y - entry.pos[1],
      z: center.z - entry.pos[2],
    };
    const hx = Math.max(0.01, size.x / 2);
    const hy = Math.max(0.01, size.y / 2);
    const hz = Math.max(0.01, size.z / 2);
    entry._bboxHalfExtents = { x: hx, y: hy, z: hz };
    // Collect all submesh vertices in body-local space (relative to bbox center).
    // Convex hull gives a much tighter fit than the bbox cuboid — no invisible
    // edges hanging off the actual visual shape (a cylinder won't have square
    // corners, a chair won't have a coffin-shaped collision box, etc).
    const verts = [];
    entry.mesh.traverse(obj => {
      if (!obj.isMesh) return;
      const posAttr = obj.geometry.attributes.position;
      if (!posAttr) return;
      obj.updateMatrixWorld(true);
      for (let i = 0; i < posAttr.count; i++) {
        _vTmp.fromBufferAttribute(posAttr, i);
        _vTmp.applyMatrix4(obj.matrixWorld);
        verts.push(_vTmp.x - center.x, _vTmp.y - center.y, _vTmp.z - center.z);
      }
    });
    const desc = RAPIER.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(center.x, center.y, center.z);
    const body = world.createRigidBody(desc);
    let collider = null;
    if (verts.length >= 12) {
      // ColliderDesc.convexHull returns null if the hull can't be computed
      // (e.g. all verts collinear). Fall back to cuboid in that case.
      collider = RAPIER.ColliderDesc.convexHull(new Float32Array(verts));
    }
    if (collider) {
      world.createCollider(collider, body);
    } else {
      // Fallback when the convex hull can't be computed (collinear verts, etc).
      world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz), body);
    }
    entry.mesh.userData.bodies.push(body);
    return;
  }

  // Fixed: trimesh per submesh as before.
  entry.mesh.traverse(obj => {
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
    if (geo.index) indices = new Uint32Array(geo.index.array);
    else {
      indices = new Uint32Array(posAttr.count);
      for (let i = 0; i < posAttr.count; i++) indices[i] = i;
    }
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    world.createCollider(RAPIER.ColliderDesc.trimesh(verts, indices), body);
    entry.mesh.userData.bodies.push(body);
  });
}

function nudgeLastPlaced(dx, dy, dz) {
  if (!lastPlacedEntry) return;
  const e = lastPlacedEntry;
  e.pos[0] += dx; e.pos[1] += dy; e.pos[2] += dz;
  e.mesh.position.x += dx;
  e.mesh.position.y += dy;
  e.mesh.position.z += dz;
  e.mesh.updateMatrixWorld(true);
  _buildBodies(e, !!e.animate);
  scheduleAutosave?.();
}

// Animation presets: each is a recipe the per-frame loop dispatches on.
// `osc` = sin-based, returns to start. `loop` = linear, continuous.
const ANIM_PRESETS = {
  lift:    { kind: 'translate', axis: 'y', amp: 2,            period: 3 }, // up/down
  slide:   { kind: 'translate', axis: 'x', amp: 2,            period: 3 }, // side to side
  orbit:   { kind: 'orbit',                radius: 2,         period: 4 }, // X-Z circle
  flip:    { kind: 'rotate',    axis: 'x', mode: 'loop',      period: 3 }, // end over end
  spin:    { kind: 'rotate',    axis: 'y', mode: 'loop',      period: 4 }, // turntable
  swing:   { kind: 'rotate',    axis: 'z', mode: 'osc', amp: Math.PI / 3, period: 2 }, // pendulum
  pulse:   { kind: 'translate', axis: 'y', amp: 0.5,          period: 1 }, // fast bob
  // Tall one-way lift: piece sits at base, rises to base+amp, lowers back.
  // Smooth ease (1-cos)/2 so the lift starts/stops gently. 25m / 15s period.
  talllift: { kind: 'lift_tall', amp: 25, period: 15 },
};

function toggleElevator(entry, presetKey = 'lift') {
  // Re-pressing the same preset on an animated piece turns it OFF.
  if (entry.animate && entry.animate.preset === presetKey) {
    entry.animate = null;
    entry.mesh.position.set(entry.pos[0], entry.pos[1], entry.pos[2]);
    if (entry.baseQuat) entry.mesh.quaternion.copy(entry.baseQuat);
    entry.mesh.updateMatrixWorld(true);
    _buildBodies(entry, false);
    console.log(`[anim] disabled on ${entry.name}`);
    scheduleAutosave?.();
    return;
  }
  // First time turning on (no current animation): snapshot rest rotation,
  // rebuild bodies as kinematic so we can move/rotate them.
  if (!entry.animate) {
    entry.baseQuat = entry.mesh.quaternion.clone();
    _buildBodies(entry, true);
  }
  entry.animate = { preset: presetKey, ...ANIM_PRESETS[presetKey], startT: performance.now() / 1000 };
  console.log(`[anim] ${presetKey} on ${entry.name}`);
  scheduleAutosave?.();
}

// Per-frame: drive position + rotation of each animated piece + its body.
const _animQuat = new THREE.Quaternion();
const _animAxis = new THREE.Vector3();
function updateAnimatedPieces(now) {
  // Snapshot which animated entry the player is on BEFORE we move meshes.
  // After this point meshes are at new positions; raycast would miss.
  snapshotCarryEntry();
  for (const e of placedPieces) {
    if (!e.animate) continue;
    const a = e.animate;
    const t = now - a.startT;
    let dx = 0, dy = 0, dz = 0;
    let rotApplied = false;
    _animQuat.identity();

    if (a.kind === 'translate') {
      const v = Math.sin(t / a.period * Math.PI * 2) * a.amp;
      if (a.axis === 'x') dx = v;
      else if (a.axis === 'z') dz = v;
      else dy = v;
    } else if (a.kind === 'lift_tall') {
      // (1 - cos)/2 — eases up from 0 → amp → 0 (positive-only motion).
      dy = (1 - Math.cos(t / a.period * Math.PI * 2)) / 2 * a.amp;
    } else if (a.kind === 'orbit') {
      const phase = t / a.period * Math.PI * 2;
      dx = Math.sin(phase) * a.radius;
      dz = Math.cos(phase) * a.radius - a.radius; // start from rest pos, orbit around it
    } else if (a.kind === 'rotate') {
      const angle = a.mode === 'loop'
        ? (t / a.period) * Math.PI * 2
        : Math.sin(t / a.period * Math.PI * 2) * a.amp;
      _animAxis.set(a.axis === 'x' ? 1 : 0, a.axis === 'y' ? 1 : 0, a.axis === 'z' ? 1 : 0);
      _animQuat.setFromAxisAngle(_animAxis, angle);
      rotApplied = true;
      // Track per-frame angle delta so step() can carry the player rotationally.
      if (e._lastAngle === undefined) e._lastAngle = 0;
      e._frameAngleDelta = angle - e._lastAngle;
      e._lastAngle = angle;
      e._rotationAxis = a.axis;
    } else {
      e._frameAngleDelta = 0;
    }

    // Track this-frame translation delta so the player can be carried.
    if (!e._lastOffset) e._lastOffset = { x: 0, y: 0, z: 0 };
    e._frameDelta = {
      x: dx - e._lastOffset.x,
      y: dy - e._lastOffset.y,
      z: dz - e._lastOffset.z,
    };
    e._lastOffset.x = dx; e._lastOffset.y = dy; e._lastOffset.z = dz;

    e.mesh.position.set(e.pos[0] + dx, e.pos[1] + dy, e.pos[2] + dz);
    if (rotApplied && e.baseQuat) {
      e.mesh.quaternion.copy(_animQuat).multiply(e.baseQuat);
    }
    // Body position = bbox center (captured at build time) + animation offset.
    const off = e._bboxCenterOffset || { x: 0, y: 0, z: 0 };
    for (const b of (e.mesh.userData.bodies || [])) {
      b.setNextKinematicTranslation({
        x: e.pos[0] + off.x + dx,
        y: e.pos[1] + off.y + dy,
        z: e.pos[2] + off.z + dz,
      });
      if (rotApplied) b.setNextKinematicRotation({ x: _animQuat.x, y: _animQuat.y, z: _animQuat.z, w: _animQuat.w });
    }
  }
}

// Crosshair raycast → find a placed piece, walk up to its registered entry.
function pickPieceAtCrosshair() {
  const ray = new THREE.Raycaster();
  ray.setFromCamera({ x: 0, y: 0 }, camera);
  const hits = ray.intersectObjects(collidables, true);
  if (!hits.length) return null;
  let target = hits[0].object;
  while (target) {
    const found = placedPieces.find(p => p.mesh === target);
    if (found) return found;
    target = target.parent;
  }
  return null;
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
  scheduleAutosave?.();
}

function serializeLayout() {
  return {
    pieces: placedPieces.map(p => ({
      name: p.name,
      pos: p.pos,
      rot: p.rot,
      rotX: p.rotX,
      rotZ: p.rotZ,
      texName: p.texName,
      scaleMod: p.scaleMod,
      animate: p.animate ? { preset: p.animate.preset } : null,
    })),
    lights: placedLights.map(l => ({
      type: l.type,
      pos: l.pos,
      normal: l.normal,
      color: l.color,
      intensity: l.intensity,
      distance: l.distance,
      spreadDeg: l.spreadDeg,
      flicker: l.flicker,
      pulseHz: l.pulseHz,
      pulseDepth: l.pulseDepth,
    })),
  };
}

function saveLayout({ download = true } = {}) {
  const data = serializeLayout();
  localStorage.setItem(SAVED_LAYOUT_KEY, JSON.stringify(data));
  if (download) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `level-${ts}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    console.log(`[editor] saved ${data.pieces.length} pieces, ${data.lights.length} lights (localStorage + ${a.download})`);
  } else {
    console.log(`[autosave] ${data.pieces.length} pieces, ${data.lights.length} lights → localStorage`);
  }
}

// Debounced autosave so reloads can never lose work. Called after every
// mutation (place/delete/nudge/light-edit). Writes localStorage only — no
// download — so it's silent and cheap.
let _autosaveTimer = null;
function scheduleAutosave() {
  if (!isAdmin) return;
  if (_autosaveTimer) clearTimeout(_autosaveTimer);
  _autosaveTimer = setTimeout(() => {
    _autosaveTimer = null;
    saveLayout({ download: false });
  }, 800);
}

function clearPlaced() {
  for (const p of placedPieces) {
    if (!p.mesh) continue;
    scene.remove(p.mesh);
    const cidx = collidables.indexOf(p.mesh);
    if (cidx >= 0) collidables.splice(cidx, 1);
    const bodies = p.mesh.userData.bodies || (p.mesh.userData.body ? [p.mesh.userData.body] : []);
    for (const b of bodies) world.removeRigidBody(b);
  }
  placedPieces.length = 0;
  clearLights();
}

function loadLayout(data) {
  clearPlaced();
  // Old format: bare array of pieces. New: { pieces, lights }.
  const pieces = Array.isArray(data) ? data : (data.pieces || []);
  const lights = Array.isArray(data) ? [] : (data.lights || []);
  for (const p of pieces) {
    const placed = placePiece(p.name, p.pos, p.rot, p.texName, p.scaleMod, p.rotX, p.rotZ);
    if (p.animate && placed) {
      // Resolve preset name. Newer saves store {preset}; older saves stored
      // raw {axis, amp, period} from Phase 1 — infer the preset for those.
      let presetKey = p.animate.preset;
      if (!presetKey) {
        const a = p.animate.axis, m = p.animate.amp, pd = p.animate.period;
        if (a === 'y' && m === 2   && pd === 3) presetKey = 'lift';
        else if (a === 'x' && m === 2   && pd === 3) presetKey = 'slide';
        else if (a === 'y' && m === 0.5 && pd === 1) presetKey = 'pulse';
        else presetKey = 'lift'; // safe default
      }
      if (ANIM_PRESETS[presetKey]) toggleElevator(placed, presetKey);
    }
  }
  for (const l of lights) {
    placeLight(l.pos, {
      type: l.type, normal: l.normal, color: l.color, intensity: l.intensity,
      distance: l.distance, spreadDeg: l.spreadDeg,
      flicker: l.flicker, pulseHz: l.pulseHz, pulseDepth: l.pulseDepth,
    });
  }
  console.log(`[layout] loaded ${pieces.length} pieces, ${lights.length} lights`);
}

// Auto-load on boot. Personal localStorage save takes priority (so the
// editor doesn't overwrite in-progress work). If localStorage is empty —
// e.g. a visitor arriving via portal — fall back to the shipped level file.
const _bootSaved = localStorage.getItem(SAVED_LAYOUT_KEY);
if (_bootSaved) {
  try { loadLayout(JSON.parse(_bootSaved)); }
  catch (err) { console.warn('[layout] failed to auto-load saved layout:', err); }
} else {
  try {
    const res = await fetch('assets/layouts/level.json', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      loadLayout(data);
      console.log('[layout] loaded shipped level (no personal save found)');
    }
  } catch (err) { console.warn('[layout] shipped level fetch failed:', err); }
}

// Drag-and-drop a level JSON onto the page to load it (admin-only; replaces current).
addEventListener('dragover', e => { e.preventDefault(); });
addEventListener('drop', async e => {
  e.preventDefault();
  if (!isAdmin) return;
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    loadLayout(data);
    localStorage.setItem(SAVED_LAYOUT_KEY, JSON.stringify(data));
    console.log(`[layout] loaded from ${file.name}`);
  } catch (err) { console.warn('[layout] drop load failed:', err); }
});

addEventListener('keydown', e => {
  // Keys that should auto-repeat when held (nudge + scale +/-).
  const REPEAT_KEYS = ['KeyI', 'KeyJ', 'KeyK', 'KeyL', 'KeyU', 'KeyO',
                       'Equal', 'NumpadAdd', 'Minus', 'NumpadSubtract',
                       'KeyR', 'KeyF', 'KeyV'];
  if (e.repeat && !REPEAT_KEYS.includes(e.code)) return;
  // Skip game keys while typing into a focused input (e.g. admin prompt).
  if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
  // Escape toggles the pause/settings menu (browser-released pointer-lock
  // also fires this key — same handler covers both). Skip if admin prompt
  // is showing (its own handler will close it).
  if (e.code === 'Escape' && adminPromptEl.classList.contains('hidden')) {
    if (_pauseMenuOpen) closePauseMenu();
    else openPauseMenu();
    e.preventDefault();
    return;
  }
  // No game inputs while pause menu is open.
  if (_pauseMenuOpen) return;
  // Enter opens the admin-unlock prompt (only if not already admin).
  if (e.code === 'Enter' && !isAdmin) {
    openAdminPrompt();
    e.preventDefault();
    return;
  }
  // Ctrl/Cmd+S = save layout (admin-only; swallow browser save dialog).
  if (e.code === 'KeyS' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    if (isAdmin) {
      saveLayout();
    } else {
      console.warn('[admin] save blocked — type "adminmode" via Enter to unlock');
      openAdminPrompt();
    }
    return;
  }
  if (e.code === 'KeyE') {
    if (!isAdmin) return;
    toggleEditMode();
  }
  if (!editState.active) return;
  if (e.code === 'KeyT' || e.code === 'ArrowUp') { editState.texIdx = (editState.texIdx + 1) % TEX_NAMES.length; refreshEditorHud(); }
  if (e.code === 'KeyY' || e.code === 'ArrowDown') { editState.texIdx = (editState.texIdx - 1 + TEX_NAMES.length) % TEX_NAMES.length; refreshEditorHud(); }
  if (e.code === 'BracketRight' || e.code === 'ArrowRight') { editState.pieceIdx = (editState.pieceIdx + 1) % PIECE_PALETTE.length; refreshEditorHud(); }
  if (e.code === 'BracketLeft' || e.code === 'ArrowLeft') { editState.pieceIdx = (editState.pieceIdx - 1 + PIECE_PALETTE.length) % PIECE_PALETTE.length; refreshEditorHud(); }
  // Rotation: default 90° step, Shift = 15° fine, Alt = 5° finer. Hold to repeat.
  const rotStep = e.altKey ? 5 : (e.shiftKey ? 15 : 90);
  if (e.code === 'KeyR') { editState.rotation  = ((editState.rotation  + rotStep) % 360 + 360) % 360; refreshEditorHud(); }
  if (e.code === 'KeyF') { editState.rotationX = ((editState.rotationX + rotStep) % 360 + 360) % 360; refreshEditorHud(); }
  if (e.code === 'KeyV') { editState.rotationZ = ((editState.rotationZ + rotStep) % 360 + 360) % 360; refreshEditorHud(); }
  if (e.code === 'KeyN') { editState.freePlace = !editState.freePlace; refreshEditorHud(); }
  if (e.code === 'KeyZ') {
    const picked = pickPieceAtCrosshair();
    if (picked) toggleElevator(picked);
  }
  if (e.code === 'KeyB') {
    editState.lightMode = !editState.lightMode;
    if (!editState.lightMode) setSelectedLight(null);
    refreshLightingPanel();
    refreshEditorHud();
  }
  if (e.code === 'KeyP') {
    // Set spawn to current camera position + teleport player. Player respawns
    // here on R / fall-out-of-world too. Force a world.step so the teleport
    // takes effect even though the play loop is paused in edit mode.
    SPAWN.x = editCam.pos.x;
    SPAWN.y = editCam.pos.y;
    SPAWN.z = editCam.pos.z;
    playerBody.setNextKinematicTranslation(SPAWN);
    world.step();
    vy = 0;
    velX = 0;
    velZ = 0;
    console.log(`[editor] spawn set to (${SPAWN.x.toFixed(1)}, ${SPAWN.y.toFixed(1)}, ${SPAWN.z.toFixed(1)})`);
  }
  // Nudge the last-placed piece by 0.1m on world axes.
  // Shift = fine nudge (0.01m), Alt = ultra-fine (0.001m), default 0.1m.
  const NUDGE = e.altKey ? 0.001 : (e.shiftKey ? 0.01 : 0.1);
  if (e.code === 'KeyI') nudgeLastPlaced(0, 0, NUDGE);
  if (e.code === 'KeyK') nudgeLastPlaced(0, 0, -NUDGE);
  if (e.code === 'KeyJ') nudgeLastPlaced(-NUDGE, 0, 0);
  if (e.code === 'KeyL') nudgeLastPlaced(NUDGE, 0, 0);
  if (e.code === 'KeyU') nudgeLastPlaced(0, NUDGE, 0);
  if (e.code === 'KeyO') nudgeLastPlaced(0, -NUDGE, 0);
  if (e.code === 'KeyG') { editState.gridSnap = !editState.gridSnap; refreshEditorHud(); }
  if (e.code === 'KeyM') {
    editState.menuOpen = !editState.menuOpen;
    pieceMenuEl.classList.toggle('hidden', !editState.menuOpen);
    refreshEditorHud();
  }
  if (e.code === 'Equal' || e.code === 'NumpadAdd') {
    editState.scaleMod *= 1.1;
    refreshEditorHud();
  }
  if (e.code === 'Minus' || e.code === 'NumpadSubtract') {
    editState.scaleMod /= 1.1;
    refreshEditorHud();
  }
  // Digit keys 1-7 toggle animation presets on the piece under the crosshair.
  // Re-pressing the same number on the same piece turns it off; pressing a
  // different number swaps the preset.
  if (e.code.startsWith('Digit')) {
    const n = parseInt(e.code.slice(5), 10);
    const ANIM_KEYS = ['lift', 'slide', 'orbit', 'flip', 'spin', 'swing', 'pulse', 'talllift'];
    if (n >= 1 && n <= ANIM_KEYS.length) {
      const picked = pickPieceAtCrosshair();
      if (picked) toggleElevator(picked, ANIM_KEYS[n - 1]);
    }
  }
});

// Suppress browser context menu so right-click can be used for delete.
canvas.addEventListener('contextmenu', e => e.preventDefault());

// ---------- Jam exit portals ----------
// Two portals: a blue one to the jam lobby, and a rainbow swirl one to a
// random other jam game from the registry. Each is a torus ring with a
// translucent shader-driven inner disc. Walking through the disc triggers
// `Portal.sendPlayerThroughPortal` which redirects via URL params.
function createPortal({ position, kind, color }) {
  const group = new THREE.Group();
  group.position.set(position[0], position[1], position[2]);

  const RING_RADIUS = 1.20;
  const RING_THICK = 0.12;
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(RING_RADIUS, RING_THICK, 14, 40),
    new THREE.MeshBasicMaterial({
      color: color || 0xffffff,
      transparent: true,
      opacity: 0.85,
    }),
  );
  group.add(ring);

  const baseShader = {
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: { time: { value: 0 } },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
  };

  let discMat;
  if (kind === 'rainbow') {
    discMat = new THREE.ShaderMaterial({
      ...baseShader,
      fragmentShader: `
        uniform float time;
        varying vec2 vUv;
        void main() {
          vec2 c = vUv - 0.5;
          float r = length(c) * 2.0;
          if (r > 1.0) discard;
          float a = atan(c.y, c.x);
          float swirl = a / 6.28318 + time * 0.15 - r * 0.7;
          vec3 col = 0.55 + 0.45 * cos(6.28318 * (swirl + vec3(0.0, 0.33, 0.67)));
          float bright = 0.6 + 0.4 * sin(time * 1.7 + r * 12.0 + a * 4.0);
          float alpha = (1.0 - smoothstep(0.85, 1.0, r)) * 0.55;
          gl_FragColor = vec4(col * bright, alpha);
        }
      `,
    });
  } else {
    discMat = new THREE.ShaderMaterial({
      ...baseShader,
      uniforms: {
        ...baseShader.uniforms,
        baseColor: { value: new THREE.Color(color) },
      },
      fragmentShader: `
        uniform float time;
        uniform vec3 baseColor;
        varying vec2 vUv;
        void main() {
          vec2 c = vUv - 0.5;
          float r = length(c) * 2.0;
          if (r > 1.0) discard;
          float a = atan(c.y, c.x);
          // Concentric ripples + slow swirl for a watery portal look.
          float swirl = 0.5 + 0.5 * sin(r * 14.0 - time * 1.6 + a * 2.0);
          float alpha = (1.0 - smoothstep(0.85, 1.0, r)) * 0.55;
          vec3 col = baseColor * (0.65 + 0.45 * swirl);
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });
  }
  const disc = new THREE.Mesh(new THREE.CircleGeometry(RING_RADIUS, 40), discMat);
  group.add(disc);

  // Optional point light tinted to the portal so it casts colored light around.
  const tintLight = new THREE.PointLight(color || 0xffffff, 1.2, 6);
  tintLight.position.set(0, 0, 0);
  group.add(tintLight);

  scene.add(group);
  return { group, position: group.position, discMat, ring };
}

// Y = 1.30 so the full ring sits above the floor (bottom at ~0.10).
const lobbyPortal  = createPortal({ position: [-1.62, 1.30, -12.08], kind: 'solid',   color: 0x4488ff });
const randomPortal = createPortal({ position: [-2.30, 1.30,  12.84], kind: 'rainbow', color: 0xffffff });

let _portalRedirecting = false;
const PORTAL_TRIGGER_RADIUS = 1.10;
const PORTAL_LABEL_RADIUS = 4.0; // show label within this distance
const portalLabelEl = document.getElementById('portal-label');
function checkPortalTriggers() {
  if (_portalRedirecting) return;
  const p = playerBody.translation();

  const lp = lobbyPortal.position;
  const ldx = p.x - lp.x, ldy = p.y - lp.y, ldz = p.z - lp.z;
  const lDistSq = ldx*ldx + ldz*ldz;

  const rp = randomPortal.position;
  const rdx = p.x - rp.x, rdy = p.y - rp.y, rdz = p.z - rp.z;
  const rDistSq = rdx*rdx + rdz*rdz;

  // Trigger redirect if walked through.
  if (lDistSq < PORTAL_TRIGGER_RADIUS * PORTAL_TRIGGER_RADIUS && Math.abs(ldy) < 1.4) {
    _portalRedirecting = true;
    Portal.sendPlayerThroughPortal(LOBBY_URL, {
      username: incoming.username, color: incoming.color, speed: 8.5,
    });
    return;
  }
  if (randomPortalTarget && rDistSq < PORTAL_TRIGGER_RADIUS * PORTAL_TRIGGER_RADIUS && Math.abs(rdy) < 1.4) {
    _portalRedirecting = true;
    Portal.sendPlayerThroughPortal(randomPortalTarget.url, {
      username: incoming.username, color: incoming.color, speed: 8.5,
    });
    return;
  }

  // Proximity label — show whichever portal is closer if within range.
  const labelMaxSq = PORTAL_LABEL_RADIUS * PORTAL_LABEL_RADIUS;
  let label = null;
  if (lDistSq < labelMaxSq && lDistSq <= rDistSq) {
    label = '→ Jam Lobby';
  } else if (rDistSq < labelMaxSq) {
    label = '→ Random Jam Game';
  }
  if (label) {
    portalLabelEl.textContent = label;
    portalLabelEl.classList.remove('hidden');
  } else {
    portalLabelEl.classList.add('hidden');
  }
}

function updatePortalShaders(now) {
  lobbyPortal.discMat.uniforms.time.value = now;
  randomPortal.discMat.uniforms.time.value = now;
}

// ---------- Main loop ----------
const debugEl = document.getElementById('debug');
let frames = 0, fpsAcc = 0, fps = 0;
let lastT = performance.now();

function loop(now) {
  const dt = Math.min(0.05, (now - lastT) / 1000);
  lastT = now;

  if (editState.active) {
    updateEditorCamera(dt);
    // In edit mode platforms still move (visual + collider).
    updateAnimatedPieces(now / 1000);
  } else {
    if (!paused) {
      // Platforms move FIRST so this-frame's delta is available for carrying.
      updateAnimatedPieces(now / 1000);
      step(dt);
      expireIdioms();
      checkArchTriggers();
      checkPortalTriggers();
      updateFootsteps(dt);
    }
    updateIdiomOrbits(now);
    updateCamera();
  }
  updateFireflies(now);
  updatePersonalFirefly(now);
  updateLightAnimation(now / 1000);
  updatePortalShaders(now / 1000);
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
