/** Measure the synchronous time spent at the two WebGPU frame boundaries. */
export function installGpuApiTimer() {
  const timer = { active: false, getCurrentTextureMs: 0, queueSubmitMs: 0, getCurrentTextureCalls: 0, queueSubmitCalls: 0 };
  if (typeof GPUCanvasContext === 'undefined' || typeof GPUQueue === 'undefined') return timer;

  const getCurrentTexture = GPUCanvasContext.prototype.getCurrentTexture;
  GPUCanvasContext.prototype.getCurrentTexture = function (this: GPUCanvasContext) {
    if (!timer.active) return getCurrentTexture.call(this);
    const start = performance.now();
    try { return getCurrentTexture.call(this); }
    finally {
      timer.getCurrentTextureMs += performance.now() - start;
      timer.getCurrentTextureCalls++;
    }
  };

  const submit = GPUQueue.prototype.submit;
  GPUQueue.prototype.submit = function (this: GPUQueue, commands: Parameters<GPUQueue['submit']>[0]) {
    if (!timer.active) return submit.call(this, commands);
    const start = performance.now();
    try { return submit.call(this, commands); }
    finally {
      timer.queueSubmitMs += performance.now() - start;
      timer.queueSubmitCalls++;
    }
  };
  return timer;
}
