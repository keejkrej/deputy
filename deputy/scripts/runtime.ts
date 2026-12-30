import { accessSync, chownSync, constants, existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";

const credential = /^[!-~]{32,256}$/;
type Env = Readonly<Record<string, string | undefined>>;

/** Consume connector settings before starting the web and agent processes. The token goes
 * over a private pipe, never in child arguments, the CLI environment or the web process. */
export function takeHubEnvironment(env: NodeJS.ProcessEnv, local = false) {
  const { BEEPER_ACCESS_TOKEN: token, BEEPER_BASE_URL, BEEPER_CLI_CONFIG_DIR, DEPUTY_BEEPER_TARGET, DEPUTY_HUB_IMAP } = env;
  for (const key of ["BEEPER_ACCESS_TOKEN", "BEEPER_BASE_URL", "BEEPER_CLI_CONFIG_DIR", "DEPUTY_BEEPER_TARGET", "DEPUTY_HUB_IMAP"]) {
    delete env[key];
  }
  const worker: NodeJS.ProcessEnv = {
    NODE_ENV: env.NODE_ENV, DEPUTY_STORE: "sqlite", DEPUTY_STORE_DIR: env.DEPUTY_STORE_DIR, BEEPER_BASE_URL,
  };
  if (local && env.NODE_ENV === "development") {
    worker.DEPUTY_BEEPER_LOCAL = "1";
    // The worker never sees hosted environment markers. Check them before enabling mail.
    const hosted = env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_ID || env.RAILWAY_PROJECT_ID ||
      env.RAILWAY_SERVICE_ID || env.RAILWAY_PUBLIC_DOMAIN || env.VERCEL_ENV;
    if (DEPUTY_HUB_IMAP === "1" && !hosted) worker.DEPUTY_HUB_IMAP = "1";
  }
  // Named chat lists for YAML routes are opt-in. Never forward the service environment wholesale.
  for (const key of Object.keys(env)) {
    if (key === "DEPUTY_HUB_AREA_ALIASES" || /^DEPUTY_HUB_MATCH_[A-Z0-9_]+$/.test(key)) worker[key] = env[key];
  }
  if (!token) {
    const profile = local && env.HOME && !BEEPER_CLI_CONFIG_DIR && !BEEPER_BASE_URL
      ? join(env.HOME, ".local", "share", "deputy", "beeper") : undefined;
    if (profile && existsSync(join(profile, "bin", "beeper")) && existsSync(join(profile, "config"))) {
      worker.HOME = join(profile, "home");
      worker.TMPDIR = join(profile, "tmp");
      worker.PATH = [join(profile, "bin"), env.PATH].filter(Boolean).join(delimiter);
      worker.BEEPER_CLI_CONFIG_DIR = join(profile, "config");
    } else {
      Object.assign(worker, { HOME: env.HOME, PATH: env.PATH, TMPDIR: env.TMPDIR, BEEPER_CLI_CONFIG_DIR });
    }
    worker.DEPUTY_BEEPER_TARGET = DEPUTY_BEEPER_TARGET;
  }
  return { worker, token };
}

/** Fail before starting a public listener or a schedule. Errors only name missing settings. */
export function runtimeConfig(env: Env) {
  const port = Number(env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 4274) {
    throw new Error("PORT must be a valid TCP port other than the private Eve port 4274");
  }
  const railway = Boolean(env.RAILWAY_SERVICE_ID || env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID);
  if (railway && env.RAILWAY_VOLUME_MOUNT_PATH !== "/data") {
    throw new Error("Attach the Railway volume at /data before starting Deputy");
  }
  const data = railway ? "/data" : env.DEPUTY_DATA_DIR ?? resolve(".eve");
  if (!isAbsolute(data)) throw new Error("DEPUTY_DATA_DIR must be an absolute path");

  const key = env.DEPUTY_ENCRYPTION_KEY ?? "";
  const bytes = Buffer.from(key, "base64");
  if (bytes.length !== 32 || bytes.toString("base64") !== key) {
    throw new Error("Set DEPUTY_ENCRYPTION_KEY to 32 bytes encoded as base64");
  }
  const oidc = [
    env.DEPUTY_RAILWAY_CLIENT_ID, env.DEPUTY_RAILWAY_CLIENT_SECRET,
    env.DEPUTY_OWNER_RAILWAY_USER_ID, env.DEPUTY_SESSION_SECRET,
  ].some((value) => value !== undefined);
  if (oidc && (!env.DEPUTY_RAILWAY_CLIENT_ID?.trim() || !env.DEPUTY_OWNER_RAILWAY_USER_ID?.trim())) {
    throw new Error("Set DEPUTY_RAILWAY_CLIENT_ID and DEPUTY_OWNER_RAILWAY_USER_ID");
  }
  const authKey = oidc ? "DEPUTY_SESSION_SECRET" : "DEPUTY_OWNER_TOKEN";
  const secret = env[authKey] ?? "";
  if (!credential.test(secret)) throw new Error("Set " + authKey + " to a strong random secret");
  if (secret === key || secret === bytes.toString("base64url") || secret === bytes.toString("hex")) {
    throw new Error("Use independent login and encryption secrets");
  }
  return {
    port,
    host: railway ? "0.0.0.0" : env.HOST ?? "127.0.0.1",
    data,
    store: join(data, "deputy"),
    workflow: join(data, railway || env.DEPUTY_DATA_DIR ? "workflow" : ".workflow-data"),
  };
}

export function prepareStorage(config: ReturnType<typeof runtimeConfig>) {
  const { data, store, workflow } = config;
  process.umask(0o077);
  // An absent volume must fail startup rather than create a database in the container layer.
  if (data === "/data") {
    if (!lstatSync(data, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Missing volume at /data");
    if (process.getuid?.() === 0) {
      // The official Node image reserves uid/gid 1000 for the unprivileged node user.
      chownSync(data, 1000, 1000);
      process.setgroups!([]);
      process.setgid!(1000);
      process.setuid!(1000);
      process.env.HOME = "/home/node";
    }
  }
  mkdirSync(".eve", { recursive: true });
  for (const dir of [store, workflow]) {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
  }
  const target = resolve(".eve/.workflow-data");
  if (workflow === target) return;
  const previous = lstatSync(target, { throwIfNoEntry: false });
  if (!previous) symlinkSync(workflow, target, "junction");
  else if (!previous.isSymbolicLink() || resolve(readlinkSync(target)) !== workflow) {
    throw new Error("Existing .eve/.workflow-data points elsewhere. Refusing to replace workflow history.");
  }
}
