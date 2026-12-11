export const SHADOW_FOV = 2 * Math.atan(3 / 9);

export async function pixelsFrom(path: string): Promise<Uint8ClampedArray<ArrayBuffer>> {
  const request = await fetch(path);
  if (!request.ok) throw new Error(`Missing reference image: ${path}`);
  const image = await createImageBitmap(await request.blob());
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(image, 0, 0);
  image.close();
  return context.getImageData(0, 0, canvas.width, canvas.height).data;
}

export interface ShadowReference {
  shadowed: Uint8ClampedArray;
  unshadowed: Uint8ClampedArray;
  empty: Uint8ClampedArray;
}

export async function loadShadowReference(): Promise<ShadowReference> {
  const [shadowed, unshadowed, empty] = await Promise.all([
    pixelsFrom('./shadowed.png'), pixelsFrom('./unshadowed.png'), pixelsFrom('./empty.png'),
  ]);
  return { shadowed, unshadowed, empty };
}

export function shadowError(pixels: Uint8ClampedArray, reference: ShadowReference, candidateEmpty?: Uint8ClampedArray) {
  const { shadowed, unshadowed, empty } = reference;
  if (pixels.length !== shadowed.length) throw new Error('Shadow reference and candidate use different pixel sizes');
  let error = 0, shaft = 0, shaftCount = 0, outside = 0, outsideCount = 0;
  let actualGain = 0, expectedGain = 0, visible = 0, opaqueError = 0, outsideFogError = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const diff = (pixels[i] - shadowed[i]) ** 2 + (pixels[i + 1] - shadowed[i + 1]) ** 2 + (pixels[i + 2] - shadowed[i + 2]) ** 2;
    error += diff;
    if (unshadowed[i] - shadowed[i] >= 5) { shaft += diff; shaftCount++; }
    const gain = shadowed[i] - empty[i];
    const clear = Math.abs(gain) <= 2;
    if (clear) { outside += diff; outsideCount++; }
    if (candidateEmpty) {
      for (let channel = i; channel < i + 3; channel++) {
        opaqueError += (candidateEmpty[channel] - empty[channel]) ** 2;
        if (clear) outsideFogError += (pixels[channel] - candidateEmpty[channel]) ** 2;
      }
    }
    if (gain >= 16) {
      actualGain += pixels[i] - empty[i];
      expectedGain += gain;
      visible++;
    }
  }
  if (!shaftCount || !outsideCount || !visible) throw new Error('Shadow reference did not exhibit local shafts, bounded mist and clear terrain');
  return { rmse: Math.sqrt(error / (pixels.length * 0.75)), shaftRmse: Math.sqrt(shaft / (shaftCount * 3)),
    outsideRmse: Math.sqrt(outside / (outsideCount * 3)), shaftCount, outsideCount, visible,
    visibleGain: actualGain / visible, referenceGain: expectedGain / visible,
    opaqueRmse: candidateEmpty ? Math.sqrt(opaqueError / (pixels.length * 0.75)) : undefined,
    outsideFogRmse: candidateEmpty ? Math.sqrt(outsideFogError / (outsideCount * 3)) : undefined };
}
