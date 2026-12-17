// The production form of the engine's modules: what the package ships (tools/build-package.ts) and what the
// benchmarks' production bundles hold (tools/bench.ts, tools/size.ts). The sources, the dev build (tools/build.ts), the
// package's development copy and the tests keep every module as written.
//
//   - Error messages, and the packer's warnings, become a code and their values (tools/error-codes.ts;
//     docs/reference/errors.md).
//   - The shader text of shaders/ loses its comments (tools/shader-comments.ts).
//   - What sits between a `// development only {` line and its `// } development only` line, whole statements that
//     only the development copy runs (a warning about how the engine is used), is blanked (tools/development-only.ts).
//
// Both keep every module's line count.
import { readFileSync, realpathSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { transformErrorClass, transformErrors, transformErrorsLink, transformWarningLink } from './error-codes.ts';
import { commentIndex, stripShaderComments, type CommentIndex } from './shader-comments.ts';
import { stripDevelopmentOnly } from './development-only.ts';

export { commentIndex, stripDevelopmentOnly };

/**
 * The production form of one module of src/ or shaders/. `file` is its repository path (`.ts`, or `.js` for a
 * type-stripped build of it); `index` is commentIndex of its tree, for the comments shader edits anchor on.
 */
export function productionModule(code: string, file: string, index: CommentIndex, version?: string): string {
  let out = stripDevelopmentOnly(transformErrors(code, file).code, file);
  if (/^(src\/core\/assert|src\/asset\/pack-format)\.[jt]s$/.test(file)) out = transformErrorClass(out);
  if (/^src\/core\/errors-link\.[jt]s$/.test(file)) out = transformErrorsLink(out, version);
  if (/^src\/pack\/build\.[jt]s$/.test(file)) out = transformWarningLink(out, version);
  if (file.startsWith('shaders/')) out = stripShaderComments(out, file, index);
  return out;
}

interface LoadArgs { path: string }
interface PluginBuild { onLoad(o: { filter: RegExp }, cb: (a: LoadArgs) => { contents: string; loader: string } | undefined): void }

/**
 * An esbuild plugin for a production bundle: each module of src/ or shaders/ under one of `roots` (the repository, or
 * a type-stripped build of it whose files are `.js`) is loaded in its production form, as the package ships it.
 */
export function productionPlugin(roots: readonly string[]): { name: string; setup(b: PluginBuild): void } {
  const trees = roots.map((r) => ({ root: realpathSync(r), index: null as CommentIndex | null }));
  return {
    name: 'production',
    setup(b) {
      b.onLoad({ filter: /[\\/](src|shaders)[\\/].*\.[jt]s$/ }, ({ path }) => {
        for (const tree of trees) {
          const rel = relative(tree.root, path).split(sep).join('/');
          if (!/^(src|shaders)\//.test(rel) || rel.endsWith('.d.ts')) continue;
          // A stripped module is keyed on its source's path: it has the codes its TypeScript has.
          const file = rel.replace(/\.js$/, '.ts');
          tree.index ??= commentIndex(tree.root);
          return { contents: productionModule(readFileSync(path, 'utf8'), file, tree.index), loader: path.endsWith('.ts') ? 'ts' : 'js' };
        }
        return undefined;
      });
    },
  };
}
