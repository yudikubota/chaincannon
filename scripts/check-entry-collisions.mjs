import assert from "node:assert/strict";
import { resolve } from "node:path";
import ts from "typescript";

// A name exported by both root and /advanced must be the same declaration, never a look-alike.
const dist = resolve(process.argv[2] ?? "packages/core/dist");
const entries = ["index.d.ts", "advanced.d.ts"].map((file) => resolve(dist, file));
const program = ts.createProgram(entries, {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
});
const checker = program.getTypeChecker();
const resolveAlias = (symbol) =>
  symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;

function exportsOf(entry) {
  const source = program.getSourceFile(entry);
  assert.ok(source, `Build core before checking entry collisions: ${entry}`);
  const module = checker.getSymbolAtLocation(source);
  assert.ok(module);
  return new Map(
    checker.getExportsOfModule(module).map((symbol) => [symbol.name, resolveAlias(symbol)]),
  );
}

const [root, advanced] = entries.map(exportsOf);
const shared = [...root.keys()].filter((name) => advanced.has(name));
const mismatched = shared.filter((name) => root.get(name) !== advanced.get(name)).sort();
assert.deepEqual(mismatched, [], "Root and /advanced export different types under one name");
console.log(`Verified ${shared.length} names shared by root and /advanced resolve identically.`);
