import { vi } from "vitest";

import { completeGoogleConnect, startGoogleConnect, type GoogleDeps, type GoogleService } from "../agent/lib/google/oauth";
import { memory, recordingStarter, shippedCatalog, tempStore } from "./helpers";

export const calendarScope = "https://www.googleapis.com/auth/calendar.events.owned.readonly";
export const gmailScope = "https://www.googleapis.com/auth/gmail.readonly";
export const baseUrl = "https://deputy.example";
export const current = new Date("2026-12-19T15:00:00Z");
export const token = {
  access_token: "fixture-access", refresh_token: "fixture-refresh", expires_in: 3600,
  scope: `openid ${calendarScope} ${gmailScope}`,
};

export function googleEnv() {
  vi.stubEnv("PUBLIC_BASE_URL", baseUrl);
  vi.stubEnv("GOOGLE_CLIENT_ID", "fixture-client");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "fixture-secret");
  vi.stubEnv("DEPUTY_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
  vi.stubEnv("DEPUTY_GMAIL_LABEL", "");
}

export function googleDeps() {
  const recorder = recordingStarter();
  return {
    ...recorder, catalog: shippedCatalog(), memory: () => memory, store: tempStore(),
    now: () => current, fetchFn: vi.fn<typeof fetch>(),
  };
}

export async function begin(deps: GoogleDeps, services: GoogleService[] = ["calendar", "gmail"]) {
  const { authorizeUrl } = await startGoogleConnect({ services }, deps);
  const url = new URL(authorizeUrl);
  const params = new URLSearchParams({ state: url.searchParams.get("state")!, code: "fixture-code" });
  return { url, params };
}

export async function connect(deps: ReturnType<typeof googleDeps>, services?: GoogleService[]) {
  const { params } = await begin(deps, services);
  deps.fetchFn.mockResolvedValueOnce(Response.json(token)).mockResolvedValueOnce(Response.json({ sub: "fixture-account" }));
  await completeGoogleConnect(params, deps);
  deps.fetchFn.mockClear();
}
