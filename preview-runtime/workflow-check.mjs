import { build } from "esbuild";
import { createRequire, Module } from "node:module";
import { resolve } from "node:path";
const require = createRequire(import.meta.url);
const result = await build({
  entryPoints: ["preview-runtime/workflow-check.ts"], bundle: true, write: false,
  platform: "node", format: "cjs", target: "node26", external: ["node:*"],
  alias: { "@hatch/space-sdk": resolve("preview-runtime/sdk-server.ts") },
});
const mod = new Module(resolve("preview-runtime/workflow-check.cjs"));
mod.filename = resolve("preview-runtime/workflow-check.cjs");
mod.paths = Module._nodeModulePaths(resolve("."));
mod._compile(result.outputFiles[0].text, mod.filename);
