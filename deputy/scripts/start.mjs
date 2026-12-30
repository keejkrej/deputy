import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { publicBaseUrl } from "../agent/lib/config.ts";
import { parseIngestTokens } from "../agent/lib/broker/ingest-auth.ts";
import { launchConnect } from "./connect.mjs";
import { launchHub } from "./hub.mjs";
import { releaseFields, releaseRecord } from "./release.ts";
import { prepareStorage, runtimeConfig } from "./runtime.ts";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
// Only the container build writes this record. Ignore inherited release hints on every launch.
let release;
try {
  release = readFileSync("scripts/release-built.json", "utf8");
} catch {
  // A local npm start may have no staged release.
}
process.env.DEPUTY_RELEASE = JSON.stringify(releaseRecord(release));
console.log(JSON.stringify({ message: "deputy.diagnostic.v1", event: "startup", ...releaseFields() }));
process.env.NODE_ENV = "production";
process.env.PUBLIC_BASE_URL = publicBaseUrl();
const config = runtimeConfig(process.env);
if (!parseIngestTokens().has("manual")) throw new Error("Set DEPUTY_INGEST_TOKEN_MANUAL");
prepareStorage(config);
if (config.data === "/data" && process.env.RAILWAY_SERVICE_ID &&
    (process.env.RAILWAY_ENVIRONMENT_NAME ?? process.env.RAILWAY_ENVIRONMENT) === "production") {
  try {
    const { snapshotBeforeHub } = await import("./ledger-snapshot.ts");
    if (await snapshotBeforeHub(config.store)) console.log("Pre-Hub ledger snapshot verified.");
  } catch {
    console.error("Pre-Hub ledger snapshot failed. Startup stopped.");
    process.exit(1);
  }
}
Object.assign(process.env, {
  DEPUTY_STORE: "sqlite",
  DEPUTY_STORE_DIR: config.store,
  WORKFLOW_LOCAL_BASE_URL: "http://127.0.0.1:4274",
  NEXT_TELEMETRY_DISABLED: "1",
});

const children = new Set();
// launchHub consumes the private settings. The Accounts panel needs only their presence.
const serverBeeper = Boolean(process.env.BEEPER_ACCESS_TOKEN?.trim() || process.env.BEEPER_CLI_CONFIG_DIR?.trim());
let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
  }, 12_000).unref();
}

function start(name, entry, args, port, host) {
  const env = { ...process.env, HOST: host, PORT: String(port) };
  if (name === "web") env.DEPUTY_BEEPER_SERVER_CONFIGURED = serverBeeper ? "1" : "0";
  const child = spawn(process.execPath, [entry, ...args], {
    env,
    stdio: "inherit",
  });
  children.add(child);
  child.on("error", () => {
    console.error(name + " failed to start");
    shutdown(1);
  });
  child.on("exit", (code, signal) => {
    children.delete(child);
    if (!stopping) {
      console.error(name + " exited unexpectedly", signal ?? code);
      shutdown(1);
    }
  });
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
// A single optional collector owns the connection. Its failure leaves the dashboard usable.
function hubUnavailable() {
  if (!stopping) console.warn("Message listener unavailable. Check storage and restart Deputy to retry.");
}
try {
  const hub = launchHub();
  children.add(hub);
  hub.once("close", () => {
    children.delete(hub);
    hubUnavailable();
  });
} catch {
  hubUnavailable();
}
// This connector is optional. Only publish a socket from our own ready child.
// A damaged grant or a crashed client must not stop unrelated work.
delete process.env.DEPUTY_T3_SOCKET;
try {
  const { child, ready } = launchConnect({
    data: config.data, masterKey: Buffer.from(process.env.DEPUTY_ENCRYPTION_KEY, "base64"),
  });
  children.add(child);
  child.once("close", () => {
    children.delete(child);
    if (!stopping && process.env.DEPUTY_T3_SOCKET) {
      console.warn("T3 Connect stopped. Restart Deputy to retry the connector.");
    }
  });
  process.env.DEPUTY_T3_SOCKET = await ready;
} catch {
  if (!stopping) {
    console.warn("T3 Connect unavailable. Check the client build, private storage and encryption key, then restart Deputy.");
  }
}
if (!stopping) {
  start("eve", "node_modules/eve/bin/eve.js", ["start", "--host", "127.0.0.1"], 4274, "127.0.0.1");
  start("web", "node_modules/next/dist/bin/next", ["start", "apps/web", "-H", config.host], config.port, config.host);
}
