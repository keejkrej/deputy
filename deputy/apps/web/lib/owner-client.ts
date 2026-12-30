export const ownerExpired = "deputy:sign-out";

export function expireOwnerSession() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(ownerExpired));
}

// A rejected request expires only this page. Only a confirmed browser logout
// should notify other tabs that their cookie is no longer valid.
export function expireIfUnauthorized(response: Response) {
  if (response.status !== 401 && response.status !== 403) return false;
  expireOwnerSession();
  return true;
}
