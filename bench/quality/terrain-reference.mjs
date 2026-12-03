// Staged beside the terrain fixture by compare-environment.ts.
import * as THREE from './vendor/three.module.js';
import {
  caseFrom, ENV_INTENSITY, EYE, fogDensity, FOG_COLOR, FOV, HEMISPHERE, NEAR, sampleLinear, TARGET,
  terrainEnvironment, terrainMaterials, TERRAIN_PROBES, TILE,
} from './terrain-fixture.js';

const canvas = document.querySelector('canvas');
const params = new URLSearchParams(location.search);
const harness = { ready: false, error: null, frame: 0, stats: { revision: THREE.REVISION, linear: null } };
globalThis.__zorza = harness;

function pixelTexture(pixels, colorSpace) {
  const texture = new THREE.DataTexture(pixels.data, pixels.width, pixels.height, THREE.RGBAFormat, THREE.UnsignedByteType);
  texture.colorSpace = colorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

function panorama({ data, width, height }) {
  const pixels = new Float32Array(width * height * 4);
  for (let src = 0, dst = 0; src < data.length; src += 3, dst += 4) {
    pixels[dst] = data[src]; pixels[dst + 1] = data[src + 1]; pixels[dst + 2] = data[src + 2]; pixels[dst + 3] = 1;
  }
  const texture = new THREE.DataTexture(pixels, width, height, THREE.RGBAFormat, THREE.FloatType);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.flipY = true;
  texture.wrapS = THREE.RepeatWrapping;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

async function main() {
  const stage = caseFrom(params);
  const [source, materials] = await Promise.all([terrainEnvironment(params), terrainMaterials(params.has('textures'), canvas.clientHeight)]);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', preserveDrawingBuffer: true });
  renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  renderer.setClearColor(0, 1);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.96;
  const scene = new THREE.Scene();
  scene.environment = panorama(source);
  scene.environmentIntensity = ENV_INTENSITY;
  if (stage !== 'hdr') scene.add(new THREE.HemisphereLight(HEMISPHERE.sky, HEMISPHERE.ground, HEMISPHERE.intensity));
  const density = fogDensity(stage);
  if (density > 0) scene.fog = new THREE.FogExp2(new THREE.Color().setRGB(...FOG_COLOR, THREE.SRGBColorSpace), density);

  const tile = new THREE.BufferGeometry();
  tile.setAttribute('position', new THREE.BufferAttribute(TILE.positions, 3));
  tile.setAttribute('normal', new THREE.BufferAttribute(TILE.normals, 3));
  tile.setAttribute('uv', new THREE.BufferAttribute(TILE.uvs, 2));
  tile.setIndex(new THREE.BufferAttribute(TILE.indices, 1));
  const painted = materials.map(mat => {
    const material = new THREE.MeshStandardMaterial({ map: pixelTexture(mat.albedo, THREE.SRGBColorSpace), roughness: 1, metalness: 0 });
    if (stage === 'normal') {
      material.normalMap = pixelTexture(mat.normal, THREE.NoColorSpace);
      // The Zorza/glTF image convention stores green towards decreasing v.
      material.normalScale.set(mat.normalScale, -mat.normalScale);
    } else if (stage !== 'hdr' && stage !== 'hemisphere') {
      material.bumpMap = pixelTexture(mat.height, THREE.NoColorSpace);
      material.bumpScale = mat.bumpScale;
    }
    return material;
  });
  for (const probe of TERRAIN_PROBES) {
    const mesh = new THREE.Mesh(tile, painted[probe.material]);
    mesh.position.set(probe.x, 0, probe.z);
    scene.add(mesh);
  }

  const { width, height } = canvas;
  const camera = new THREE.PerspectiveCamera(THREE.MathUtils.radToDeg(FOV), width / height, NEAR, 100);
  camera.position.set(...EYE);
  camera.lookAt(...TARGET);
  if (density === 0) {
    const target = new THREE.WebGLRenderTarget(width, height, { type: THREE.HalfFloatType, colorSpace: THREE.LinearSRGBColorSpace });
    const pixels = new Uint16Array(width * height * 4);
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
    harness.stats.linear = sampleLinear(pixels, width, height, width * 4, true);
    renderer.setRenderTarget(null);
    target.dispose();
  }
  renderer.setAnimationLoop(() => {
    renderer.render(scene, camera);
    harness.ready = ++harness.frame >= 3;
  });
}

void main().catch(error => {
  harness.error = error instanceof Error ? error.message : String(error);
  console.error(error);
});
