import ts from 'typescript';

export function parseSource(code: string): ts.SourceFile {
  return ts.createSourceFile('module.ts', code, ts.ScriptTarget.Latest, true);
}

export function walkSource(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, child => walkSource(child, visit));
}

export function lineOf(node: ts.Node): number {
  return node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
}

export interface ImportRef {
  specifier: string;
  line: number;
  form: 'import' | 'export' | 'dynamic' | 'url';
  typeOnly: boolean;
}

export function findImports(source: ts.SourceFile): ImportRef[] {
  const refs: ImportRef[] = [];
  function add(spec: ts.Node | undefined, form: ImportRef['form'], typeOnly = false): void {
    if (spec && ts.isStringLiteral(spec)) refs.push({ specifier: spec.text, line: lineOf(spec), form, typeOnly });
  }
  walkSource(source, node => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, 'import', node.importClause?.isTypeOnly);
    else if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, 'export', node.isTypeOnly);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal, 'dynamic', true);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0], 'dynamic');
    else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
      const base = node.arguments?.[1];
      if (base && ts.isPropertyAccessExpression(base) && base.name.text === 'url' && ts.isMetaProperty(base.expression)
        && base.expression.keywordToken === ts.SyntaxKind.ImportKeyword && base.expression.name.text === 'meta') {
        add(node.arguments?.[0], 'url');
      }
    }
  });
  return refs;
}
