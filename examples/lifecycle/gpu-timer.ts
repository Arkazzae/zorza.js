import type { Engine } from '../../src/engine.ts';

// The engine exposes single-camera WebGPU sample origins. For WebGL 2, request a disjoint timer
// around the draw only when the browser exposes the extension. Never substitute readback time.
export function timer(canvas: HTMLCanvasElement, engine: Engine) {
  const gl = engine.backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  const ext = gl?.getExtension('EXT_disjoint_timer_query_webgl2');
  const pending: { query: WebGLQuery; frame: number }[] = [];
  const samples: { frame: number; ms: number }[] = [];
  return {
    result: { enabled: !!ext || engine.stats.timestampQuery, samples },
    begin(frame: number) {
      if (!gl || !ext) return;
      const bad = gl.getParameter(ext.GPU_DISJOINT_EXT);
      while (pending.length && (bad || gl.getQueryParameter(pending[0].query, gl.QUERY_RESULT_AVAILABLE))) {
        const p = pending.shift()!;
        if (!bad) samples.push({ frame: p.frame, ms: gl.getQueryParameter(p.query, gl.QUERY_RESULT) / 1e6 });
        gl.deleteQuery(p.query);
      }
      const query = gl.createQuery()!;
      gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
      pending.push({ query, frame });
    },
    end() {
      if (gl && ext) gl.endQuery(ext.TIME_ELAPSED_EXT);
      const s = engine.stats, origin = s.gpuSampleFrame;
      if (origin && s.gpuMs.total > 0 && origin !== samples.at(-1)?.frame) {
        samples.push({ frame: origin, ms: s.gpuMs.total });
      }
    },
    close() { for (const p of pending) gl?.deleteQuery(p.query); },
  };
}
