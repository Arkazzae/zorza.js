// Signs of doubles read as integers. The cull loops (dynamic-draws.ts for the camera,
// shadow-maps.ts for each shadow view) turn "outside a plane" and "beyond a light's range" into
// 0 or 1 through them, with no branch: a − b has its sign bit set exactly when a < b, for every
// pair of finite numbers but one. That one is −0 − (+0), which is −0: its sign is set although
// −0 < +0 is false. A NaN (from a transform that is not finite) carries whatever sign the
// arithmetic gave it, where every comparison with it is false.
//
// One scratch for every loop: a loop writes its slots and reads them back within one iteration,
// so nothing is carried from one loop to another. Slots 0–4 take the five frustum planes, slot 5
// the range of a local light. A module that reads them in a hot loop copies the three into
// constants of its own first (dynamic-draws.ts gives the measurement).

export const SIGN_F = new Float64Array(6);
export const SIGN_I = new Int32Array(SIGN_F.buffer);
/**
 * Index of the 32-bit word that holds a double's sign: 1 where the low-order word comes first,
 * as on every platform WebGPU runs on, and 0 otherwise. Slot k's sign word is SIGN_I[2 * k + SIGN_HI].
 */
export const SIGN_HI = new Uint8Array(new Float64Array([-0]).buffer)[7] === 0x80 ? 1 : 0;
