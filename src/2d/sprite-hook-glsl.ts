import { hookGlslNames } from '../gpu/hooks/wgsl-glsl.ts';
import type { SpriteHookDef2D } from './sprite-hook-record.ts';

export function spriteHookGlsl(definition: SpriteHookDef2D): { code: string; entry: string } {
  const translated = hookGlslNames(definition.module, { environment: true, yDerivative: 'spriteDerivativeY', reserved: ['spriteDerivativeY'] });
  const uniform = definition.blocks ? `uniform vec4 spriteWords[${definition.blocks}];\n` : '';
  return { code: 'uniform float spriteDerivativeY;\n' + uniform + translated.text, entry: translated.name('sprite') };
}
