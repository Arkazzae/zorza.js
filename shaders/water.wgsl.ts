// Portable screen hook. Work in world units until the reflection march, which works on the ray's projection: top-left
// UV and reverse Z, both affine along a projected segment.
const water: string = `
fn waterEdge(uv: vec2f) -> f32 {
  let border = min(uv, vec2f(1.0) - uv);
  return min(border.x, border.y);
}

// The largest t up to limit for which value + t * rate stays at or above zero (value is that at t = 0).
fn waterBound(limit: f32, value: f32, rate: f32) -> f32 {
  if (rate < 0.0) { return min(limit, value / -rate); }
  return limit;
}

// The radiance reflected along ray from start, at most reach world units away; texel is the size of a depth texel in
// uv. The ray is cut to its part in front of the near plane and inside the view, and marched along that part's
// projection, where each step is one interpolation, one depth load and one comparison.
fn waterReflection(start: vec3f, ray: vec3f, reach: f32, sky: vec3f, texel: vec2f) -> vec3f {
  if (ray.y <= 0.001) { return sky; }
  let origin = sceneProject(start);
  let delta = sceneProject(start + ray) - origin;
  if (origin.w <= 0.0) { return sky; }
  var limit = waterBound(reach, origin.w - origin.z, delta.w - delta.z);
  limit = waterBound(limit, origin.z, delta.z);
  limit = waterBound(limit, origin.x, delta.x);
  limit = waterBound(limit, origin.w - origin.x, delta.w - delta.x);
  limit = waterBound(limit, origin.y, delta.y);
  limit = waterBound(limit, origin.w - origin.y, delta.w - delta.y);
  if (limit <= 0.0) { return sky; }
  let first = origin.xyz / origin.w;
  let last = origin + limit * delta;
  let span = last.xyz / last.w - first;
  let pixels = length(span.xy / texel);
  if (pixels < 0.5) { return sky; }
  // Step k ends at (k / 24)^2 of the view's diagonal from the start: the smallest steps at the point of contact, the
  // same places whatever the reach, and 24 steps for a ray across the whole view.
  let rate = length(vec2f(1.0) / texel) / (576.0 * pixels);
  // The ray's change of depth over one pixel.
  let slack = abs(span.z) / pixels;
  var lead = 0.0;
  var leadDepth = first.z;
  var leadSurface = 0.0;
  var prior = 0.0;
  var priorSurface = 0.0;
  var open = true;
  for (var k = 1; k <= 24; k = k + 1) {
    let s = min(f32(k * k) * rate, 1.0);
    let p = first + s * span;
    let depth = sceneDepthAt(p.xy);
    // A crossing to refine, from a point where the ray is in front to one where it is behind.
    var ahead = lead;
    var behind = -1.0;
    if (depth >= p.z) {
      if (open) {
        behind = s;
      } else {
        // Behind a nearer surface since the last sample: where it leaves that surface's outline straight behind
        // another, with no sample in front between, the sample is the hit if the ray is behind it by no more than the
        // depth this step crossed.
        let thickness = abs(p.z - leadDepth) + slack + 0.0000001;
        let gap = depth - p.z;
        if (gap <= thickness) {
          let weight = smoothstep(0.002, 0.045, waterEdge(p.xy)) * (1.0 - smoothstep(0.5, 1.0, gap / thickness));
          return mix(sky, sceneColorAt(p.xy), weight);
        }
      }
    } else if (open && k > 2) {
      // In front again, yet behind the surface the last two samples saw, carried on along the ray (a plane's depth
      // changes linearly along it): the ray went through that surface's depth within the step, which skips a crossing
      // close to its outline, such as the top of a thin panel. Look half a pixel past where the two meet, and once
      // more from there if that point is still in front.
      var slope = (leadSurface - priorSurface) / (lead - prior);
      var known = leadSurface;
      for (var j = 0; j < 2; j = j + 1) {
        if (p.z >= known + (s - ahead) * slope) { break; }
        let meet = clamp((known - ahead * slope - first.z) / (span.z - slope) + 0.5 / pixels, ahead, s);
        let q = first + meet * span;
        let seen = sceneDepthAt(q.xy);
        if (seen >= q.z) { behind = meet; break; }
        slope = (seen - known) / (meet - ahead);
        known = seen;
        ahead = meet;
      }
    }
    if (behind >= 0.0) {
      // Bisect the crossing to a quarter of a pixel, or six halvings. The surface there is the hit if the ray is behind
      // it by no more than twice the depth that the ray and the surface change over the last interval (one pixel at
      // least), which bounds a crossing between two texels of one surface. The edge of a nearer surface, a post or
      // trunk between the camera and the bank, stands farther in front: it only hides the ray, and the march carries
      // on past it.
      for (var j = 0; j < 6; j = j + 1) {
        if ((behind - ahead) * pixels <= 0.25) { break; }
        let mid = 0.5 * (ahead + behind);
        let q = first + mid * span;
        if (sceneDepthAt(q.xy) >= q.z) { behind = mid; } else { ahead = mid; }
      }
      let h = first + behind * span;
      let surface = sceneDepthAt(h.xy);
      let interval = max((behind - ahead) * pixels, 1.0);
      let gap = surface - h.z;
      // Within the ray's own change the hit is certain and the surface's slope cannot change its weight.
      var tolerance = slack * interval + 0.0000001;
      if (gap > tolerance) {
        // The surface's change of depth over one texel along each axis, on the side that stays on it: at its outline
        // the other side lands on whatever lies behind.
        let dx = vec2f(texel.x, 0.0);
        let dy = vec2f(0.0, texel.y);
        let acrossX = min(abs(sceneDepthAt(h.xy + dx) - surface), abs(sceneDepthAt(h.xy - dx) - surface));
        let acrossY = min(abs(sceneDepthAt(h.xy + dy) - surface), abs(sceneDepthAt(h.xy - dy) - surface));
        tolerance = tolerance + (acrossX + acrossY) * interval;
      }
      if (gap <= 2.0 * tolerance) {
        let weight = smoothstep(0.002, 0.045, waterEdge(h.xy)) * (1.0 - smoothstep(1.0, 2.0, gap / tolerance));
        return mix(sky, sceneColorAt(h.xy), weight);
      }
    }
    open = depth < p.z;
    if (s >= 1.0) { break; }
    prior = lead;
    priorSurface = leadSurface;
    lead = s;
    leadDepth = p.z;
    leadSurface = depth;
  }
  return sky;
}

fn waterBedAt(uv: vec2f, limit: f32) -> bool {
  if (waterEdge(uv) <= 0.002) { return false; }
  let depth = sceneDepthAt(uv);
  return depth > 0.0 && sceneWorldAt(uv, depth).y < limit;
}

// A displacement computed for the bed can copy a floating object's submerged
// silhouette into the water behind it. Search along the offset and up to twice
// as far so the bend eases out as the sample approaches a foreground edge.
fn waterOffset(uv: vec2f, delta: vec2f, texel: vec2f, limit: f32) -> vec2f {
  let pixels = length(delta / texel);
  if (pixels < 0.5) { return delta; }
  var clear = 0.0;
  for (var i = 1; i <= 6; i = i + 1) {
    var end = f32(i) / 3.0;
    if (!waterBedAt(uv + end * delta, limit)) {
      // Only refine the interval that crosses the edge.
      for (var j = 0; j < 6; j = j + 1) {
        if ((end - clear) * pixels < 0.5) { break; }
        let mid = 0.5 * (clear + end);
        if (waterBedAt(uv + mid * delta, limit)) { clear = mid; } else { end = mid; }
      }
      return delta * smoothstep(0.0, 2.0, clear - 1.0 / max(pixels, 1.0));
    }
    clear = end;
  }
  return delta;
}

// Bilinear colour and resolved MSAA can include a foreground pixel even
// when the centre depth is clear. Reverse Z makes the largest depth nearest.
fn waterNearest(uv: vec2f, texel: vec2f, centre: f32) -> f32 {
  let diagonal = vec2f(texel.x, -texel.y);
  let a = max(sceneDepthAt(uv - texel), sceneDepthAt(uv + texel));
  let b = max(sceneDepthAt(uv - diagonal), sceneDepthAt(uv + diagonal));
  return max(centre, max(a, b));
}

fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f {
  // A depth texel in uv: the hook runs at render size, which a render scale makes smaller than the view.
  let texel = abs(vec2f(dpdx(c.uv.x), dpdy(c.uv.y)));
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
  if (nearPoint.y < waterPlane.x) {
    if (nearPoint.x < shore.x || nearPoint.z < shore.y || nearPoint.x > shore.z || nearPoint.z > shore.w) { return hdr; }
    // Clip the submerged segment at the bed, waterline or first side of the water volume.
    let hit = sceneWorldAt(c.uv, max(sceneDepthAt(c.uv), 0.000001));
    var submerged = waterBound(length(hit - nearPoint), waterPlane.x - nearPoint.y, -viewRay.y);
    submerged = waterBound(submerged, nearPoint.x - shore.x, viewRay.x);
    submerged = waterBound(submerged, shore.z - nearPoint.x, -viewRay.x);
    submerged = waterBound(submerged, nearPoint.z - shore.y, viewRay.z);
    submerged = waterBound(submerged, shore.w - nearPoint.z, -viewRay.z);
    let transmission = exp(-c.params.extinction.xyz * submerged);
    let haze = c.params.environment.xyz * vec3f(0.04, 0.23, 0.21);
    return mix(haze, hdr, transmission);
  }
  if (viewRay.y >= -0.0001) { return hdr; }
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
  let contact = max(0.0, waterPlane.x - floorPoint.y);
  // Through this much water the least absorbed channel keeps under 1/1024 of the bed's light (ln 1024 = 6.93), so a
  // longer path changes nothing visible. It bounds the optical thickness and the refracted tap where the bed is far
  // or missing; without absorption, at 69 km.
  let absorption = c.params.extinction.xyz;
  let opaque = 6.93 / max(min(absorption.x, min(absorption.y, absorption.z)), 0.0001);
  let path = min(opaque, length(floorPoint - surface));
  var bottom = hdr;
  var thickness = path;
  // Refract towards the normal. A tap across the shoreline or on a foreground object is invalid.
  let bent = refract(viewRay, normal, 0.75019);
  let bedClip = sceneProject(surface + bent * path);
  if (waterPlane.z > 0.0 && bedClip.w > 0.0) {
    // Treat a sample less than half as deep as foreground. Test the
    // final tap too, since a narrow object may fall between the search steps.
    let limit = waterPlane.x - 0.5 * contact;
    let delta = (bedClip.xy / bedClip.w - c.uv) * waterPlane.z;
    let tap = c.uv + waterOffset(c.uv, delta, texel, limit);
    let sampleDepth = sceneDepthAt(tap);
    let bed = sceneWorldAt(tap, sampleDepth);
    if (waterEdge(tap) > 0.002 && sampleDepth > 0.0 && sceneWorldAt(tap, waterNearest(tap, texel, sampleDepth)).y < limit) {
      bottom = sceneColorAt(tap);
      thickness = min(opaque, length(bed - surface));
    }
  }
  let transmittance = exp(-absorption * thickness);
  let sky = c.params.environment.xyz;
  let scatter = sky * vec3f(0.04, 0.23, 0.21);
  let body = bottom * transmittance + scatter * (vec3f(1.0) - transmittance);
  let incidence = clamp(dot(-viewRay, normal), 0.0, 1.0);
  let fresnel = waterPlane.w + (1.0 - waterPlane.w) * pow(1.0 - incidence, 5.0);
  let foamWidth = c.params.extinction.w;
  var foam = 0.0;
  if (foamWidth > 0.0 && depth > 0.0) {
    foam = 1.0 - smoothstep(0.0, foamWidth * (1.0 + 0.2 * sin(surface.x * 17.0 + c.time)), contact);
  }
  // The reflection's share of the pixel. Under 1/32, as looking steeply down at plain water, the sky stands in for the
  // march; up to 1/16 the march fades in. The pixel moves by at most 0.034 of the difference between the reflected
  // surface and the sky, and no edge marks the switch.
  let share = fresnel * (1.0 - foam);
  var reflected = sky;
  if (share > 0.03125) {
    let marched = waterReflection(surface, reflect(viewRay, normal), waterPlane.y, sky, texel);
    reflected = mix(sky, marched, smoothstep(0.03125, 0.0625, share));
  }
  return mix(mix(body, reflected, fresnel), vec3f(0.87, 0.94, 0.96), foam);
}
`;
export default water;
