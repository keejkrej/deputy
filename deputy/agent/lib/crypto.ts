import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

const GCM_TAG_BYTES = 16;

/** AES-256-GCM with a 96-bit random IV. Output: `v1.<iv>.<ciphertext>.<tag>` in base64url. */
export function encryptSecret(plaintext: string, aad: string, key = encryptionKey()): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv, ciphertext, cipher.getAuthTag()]
    .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
    .join(".");
}

export function decryptSecret(sealed: string, aad: string, key = encryptionKey()): string {
  const [version, iv, ciphertext, tag] = sealed.split(".");
  if (version !== "v1" || !iv || ciphertext === undefined || !tag) {
    throw new Error("Unrecognized sealed secret format");
  }
  const authTag = Buffer.from(tag, "base64url");
  // A shorter tag would be accepted by GCM and weaken authentication; only the full 16 bytes count.
  if (authTag.length !== GCM_TAG_BYTES) throw new Error("Sealed secret has an invalid authentication tag");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), { authTagLength: GCM_TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(authTag);
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

/** `DEPUTY_ENCRYPTION_KEY`: 32 random bytes, base64 (`openssl rand -base64 32`). */
export function encryptionKey(value = process.env.DEPUTY_ENCRYPTION_KEY): Buffer {
  if (!value) throw new Error("DEPUTY_ENCRYPTION_KEY is not set");
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) {
    throw new Error("DEPUTY_ENCRYPTION_KEY must be 32 bytes, base64-encoded");
  }
  return key;
}

/** Constant-time string comparison (hashes first so lengths never leak). */
export function safeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
