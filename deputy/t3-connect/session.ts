import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { RelayApi, RelayAuthInvalidError, type RelayManagedEndpoint } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { AccountError, MANAGED_MCP_URL } from "../agent/lib/t3/account-contract.ts";

const relayOrigin = "https://relay.t3.codes";

export function managedMcpUrl(endpoint: RelayManagedEndpoint): string | undefined {
  if (endpoint.providerKind === "manual") return;
  try {
    const http = new URL(endpoint.httpBaseUrl);
    const ws = new URL(endpoint.wsBaseUrl);
    if (http.protocol !== "https:" || ws.protocol !== "wss:" || http.hostname !== ws.hostname ||
        http.pathname !== "/" || !["/", "/ws"].includes(ws.pathname) ||
        [http, ws].some(url => url.port || url.search || url.hash || url.username || url.password)) return;
    const mcpUrl = new URL("/mcp", http.origin).href;
    return MANAGED_MCP_URL.test(mcpUrl) ? mcpUrl : undefined;
  } catch {
    return;
  }
}

// Use the same typed RelayApi client as T3's ManagedRelay. This process only
// needs its account directory. It never acquires an interactive client session.
export function createDirectory(relayUrl: string, fetchFn: typeof fetch) {
  if (relayUrl !== relayOrigin) throw new AccountError("unavailable");
  const layer = layerRemoteHttpClient((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.href !== relayOrigin + "/v1/environments" || method !== "GET") throw new AccountError("denied");
    return fetchFn(input, { ...init, redirect: "error", credentials: "omit", cache: "no-store" });
  });

  return (token: string) => Effect.runPromise(Effect.gen(function* () {
    const relay = yield* HttpApiClient.make(RelayApi, { baseUrl: relayOrigin });
    const result = yield* relay.client.listEnvironments({ headers: { authorization: "Bearer " + token } });
    return result.environments;
  }).pipe(Effect.provide(layer), Effect.timeout("10 seconds"))).catch((error: unknown) => {
    // Only public error codes may cross the socket. Provider errors can contain credentials.
    if (error instanceof RelayAuthInvalidError) {
      throw new AccountError(error.reason === "invalid_bearer" ? "expired" : "denied");
    }
    if (HttpClientError.isHttpClientError(error)) {
      if (error.response?.status === 401) throw new AccountError("expired");
      if (error.response?.status === 403) throw new AccountError("denied");
      if (error.response?.status === 429) throw new AccountError("rate_limited", 30);
    }
    if ((error as { _tag?: unknown } | null)?._tag === "TimeoutError") throw new AccountError("timeout");
    throw new AccountError("unavailable");
  });
}
