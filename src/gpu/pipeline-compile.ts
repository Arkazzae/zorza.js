// Compilation and diagnostics common to a single stock pipeline and cached variants.
import { EngineError } from '../core/assert.ts';

export function checkShader(module: GPUShaderModule, key: string, code: string): Promise<void> {
  return module.getCompilationInfo().then(info => {
    const errors = info.messages.filter(m => m.type === 'error');
    if (errors.length > 0) {
      const lines = code.split('\n');
      const text = errors.map(m => `${key}:${m.lineNum}:${m.linePos} ${m.message}\n  ${lines[m.lineNum - 1] ?? ''}`).join('\n');
      throw new EngineError(`WGSL compilation failed:\n${text}`);
    }
  });
}

export function compilePipeline(device: GPUDevice, key: string, desc: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> {
  return device.createRenderPipelineAsync({ ...desc, label: key }).catch((e: unknown) => {
    throw new EngineError(`pipeline ${key}: ${e instanceof Error ? e.message : String(e)}`);
  });
}
