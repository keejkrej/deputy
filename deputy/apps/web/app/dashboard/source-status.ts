import type { Dashboard } from "../../lib/dashboard";

/** Match the warning on Work to the action available in Sources. */
export function googleIssue(google: Dashboard["google"], now: string) {
  if (!google.configured && google.services.length) return "Check setup";
  if (google.status === "needs_reauth" || (google.refreshExpiresAt && Date.parse(google.refreshExpiresAt) <= Date.parse(now))) {
    return "Reconnect";
  }
  if (google.calendar.error || google.gmail.error) return "Check sync";
  return null;
}
