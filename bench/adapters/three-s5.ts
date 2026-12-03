import {
  PLUME_COLOR, PLUME_EMITTERS, PLUME_GRAVITY, PLUME_SIZE, SOFT_COLOR, SOFT_DISTANCE,
  SOFT_SIZE, s5Binding, type ClosedFormParticles, type S5Binding,
} from '../shared/closed-form-particles.ts';
import { S5_CORNERS, S5_INDICES, s5Batches, s5GLSL } from './s5-shaders.ts';

const PARTICLE_LAYER = 1;

export function bindThreeS5(
  THREE: any, scene: any, camera: any, renderer: any, spec: ClosedFormParticles, webgpu: boolean, width: number, height: number,
): S5Binding & { renderDepth?: () => void } {
  const clock = webgpu ? THREE.TSL.uniform(0) : { value: 0 };
  // Use a single-sample depth texture independent of the multisampled HDR pass.
  const depth = spec.soft ? new THREE.DepthTexture(width, height, THREE.UnsignedIntType) : null;
  const Target = webgpu ? THREE.RenderTarget : THREE.WebGLRenderTarget;
  const depthTarget = depth ? new Target(width, height, { depthTexture: depth }) : null;
  const depthMaterial = depth ? new THREE.MeshBasicMaterial({ colorWrite: false }) : null;
  if (depth) camera.layers.enable(PARTICLE_LAYER);
  const materials = [false, true].map(control => {
    const options = {
      transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide,
      blending: THREE.CustomBlending, blendSrc: THREE.OneFactor,
      blendDst: control ? THREE.OneMinusSrcAlphaFactor : THREE.OneFactor,
      blendSrcAlpha: THREE.OneFactor, blendDstAlpha: control ? THREE.OneMinusSrcAlphaFactor : THREE.OneFactor,
    };
    if (!webgpu) {
      const { vertex, fragment } = s5GLSL(control, spec.soft, 'three');
      const uniforms = {
        s5Time: clock,
        ...(control && depth ? { s5Depth: { value: depth }, s5Near: { value: camera.near }, s5Far: { value: camera.far } } : {}),
      };
      return new THREE.ShaderMaterial({ ...options, uniforms, vertexShader: `attribute vec4 s5Record;\n${vertex}`, fragmentShader: fragment });
    }
    const TSL = THREE.TSL;
    const material = new THREE.MeshBasicNodeMaterial(options);
    const spawn = TSL.attribute('s5Record', 'vec4'), vertex = TSL.positionGeometry.xy;
    const motion = control ? TSL.vec3(0, 0, spawn.w.mul(clock).negate())
      : TSL.vec3(0, spawn.w.mul(clock).add(clock.mul(clock).mul(PLUME_GRAVITY * 0.5)), 0);
    const center = spawn.xyz.add(motion);
    const view = TSL.modelViewMatrix.mul(TSL.vec4(center, 1));
    material.vertexNode = TSL.cameraProjectionMatrix.mul(TSL.vec4(view.xy.add(vertex.mul((control ? SOFT_SIZE : PLUME_SIZE) * 0.5)), view.zw));
    const corner = TSL.varying(vertex);
    const radial = TSL.float(1).sub(corner.dot(corner)).max(0);
    const color = control ? SOFT_COLOR : PLUME_COLOR;
    let fade = TSL.float(1);
    if (control && depth) {
      const opaqueDepth = TSL.textureLoad(depth, TSL.ivec2(TSL.screenCoordinate));
      const opaqueZ = TSL.perspectiveDepthToViewZ(opaqueDepth, TSL.cameraNear, TSL.cameraFar);
      fade = TSL.varying(view.z).sub(opaqueZ).div(SOFT_DISTANCE).clamp(0, 1);
    }
    const alpha = radial.mul(radial).mul(color[3]).mul(fade);
    material.fragmentNode = TSL.vec4(TSL.vec3(...color.slice(0, 3)).mul(alpha), control ? alpha : 0);
    return material;
  });
  const counts = s5Batches(spec).map((records, i) => {
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(S5_CORNERS, 3));
    geometry.setAttribute('s5Record', new THREE.InstancedBufferAttribute(records, 4));
    geometry.setIndex(new THREE.BufferAttribute(S5_INDICES, 1));
    geometry.instanceCount = records.length / 4;
    const control = i === PLUME_EMITTERS;
    const mesh = new THREE.Mesh(geometry, materials[Number(control)]);
    mesh.frustumCulled = false;
    mesh.renderOrder = Number(control);
    if (depth) mesh.layers.set(PARTICLE_LAYER);
    scene.add(mesh);
    return () => geometry.instanceCount;
  });
  const binding = s5Binding(spec, time => { clock.value = time; }, counts);
  if (!depthTarget) return binding;
  return {
    ...binding,
    renderDepth() {
      const previousTarget = renderer.getRenderTarget();
      const previousMaterial = scene.overrideMaterial;
      const previousLayers = camera.layers.mask;
      try {
        camera.layers.disable(PARTICLE_LAYER);
        scene.overrideMaterial = depthMaterial;
        renderer.setRenderTarget(depthTarget);
        renderer.render(scene, camera);
      } finally {
        renderer.setRenderTarget(previousTarget);
        scene.overrideMaterial = previousMaterial;
        camera.layers.mask = previousLayers;
      }
    },
  };
}
