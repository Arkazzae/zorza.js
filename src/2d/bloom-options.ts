import { fail } from '../core/assert.ts';

export interface BloomOptions2D {
  /** Additive glow in linear light. Defaults to 0.35. Zero turns off the passes. */
  strength?: number;
  /** Share of each wider blur level. Defaults to 0.7. */
  radius?: number;
  /** Maximum levels in the blur chain. Defaults to 4. */
  levels?: number;
  /** Full-resolution edge divisor for the first mip. Defaults to 2. */
  divisor?: 2 | 4;
  /** Use the WebGL 2 SDR emission path even if float targets are available. */
  forceSdr?: boolean;
}

export type BloomMode2D = 'off' | 'hdr' | 'sdr';

export interface BloomConfig2D {
  readonly strength: number;
  readonly radius: number;
  readonly levels: number;
  readonly divisor: 2 | 4;
  readonly forceSdr: boolean;
}

export function checkBloomControls(strength: number, radius: number): void {
  if (!Number.isFinite(strength) || strength < 0 || strength > 1 || !(radius >= 0 && radius <= 1)) {
    fail('2D bloom: expected strength and radius in [0, 1]');
  }
}

interface BloomOutputs {
  readonly bloomMode: BloomMode2D;
  readonly bloomRadius: number;
  configureBloom(strength: number, radius: number): void;
}

/** Only a renderer that has bloom installs these controls. */
export function bloomSetter(outputs: BloomOutputs | undefined, checkOpen: () => void) {
  if (!outputs || outputs.bloomMode === 'off') return;
  return (strength: number, radius = outputs.bloomRadius): void => {
    checkOpen();
    checkBloomControls(strength, radius);
    outputs.configureBloom(strength, radius);
  };
}

export function bloomConfig(options: BloomOptions2D): BloomConfig2D {
  const { strength = 0.35, radius = 0.7, levels = 4, divisor = 2, forceSdr = false } = options;
  checkBloomControls(strength, radius);
  if (!Number.isInteger(levels) || levels < 1 || levels > 8 || (divisor !== 2 && divisor !== 4)) {
    fail('2D bloom: expected 1–8 levels and a divisor of 2 or 4');
  }
  return { strength, radius, levels, divisor, forceSdr };
}
