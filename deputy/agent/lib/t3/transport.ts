import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

/**
 * Only a real HTTP 401 counts (`StreamableHTTPError.code`, or the SDK's `UnauthorizedError`).
 * A tool result or message that merely mentions "unauthorized" must not log a machine out.
 */
export function isUnauthorized(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  return (error as { code?: unknown }).code === 401 || (error as { name?: unknown }).name === "UnauthorizedError";
}

/**
 * Opens one MCP connection (Streamable HTTP, bearer token), runs `fn`, closes.
 * Pass `fetchFn` to pin the transport to an origin.
 */
export async function withToken<T>(
  mcpUrl: string,
  token: string,
  fn: (client: Client) => Promise<T>,
  options: { readonly fetchFn?: typeof fetch; readonly signal?: AbortSignal } = {},
): Promise<T> {
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
  ]);
  const client = new Client({ name: "deputy", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    ...(options.fetchFn ? { fetch: options.fetchFn } : {}),
  });
  try {
    options.signal?.throwIfAborted();
    await client.connect(transport, { signal: options.signal });
    return await fn(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}
