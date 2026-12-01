# API digest

The engine's public API on one screen: signatures and defaults, no explanations. Paste it into an assistant's context, or keep it beside you while porting; the [API reference](api-reference.md) and the [guides](../README.md#guides) explain each line, and [Coming from three.js](../guides/coming-from-three.md) maps three.js's classes onto it. Everything is imported from `zorzajs` unless the line names another entry.

```ts
// Conventions: metres, seconds, radians; right-handed, +Y up; counter-clockwise front faces; quaternions [x, y, z, w];
// colours linear RGB(A) floats (sRGB hex → color.fromHex); UV origin top-left. Load-time calls allocate; per-frame calls never do.

createEngine(canvas, { tier?: 'low' | 'medium' | 'high' | 'ultra' }): Promise<Engine>
Engine.createScene(content: SceneContent, options?: SceneOptions): Promise<Scene>   // compiles every pipeline before it resolves
Engine.createCamera(fovY = 50° in radians, near = 0.05): Camera;  lookAt(camera, ex, ey, ez, tx, ty, tz)
Engine.start(scene, camera, update?: (dt, time) => void, after?: () => void);  frame(scene, camera, nowMs, update?);  stop()
Engine.resize(cssWidth, cssHeight, devicePixelRatio);  destroy();  stats;  clock
Engine.post: { toneMapper: 'neutral' | 'aces' | 'agx' | 'none', bloom, bloomRadius, autoExposure, depthOfField, vignette, … }
createOrbit(yaw = 0.6, pitch = 0.35, distance = 6);  attachOrbit(orbit, canvas);  applyOrbit(orbit, camera)   // in the update

SceneContent { meshes: MeshDesc[]; textures: TextureDesc[]; materials: MaterialDesc[]; statics: StaticInstanceDesc[]; lights: LightDesc[] }
SceneOptions { dynamicCapacity? = 1024, fog?: { color?: [r, g, b], density? }, stretch?: (mesh index | name)[] | true, mergeStatics? = true }
StaticInstanceDesc { mesh; position: [x, y, z]; rotation: [x, y, z, w]; scale: s | [sx, sy, sz]; materials?; tint?; castShadows? }
MaterialDesc { name; baseColorFactor: [r, g, b, a]; emissiveFactor: [r, g, b]; roughnessFactor; metallicFactor; normalScale; occlusionStrength;
  alphaMode: 'opaque' | 'mask' | 'blend' | 'additive'; alphaCutoff; doubleSided;           // all required
  unlit?; fog?; baseColorTexture?; normalTexture?; ormTexture?; emissiveTexture?;           // texture = index into textures
  wrap?: 'repeat' | 'clamp'; sampler?: { magFilter?, minFilter?, mipmapFilter? }; uvScaleOffset?: [su, sv, ou, ov] }
TextureDesc { name; usage: 'baseColor' | 'normal' | 'orm' | 'emissive' | 'specular'; colorSpace: 'srgb' | 'linear';
  image?: ImageBitmap; bytes?: Uint8Array; mime?: 'image/png' | 'image/webp' | …; mipmaps? = true }
LightDesc { kind: 'point' | 'spot' | 'directional'; position; direction?; color; intensity; range; layer: 0–7;
  innerAngle?; outerAngle?; castShadows?; shadow?: { resolution?, … } }                    // position and range required by the type

Scene.spawn(mesh: index | name, { materials?, tint?, visible?, castShadows?, jointOffset? }?): handle;  despawn(h);  isAlive(h)
Scene.setTransform(h, px, py, pz, qx, qy, qz, qw, scale);  setPosition(h, x, y, z);  setScale(h, sx, sy, sz)   // per-axis: mesh in stretch
Scene.setTransformAxes(h, px, py, pz, qx, qy, qz, qw, sx, sy, sz);  setVisible(h, visible);  setTint(h, r, g, b, a)
Scene.transforms (8 floats per slot: px, py, pz, s, qx, qy, qz, qw at slotOf(h) * 8) + markMoved(firstSlot, count)
Scene.setUvTransform(h, su, sv, ou, ov) (spriteCell(out, columns, rows, frame) gives a sheet's cell);  setMorphWeights(h, weights)
Scene.attach(child, parent, { offset?: [px, py, pz, s, qx, qy, qz, qw], keepWorld?, joint? });  detach(child);  parentOf(child)
Scene.setLight(i, LightDesc);  setLightPosition(i, x, y, z);  setLightDirection(i, x, y, z);  setLayerIntensity(layer, v)
Scene.clearColor (Float64Array 3);  exposure;  envIntensity;  fog: { color, density } | null;  meshIndex(name);  destroy()
Scene.addAnchor(x, y, z);  addInstanceAnchor(h, x, y, z);  createAnchorElements(scene.anchors);  bindAnchorElement(e, a, el);  applyAnchorElements(e)

// Meshes built in code. zorzajs: namespace geometry.*; zorzajs/geometry: the same names bare. three.js r187's parameters and
// defaults and arrays, except v = 1 − three's v (images land as in three.js).
geometry.box(width = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1)   // groups 0–5: +x −x +y −y +z −z
geometry.sphere(radius = 1, widthSegments = 32, heightSegments = 16, phiStart = 0, phiLength = 2π, thetaStart = 0, thetaLength = π)
geometry.cylinder(radiusTop = 1, radiusBottom = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false,
  thetaStart = 0, thetaLength = 2π)                                                         // groups 0 side, 1 top, 2 bottom
geometry.cone(radius = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)
geometry.capsule(radius = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1)   // height: the straight part
geometry.plane(width = 1, height = 1, widthSegments = 1, heightSegments = 1)              // xy plane, facing +z
geometry.circle(radius = 1, segments = 32, thetaStart = 0, thetaLength = 2π);  ring(innerRadius = 0.5, outerRadius = 1, thetaSegments = 32,
  phiSegments = 1, thetaStart = 0, thetaLength = 2π)
geometry.torus(radius = 1, tube = 0.4, radialSegments = 12, tubularSegments = 48, arc = 2π, thetaStart = 0, thetaLength = 2π)
geometry.torusKnot(radius = 1, tube = 0.4, tubularSegments = 64, radialSegments = 8, p = 2, q = 3)
geometry.lathe(points: [x, y][] = [[0, −0.5], [0.5, 0], [0, 0.5]], segments = 12, phiStart = 0, phiLength = 2π)
geometry.tube(path: { getPoint(t): [x, y, z] }, tubularSegments = 64, radius = 1, radialSegments = 8, closed = false)
geometry.tetrahedron | octahedron | icosahedron | dodecahedron(radius = 1, detail = 0);  polyhedron(vertices, indices, radius = 1, detail = 0)
geometry.catmullRomCurve(points, closed = false, curveType = 'centripetal' | 'chordal' | 'catmullrom', tension = 0.5)
geometry.quadraticBezierCurve(v0, v1, v2);  cubicBezierCurve(v0, v1, v2, v3)
  → Geometry { positions, normals, uvs: Float32Array; indices: Uint32Array; groups: { start, count, materialIndex }[] }
createModel(): Model
Model.add(geometry | model, { position?, rotation?: [x, y, z] | [x, y, z, 'YXZ' …], quaternion?, scale?: s | [sx, sy, sz],
  material?: index | index[] (per group), color?: 0xRRGGBB | '#rrggbb' | [r, g, b, a?] linear, flat? }): Model   // chains
Model.group({ position?, rotation?, quaternion?, scale? }): Model                         // a nested group
Model.build(name, { flat? = false, colors? = any part coloured, wideIndices? }): MeshDesc;  toMeshInput(name, options): MeshInput
buildMesh({ name, positions, indices, normals?, uvs?, colors?, tangents?, material? | submeshes?, joints?, weights?, wideIndices? }): MeshDesc
buildMeshes(input): MeshDesc[]                                                             // split above 65 535 vertices

// Packs: node tools/pack.ts a.glb --out a.bin;  fetchPackStream(url) → pack;  await pack.content() → PackContent;
//        placeModel(content, modelName, position, rotation?, scale?) → StaticInstanceDesc[]
// zorzajs/core: vec2, vec3, vec4, quat (quat.fromEuler(out, x, y, z, order = 'XYZ')), mat4, mat34, color (fromHex(out, hex)), scalar
// zorzajs/physics: new World(), createBody({ shape, mass?, position?, type? }), step(dt), rayCast(…); box(hx, hy, hz) takes half extents
// zorzajs/anim: createSkeleton, createClip, compileGraph, createAnimWorld;  zorzajs/input: createInput, createActionMap, createPickList
// zorzajs/audio: createAudio
```
