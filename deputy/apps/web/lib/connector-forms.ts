import { t3CallbackUrl } from "../../../agent/lib/config";
import { disconnectGoogle, startGoogleConnect } from "../../../agent/lib/google/oauth";
import { getStore, type Store } from "../../../agent/lib/store";
import { connectionId } from "../../../agent/lib/t3/event-webhook";
import { forgetMachine, getMachineRecord, LABEL_PATTERN } from "../../../agent/lib/t3/machines";
import { assertMcpUrl, startMachineConnect } from "../../../agent/lib/t3/oauth";
import { readSmallBody } from "./auth";
import { isOwnerRequest, ownerSessionBinding } from "./owner";

// Form errors are fixed messages. Never echo parameters, upstream bodies or OAuth links into the URL.
const notices = {
  "t3-authorized": "Device authorized for supervised work.",
  "t3-authorized-full": "Device authorized for Full access.",
  "t3-auth-reload": "This approval form is out of date. Reload the dashboard and choose Authorize Full access to request a new grant.",
  "t3-auth-error": "Couldn’t complete device authorization. Check that T3 Connect is running, refresh the device list and try again.",
  "t3-auth-denied": "T3 declined access. Check the device’s external agent settings before trying again.",
  "t3-auth-expired": "The authorization link expired. Select the device and authorize it again.",
  "t3-auth-offline": "Couldn’t reach this device. Wake it, check that T3 Connect is running, then try again.",
  "t3-auth-changed": "The account, device or access level changed. Refresh the device list and select the device again.",
  "t3-auth-limited": "T3 did not grant the requested permission. Check the device’s sharing settings and authorize again.",
  "t3-auth-mode": "T3 didn’t grant Full access. Check that the device allows it and choose Full access on T3’s approval page.",
  "t3-auth-rate": "Too many authorization attempts. Wait a minute before trying again.",
  "t3-label": "Use up to 32 lowercase letters, digits, hyphens or underscores. Start with a letter or digit.",
  "t3-url": "Copy the HTTPS MCP URL from T3 Connect. It must end in /mcp and contain no credentials.",
  "t3-replace": "This label already points to another machine. Use a new label or confirm the change under Replace URL.",
  "t3-changed": "The connection changed. Check the current machine before trying again.",
  "t3-forget-confirm": "Check the current machine and confirm that Deputy should forget it.",
  "t3-forgotten": "Deputy removed the manual connection. To revoke the grant, open Sharing & access in T3 Code.",
  "t3-missing": "That machine is no longer connected. Add it again with its MCP URL.",
  "t3-error": "Couldn’t start T3 approval. Check that the host is awake and T3 Connect is running, then try again.",
  "google-services": "Choose Google Calendar, Gmail or both.",
  "google-confirm": "Confirm that you want to revoke access before disconnecting Google.",
  "google-error": "Couldn’t complete Google setup. Check your OAuth settings and try again.",
  "google-revoke": "Deputy removed the connection. Revoke the grant in your Google account to finish disconnecting.",
  "google-removed": "Google disconnected.",
} as const;

export function connectorNotice(code: string | undefined) {
  return code && Object.hasOwn(notices, code) ? notices[code as keyof typeof notices] : undefined;
}

export function redirect(location: string) {
  return new Response(null, {
    status: 303,
    headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}

export function notice(code: keyof typeof notices) {
  const section = code.startsWith("t3-") ? "t3" : "google";
  return redirect(`/dashboard?notice=${code}#${section}`);
}

function authorize(authorizeUrl: string, origin: string) {
  const target = new URL(authorizeUrl);
  if (target.origin !== origin || target.username || target.password) throw new Error("Untrusted authorization URL");
  return redirect(target.href);
}

export function ownerForm(
  submit: (form: URLSearchParams, store: Store, headers: Headers) => Promise<Response>,
  failure: "t3-error" | "t3-auth-error" | "google-error",
) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (!isOwnerRequest(request)) return new Response("Sign in to Deputy and try again.", { status: 403 });
    if (new URL(request.url).search) return new Response(null, { status: 400 });
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/x-www-form-urlencoded") {
      return new Response(null, { status: 415 });
    }
    const body = await readSmallBody(request).catch(() => null);
    if (!body) return new Response(null, { status: 400 });
    try {
      return await submit(new URLSearchParams(body), getStore(), request.headers);
    } catch {
      return notice(failure);
    }
  };
}

export const connectT3 = ownerForm(async (form, store, headers) => {
  const label = form.get("label")?.trim() ?? "";
  if (!LABEL_PATTERN.test(label)) return notice("t3-label");
  const action = form.get("action");
  if (action !== "connect" && action !== "renew" && action !== "replace" && action !== "forget") return notice("t3-error");
  const record = await getMachineRecord(store, label);
  const current = record?.value;
  if (action !== "connect" && !current) return notice("t3-missing");
  if (action !== "connect" && current && form.get("connection") !== connectionId(current)) return notice("t3-changed");
  if (action === "forget") {
    if (!record || form.get("confirm") !== label) return notice("t3-forget-confirm");
    const removed = await forgetMachine(store, label, record.version);
    return notice(removed ? "t3-forgotten" : "t3-forget-confirm");
  }
  const replace = action === "replace";
  if (replace && form.get("confirm") !== label) return notice("t3-replace");

  let mcp: URL;
  try {
    // Renewal always uses the existing address, even when a form supplies a different one.
    mcp = assertMcpUrl((action === "renew" ? current?.mcpUrl : form.get("mcpUrl")?.trim()) ?? "");
  } catch {
    return notice("t3-url");
  }
  if (current && !replace && current.mcpUrl !== mcp.href) return notice("t3-replace");
  const result = await startMachineConnect({ label, mcpUrl: mcp.href, replace, previousVersion: record?.version ?? null }, {
    store, redirectUri: t3CallbackUrl(), ownerSession: ownerSessionBinding(headers),
  });
  return authorize(result.authorizeUrl, mcp.origin);
}, "t3-error");

export const connectGoogle = ownerForm(async (form, store, headers) => {
  if (form.get("action") === "disconnect") {
    if (form.get("confirm") !== "revoke") return notice("google-confirm");
    const result = await disconnectGoogle({ store });
    return notice(result.disconnected && !result.revoked ? "google-revoke" : "google-removed");
  }
  const services = form.getAll("services");
  if (form.get("action") !== "connect" || !services.length || !services.every((s) => s === "calendar" || s === "gmail")) {
    return notice("google-services");
  }
  const result = await startGoogleConnect({ services }, { store, ownerSession: ownerSessionBinding(headers) });
  return authorize(result.authorizeUrl, "https://accounts.google.com");
}, "google-error");
