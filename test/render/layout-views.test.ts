// A table's field is read and written through the view of its own type (struct-layout.ts): an integer field (u32,
// i32, vec4u, vec4i) through a Uint32Array or Int32Array, a float field through a Float32Array. A u32 word copied
// through the f32 view arrives as its bits read as a float (commit 1af91dc7: a material count of 7 reached the TAA
// movers as 9.8e-45), and nothing at run time can tell. The engine's index constants stay plain numbers, so this costs
// the start nothing: the TypeScript checker finds every element access, and every set, fill or subarray call, whose
// index mentions a constant made by f32Index (directly, or through constants and locals derived from one), and the
// field's type in its table decides which views it may index.

import assert from 'node:assert/strict';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { StructLayout } from '../../src/render/struct-layout.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

type Kind = 'float' | 'int';

/**
 * Fields, or one component of a field (`NAME+k`), that hold another type's bits on purpose: the views they may be used
 * through and why. Keyed `path:NAME` by the index constant.
 */
const REINTERPRETED: Record<string, { views: readonly Kind[]; why: string }> = {
  'src/render/instance-layout.ts:I_USER': {
    views: ['float'], why: 'Instance pad0–pad2 hold the user values as f32 bits, which the shaders bitcast (hooks.ts hookUserOf)',
  },
  'src/render/instance-layout.ts:I_POS_SCALE+3': {
    views: ['int', 'float'],
    why: 'posScale.w holds the morph block index as u32 bits for the morph variants; writeInstanceFloats clears it as the float 0, whose bits are u32 0',
  },
};

interface Finding { at: string; constant: string; kind: string; view: string }

/** The program of src/, with `replace` applied to the named files' text. */
function program(replace: Record<string, [string, string]> = {}): ts.Program {
  const config = ts.getParsedCommandLineOfConfigFile(join(ROOT, 'tsconfig.json'), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
  })!;
  const options = { ...config.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const read = host.readFile.bind(host);
  host.readFile = (file) => {
    const text = read(file);
    const edit = replace[relative(ROOT, file)];
    if (text === undefined || edit === undefined) return text;
    assert.ok(text.includes(edit[0]), `${file} has ${edit[0]}`);
    return text.replace(edit[0], edit[1]);
  };
  return ts.createProgram({ rootNames: config.fileNames.filter(f => f.includes('/src/')), options, host });
}

async function findings(p: ts.Program): Promise<Finding[]> {
  const checker = p.getTypeChecker();
  const layouts = new Map<ts.Declaration, StructLayout>();
  /** The table a layout expression names, imported to read its field types. */
  async function layoutOf(expr: ts.Expression): Promise<StructLayout | null> {
    let symbol = checker.getSymbolAtLocation(expr);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const decl = symbol?.valueDeclaration;
    if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return null;
    if (ts.isIdentifier(decl.initializer)) return layoutOf(decl.initializer);
    const known = layouts.get(decl);
    if (known) return known;
    const mod = await import(decl.getSourceFile().fileName) as Record<string, StructLayout>;
    const layout = mod[decl.name.getText()];
    assert.ok(layout?.fields, `${decl.name.getText()} is a table`);
    layouts.set(decl, layout);
    return layout;
  }
  const kinds = new Map<ts.Symbol, { views: readonly Kind[]; name: string }>();
  // Pass 1: the constants f32Index makes, and the field type each names.
  for (const sf of p.getSourceFiles()) {
    if (sf.isDeclarationFile || !sf.fileName.startsWith(join(ROOT, 'src'))) continue;
    const calls: ts.VariableDeclaration[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)
        && ts.isIdentifier(node.initializer.expression) && node.initializer.expression.text === 'f32Index') calls.push(node);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    for (const decl of calls) {
      const call = decl.initializer as ts.CallExpression;
      const layout = await layoutOf(call.arguments[0]);
      const field = (call.arguments[1] as ts.StringLiteral).text;
      const type = layout!.fields.find(f => f[0] === field)![1];
      const name = `${relative(ROOT, sf.fileName)}:${decl.name.getText()}`;
      const views = REINTERPRETED[name]?.views ?? [type.endsWith('f') ? 'float' : 'int'];
      kinds.set(checker.getSymbolAtLocation(decl.name)!, { views, name });
    }
  }
  /**
   * The index constants an expression mentions (name → the views its field allows), following constants initialised
   * from one. An element access or call inside it is a value, checked on its own.
   */
  const seen = new Set<ts.Symbol>();
  function mentioned(node: ts.Node, out: Map<string, readonly Kind[]>): void {
    if (ts.isElementAccessExpression(node) || ts.isCallExpression(node)) return;
    if (ts.isIdentifier(node)) {
      let symbol = checker.getSymbolAtLocation(node);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      if (symbol) {
        const direct = kinds.get(symbol);
        if (direct) { out.set(direct.name, direct.views); return; }
        const decl = symbol.valueDeclaration;
        if (decl && ts.isVariableDeclaration(decl) && decl.initializer && !seen.has(symbol)
          && (decl.parent.flags & ts.NodeFlags.Const) !== 0) {
          seen.add(symbol);
          mentioned(decl.initializer, out);
          seen.delete(symbol);
        }
      }
      return;
    }
    ts.forEachChild(node, child => mentioned(child, out));
  }
  const viewKind = (type: string): Kind | null =>
    /^(Uint32Array|Int32Array)\b/.test(type) ? 'int' : /^Float32Array\b/.test(type) ? 'float' : null;
  const out: Finding[] = [];
  const check = (sf: ts.SourceFile, at: ts.Node, object: ts.Expression, index: ts.Node[]): void => {
    const used = new Map<string, readonly Kind[]>();
    for (const i of index) mentioned(i, used);
    if (used.size === 0) return;
    const view = checker.typeToString(checker.getTypeAtLocation(object));
    const actual = viewKind(view);
    if (actual === null) return;
    const text = index.map(i => i.getText()).join(', ');
    for (const [constant, fieldViews] of used) {
      const short = constant.slice(constant.indexOf(':') + 1);
      const component = new RegExp(`\\b${short} \\+ (\\d)\\b`).exec(text);
      const views = (component && REINTERPRETED[`${constant}+${component[1]}`]?.views) || fieldViews;
      if (!views.includes(actual)) {
        const { line } = sf.getLineAndCharacterOfPosition(at.getStart());
        out.push({ at: `${relative(ROOT, sf.fileName)}:${line + 1}`, constant, kind: views.join(' or '), view });
      }
    }
  };
  const files = p.getSourceFiles().filter(sf => !sf.isDeclarationFile && sf.fileName.startsWith(join(ROOT, 'src')));
  for (const sf of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isElementAccessExpression(node)) check(sf, node, node.expression, [node.argumentExpression]);
      else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ['set', 'fill', 'subarray', 'copyWithin'].includes(node.expression.name.text)) {
        check(sf, node, node.expression.expression, node.arguments.slice(node.expression.name.text === 'subarray' ? 0 : 1));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

const describe = (found: Finding[]): string => found.map(f => `${f.at}: ${f.constant} (${f.kind} field) through ${f.view}`).join('\n');

test('table fields are read and written only through the view of their type', async () => {
  const found = await findings(program());
  assert.deepEqual(found, [], describe(found));
});

test('the check finds the counts.w read of 1af91dc7 through the f32 view, on both backends', async () => {
  const found = await findings(program({
    'src/render/taa-frame.ts': ['fu[F_COUNTS + 3]', 'fr[F_COUNTS + 3]'],
    'src/render/gl/taa.ts': ['frameU32[F_COUNTS + 3]', 'frame[F_COUNTS + 3]'],
  }));
  assert.deepEqual(found.map(f => `${f.at.replace(/:\d+$/, '')} ${f.constant}`).sort(), [
    'src/render/gl/taa.ts src/render/material-layout.ts:F_COUNTS',
    'src/render/taa-frame.ts src/render/material-layout.ts:F_COUNTS',
  ], describe(found));
});
