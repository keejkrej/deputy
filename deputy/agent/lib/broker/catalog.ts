import catalogText from "../../../generated/catalog.json?raw";

import { parseCatalog, type Catalog } from "./triggers";

/**
 * Triggers and prompts bundled by scripts/bundle-triggers.mjs. Parsed when the module loads, so
 * `eve build` (which evaluates the channel that imports this) fails on an invalid trigger.
 */
export const catalog: Catalog = parseCatalog(JSON.parse(catalogText));
