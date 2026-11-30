// Post-transform vertex cache optimisation (Tom Forsyth, "Linear-Speed Vertex
// Cache Optimisation", 2006), the ACMR measure used to check it, and the
// first-use vertex reorder that follows it.

const CACHE_SIZE = 32;
const CACHE_DECAY_POWER = 1.5;
const LAST_TRI_SCORE = 0.75;
const VALENCE_BOOST_SCALE = 2.0;
const VALENCE_BOOST_POWER = 0.5;
const MAX_VALENCE_TABLE = 64;

const cacheScoreTable = new Float64Array(CACHE_SIZE);
for (let i = 0; i < CACHE_SIZE; i++) {
  cacheScoreTable[i] = i < 3 ? LAST_TRI_SCORE : Math.pow(1 - (i - 3) / (CACHE_SIZE - 3), CACHE_DECAY_POWER);
}
const valenceScoreTable = new Float64Array(MAX_VALENCE_TABLE);
for (let i = 1; i < MAX_VALENCE_TABLE; i++) valenceScoreTable[i] = VALENCE_BOOST_SCALE * Math.pow(i, -VALENCE_BOOST_POWER);

function vertexScore(cachePos: number, remaining: number): number {
  if (remaining === 0) return -1;
  const v = remaining < MAX_VALENCE_TABLE ? valenceScoreTable[remaining] : VALENCE_BOOST_SCALE * Math.pow(remaining, -VALENCE_BOOST_POWER);
  return cachePos < 0 ? v : v + cacheScoreTable[cachePos];
}

/**
 * Reorders triangles for the post-transform vertex cache. Returns a new index
 * array holding the same triangles (each with its original corner order).
 */
export function optimizeVertexCache(indices: Uint32Array, vertexCount: number): Uint32Array {
  const triCount = indices.length / 3;
  const out = new Uint32Array(indices.length);
  if (triCount === 0) return out;

  const valence = new Uint32Array(vertexCount);
  for (let i = 0; i < indices.length; i++) valence[indices[i]]++;
  const adjStart = new Uint32Array(vertexCount + 1);
  for (let v = 0; v < vertexCount; v++) adjStart[v + 1] = adjStart[v] + valence[v];
  const adjFill = adjStart.slice(0, vertexCount);
  const adj = new Uint32Array(indices.length);
  for (let t = 0; t < triCount; t++) {
    for (let k = 0; k < 3; k++) adj[adjFill[indices[t * 3 + k]]++] = t;
  }
  // remaining[v]: live triangles of v, kept at the front of its adjacency slice.
  const remaining = valence.slice();
  const cachePos = new Int32Array(vertexCount).fill(-1);
  const vScore = new Float64Array(vertexCount);
  for (let v = 0; v < vertexCount; v++) vScore[v] = vertexScore(-1, remaining[v]);
  const tScore = new Float64Array(triCount);
  for (let t = 0; t < triCount; t++) {
    tScore[t] = vScore[indices[t * 3]] + vScore[indices[t * 3 + 1]] + vScore[indices[t * 3 + 2]];
  }
  const emitted = new Uint8Array(triCount);
  let cache = new Int32Array(CACHE_SIZE + 3);
  let next = new Int32Array(CACHE_SIZE + 3);
  let cacheLen = 0;

  let best = 0;
  for (let t = 1; t < triCount; t++) if (tScore[t] > tScore[best]) best = t;
  let scan = 0;

  for (let written = 0; written < triCount; written++) {
    if (best < 0) {
      // Nothing adjacent to the cache: continue with the next unemitted triangle.
      while (emitted[scan]) scan++;
      best = scan;
    }
    const t = best;
    emitted[t] = 1;
    tScore[t] = -1;
    out[written * 3] = indices[t * 3];
    out[written * 3 + 1] = indices[t * 3 + 1];
    out[written * 3 + 2] = indices[t * 3 + 2];

    // Remove t from its vertices' live adjacency.
    for (let k = 0; k < 3; k++) {
      const v = indices[t * 3 + k];
      const start = adjStart[v];
      const live = remaining[v];
      for (let a = start; a < start + live; a++) {
        if (adj[a] === t) {
          adj[a] = adj[start + live - 1];
          adj[start + live - 1] = t;
          break;
        }
      }
      remaining[v] = live - 1;
    }

    // New cache: the triangle's vertices first, then the old entries.
    let nextLen = 0;
    for (let k = 0; k < 3; k++) {
      const v = indices[t * 3 + k];
      let dup = false;
      for (let i = 0; i < nextLen; i++) if (next[i] === v) dup = true;
      if (!dup) next[nextLen++] = v;
    }
    const triLen = nextLen;
    for (let i = 0; i < cacheLen; i++) {
      const v = cache[i];
      let inTri = false;
      for (let k = 0; k < triLen; k++) {
        if (next[k] === v) {
          inTri = true;
          break;
        }
      }
      if (!inTri) next[nextLen++] = v;
    }
    const swap = cache;
    cache = next;
    next = swap;
    cacheLen = nextLen;

    // Rescore cached and evicted vertices, and find the best adjacent triangle.
    best = -1;
    let bestScore = -1;
    for (let i = 0; i < cacheLen; i++) {
      const v = cache[i];
      const pos = i < CACHE_SIZE ? i : -1;
      cachePos[v] = pos;
      vScore[v] = vertexScore(pos, remaining[v]);
    }
    for (let i = 0; i < cacheLen; i++) {
      const v = cache[i];
      const start = adjStart[v];
      for (let a = start; a < start + remaining[v]; a++) {
        const tri = adj[a];
        const sc = vScore[indices[tri * 3]] + vScore[indices[tri * 3 + 1]] + vScore[indices[tri * 3 + 2]];
        tScore[tri] = sc;
        if (sc > bestScore) {
          bestScore = sc;
          best = tri;
        }
      }
    }
    if (cacheLen > CACHE_SIZE) cacheLen = CACHE_SIZE;
  }
  return out;
}

/**
 * Average cache miss ratio (misses per triangle) for a FIFO cache of
 * `cacheSize` entries. 3.0 is the worst case, ~0.5 the ideal for large regular meshes.
 */
export function acmr(indices: Uint32Array, vertexCount: number, cacheSize = 16): number {
  const triCount = indices.length / 3;
  if (triCount === 0) return 0;
  const stamp = new Float64Array(vertexCount); // insertion time + 1, 0 = never cached
  let time = 0;
  let misses = 0;
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i];
    if (stamp[v] === 0 || time - stamp[v] >= cacheSize) {
      time++;
      stamp[v] = time;
      misses++;
    }
  }
  return misses / triCount;
}

/**
 * Renumbers vertices in order of first use by the index buffer and drops
 * unreferenced ones. Returns new vertex bytes and indices.
 */
export function reorderVerticesFirstUse(
  vertices: Uint8Array,
  stride: number,
  indices: Uint32Array,
): { vertices: Uint8Array; indices: Uint32Array; vertexCount: number } {
  const vertexCount = vertices.length / stride;
  const remap = new Int32Array(vertexCount).fill(-1);
  const outIndices = new Uint32Array(indices.length);
  let next = 0;
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i];
    if (remap[v] < 0) remap[v] = next++;
    outIndices[i] = remap[v];
  }
  const out = new Uint8Array(next * stride);
  for (let v = 0; v < vertexCount; v++) {
    if (remap[v] >= 0) out.set(vertices.subarray(v * stride, v * stride + stride), remap[v] * stride);
  }
  return { vertices: out, indices: outIndices, vertexCount: next };
}
