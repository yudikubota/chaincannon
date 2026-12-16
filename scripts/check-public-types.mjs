import assert from "node:assert/strict";
import { resolve } from "node:path";
import ts from "typescript";

const entry = resolve(process.argv[2] ?? "packages/core/dist/index.d.ts");
const program = ts.createProgram([entry], {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
});
const checker = program.getTypeChecker();
const source = program.getSourceFile(entry);
assert.ok(source, "Build core before checking public type closure");
const module = checker.getSymbolAtLocation(source);
assert.ok(module);
const resolveAlias = (symbol) => symbol.flags & ts.SymbolFlags.Alias
  ? checker.getAliasedSymbol(symbol) : symbol;
const exported = new Set(checker.getExportsOfModule(module).map(resolveAlias));
const visited = new Set();
const missing = new Set();

function isInternal(symbol) {
  return symbol.declarations?.some((node) =>
    /\/packages\/core\/(dist|src)\//.test(node.getSourceFile().fileName));
}
function visitSymbol(symbol) {
  if (visited.has(symbol)) return;
  visited.add(symbol);
  for (const declaration of symbol.declarations ?? []) visitNode(declaration);
}
function visitNode(node) {
  if (node.name && ts.isPrivateIdentifier(node.name)) return;
  if (node.modifiers?.some((modifier) =>
    modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword)) return;
  const reference = ts.isTypeReferenceNode(node) ? node.typeName
    : ts.isExpressionWithTypeArguments(node) ? node.expression : undefined;
  const unresolved = reference && checker.getSymbolAtLocation(reference);
  if (unresolved) {
    const symbol = resolveAlias(unresolved);
    if (isInternal(symbol) && !(symbol.flags & ts.SymbolFlags.TypeParameter)) {
      if (!exported.has(symbol)) missing.add(symbol.name);
      visitSymbol(symbol);
    }
  }
  ts.forEachChild(node, visitNode);
}
for (const symbol of exported) visitSymbol(symbol);
assert.deepEqual([...missing].sort(), [], "Root public signatures reference unexported library types");
console.log(`Verified root type closure across ${exported.size} named exports.`);
