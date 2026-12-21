// The secondary UV half of the WebGL 2 forward text (forward.glsl.ts): the coordinates the material's region-7 block
// marks read the secondary stream with, and the normal map's frame from that stream's gradients. Only a scene with a
// secondary UV mesh loads it (loadForwardText), so another one never fetches it.
import { M_SECONDARY_SLOTS, REGION_SECONDARY_UV, UV1_EMISSIVE, UV1_NORMAL, UV1_ORM, materialFloatsWgsl } from '../../src/render/material-layout.ts';

const m = (v: string, at: number, count: 1 | 2 | 4): string => materialFloatsWgsl(v, at, count);

/** sampleSurface's input coordinates of the normal, ORM and emissive maps. */
export const inputs = (): string => `#ifdef SECONDARY_UV
  // forward.wgsl.ts forwardSecondaryUvWgsl: the slots the material's region-${REGION_SECONDARY_UV} block marks read the secondary stream.
  MaterialParams alt = readMaterial(${REGION_SECONDARY_UV}u * blocks + v_ids.x);
  uint uvSlots = uint(${m('alt', M_SECONDARY_SLOTS, 1)});
  vec2 normalInput = (uvSlots & ${UV1_NORMAL}u) != 0u ? v_secondaryUv : uv;
  vec2 ormInput = (uvSlots & ${UV1_ORM}u) != 0u ? v_secondaryUv : uv;
  vec2 emissiveInput = (uvSlots & ${UV1_EMISSIVE}u) != 0u ? v_secondaryUv : uv;
#else
  vec2 normalInput = uv;
  vec2 ormInput = uv;
  vec2 emissiveInput = uv;
#endif
`;

/** The normal map's frame on the secondary stream. */
export const FRAME_GLSL: string = `#ifdef SECONDARY_UV
  {
    // The packed tangent frame belongs to the primary UVs: recover the secondary stream's frame from its own gradients.
    // GL's window y points up, which turns dFdy of both the position and the UV over: the frame is the same.
    vec3 dpX = dFdx(v_world);
    vec3 dpY = dFdy(v_world);
    vec2 duvX = dFdx(uvNormal);
    vec2 duvY = dFdy(uvNormal);
    if ((uvSlots & ${UV1_NORMAL}u) != 0u) {
      float det = duvX.x * duvY.y - duvX.y * duvY.x;
      vec3 u = (dpX * duvY.y - dpY * duvX.y) * sign(det);
      vec3 v = (dpY * duvX.x - dpX * duvY.x) * sign(det);
      vec3 planeU = u - ng * dot(ng, u);
      if (dot(planeU, planeU) > 0.0) {
        t = normalize(planeU);
        vec3 side = cross(ng, t);
        b = dot(side, v) < 0.0 ? -side : side;
      }
    }
  }
#endif
`;
