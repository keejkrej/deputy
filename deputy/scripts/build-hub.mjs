import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// Keep the listener separate from Next's dev reloads and Eve's scheduled runs. Bundle only
// our TypeScript and the same trigger catalog that Eve reads. Runtime packages stay external.
await build({
  absWorkingDir: fileURLToPath(new URL("..", import.meta.url)),
  entryPoints: ["scripts/hub-worker.ts"],
  outfile: "generated/hub-worker.mjs",
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
  target: "node26",
  loader: { ".json": "text" },
});
