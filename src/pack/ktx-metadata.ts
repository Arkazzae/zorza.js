// Key/value entries shared by the KTX2 readers. The caller has checked that the whole range lies in the file.
export function ktxMetadata(
  bytes: Uint8Array, offset: number, length: number, fail: (message: string) => never,
  visit: (key: string, value: string) => void,
): void {
  if (length === 0) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder(), end = offset + length;
  for (let o = offset; o < end;) {
    if (o + 4 > end) fail(`a key/value entry at byte ${o} has an incomplete length`);
    const n = view.getUint32(o, true);
    if (n === 0 || o + 4 + n > end) fail(`a key/value entry at byte ${o} of ${n} bytes runs past the key/value data`);
    const entry = bytes.subarray(o + 4, o + 4 + n), nul = entry.indexOf(0);
    if (nul < 1) fail(`a key/value entry at byte ${o} has no terminated key`);
    o += 4 + n + ((4 - (n % 4)) % 4);
    // Skip arbitrary binary metadata without decoding it. The longest key we read is KTXorientation.
    if (nul > 14) continue;
    const key = decoder.decode(entry.subarray(0, nul));
    if (key === 'KTXanimData') { visit(key, ''); continue; }
    if (key !== 'KTXorientation' && key !== 'KTXswizzle') continue;
    // A valid value has two or four characters. Trim trailing zeroes in one pass and bound even an error message.
    let stop = n;
    while (stop > nul + 1 && entry[stop - 1] === 0) stop--;
    if (stop - nul - 1 > 64) fail(`its ${key} value is too long (${stop - nul - 1} bytes)`);
    visit(key, decoder.decode(entry.subarray(nul + 1, stop)));
  }
}
