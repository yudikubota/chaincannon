import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const core = fileURLToPath(new URL("../packages/core/", import.meta.url));
const cache = mkdtempSync(join(tmpdir(), "chaincannon-npm-pack-"));
let result;
try {
  result = spawnSync("npm", ["pack", "--dry-run", "--json", "--offline"], {
    cwd: core,
    encoding: "utf8",
    env: { ...process.env, npm_config_cache: cache },
  });
} finally {
  rmSync(cache, { recursive: true, force: true });
}

if (result.status !== 0) {
  console.error(result.stderr || result.stdout);
  process.exit(result.status || 1);
}

const [pack] = JSON.parse(result.stdout);
const paths = pack.files.map((file) => file.path);
const metadata = JSON.parse(readFileSync(join(core, "package.json"), "utf8"));
assert.deepEqual(Object.keys(metadata.exports).sort(), [".", "./advanced", "./plugins"]);
for (const entry of Object.values(metadata.exports)) {
  for (const condition of ["import", "require"]) {
    for (const target of Object.values(entry[condition]))
      assert.ok(paths.includes(target.replace(/^\.\//, "")), `Missing export target ${target}`);
  }
}
const forbidden = paths.filter((path) =>
  /(^|\/)(src|tests|\.env[^/]*)($|\/)/.test(path),
);

if (!paths.some((path) => path.startsWith("dist/")) || forbidden.length > 0) {
  console.error("Invalid @chaincannon/core package contents:", { forbidden, paths });
  process.exit(1);
}

console.log(`Checked ${paths.length} @chaincannon/core package files: dist present; no source, tests, or .env files.`);

const require = createRequire(import.meta.url);
const modules = [
  {
    format: "esm",
    root: await import("../packages/core/dist/index.js"),
    advanced: await import("../packages/core/dist/advanced.js"),
    plugins: await import("../packages/core/dist/plugins/index.js"),
  },
  {
    format: "cjs",
    root: require("../packages/core/dist/index.cjs"),
    advanced: require("../packages/core/dist/advanced.cjs"),
    plugins: require("../packages/core/dist/plugins/index.cjs"),
  },
];
for (const { format, root, advanced, plugins } of modules) {
  for (const obsolete of ["ChainCannonCore", "DefaultRpcPool", "SimpleNonceManager", "TransactionDroppedError"])
    assert.equal(obsolete in root, false, `${format}: legacy export ${obsolete}`);
  for (const name of ["AdvancedChainCannon", "DefaultRpcExecutor", "InMemoryNonceLedger", "SystemClock"])
    assert.equal(typeof advanced[name], "function", `${format}: missing advanced export ${name}`);
  for (const name of Object.keys(advanced))
    assert.equal(name in root, false, `${format}: advanced implementation leaked into root ${name}`);
  for (const name of ["wallet", "createRandomSigner"])
    assert.equal(name in root, false, `${format}: redundant signer helper ${name}`);
  assert.equal(plugins.autoFund, root.autoFund);
  assert.equal(plugins.maxGas, root.maxGas);
  const cannon = new root.ChainCannon({
    chainId: 31337,
    wallets: [root.createEoaSigner(`0x${"1".repeat(64)}`)],
    rpcEndpoints: [{ endpointId: "local", url: "http://127.0.0.1:1" }],
  });
  assert.equal("submitFactory" in cannon, false);
  assert.equal("lifecycleHooks" in cannon, false);
  assert.equal("wallet" in root.ChainCannon, false);
  assert.throws(() => cannon.use(plugins.maxGas), root.ConfigurationError);
  assert.throws(() => new advanced.MaxGasPolicy({ maxGas: -1n }), root.ConfigurationError);
  assert.deepEqual(await cannon.close(), { complete: true, unresolved: [], cleanupErrors: [] });
}
console.log("Verified ESM/CJS public exports, lean root/advanced separation, and shared plugin error identity.");

await import("./check-public-types.mjs");
await import("./check-entry-collisions.mjs");
