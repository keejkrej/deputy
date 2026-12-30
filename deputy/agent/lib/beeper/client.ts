import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

export type BeeperRead = (path: string) => Promise<unknown>;
export class BeeperReadError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

const limit = 8 * 1024 * 1024;
const timeout = 10_000;
const run = promisify(execFile);

async function json(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new BeeperReadError("Beeper returned an empty response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new BeeperReadError("Beeper returned too much data in one page.");
    }
    chunks.push(value);
  }
}

function loopback(value = "http://127.0.0.1:23373"): URL {
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new BeeperReadError("BEEPER_BASE_URL must point to a local Beeper API.");
  }
  return url;
}

/** Fixed read-only API paths. The CLI keeps custody of its own credentials when no token is supplied. */
export function beeperReader(signal: AbortSignal, env: NodeJS.ProcessEnv = process.env): BeeperRead {
  return async (path) => {
    if (!/^\/v1\/(?:accounts|(?:messages|chats)\/search\?[^#\s]+|chats\/[^/?#\\\s]+(?:\/messages(?:\?[^#\s]+)?)?)$/.test(path) ||
      new URL(path, "http://127.0.0.1").pathname !== path.split("?")[0]) {
      throw new BeeperReadError("Unsupported Beeper request.");
    }
    try {
      signal.throwIfAborted();
      if (env.BEEPER_ACCESS_TOKEN) {
        const response = await fetch(new URL(path, loopback(env.BEEPER_BASE_URL)), {
          headers: { authorization: `Bearer ${env.BEEPER_ACCESS_TOKEN}` },
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
          redirect: "error", cache: "no-store",
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new BeeperReadError(response.status === 401 || response.status === 403
            ? "Beeper denied access. Check the local API token."
            : `Beeper returned HTTP ${response.status}.`, response.status);
        }
        return await json(response);
      }
      const target = env.DEPUTY_BEEPER_TARGET || "server";
      if (!/^[\w][\w.-]{0,80}$/.test(target)) throw new BeeperReadError("Invalid Beeper CLI target.");
      if (!env.BEEPER_CLI_CONFIG_DIR || !isAbsolute(env.BEEPER_CLI_CONFIG_DIR)) {
        throw new BeeperReadError("Set BEEPER_CLI_CONFIG_DIR to the private Beeper profile directory.");
      }
      async function cli(...args: string[]) {
        const { stdout } = await run("beeper", [...args, "--target", target, "--read-only", "--json"], {
          env: {
            PATH: env.PATH, HOME: env.HOME, BEEPER_CLI_CONFIG_DIR: env.BEEPER_CLI_CONFIG_DIR, BEEPER_READONLY: "1",
          },
          maxBuffer: limit, timeout, signal, encoding: "utf8", windowsHide: true,
        });
        const result = JSON.parse(stdout);
        if (result?.success !== true || result.data === undefined) throw new Error();
        return result.data;
      }
      // Unlike "status", "auth status" returns only target/auth metadata. Avoid triggering automatic login.
      const auth = await cli("auth", "status");
      if (auth?.authenticated !== true || auth.target !== target || typeof auth.baseURL !== "string") {
        throw new BeeperReadError("Sign in to the local Beeper target, then try again.");
      }
      loopback(auth.baseURL);
      return await cli("api", "get", path);
    } catch (error) {
      if (error instanceof BeeperReadError) throw error;
      // Child process errors may include full command arguments, provider output or auth material.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new BeeperReadError("Install the Beeper CLI or configure a local API token, then try again.");
      }
    }
    throw new BeeperReadError("Cannot reach Beeper. Check that the selected target is running and signed in.");
  };
}
