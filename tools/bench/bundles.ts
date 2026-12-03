import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const compressGzip = promisify(gzip);
const compressBrotli = promisify(brotliCompress);

export async function bundleSizes(file: string): Promise<{ minified: number; gzip: number; brotli: number }> {
  const bytes = await readFile(file);
  if (!bytes.length) throw new Error(`empty benchmark bundle: ${file}`);
  const [gz, br] = await Promise.all([
    compressGzip(bytes, { level: 9 }),
    compressBrotli(bytes, { params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    } }),
  ]);
  return { minified: bytes.length, gzip: gz.length, brotli: br.length };
}
