# Pack a JSON glTF model

> [!WARNING]
> `zorzajs/pack` is experimental. Names and options may change in a later minor release.

Use `glbFromGltf` when an artist sends a `.gltf` file with separate buffers and images. Give it the JSON text and a function that returns bytes for each relative URI.

```ts
import { buildPack, glbFromGltf } from 'zorzajs/pack';

async function packDoor(json: string, files: Map<string, Uint8Array>, signal?: AbortSignal) {
  const bytes = await glbFromGltf(json, {
    signal,
    maxBytes: 32 * 1024 * 1024,
    resolve(uri) {
      const file = files.get(uri);
      if (!file) throw new Error(`Missing ${uri}`);
      return file;
    },
  });
  return buildPack([{ file: 'door.glb', bytes }]);
}
```

## Choose which files to read

Use the URI exactly as written in the JSON as the map key. For example, `maps/oak%20floor.png` keeps its percent escape. The converter reads each buffer in order, then each image. It never makes a network request or opens a local file.

If you read files asynchronously, return a promise of the bytes. A relative URI can include `../`. Restrict access to the files your application allows. Absolute URLs and paths fail before the resolver runs.

## Use embedded resources

If all resources use `data:` URIs, pass only the JSON. The converter accepts base64 and percent-encoded bytes.

```ts
import { glbFromGltf } from 'zorzajs/pack';

const bytes = await glbFromGltf(await (await fetch('door.gltf')).text());
```

The converter copies image bytes into the GLB. It uses `image.mimeType` or reads the type from the data URI or file extension. For a file without an extension, set `mimeType` in the JSON.

## Limit memory and cancel reads

`maxBytes` counts decoded data and all bytes returned by the resolver, including unused trailing bytes. The JSON, alignment padding and output allocation are separate. Limit the size of the JSON and each download in your application.

The resolver receives your signal as its second argument. Pass it to asynchronous reads so cancellation stops the work. On abort, conversion rejects with the signal's reason even if a pending read ignores it. A missing file, malformed URI or resource over the limit rejects with `GlbError`.

See the [Packer API](../reference/api/packer.md), [glTF support](../reference/gltf-support.md) and [packing in the browser](packing-in-the-browser.md).
