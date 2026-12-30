import { describe, expect, it } from "vitest";

import { runtimeConfig, takeHubEnvironment } from "../scripts/runtime";

const token = {
  DEPUTY_OWNER_TOKEN: "a".repeat(43),
  DEPUTY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
};
const login = {
  DEPUTY_OWNER_TOKEN: undefined,
  DEPUTY_RAILWAY_CLIENT_ID: "client",
  DEPUTY_OWNER_RAILWAY_USER_ID: "owner",
  DEPUTY_SESSION_SECRET: "b".repeat(43),
};

it("passes only the explicit IMAP opt-in to a local development listener", () => {
  const env = {
    NODE_ENV: "development", DEPUTY_HUB_IMAP: "1", DEPUTY_STORE_DIR: "/private/trial",
    BEEPER_ACCESS_TOKEN: "private-token", SSH_AUTH_SOCK: "/private/agent", HOME: "/private/user",
    DEPUTY_HUB_IMAP_HOST: "unused", DEPUTY_OWNER_TOKEN: "unused", AI_GATEWAY_API_KEY: "unused",
  };
  const local = { ...env };
  expect(takeHubEnvironment(local, true).worker).toEqual({
    NODE_ENV: "development", DEPUTY_STORE_DIR: env.DEPUTY_STORE_DIR, DEPUTY_STORE: "sqlite",
    DEPUTY_BEEPER_LOCAL: "1", DEPUTY_HUB_IMAP: "1",
  });
  expect(local).not.toHaveProperty("DEPUTY_HUB_IMAP");
  const hosted = { ...env };
  expect(takeHubEnvironment(hosted).worker).not.toHaveProperty("DEPUTY_HUB_IMAP");
  expect(hosted).not.toHaveProperty("DEPUTY_HUB_IMAP");
  for (const overrides of [
    { NODE_ENV: "production" }, { RAILWAY_PROJECT_ID: "trial" }, { VERCEL_ENV: "preview" },
    { DEPUTY_HUB_IMAP: undefined }, { DEPUTY_HUB_IMAP: "true" }, { DEPUTY_HUB_IMAP: "0" },
  ]) {
    expect(takeHubEnvironment({ ...env, ...overrides }, true).worker).not.toHaveProperty("DEPUTY_HUB_IMAP");
  }
});

describe("production startup", () => {
  it("uses one Railway volume for both stores and reserves the Eve port", () => {
    const railway = { ...token, ...login, RAILWAY_SERVICE_ID: "service", PORT: "8080" };
    expect(() => runtimeConfig(railway)).toThrow("volume");
    const configured = { ...railway, RAILWAY_VOLUME_MOUNT_PATH: "/data" };
    expect(runtimeConfig(configured)).toEqual({
      host: "0.0.0.0", port: 8080, data: "/data", store: "/data/deputy", workflow: "/data/workflow",
    });
    for (const invalid of ["0", "4274", "65536", "bad-port"]) {
      expect(() => runtimeConfig({ ...configured, PORT: invalid })).toThrow("PORT");
    }
  });

  it("accepts a complete login configuration and a separate local token deployment", () => {
    expect(runtimeConfig({ ...token, ...login }).host).toBe("127.0.0.1");
    expect(runtimeConfig({ ...token, ...login, DEPUTY_RAILWAY_CLIENT_SECRET: "secret" }).port).toBe(3000);
    expect(runtimeConfig(token).host).toBe("127.0.0.1");
  });

  it("rejects partial Railway login, including a defined empty client ID in token mode", () => {
    for (const key of ["DEPUTY_RAILWAY_CLIENT_ID", "DEPUTY_RAILWAY_CLIENT_SECRET", "DEPUTY_OWNER_RAILWAY_USER_ID", "DEPUTY_SESSION_SECRET"]) {
      expect(() => runtimeConfig({ ...token, [key]: "" })).toThrow("DEPUTY_RAILWAY_CLIENT_ID");
    }
    expect(() => runtimeConfig({ ...token, ...login, DEPUTY_SESSION_SECRET: "" })).toThrow("DEPUTY_SESSION_SECRET");
    expect(() => runtimeConfig({ ...token, DEPUTY_OWNER_TOKEN: undefined })).toThrow("DEPUTY_OWNER_TOKEN");
  });

  it("opens the dashboard for model setup without a provider or Gateway key", () => {
    expect(runtimeConfig({ ...token, ...login, AI_GATEWAY_API_KEY: "" }).port).toBe(3000);
  });

  it("needs working key formats and distinct login and storage credentials", () => {
    expect(() => runtimeConfig({ ...token, DEPUTY_ENCRYPTION_KEY: "bad" })).toThrow("DEPUTY_ENCRYPTION_KEY");
    expect(() => runtimeConfig({ ...token, DEPUTY_OWNER_TOKEN: token.DEPUTY_ENCRYPTION_KEY })).toThrow("independent");
    expect(() => runtimeConfig({ ...token, ...login, DEPUTY_SESSION_SECRET: token.DEPUTY_ENCRYPTION_KEY })).toThrow("independent");
  });
});
