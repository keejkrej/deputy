import { createElement, type ComponentType, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useSWRConfig } from "swr";
import { afterEach, expect, it, vi } from "vitest";
import { hubRequest, loadTimeline, messageQuery, useTimeline } from "../apps/web/app/hub/use-hub";
import { ownerAuth, ownerCookie, ownerSessionBinding } from "../apps/web/lib/owner";
import { ownerExpired } from "../apps/web/lib/owner-client";

const requestHeaders = vi.hoisted(() => vi.fn());
vi.mock("next/headers", () => ({ headers: requestHeaders }));
vi.mock("@/lib/owner", () => import("../apps/web/lib/owner"));
vi.mock("../agent/lib/phone", () => ({ hasAndroidSession: async () => false }));
vi.mock("../apps/web/app/_components/web-chat-auth.tsx", () => ({ AccountControl: () => null, SignIn: () => null }));

const { notifySignOut, OwnerReads } = await vi.importActual<{
  notifySignOut: () => void;
  OwnerReads: ComponentType<{ children: ReactNode }>;
}>("../apps/web/app/_components/owner-reads.tsx");

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("keeps the same owner cache across refreshes and replaces it on a new login without exposing credentials", async () => {
  const { OwnerGate } = await vi.importActual<{
    OwnerGate: (props: { children: ReactNode }) => Promise<ReactElement>;
  }>("../apps/web/app/_components/owner-gate.tsx");
  const secret = "s".repeat(32);
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "test-owner");
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "test-app");
  vi.stubEnv("DEPUTY_SESSION_SECRET", secret);
  const login = () => new Headers({ cookie: ownerCookie(ownerAuth()!).split(";")[0] });
  const current = login();
  requestHeaders.mockResolvedValue(current);
  const page = await OwnerGate({ children: "Dashboard" });
  const html = renderToStaticMarkup(page);
  expect(html).toContain("Dashboard");
  expect(page.key).toBeTruthy();
  expect((await OwnerGate({ children: "Dashboard" })).key).toBe(page.key);
  for (const sensitive of [secret, current.get("cookie")!.split("=")[1], ownerSessionBinding(current)!, "test-owner"]) {
    expect(page.key + html).not.toContain(sensitive);
  }
  requestHeaders.mockResolvedValue(login());
  expect((await OwnerGate({ children: "Dashboard" })).key).not.toBe(page.key);
});

function ownerReads(probe?: () => void) {
  let config!: ReturnType<typeof useSWRConfig>;
  function Probe() {
    config = useSWRConfig();
    probe?.();
    return null;
  }
  renderToStaticMarkup(createElement(OwnerReads, { children: createElement(Probe) }));
  return config;
}

function lateResult() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>(done => { resolve = done; });
  return { promise, resolve };
}

it("isolates owner reads, pauses when hidden, and discards cached and in-flight data on auth failure", async () => {
  const first = ownerReads();
  const second = ownerReads();
  const key = "/api/feedback/status";
  await first.mutate(key, "private", { revalidate: false });
  expect(first.cache.get(key)?.data).toBe("private");
  expect(second.cache.get(key)).toBeUndefined();
  vi.stubGlobal("document", { hidden: true });
  expect(first.isPaused()).toBe(true);
  vi.stubGlobal("document", { hidden: false });
  expect(first.isPaused()).toBe(false);
  expect(first.revalidateOnFocus && first.revalidateOnReconnect).toBe(true);
  const expired = new Error("auth");
  const retries = first.shouldRetryOnError;
  expect(typeof retries === "function" ? retries(expired) : retries).toBe(false);
  const pending = first.mutate(key, Promise.resolve("late"), { revalidate: false });
  first.onError(expired, key, first);
  await pending;
  expect(first.cache.get(key)?.data).toBeUndefined();
});

it("keeps a single timeline snapshot across pages and searches, including late completions", async () => {
  let head!: ReturnType<typeof useTimeline>;
  let expanded!: ReturnType<typeof useTimeline>;
  let search!: ReturnType<typeof useTimeline>;
  const { cache, mutate } = ownerReads(() => {
    head = useTimeline(messageQuery({ q: "retired" }), 1, 0);
    expanded = useTimeline(messageQuery({ q: "retired" }), 4, 0);
    search = useTimeline(messageQuery({ q: "current" }), 1, 0);
  });
  const page = { messages: [], nextCursor: null, pages: 1 };
  head.replace(page);
  const [key] = [...cache.keys()];
  expect(key).not.toContain("retired");
  expanded.replace({ ...page, pages: 4 });
  expect([...cache.keys()]).toEqual([key]);
  expect(cache.get(key)?.data.data.pages).toBe(4);
  const late = lateResult();
  const pending = mutate(key, late.promise, { revalidate: false });
  search.replace(page);
  late.resolve("retired");
  await pending;
  expect([...cache.keys()]).toEqual([key]);
  expect(cache.get(key)?.data).toEqual({ body: messageQuery({ q: "current" }), data: page });
});

it("expires the current page on rejected Hub writes, without signing out for unsupported commands", async () => {
  const target = new EventTarget();
  const first = ownerReads();
  const key = "hub:timeline";
  await first.mutate(key, "private", { revalidate: false });
  const expire = vi.fn(() => first.unload({ revalidate: false }));
  target.addEventListener(ownerExpired, expire);
  vi.stubGlobal("window", target);
  const broadcast = vi.fn();
  vi.stubGlobal("BroadcastChannel", broadcast);
  const request = vi.spyOn(globalThis, "fetch");
  request.mockResolvedValueOnce(Response.json({ code: "unsupported" }, { status: 403 }));
  await expect(hubRequest("pin", "{}")).rejects.toThrow(/^unavailable$/);
  expect(first.cache.get(key)?.data).toBe("private");
  expect(expire).not.toHaveBeenCalled();
  const late = lateResult();
  const pending = first.mutate(key, late.promise, { revalidate: false });
  request.mockResolvedValueOnce(Response.json({}, { status: 403 }));
  await expect(hubRequest("review", "{}")).rejects.toThrow(/^auth$/);
  expect(expire).toHaveBeenCalledOnce();
  expect(broadcast).not.toHaveBeenCalled();
  late.resolve("late");
  await pending;
  expect(first.cache.get(key)?.data).toBeUndefined();
});

it("still clears the current tab when cross-tab notifications are unavailable", () => {
  const target = new EventTarget();
  const end = vi.fn();
  target.addEventListener("deputy:sign-out", end);
  vi.stubGlobal("window", target);
  vi.stubGlobal("BroadcastChannel", undefined);
  notifySignOut();
  expect(end).toHaveBeenCalledOnce();
});

it("stops a multi-page timeline refresh when the view goes away during a request", async () => {
  const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ messages: [], nextCursor: "older" }));
  await expect(loadTimeline(messageQuery({}), 3, undefined, () => false)).rejects.toMatchObject({ name: "AbortError" });
  expect(request).toHaveBeenCalledOnce();
});
