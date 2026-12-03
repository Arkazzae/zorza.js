import { parseRgbe, type RgbeImage } from '../../src/asset/rgbe.ts';
import { SKY_SIZE, type HemisphereLight, type ImageBasedLight } from './lighting.ts';

export async function fetchBenchmarkSky(url: string): Promise<RgbeImage> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`benchmark sky: HTTP ${response.status} for ${url}`);
  return parseRgbe(new Uint8Array(await response.arrayBuffer()));
}

export function addThreeHemisphere(THREE: any, scene: any, spec: HemisphereLight): void {
  const light = new THREE.HemisphereLight(new THREE.Color().setRGB(...spec.sky), new THREE.Color().setRGB(...spec.ground), spec.intensity);
  light.position.set(...spec.direction);
  scene.add(light);
}

export async function addThreeSky(THREE: any, scene: any, spec: ImageBasedLight): Promise<void> {
  const image = await fetchBenchmarkSky(spec.url);
  const rgba = new Uint16Array(image.width * image.height * 4);
  const half = THREE.DataUtils.toHalfFloat;
  for (let i = 0, k = 0; i < image.data.length; i += 3, k += 4) {
    rgba[k] = half(image.data[i]); rgba[k + 1] = half(image.data[i + 1]); rgba[k + 2] = half(image.data[i + 2]); rgba[k + 3] = 0x3c00;
  }
  const texture = new THREE.DataTexture(rgba, image.width, image.height, THREE.RGBAFormat, THREE.HalfFloatType);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.flipY = true;
  texture.wrapS = THREE.RepeatWrapping;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;

  scene.environment = texture;
  scene.environmentRotation.y = spec.rotation;
  scene.environmentIntensity = spec.intensity;
}

export function addBabylonHemisphere(B: any, scene: any, spec: HemisphereLight): void {
  const light = new B.HemisphericLight('hemisphere', new B.Vector3(...spec.direction).normalize(), scene);
  light.diffuse = new B.Color3(...spec.sky);
  light.groundColor = new B.Color3(...spec.ground);
  light.specular = new B.Color3(0, 0, 0);
  // Babylon's direct hemisphere shader returns the mix without the Lambert 1/π factor.
  light.intensity = spec.intensity / Math.PI;
}

export async function addBabylonSky(B: any, scene: any, spec: ImageBasedLight): Promise<void> {
  const environment = await new Promise<any>((resolve, reject) => {
    const ready = (): void => queueMicrotask(() => resolve(texture));
    const failed = (message?: string, error?: unknown): void => reject(error ?? new Error(message ?? 'HDRCubeTexture failed'));
    const texture = new B.HDRCubeTexture(spec.url, scene, SKY_SIZE, false, false, false, true, ready, failed, true, true);
  });
  // The HDR converter already places +Z at u=0.75. In a right-handed scene the default cube
  // reflection path would mirror that axis again.
  environment.invertZ = true;
  environment.rotationY = -spec.rotation;
  scene.environmentTexture = environment;
  scene.environmentIntensity = spec.intensity;
}

export async function addPlayCanvasSky(pc: any, device: any, scene: any, spec: ImageBasedLight): Promise<void> {
  const { width, height, data } = await fetchBenchmarkSky(spec.url);
  const texels = new Uint16Array(width * height * 4);
  // PlayCanvas samples environment directions with a mirrored X axis and +Z at u=0.5.
  // Map those longitudes into the shared +X-at-u=0.5 convention before filtering.
  for (let y = 0, k = 0; y < height; y++) {
    for (let x = 0; x < width; x++, k += 4) {
      const i = (y * width + (x + width / 4) % width) * 3;
      texels[k] = pc.FloatPacking.float2Half(data[i]); texels[k + 1] = pc.FloatPacking.float2Half(data[i + 1]);
      texels[k + 2] = pc.FloatPacking.float2Half(data[i + 2]); texels[k + 3] = 0x3c00;
    }
  }
  const image = new pc.Texture(device, {
    width, height, format: pc.PIXELFORMAT_RGBA16F, levels: [texels], mipmaps: false,
    projection: pc.TEXTUREPROJECTION_EQUIRECT, addressU: pc.ADDRESS_REPEAT, addressV: pc.ADDRESS_CLAMP_TO_EDGE,
    minFilter: pc.FILTER_LINEAR, magFilter: pc.FILTER_LINEAR,
  });
  let cube;
  try {
    cube = pc.EnvLighting.generateLightingSource(image, { size: SKY_SIZE });
    // The timing scene keeps the same clear colour with IBL on.
    scene.sky.enabled = false;
    scene.envAtlas = pc.EnvLighting.generateAtlas(cube);
  } finally {
    cube?.destroy();
    image.destroy();
  }
  scene.skyboxRotation = new pc.Quat().setFromEulerAngles(0, 180 * spec.rotation / Math.PI, 0);
  scene.skyboxIntensity = spec.intensity;
}
