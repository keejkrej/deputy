import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { decryptSecret, encryptionKey, encryptSecret, safeEqual } from "../agent/lib/crypto";

const key = randomBytes(32);

describe("AES-256-GCM", () => {
  it("round-trips and uses a fresh IV each time", () => {
    const a = encryptSecret("t3-token", "machine:desk1", key);
    const b = encryptSecret("t3-token", "machine:desk1", key);
    expect(a).not.toBe(b);
    expect(a.startsWith("v1.")).toBe(true);
    expect(a).not.toContain("t3-token");
    expect(decryptSecret(a, "machine:desk1", key)).toBe("t3-token");
  });

  it("fails on the wrong AAD, a tampered ciphertext or another key", () => {
    const sealed = encryptSecret("t3-token", "machine:desk1", key);
    expect(() => decryptSecret(sealed, "machine:other", key)).toThrow();
    const parts = sealed.split(".");
    const tampered = [parts[0], parts[1], Buffer.from("x" + Buffer.from(parts[2]!, "base64url").toString("latin1"), "latin1").toString("base64url"), parts[3]].join(".");
    expect(() => decryptSecret(tampered, "machine:desk1", key)).toThrow();
    expect(() => decryptSecret(sealed, "machine:desk1", randomBytes(32))).toThrow();
  });

  it("rejects authentication tags that are not 16 bytes", () => {
    const sealed = encryptSecret("t3-token", "machine:desk1", key);
    const [version, iv, ciphertext, tag] = sealed.split(".");
    const full = Buffer.from(tag!, "base64url");
    expect(full).toHaveLength(16);
    for (const length of [4, 8, 12, 15]) {
      const truncated = [version, iv, ciphertext, full.subarray(0, length).toString("base64url")].join(".");
      expect(() => decryptSecret(truncated, "machine:desk1", key)).toThrow("authentication tag");
    }
    const padded = [version, iv, ciphertext, Buffer.concat([full, Buffer.alloc(1)]).toString("base64url")].join(".");
    expect(() => decryptSecret(padded, "machine:desk1", key)).toThrow("authentication tag");
  });

  it("validates the key from the environment format", () => {
    expect(encryptionKey(key.toString("base64"))).toEqual(key);
    expect(() => encryptionKey(randomBytes(16).toString("base64"))).toThrow("32 bytes");
    expect(() => encryptionKey("")).toThrow("not set");
  });

  it("compares in constant time", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });
});
