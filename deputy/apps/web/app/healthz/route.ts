import { getStore } from "../../../../agent/lib/store";

export const dynamic = "force-dynamic";

// A green check means the web process can read the durable store and reach the Eve worker.
export async function GET() {
  let ready = false;
  try {
    await getStore().get("health");
    const response = await fetch("http://127.0.0.1:4274/eve/v1/health", {
      method: "HEAD",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    });
    ready = response.ok;
  } catch {
    // Don't expose the private filesystem, database or service configuration.
  }
  return Response.json({ ok: ready }, {
    status: ready ? 200 : 503,
    headers: { "cache-control": "no-store" },
  });
}
