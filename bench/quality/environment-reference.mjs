// Staged beside examples/environment/fixture.js by compare-environment.ts.
import * as THREE from './vendor/three.module.js';
import { EYE_Z, FOV_Y, PROBES, RADIUS, environmentFixture } from './fixture.js';

const canvas = document.querySelector('canvas');
const params = new URLSearchParams(location.search);
const harness = { ready: false, error: null, frame: 0, stats: { revision: THREE.REVISION } };
globalThis.__zorza = harness;

function main() {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', preserveDrawingBuffer: true });
  renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.setClearColor(0, 1);
  const source = environmentFixture(params.get('source') === 'constant');
  const pixels = new Float32Array(source.width * source.height * 4);
  for (let src = 0, dst = 0; src < source.data.length; src += 3, dst += 4) {
    pixels[dst] = source.data[src]; pixels[dst + 1] = source.data[src + 1]; pixels[dst + 2] = source.data[src + 2]; pixels[dst + 3] = 1;
  }
  const texture = new THREE.DataTexture(pixels, source.width, source.height, THREE.RGBAFormat, THREE.FloatType);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.flipY = true;
  texture.wrapS = THREE.RepeatWrapping;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;

  const scene = new THREE.Scene();
  scene.environment = texture;
  scene.environmentRotation.y = Number(params.get('rotation') ?? 0);
  scene.environmentIntensity = Number(params.get('intensity') ?? 1);
  const sphere = new THREE.SphereGeometry(RADIUS, 64, 32);
  for (const probe of PROBES) {
    const material = new THREE.MeshStandardMaterial({
      color: new THREE.Color().setRGB(probe.base, probe.base, probe.base),
      metalness: probe.metallic, roughness: probe.roughness,
    });
    const mesh = new THREE.Mesh(sphere, material);
    mesh.position.x = probe.x;
    scene.add(mesh);
  }
  const camera = new THREE.PerspectiveCamera(THREE.MathUtils.radToDeg(FOV_Y), canvas.width / canvas.height, 0.1, 100);
  camera.position.z = EYE_Z;
  renderer.setAnimationLoop(() => {
    renderer.render(scene, camera);
    harness.ready = ++harness.frame >= 3;
  });
}

try { main(); }
catch (error) {
  harness.error = error instanceof Error ? error.message : String(error);
  console.error(error);
}
