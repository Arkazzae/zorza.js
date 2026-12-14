// Portable screen hook. Work in world units until the final texture lookup.
// A projected sample is in top-left UV and reverse Z. Negative w marks a rejected point.
const water: string = `
fn waterEdge(uv: vec2f) -> f32 {
  let border = min(uv, vec2f(1.0) - uv);
  return min(border.x, border.y);
}

// The surface at uv with depth as the ray's hit at distance t: its colour and weight, or a negative weight when the
// ray only runs behind it (the surface is farther from the ray point than the tolerance), when it lies at or below
// the water, or at the point of contact.
fn waterHit(start: vec3f, ray: vec3f, t: f32, uv: vec2f, depth: f32, tolerance: f32) -> vec4f {
  let hit = sceneWorldAt(uv, depth);
  let error = length(hit - (start + t * ray));
  if (hit.y <= start.y || t < 0.015 || error >= tolerance) { return vec4f(0.0, 0.0, 0.0, -1.0); }
  let weight = smoothstep(0.002, 0.045, waterEdge(uv)) * (1.0 - smoothstep(0.5 * tolerance, tolerance, error));
  return vec4f(sceneColorAt(uv), weight);
}

fn waterReflection(start: vec3f, ray: vec3f, reach: f32, sky: vec3f) -> vec3f {
  if (ray.y <= 0.001) { return sky; }
  let origin = sceneProject(start);
  let delta = sceneProject(start + ray) - origin;
  var lo = 0.0;
  // Set while the ray runs behind a surface it did not hit, such as a post or trunk between the camera and the bank
  // it reflects: the march carries on past it.
  var hidden = false;
  // Quadratic spacing keeps the smallest steps at the point of contact.
  for (var i = 1; i <= 24; i = i + 1) {
    let fraction = f32(i) / 24.0;
    let hi = reach * fraction * fraction;
    let clip = origin + hi * delta;
    if (clip.w <= 0.0 || clip.z <= 0.0 || clip.z > clip.w) { break; }
    let at = clip.xyz / clip.w;
    if (waterEdge(at.xy) <= 0.0) { break; }
    let depth = sceneDepthAt(at.xy);
    if (depth < at.z) {
      hidden = false;
      lo = hi;
      continue;
    }
    let tolerance = 0.025 + 0.018 * hi;
    if (!hidden) {
      // From a point in front, bisect the crossing.
      var front = lo;
      var end = hi;
      for (var j = 0; j < 5; j = j + 1) {
        let mid = 0.5 * (front + end);
        let point = origin + mid * delta;
        let probe = point.xyz / point.w;
        if (sceneDepthAt(probe.xy) >= probe.z) { end = mid; }
        else { front = mid; }
      }
      let endPoint = origin + end * delta;
      let uv = endPoint.xy / endPoint.w;
      let found = waterHit(start, ray, end, uv, sceneDepthAt(uv), tolerance);
      if (found.w >= 0.0) { return mix(sky, found.xyz, found.w); }
    }
    // Behind a surface already, or the bisection settled on the edge of a nearer one: the sample itself may still be
    // the hit, as where the ray leaves a trunk's outline straight behind the bank.
    let found = waterHit(start, ray, hi, at.xy, depth, tolerance);
    if (found.w >= 0.0) { return mix(sky, found.xyz, found.w); }
    hidden = true;
    lo = hi;
  }
  return sky;
}

fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f {
  let waterPlane = c.params.waterPlane;
  let shore = c.params.shore;
  let nearPoint = sceneWorldAt(c.uv, 1.0);
  // The view ray's direction from two points far apart on it: the near plane and depth 1e-6, which is near / 1e-6 out
  // under a perspective camera (50 km at near 0.05) and the far plane under an orthographic one. Unprojected points
  // round in proportion to their distance from the origin; over this length instead of the near distance, that
  // rounding turns the direction by about 1e-7 at the origin and at 10 km alike.
  let span = sceneWorldAt(c.uv, 0.000001) - nearPoint;
  let spanSquared = dot(span, span);
  if (!(spanSquared > 1e-12 && spanSquared < 1e30)) { return hdr; }
  let viewRay = span * inverseSqrt(spanSquared);
  if (viewRay.y >= -0.0001 || nearPoint.y <= waterPlane.x) { return hdr; }
  let surface = nearPoint + viewRay * ((waterPlane.x - nearPoint.y) / viewRay.y);
  if (surface.x < shore.x || surface.z < shore.y || surface.x > shore.z || surface.z > shore.w) { return hdr; }
  let waterClip = sceneProject(surface);
  let depth = sceneDepthAt(c.uv);
  if (waterClip.z <= depth * waterClip.w || waterClip.w <= 0.0) { return hdr; }

  let ripple = vec2f(
    sin(dot(surface.xz, vec2f(2.4, 1.35)) + c.time * 1.7) + 0.4 * cos(5.3 * surface.z - c.time),
    cos(dot(surface.xz, vec2f(-1.6, 3.2)) - c.time * 1.3) + 0.35 * sin(7.5 * surface.x + c.time * 2.2)
  ) * c.params.environment.w;
  let normal = normalize(vec3f(ripple.x, 1.0, ripple.y));
  let floorPoint = sceneWorldAt(c.uv, depth);
  let path = min(waterPlane.y, length(floorPoint - surface));
  var bottom = hdr;
  var thickness = path;
  // Refract towards the normal. A tap across the shoreline or on a foreground object is invalid.
  let bent = refract(viewRay, normal, 0.75019);
  let bedClip = sceneProject(surface + bent * path);
  if (waterPlane.z > 0.0 && bedClip.w > 0.0) {
    let tap = mix(c.uv, bedClip.xy / bedClip.w, waterPlane.z);
    if (waterEdge(tap) > 0.002) {
      let sampleDepth = sceneDepthAt(tap);
      let bed = sceneWorldAt(tap, sampleDepth);
      if (sampleDepth > 0.0 && bed.y < waterPlane.x) {
        bottom = sceneColorAt(tap);
        thickness = min(waterPlane.y, length(bed - surface));
      }
    }
  }
  let transmittance = exp(-c.params.extinction.xyz * thickness);
  let sky = c.params.environment.xyz;
  let scatter = sky * vec3f(0.04, 0.23, 0.21);
  let body = bottom * transmittance + scatter * (vec3f(1.0) - transmittance);
  let incidence = clamp(dot(-viewRay, normal), 0.0, 1.0);
  let fresnel = waterPlane.w + (1.0 - waterPlane.w) * pow(1.0 - incidence, 5.0);
  let reflected = waterReflection(surface, reflect(viewRay, normal), waterPlane.y, sky);
  let foamWidth = c.params.extinction.w;
  let contact = max(0.0, waterPlane.x - floorPoint.y);
  var foam = 0.0;
  if (foamWidth > 0.0 && depth > 0.0) {
    foam = 1.0 - smoothstep(0.0, foamWidth * (1.0 + 0.2 * sin(surface.x * 17.0 + c.time)), contact);
  }
  return mix(mix(body, reflected, fresnel), vec3f(0.87, 0.94, 0.96), foam);
}
`;
export default water;
