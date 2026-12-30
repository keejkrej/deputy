import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { decryptSecret, encryptSecret } from "../agent/lib/crypto.ts";
import { AccountError } from "../agent/lib/t3/account-contract.ts";
import { grantSchema } from "./oauth.ts";

const record = z.object({
  accountId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  verified: z.boolean(),
  grant: grantSchema,
});
export type Credentials = z.infer<typeof record>;

export function credentialStore(dir: string, key: Buffer) {
  const file = join(dir, "credentials.v1");
  const aad = "deputy/t3-connect/credentials/v1";
  if (key.length !== 32) throw new AccountError("unavailable");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new AccountError("unavailable");
  chmodSync(dir, 0o700);

  return {
    read(): Credentials | undefined {
      try {
        const stat = lstatSync(file);
        if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 256 * 1024) throw new AccountError("unavailable");
        const state = record.parse(JSON.parse(decryptSecret(readFileSync(file, "utf8"), aad, key)));
        if (state.verified && !state.accountId) throw new AccountError("unavailable");
        return state;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw new AccountError("unavailable");
      }
    },
    save(state: Credentials) {
      const sealed = encryptSecret(JSON.stringify(state), aad, key);
      const temp = file + "." + randomUUID();
      try {
        writeFileSync(temp, sealed, { flag: "wx", mode: 0o600, flush: true });
        renameSync(temp, file);
      } finally {
        rmSync(temp, { force: true });
      }
    },
    clear() {
      rmSync(file, { force: true });
    },
  };
}
