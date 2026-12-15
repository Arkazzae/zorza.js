import type * as PC from 'playcanvas';
import { PLUME_EMITTERS, s5Binding, type ClosedFormParticles, type S5Binding } from '../shared/closed-form-particles.ts';
import { S5_CORNERS, S5_INDICES, s5Batches, s5GLSL, s5WGSL } from './s5-shaders.ts';

export function bindPlayCanvasS5(pc: typeof PC, device: PC.GraphicsDevice, addRender: (meshes: PC.MeshInstance[]) => unknown, spec: ClosedFormParticles): S5Binding {
  const materials = [false, true].map(control => {
    const glsl = s5GLSL(control, spec.soft, 'playcanvas');
    const wgsl = s5WGSL(control, spec.soft, 'playcanvas');
    const material = new pc.ShaderMaterial({
      uniqueName: `s5-${Number(control)}`,
      attributes: { vertex_position: pc.SEMANTIC_POSITION, s5Record: pc.SEMANTIC_ATTR8 },
      vertexGLSL: `
        attribute vec3 vertex_position;
        attribute vec4 s5Record;
        uniform mat4 matrix_view;
        uniform mat4 matrix_projection;
        ${glsl.vertex}`,
      fragmentGLSL: glsl.fragment,
      vertexWGSL: wgsl.vertex, fragmentWGSL: wgsl.fragment,
    });
    material.cull = pc.CULLFACE_NONE;
    material.blendType = control ? pc.BLEND_PREMULTIPLIED : pc.BLEND_ADDITIVE;
    material.depthWrite = false;
    material.update();
    return material;
  });
  const quad = new pc.Mesh(device);
  quad.setPositions(S5_CORNERS);
  quad.setIndices(S5_INDICES);
  quad.update(pc.PRIMITIVE_TRIANGLES);
  const format = new pc.VertexFormat(device, [{ semantic: pc.SEMANTIC_ATTR8, components: 4, type: pc.TYPE_FLOAT32 }]);
  const counts = s5Batches(spec).map((records, i) => {
    const count = records.length / 4;
    const buffer = new pc.VertexBuffer(device, format, count, { usage: pc.BUFFER_STATIC, data: records });
    const control = i === PLUME_EMITTERS;
    const mesh = new pc.MeshInstance(quad, materials[Number(control)]);
    mesh.setInstancing(buffer, false);
    mesh.drawOrder = Number(control);
    if (mesh.instancingCount !== count) throw new Error(`particles: PlayCanvas bound the wrong population for emitter ${i}`);
    addRender([mesh]);
    return () => mesh.instancingCount;
  });
  return s5Binding(spec, time => { for (const material of materials) material.setParameter('s5Time', time); }, counts);
}
