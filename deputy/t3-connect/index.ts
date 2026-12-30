import { once } from "node:events";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { createT3Login } from "./login.ts";
import { listen } from "./socket.ts";

declare const DEPUTY_CONNECT_PUBLIC: {
  clerkPublishableKey: string;
  cliOAuthClientId: string;
  relayUrl: string;
};

function locallyAllowed(environmentId: string): boolean {
  try {
    const file = "allowed-environment";
    const stat = lstatSync(file);
    return stat.isFile() && (stat.mode & 0o077) === 0 && stat.size <= 256 &&
      readFileSync(file, "utf8").trim() === environmentId;
  } catch {
    return false;
  }
}

async function main() {
  process.umask(0o077);
  // The launcher sends a dedicated key via IPC, never via argv, shared env or a config file.
  const [{ dataDir, key, local }] = await once(process, "message");
  const encryptionKey = Buffer.from(key, "base64");
  if (encryptionKey.length !== 32) throw new Error("Missing device storage key");
  const login = await createT3Login({
    dataDir, encryptionKey, ...DEPUTY_CONNECT_PUBLIC,
    ...(local ? { allowEnvironment: locallyAllowed } : {}),
  });
  const server = await listen(join(process.cwd(), "client.sock"), login.handlers);

  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    // A local revocation may be queued behind an in-flight directory request.
    setTimeout(() => process.exit(1), local ? 45_000 : 10_000).unref();
    server.close();
    server.closeAllConnections();
    await login.close({ revoke: local });
    if (local && process.connected) {
      process.send?.("cleanup-complete", error => process.exit(error ? 1 : 0));
      return;
    }
    process.exit(0);
  }
  process.once("disconnect", stop);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  if (!process.connected) return stop();
  process.send?.("ready");
}

// No upstream server error or authorization payload belongs in Railway logs.
process.once("uncaughtException", () => process.exit(1));
process.once("unhandledRejection", () => process.exit(1));
main().catch(() => process.exit(1));
