import type { Store } from "../store";
import { getGoogleGrant, googleConfigured, type GoogleService } from "./oauth";

export const gmailLabel = () => process.env.DEPUTY_GMAIL_LABEL?.trim() || "Deputy";

export interface PollStatus {
  lastPolledAt?: string;
  error?: string;
}

export const pollKey = (service: GoogleService, account: string) => `google-poll/${service}/${account}`;

export async function getGoogleStatus(store: Store) {
  const grant = await getGoogleGrant(store);
  async function status(service: GoogleService) {
    const poll = grant?.services.includes(service)
      ? (await store.get<PollStatus>(pollKey(service, grant.account)))?.value : undefined;
    return { lastPolledAt: poll?.lastPolledAt ?? null, error: poll?.error ?? null };
  }
  return {
    configured: googleConfigured(),
    status: grant?.status ?? ("not_connected" as const),
    services: grant?.services ?? [],
    expiresAt: grant?.expiresAt ?? null,
    refreshExpiresAt: grant?.refreshExpiresAt ?? null,
    calendar: await status("calendar"),
    gmail: await status("gmail"),
    gmailLabel: gmailLabel(),
  };
}
