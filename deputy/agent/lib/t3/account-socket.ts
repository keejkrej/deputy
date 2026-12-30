import { request } from "node:http";
import { isAbsolute } from "node:path";

import {
  AccountError, accountErrors, socketOutputs,
  type AccountDevice, type AccountErrorCode, type AccountInput, type AccountOp,
  type AccountOutput, type ResolvedMcpTarget,
} from "./account-contract";
import { ACCOUNT_LOOKUP_MS } from "./account-timeouts";

function bridgeError(body: unknown): AccountError {
  const { code, retryAfterSeconds } = (body ?? {}) as { code?: unknown; retryAfterSeconds?: unknown };
  if (typeof code !== "string" || !Object.hasOwn(accountErrors, code)) return new AccountError("unavailable");
  const seconds = typeof retryAfterSeconds === "number" && Number.isSafeInteger(retryAfterSeconds)
    && retryAfterSeconds > 0 && retryAfterSeconds <= 3600 ? retryAfterSeconds : undefined;
  return new AccountError(code as AccountErrorCode, seconds);
}

/** Only the local process can hold device keys. No network fallback or caller-provided endpoints. */
export async function socketRequest<K extends AccountOp>(
  op: K, input: AccountInput<K>, timeoutMs = ACCOUNT_LOOKUP_MS, parentSignal?: AbortSignal,
): Promise<AccountOutput<K>> {
  const socketPath = process.env.DEPUTY_T3_SOCKET;
  if (!socketPath || !isAbsolute(socketPath)) throw new AccountError("unavailable");
  if (!Object.hasOwn(socketOutputs, op)) throw new AccountError("invalid_request");
  const body = Buffer.from(JSON.stringify(input));
  if (body.length > 100 * 1024) throw new AccountError("invalid_request");

  const deadline = AbortSignal.timeout(Math.min(ACCOUNT_LOOKUP_MS, timeoutMs));
  const signal = parentSignal ? AbortSignal.any([deadline, parentSignal]) : deadline;
  try {
    const response = await new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      const req = request({
        socketPath, path: `/${op}`, method: "POST", agent: false, signal,
        headers: { "content-type": "application/json", "content-length": body.length },
      }, (res) => {
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2 * 1024 * 1024) res.destroy(new Error("Oversized T3 response"));
          else chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end(body);
    });
    const data: unknown = JSON.parse(response.body.toString("utf8"));
    if (response.status < 200 || response.status >= 300) throw bridgeError(data);
    // Strip extras, especially any provider state we did not explicitly request.
    return socketOutputs[op].parse(data) as AccountOutput<K>;
  } catch (error) {
    if (error instanceof AccountError) throw error;
    throw new AccountError(signal.aborted ? "timeout" : "unavailable");
  }
}

/** Resolve a fresh, canonical managed endpoint only for this exact enrollment. */
export async function resolveMcpTarget(
  { accountId, environmentId, linkedAt }: AccountDevice, signal?: AbortSignal,
): Promise<ResolvedMcpTarget> {
  const resolved = await socketRequest("resolveMcpTarget", { accountId, environmentId }, ACCOUNT_LOOKUP_MS, signal);
  if (resolved.linkedAt !== linkedAt) throw new AccountError("not_found");
  return { accountId, environmentId, linkedAt, mcpUrl: resolved.mcpUrl };
}
