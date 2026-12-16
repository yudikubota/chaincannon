import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/advanced.ts", "src/plugins/index.ts"],
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: false,
  clean: true,
  outDir: "dist",
  splitting: true,
  treeshake: true,
});
