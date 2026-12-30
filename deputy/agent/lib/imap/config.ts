import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const syncOrigin = z.string().refine(value =>
  URL.canParse(value) && value.startsWith("https://") && new URL(value).origin === value);
const host = z.string().max(253).regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/);
const component = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}$/);
const profile = z.strictObject({
  sshHost: host, host, profile: component, file: component, domain: component.optional(),
  legacy: z.strictObject({ network: z.string().min(1).max(64), origin: syncOrigin }).optional(),
});

// The listener can have a separate HOME for the chat CLI. Pin the adapter
// to the actual local account and never accept a mailbox target from a request.
export function imapProfile(home = userInfo().homedir) {
  const root = join(home, ".config");
  const dir = join(root, "deputy");
  const path = join(dir, "imap.json");
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  for (const folder of [root, dir]) {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & (folder === dir ? 0o077 : 0o022))
      throw new Error("Unsafe IMAP config directory.");
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.size > 4096 ||
        (stat.mode & 0o777) !== 0o600) throw new Error("Unsafe IMAP config.");
    return profile.parse(JSON.parse(readFileSync(fd, "utf8")));
  } finally {
    closeSync(fd);
  }
}
