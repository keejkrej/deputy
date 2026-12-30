import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

function privatePath(path: string, type: "directory" | "file") {
  const stat = lstatSync(path);
  if ((type === "directory" ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
    throw new Error("The local hub requires a private " + type + " owned by this user.");
  }
}

/** Reuse the key on restart. Never silently replace a lost key for existing local data. */
function localKey(dir: string, supplied: string | undefined): string {
  const path = join(dir, "local.key");
  if (lstatSync(path, { throwIfNoEntry: false })) {
    privatePath(path, "file");
    const saved = readFileSync(path, "utf8");
    if (supplied !== undefined && saved !== supplied) throw new Error("The supplied key differs from the saved local key.");
    return saved;
  }
  if (supplied !== undefined) return supplied;
  if (readdirSync(dir).length) throw new Error("Missing local hub key. Restore it before using the existing store.");
  const key = randomBytes(32).toString("base64");
  writeFileSync(path, key, { flag: "wx", mode: 0o600 });
  return key;
}

/** A development-only, worktree-local profile. The production launcher never uses it. */
export function hubLocalConfig(env: Env, project = process.cwd()) {
  const base = URL.parse(env.PUBLIC_BASE_URL ?? "http://127.0.0.1:3000");
  if (!base || base.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(base.hostname) ||
      base.username || base.password || base.pathname !== "/" || base.search || base.hash ||
      base.port === "0" || base.port === "4274") {
    throw new Error("Set PUBLIC_BASE_URL to a loopback HTTP origin such as http://127.0.0.1:3000.");
  }
  const { DEPUTY_STORE_DIR: override, DEPUTY_ENCRYPTION_KEY: supplied } = env;
  if ((override === undefined) !== (supplied === undefined) || (override !== undefined && !isAbsolute(override)) ||
      (env.DEPUTY_STORE !== undefined && env.DEPUTY_STORE !== "sqlite")) {
    throw new Error("For a separate local SQLite store, supply both an absolute DEPUTY_STORE_DIR and DEPUTY_ENCRYPTION_KEY.");
  }
  const root = join(project, ".eve");
  if (!override && lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("The local hub cannot use a symlinked .eve directory.");
  }
  const dir = override ?? join(root, "hub-local");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  privatePath(dir, "directory");
  const key = localKey(dir, supplied);
  const bytes = Buffer.from(key, "base64");
  if (bytes.length !== 32 || bytes.toString("base64") !== key) throw new Error("Invalid local hub key.");
  return {
    NODE_ENV: "development", PUBLIC_BASE_URL: base.origin, PORT: base.port || "80",
    DEPUTY_STORE: "sqlite", DEPUTY_STORE_DIR: dir, DEPUTY_ENCRYPTION_KEY: key, DEPUTY_BEEPER_LOCAL: "1",
  };
}
