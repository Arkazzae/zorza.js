// The page opens the measured row first. installGpuTimer tracks only its first timestamp-capable device.
// Every other row stays idle during this window. One frame per animation tick keeps WebGL query spans separate.
import { installGpuTimer } from '../../harness/gpu-timer.ts';

const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve));

export function prepareGpu(webgpu: boolean) {
  const timer = webgpu ? installGpuTimer() : null;

  return async (canvas: HTMLCanvasElement, first: GPUDevice | undefined, paint: (n: number) => void,
    warmup: number, samples: number) => {
    for (let i = 0; i < warmup; i++) {
      await tick();
      paint(i);
    }
    if (!timer) return elapsed(canvas.getContext('webgl2')!, paint, warmup, samples);
    if (!timer.available || !first?.features.has('timestamp-query')) throw new Error('Missing timestamps on first device');
    await first.queue.onSubmittedWorkDone();
    timer.beginWindow();
    const counts: number[] = [];
    for (let i = 0; i < samples; i++) {
      await tick();
      timer.beginFrame(i);
      try { paint(i + warmup); } finally { timer.endFrame(); }
      counts.push(timer.passesLastFrame);
    }
    await timer.drain();
    if (timer.skipped || timer.busy.length !== samples || counts.some(n => !n || n !== counts[0])) {
      throw new Error('Incomplete or inconsistent WebGPU pass coverage ' + JSON.stringify(timer.skippedReasons));
    }
    return { metric: 'passBusyMs', ms: timer.busy, spans: timer.spans, sums: timer.sums, counts, first: timer.passFrame };
  };
}

async function elapsed(gl: WebGL2RenderingContext, paint: (n: number) => void, warmup: number, samples: number) {
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) throw new Error('Missing WebGL elapsed queries');
  const queries: WebGLQuery[] = [];
  try {
    for (let i = 0; i < samples; i++) {
      const query = gl.createQuery();
      if (!query) throw new Error('Missing WebGL query');
      queries.push(query);
    }
    gl.getParameter(ext.GPU_DISJOINT_EXT);
    for (const [i, query] of queries.entries()) {
      await tick();
      gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
      try { paint(i + warmup); } finally { gl.endQuery(ext.TIME_ELAPSED_EXT); }
      // These offscreen canvases never present. Submit the end marker with the draw
      // so ANGLE cannot leave it queued until a later animation tick.
      gl.flush();
    }
    const pending = () => queries.some(query => !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE));
    for (let poll = 0; poll < 120 && pending(); poll++) await tick();
    if (pending()) throw new Error('Missing WebGL elapsed results');
    const ms = queries.map(query => gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
    if (gl.isContextLost() || gl.getParameter(ext.GPU_DISJOINT_EXT) || gl.getError() !== gl.NO_ERROR) {
      throw new Error('Invalid WebGL elapsed window');
    }
    return { metric: 'elapsedMs', ms };
  } finally {
    for (const query of queries) gl.deleteQuery(query);
  }
}
