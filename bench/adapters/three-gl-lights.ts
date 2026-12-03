// The WebGL point-light uniform array cannot hold all 500 lights. Keep three's
// standard material and BRDF, with each fragment visiting its world-space XZ tile.
import type { LightData } from '../shared/types.ts';

const GRID = 16, TILE_SIZE = 8, TILES = GRID * GRID;
const tile = (value: number): number => Math.max(0, Math.min(GRID - 1, Math.floor(value / TILE_SIZE) + GRID / 2));

export function makeLightTiles(lights: readonly LightData[]) {
  // A row spans all tiles at one list index. Row zero stores each tile's count.
  const cells = new Uint16Array((lights.length + 1) * TILES);
  function update(positions: Float32Array): void {
    cells.fill(0, 0, TILES);
    for (let i = 0; i < lights.length; i++) {
      const x = positions[i * 3], z = positions[i * 3 + 2], r = lights[i].range;
      const x0 = r > 0 ? tile(x - r) : 0, x1 = r > 0 ? tile(x + r) : GRID - 1;
      const z0 = r > 0 ? tile(z - r) : 0, z1 = r > 0 ? tile(z + r) : GRID - 1;
      for (let tz = z0; tz <= z1; tz++) for (let tx = x0; tx <= x1; tx++) {
        const c = tz * GRID + tx;
        const slot = ++cells[c];
        cells[slot * TILES + c] = i;
      }
    }
  }
  return { cells, update };
}

export function bindThreeGlLights(THREE: any, scene: any, camera: any, materials: readonly any[], lights: readonly LightData[]) {
  const count = lights.length, values = new Float32Array(count * 8);
  const tiles = makeLightTiles(lights);
  const indices = new THREE.DataTexture(tiles.cells, TILES, count + 1, THREE.RedIntegerFormat, THREE.UnsignedShortType);
  const records = new THREE.DataTexture(values, count, 2, THREE.RGBAFormat, THREE.FloatType);
  for (let i = 0; i < count; i++) {
    const l = lights[i], offset = (count + i) * 4;
    values[4 * i + 3] = l.range;
    values[offset] = l.color[0] * l.intensity;
    values[offset + 1] = l.color[1] * l.intensity;
    values[offset + 2] = l.color[2] * l.intensity;
  }

  // One PointLight enables the standard material's light equations and multiple
  // scattering. Replace its uniform loop with the complete list for this tile.
  scene.add(new THREE.PointLight());
  const stock: string = THREE.ShaderChunk.lights_fragment_begin;
  const start = stock.indexOf('#pragma unroll_loop_start', stock.indexOf('PointLight pointLight;'));
  const end = stock.indexOf('#pragma unroll_loop_end', start);
  if (start < 0 || end < 0 || !stock.slice(start, end).includes('pointLights[ i ]')) throw new Error('three.js point-light chunk changed');
  const lighting = stock.slice(0, start) + `
    vec3 benchWorld = (benchCameraWorld * vec4(geometryPosition, 1.0)).xyz;
    ivec2 tile = clamp(ivec2(floor(benchWorld.xz / ${TILE_SIZE}.0)) + ${GRID / 2}, ivec2(0), ivec2(${GRID - 1}));
    int cell = tile.y * ${GRID} + tile.x;
    int count = int(texelFetch(benchTiles, ivec2(cell, 0), 0).r);
    for (int slot = 1; slot <= count; slot++) {
      int id = int(texelFetch(benchTiles, ivec2(cell, slot), 0).r);
      vec4 source = texelFetch(benchRecords, ivec2(id, 0), 0);
      vec3 delta = source.xyz - benchWorld;
      if (source.w > 0.0 && dot(delta, delta) >= source.w * source.w) continue;
      pointLight.position = (viewMatrix * vec4(source.xyz, 1.0)).xyz;
      pointLight.distance = source.w;
      pointLight.decay = 2.0;
      pointLight.color = texelFetch(benchRecords, ivec2(id, 1), 0).rgb;
      getPointLightInfo(pointLight, geometryPosition, directLight);
      RE_Direct(directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight);
    }
  ` + stock.slice(end + '#pragma unroll_loop_end'.length);
  for (const material of materials) {
    material.onBeforeCompile = (shader: { uniforms: Record<string, unknown>; fragmentShader: string }) => {
      shader.uniforms.benchCameraWorld = { value: camera.matrixWorld };
      shader.uniforms.benchRecords = { value: records };
      shader.uniforms.benchTiles = { value: indices };
      shader.fragmentShader = 'uniform mat4 benchCameraWorld;\nuniform highp usampler2D benchTiles;\nuniform highp sampler2D benchRecords;\n' +
        shader.fragmentShader.replace('#include <lights_fragment_begin>', lighting);
    };
  }
  return (positions: Float32Array): void => {
    for (let i = 0; i < count; i++) {
      values[4 * i] = positions[3 * i];
      values[4 * i + 1] = positions[3 * i + 1];
      values[4 * i + 2] = positions[3 * i + 2];
    }
    tiles.update(positions);
    records.needsUpdate = true;
    indices.needsUpdate = true;
  };
}
