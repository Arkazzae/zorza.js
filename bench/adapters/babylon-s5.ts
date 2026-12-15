import type * as Babylon from '@babylonjs/core';
import { PLUME_EMITTERS, s5Binding, type ClosedFormParticles, type S5Binding } from '../shared/closed-form-particles.ts';
import { S5_CORNERS, S5_INDICES, s5Batches, s5GLSL, s5WGSL } from './s5-shaders.ts';

export function bindBabylonS5(B: typeof Babylon, scene: Babylon.Scene, spec: ClosedFormParticles, webgpu: boolean): S5Binding {
  const depth = spec.soft
    ? scene.enableDepthRenderer(scene.activeCamera, false, true, B.Texture.NEAREST_SAMPLINGMODE, true)
    : null;
  if (depth?.isPacked) throw new Error('particles: Babylon requires a float camera-space depth target');
  const depthMap = depth?.getDepthMap();
  const engine = scene.getEngine();
  if (webgpu && depthMap) {
    const opaqueMeshes = scene.meshes.filter((mesh: Babylon.AbstractMesh) => mesh.material && !mesh.material.disableDepthWrite);
    // FAST replays the depth renderer's bundle without its usual uniform
    // updates. Refresh the camera matrices on the buffers recorded by its draws.
    depthMap.onBeforeRenderObservable.add(() => {
      if (!engine.snapshotRendering || engine.snapshotRenderingMode !== B.Constants.SNAPSHOTRENDERING_FAST) return;
      const view = scene.getViewMatrix(), viewProjection = scene.getTransformMatrix();
      for (const mesh of opaqueMeshes) {
        for (const subMesh of mesh.subMeshes) {
          const draw = subMesh._getDrawWrapper(depthMap.renderPassId);
          const effect = draw?.effect;
          const uniforms = (effect?.getPipelineContext() as Babylon.WebGPUPipelineContext | undefined)?.uniformBuffer;
          const buffer = (draw?.drawContext as Babylon.WebGPUDrawContext | undefined)?.buffers.LeftOver;
          if (buffer && uniforms?.setDataBuffer(buffer)) {
            effect!.setMatrix('view', view);
            effect!.setMatrix('viewProjection', viewProjection);
            uniforms.update();
          }
        }
      }
    });
  }
  // Snapshot replay can skip material binding. The recorded draws keep the
  // same UBO, whose time we write independently of the material each frame.
  const clock = webgpu ? new B.UniformBuffer(engine, undefined, true, 's5-clock', false, false) : null;
  if (clock) {
    clock.addUniform('time', 1);
    clock.create();
    scene.onDisposeObservable.addOnce(() => clock.dispose());
  }
  const materials = [false, true].map(control => {
    const { vertex, fragment } = webgpu ? s5WGSL(control, spec.soft, 'babylon') : s5GLSL(control, spec.soft, 'babylon');
    const material = new B.ShaderMaterial(`s5-${Number(control)}`, scene, {
      vertexSource: webgpu ? vertex : `
        attribute vec3 position;
        attribute vec4 world0;
        uniform mat4 view;
        uniform mat4 projection;
        ${vertex}`,
      fragmentSource: fragment,
    }, {
      attributes: ['position'],
      uniforms: webgpu ? [] : ['view', 'projection', 's5Time'],
      uniformBuffers: webgpu ? ['Scene'] : [],
      shaderLanguage: webgpu ? B.ShaderLanguage.WGSL : B.ShaderLanguage.GLSL, needAlphaBlending: true,
    });
    material.backFaceCulling = false;
    material.disableDepthWrite = true;
    material.alphaMode = control ? B.Constants.ALPHA_PREMULTIPLIED_PORTERDUFF : B.Constants.ALPHA_ONEONE;
    if (clock) material.setUniformBuffer('s5Clock', clock);
    if (control && depthMap) material.setTexture('s5Depth', depthMap);
    return material;
  });
  const counts = s5Batches(spec).map((records, i) => {
    const control = i === PLUME_EMITTERS, count = records.length / 4;
    const mesh = new B.Mesh(`s5-emitter-${i}`, scene);
    const data = new B.VertexData();
    data.positions = S5_CORNERS;
    data.indices = S5_INDICES;
    data.applyToMesh(mesh);
    const matrices = new Float32Array(count * 16);
    // Thin instances use a mat4 as the draw record. The shader reads its first vec4 as the spawn.
    for (let k = 0; k < count; k++) {
      const source = k * 4, target = k * 16;
      for (let component = 0; component < 4; component++) matrices[target + component] = records[source + component];
    }
    mesh.material = materials[Number(control)];
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.doNotSyncBoundingInfo = true;
    mesh.alphaIndex = Number(control);
    mesh.thinInstanceSetBuffer('matrix', matrices, 16, true);
    if (mesh.thinInstanceCount !== count) throw new Error(`particles: Babylon bound the wrong population for emitter ${i}`);
    return () => mesh.thinInstanceCount;
  });
  return s5Binding(spec, time => {
    if (clock) {
      clock.updateFloat('time', time);
      clock.update();
    } else {
      for (const material of materials) material.setFloat('s5Time', time);
    }
  }, counts);
}
