// Only real dashboard targets may cross a login. Ledger IDs come from the broker, item tools,
// Google grant health and machine health. Fragments can contain OAuth tokens on unrelated pages.
const SECTION = /^#(?:connections|models|t3|google|slack|digest|items|inbox|feedback)$/;
const ITEM = /^#itm_(?:(?:google_)?[0-9a-f]{16}|machine_[a-z0-9][a-z0-9_-]{0,31}_[0-9a-f]{10})$/;

export function dashboardFragment(hash: string): string {
  return SECTION.test(hash) || ITEM.test(hash) ? hash : "";
}

export function loginDestination(next: unknown): string {
  if (typeof next !== "string") return "/";
  if (next === "/hub") return next;
  if (next === "/dashboard" || next.startsWith("/dashboard#")) {
    return "/dashboard" + dashboardFragment(next.slice("/dashboard".length));
  }
  return /^\/s(?:\/[\w-]{1,200})?$/.test(next) ? next : "/";
}

/** Read the current hash at submission time. Browsers never send it in the page request. */
export function browserDestination({ pathname, hash }: Pick<URL, "pathname" | "hash">): string {
  return loginDestination(pathname === "/dashboard" ? pathname + hash : pathname);
}
