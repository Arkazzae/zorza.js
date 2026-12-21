# Asset analyzer

`zorzajs/pack/analyze` describes an asset, shows where its bytes go and lists findings. It is experimental. It is the analysis behind [`zorzajs analyze`](../tools.md#analyzets).

```ts
import { analyzeAsset, formatAnalysis } from 'zorzajs/pack/analyze';

const bytes = new Uint8Array(await (await fetch('crate.glb')).arrayBuffer());
const report = await analyzeAsset(bytes, { file: 'crate.glb' });
console.log(formatAnalysis(report));
for (const found of report.findings) console.log(found.id, found.affected);
```

`await analyzeAsset(bytes, options?)` returns an `AssetAnalysis` of a GLB, a glTF JSON document or a `ZRZ1` pack. It does not pack the file and does no file or network access of its own. Input it cannot read rejects with a `PackError` that names the file.

<!-- members: zorzajs/pack/analyze AnalyzeOptions -->
| `AnalyzeOptions` | Default | Meaning |
| --- | --- | --- |
| `file` | `'asset'` | The name in the report and in errors. |
| `resolve` | none | Returns the bytes of a side file of glTF JSON, as in [`GltfOptions`](packer.md#glbfromgltf). |
| `maxBytes` | `ANALYSIS_MAX_BYTES` | The largest input, side files included. |

## Exports

| Export | Kind | What it is |
| --- | --- | --- |
| `analyzeAsset` | function | Describes an asset and lists findings. |
| `formatAnalysis` | function | The report as text. |
| `AnalyzeOptions` | interface | `{ file?, resolve?, maxBytes? }`. |
| `AssetAnalysis` | interface | The report, with `schema` and `version`. |
| `AnalysisFinding` | interface | `{ id, message, evidence, affected, check }`. |
| `AnalysisAsset` | interface | A GLB, or one model of a pack: its geometry, texture and animation bytes. |
| `AnalysisGeometry` | interface | `{ triangles, vertices, streamBytes, indexBytes, indexWidth }`, shared by assets, meshes, materials and variants. |
| `AnalysisMesh`, `AnalysisMaterial`, `AnalysisTexture` | interface | One entry of the report's lists. |
| `AnalysisVariant`, `AnalysisAnimation`, `AnalysisBytes` | interface | One entry of the report's lists. |
| `GpuByteEstimate` | interface | `{ rgba8, bc, astc, etc2 }`: estimated bytes in GPU memory. |
| `ANALYSIS_SCHEMA`, `ANALYSIS_VERSION` | constant | `'zorza-asset-analysis'` and `1`. |
| `ANALYSIS_MAX_BYTES` | constant | The default largest input, 512 MiB. |
| `OVERSIZED_TEXELS_PER_METRE`, `OVERSIZED_MIN_SIDE` | constant | `4096` and `512`: the density a halved texture must keep, and the smallest side judged. |
| `INSTANCING_MIN_PLACEMENTS` | constant | `3`: placements from which instancing is suggested. |
