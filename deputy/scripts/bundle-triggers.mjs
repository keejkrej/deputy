#!/usr/bin/env node
// Bundles triggers/*.yaml and prompts/*.md into generated/catalog.json, which the broker embeds
// at build time. Validation happens when the broker module loads (during `eve build`), so a bad
// trigger fails the build loudly.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const project = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (dir, extensions) =>
  Object.fromEntries(
    readdirSync(join(project, dir))
      .filter((name) => extensions.some((extension) => name.endsWith(extension)))
      .sort()
      .map((name) => [name, readFileSync(join(project, dir, name), "utf8")]),
  );

const catalog = { triggers: read("triggers", [".yaml", ".yml"]), prompts: read("prompts", [".md"]) };
mkdirSync(join(project, "generated"), { recursive: true });
writeFileSync(join(project, "generated", "catalog.json"), JSON.stringify(catalog, null, 1));
console.log(
  `bundle-triggers: ${Object.keys(catalog.triggers).length} triggers, ${Object.keys(catalog.prompts).length} prompts`,
);
