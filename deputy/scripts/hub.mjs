import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { isProduction } from "../agent/lib/config.ts";
import { takeHubEnvironment } from "./runtime.ts";

const project = fileURLToPath(new URL("..", import.meta.url));

export function launchHub({ worker, token } = takeHubEnvironment(process.env)) {
  const child = spawn(process.execPath, ["generated/hub-worker.mjs"], {
    cwd: project, env: worker, stdio: ["pipe", "ignore", "ignore", "ipc"],
  });
  // Do not surface provider output, including when a failed spawn closes the pipe early.
  child.on("error", () => {});
  child.stdin?.on("error", () => child.kill("SIGTERM"));
  child.stdin?.end(token ?? "");
  return child;
}

if (import.meta.main) {
  if (process.argv[2] !== "--dev" || isProduction()) throw new Error("Use npm run dev:hub only for local development.");
  process.chdir(project);
  process.umask(0o077);
  const { hubLocalConfig } = await import("./hub-local.ts");
  Object.assign(process.env, hubLocalConfig(process.env));
  const config = takeHubEnvironment(process.env, true);
  if (process.platform === "darwin" && process.env.DEPUTY_APPLE_TRIAGE !== "0") {
    try {
      const { buildAppleTriage } = await import("./build-apple-triage.mjs");
      if (await buildAppleTriage()) config.worker.DEPUTY_APPLE_TRIAGE = "1";
    } catch {
      console.warn("On-device classification unavailable. Using local routing rules.");
    }
  }
  const worker = launchHub(config);
  const web = spawn(process.execPath, [
    "node_modules/next/dist/bin/next", "dev", "apps/web", "-H", "127.0.0.1", "-p", process.env.PORT,
  ], { stdio: "inherit" });
  let stopping = false;
  function stop(code) {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    for (const child of [web, worker]) child.kill("SIGTERM");
    setTimeout(() => {
      for (const child of [web, worker]) child.kill("SIGKILL");
    }, 12_000).unref();
  }
  worker.on("close", () => {
    if (!stopping) console.warn("The message listener stopped. Check local storage and restart npm run dev:hub.");
  });
  web.once("error", () => stop(1));
  web.once("exit", (code) => stop(code ?? 1));
  process.once("SIGINT", () => stop(0));
  process.once("SIGTERM", () => stop(0));
}
