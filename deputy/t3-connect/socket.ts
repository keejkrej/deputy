import { chmodSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { z } from "zod";

import {
  ACCOUNT_ID_PATTERN, AccountError, accountErrors, socketOutputs,
  type AccountHandlers, type AccountInput, type AccountOp,
} from "../agent/lib/t3/account-contract.ts";

const id = z.string().regex(ACCOUNT_ID_PATTERN);
const empty = z.strictObject({});
const inputs = {
  start: empty, poll: empty, cancel: empty, status: empty, devices: empty,
  disconnect: z.strictObject({ accountId: id }),
  resolveMcpTarget: z.strictObject({ accountId: id, environmentId: id }),
} satisfies { [K in AccountOp]: z.ZodType<AccountInput<K>> };

async function decode(req: IncomingMessage) {
  const size = Number(req.headers["content-length"]);
  if (req.method !== "POST" || req.headers["content-type"] !== "application/json" ||
      !Number.isInteger(size) || size < 2 || size > 100 * 1024) throw new AccountError("invalid_request");
  const op = req.url?.slice(1) as AccountOp;
  if (!req.url?.startsWith("/") || !Object.hasOwn(inputs, op)) throw new AccountError("invalid_request");
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return { op, input: inputs[op].parse(data) };
  } catch {
    throw new AccountError("invalid_request");
  }
}

async function invoke<K extends AccountOp>(handlers: AccountHandlers, op: K, input: AccountInput<K>) {
  const output = await handlers[op](input);
  // Never send provider objects or secrets across the socket, even on a bad adapter response.
  const parsed = socketOutputs[op].safeParse(output);
  if (!parsed.success) throw new AccountError("unavailable");
  const bytes = Buffer.from(JSON.stringify(parsed.data));
  if (bytes.length > 2 * 1024 * 1024) throw new AccountError("unavailable");
  return bytes;
}

/** Never expose the local client over TCP. Its parent owns a fresh private directory. */
export async function listen(socket: string, handlers: AccountHandlers) {
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 10_000 }, async (req, res) => {
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.setHeader("connection", "close");
    try {
      const { op, input } = await decode(req);
      res.end(await invoke(handlers, op, input));
    } catch (error) {
      if (!req.complete && !req.destroyed) {
        req.resume();
        await once(req, "end").catch(() => undefined);
      }
      const known = error instanceof AccountError && Object.hasOwn(accountErrors, error.code);
      const code = known ? error.code : "unavailable";
      const delay = known ? error.retryAfterSeconds : undefined;
      const retryAfterSeconds = delay && Number.isSafeInteger(delay) && delay > 0 && delay <= 3600 ? delay : undefined;
      res.statusCode = code === "invalid_request" ? 400 : code === "rate_limited" ? 429 : 503;
      res.end(JSON.stringify({ code, retryAfterSeconds }));
    }
  });
  server.listen({ path: socket });
  await once(server, "listening");
  chmodSync(socket, 0o600);
  return server;
}
