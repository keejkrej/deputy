import {
  ACCOUNT_ID_PATTERN, AccountError, linkedAtSchema,
  type AccountHandlers, type AccountHost, type AccountState,
} from "../agent/lib/t3/account-contract.ts";
import { ACCOUNT_LOOKUP_MS } from "../agent/lib/t3/account-timeouts.ts";
import { credentialStore, type Credentials } from "./credentials.ts";
import { createOAuth, type Challenge } from "./oauth.ts";
import { createDirectory, managedMcpUrl } from "./session.ts";

interface LoginOptions {
  dataDir: string;
  encryptionKey: Buffer;
  clerkPublishableKey: string;
  cliOAuthClientId: string;
  relayUrl: string;
  /** A local trial may narrow access to one explicitly chosen target. */
  allowEnvironment?: (id: string) => boolean;
  fetchFn?: typeof fetch;
  now?: () => number;
}

export async function createT3Login(options: LoginOptions) {
  const now = options.now ?? Date.now;
  const fetchFn = options.fetchFn ?? fetch;
  const oauth = createOAuth({ ...options, now, fetchFn });
  const store = credentialStore(options.dataDir, options.encryptionKey);
  let credentials = store.read();
  let challenge: Challenge | undefined;
  const list = createDirectory(options.relayUrl, fetchFn);
  let hosts = new Map<string, { state: AccountHost; mcpUrl: string }>();
  let listedAt: number | undefined;
  let closed = false;
  let accountRevocationPending = false;
  let trialCleanupIncomplete = false;

  // This service is the single writer for a private data directory. Serialize device-code
  // redemption, rotating refresh tokens, fresh directory lookups and logout.
  let tail = Promise.resolve();
  function locked<A>(operation: () => Promise<A>): Promise<A> {
    const next = tail.then(async () => {
      if (closed) throw new AccountError("unavailable");
      try { return await operation(); }
      catch (error) { throw error instanceof AccountError ? error : new AccountError("unavailable"); }
    });
    tail = next.then(() => undefined, () => undefined);
    return next;
  }

  function persist(state: Credentials) {
    store.save(state);
    credentials = state;
    return state;
  }

  function release() {
    challenge = undefined;
    credentials = undefined;
    listedAt = undefined;
    hosts.clear();
  }

  async function signOut() {
    const current = credentials;
    // A storage failure must not be reported as a successful local sign-out.
    store.clear();
    release();
    if (!current) return;
    try {
      // We can revoke the grant issued for our own device-code flow even if
      // userinfo refused it. A rotated grant must match the bound account first.
      if (current.accountId && !current.verified) throw new AccountError("unavailable");
      await oauth.revoke(current.grant);
      accountRevocationPending = false;
    } catch {
      // Local sign-out succeeded. We cannot confirm removal at the issuer.
      accountRevocationPending = true;
      trialCleanupIncomplete = true;
    }
  }

  async function authenticated(rotate = false) {
    let current = credentials;
    if (!current) throw new AccountError("signed_out");
    try {
      if (rotate || current.grant.expiresAt <= now() + (current.grant.refreshToken ? 60_000 : 0)) {
        const grant = await oauth.refresh(current.grant);
        // Persist a rotated refresh token before the next request can fail. The new
        // access token is unusable until the issuer has confirmed the same subject.
        current = persist({ ...current, grant, verified: false });
      }
      if (!current.verified || !current.accountId) {
        const accountId = await oauth.accountId(current.grant);
        if (current.accountId && accountId !== current.accountId) throw new AccountError("account_changed");
        current = persist({ ...current, accountId, verified: true });
      }
    } catch (error) {
      if (error instanceof AccountError && ["expired", "denied", "account_changed"].includes(error.code)) {
        await signOut();
      }
      throw error;
    }
    return current.grant.accessToken;
  }

  async function discover() {
    const token = await authenticated();
    const records = await list(token).catch(async (error: unknown) => {
      if (!(error instanceof AccountError && error.code === "expired")) throw error;
      return list(await authenticated(true));
    });
    const next: typeof hosts = new Map();
    const seen = new Set<string>();
    for (const { environmentId: id, label, endpoint, linkedAt } of records) {
      if (seen.has(id)) throw new AccountError("denied");
      seen.add(id);
      const mcpUrl = managedMcpUrl(endpoint);
      if (!mcpUrl || !ACCOUNT_ID_PATTERN.test(id) || !linkedAtSchema.safeParse(linkedAt).success) continue;
      const state: AccountHost = { id, name: label.slice(0, 256), linkedAt, online: null, access: "unknown" };
      next.set(id, { state, mcpUrl });
    }
    hosts = next;
    listedAt = now();
  }

  function snapshot(): AccountState {
    if (credentials?.accountId && credentials.verified) {
      return {
        state: "signedIn", accountId: credentials.accountId,
        hosts: Array.from(hosts.values(), host => ({ ...host.state })),
      };
    }
    if (!challenge || challenge.expiresAt <= now()) {
      challenge = undefined;
      return accountRevocationPending ? { state: "signedOut", accountRevocationPending: true } : { state: "signedOut" };
    }
    return {
      state: "pending", verificationUrl: challenge.verificationUrl, userCode: challenge.userCode,
      expiresAt: new Date(challenge.expiresAt).toISOString(),
      pollAfterSeconds: Math.max(1, Math.ceil((challenge.nextPoll - now()) / 1000)),
    };
  }

  async function status() {
    if (credentials && (!credentials.verified || listedAt === undefined || listedAt + 60_000 <= now())) {
      await discover();
    }
    return snapshot();
  }

  function assertAccount(accountId: string) {
    if (!credentials) throw new AccountError("signed_out");
    if (accountId !== credentials.accountId) throw new AccountError("account_changed");
  }

  const handlers: AccountHandlers = {
    status: () => locked(status),
    start: () => locked(async () => {
      if (credentials) return status();
      if (!challenge || challenge.expiresAt <= now()) challenge = await oauth.begin();
      return snapshot();
    }),
    poll: () => locked(async () => {
      if (!challenge) return status();
      try {
        const grant = await oauth.poll(challenge);
        if (grant) {
          challenge = undefined;
          persist({ grant, verified: false });
          await discover();
        }
      } catch (error) {
        if (error instanceof AccountError && ["expired", "denied"].includes(error.code)) challenge = undefined;
        throw error;
      }
      return snapshot();
    }),
    cancel: () => locked(async () => {
      challenge = undefined;
      if (credentials && !credentials.accountId) await signOut();
      return snapshot();
    }),
    devices: () => locked(async () => {
      if (credentials) await discover();
      return snapshot();
    }),
    resolveMcpTarget: ({ accountId, environmentId }) => {
      const deadline = now() + ACCOUNT_LOOKUP_MS;
      const checkSelection = () => {
        if (now() >= deadline) throw new AccountError("timeout");
        assertAccount(accountId);
        if (options.allowEnvironment && !options.allowEnvironment(environmentId)) throw new AccountError("denied");
      };
      return locked(async () => {
        // Never trust a cached device URL. The account may have unlinked the host,
        // re-enrolled it or changed the selected target while we waited.
        checkSelection();
        await discover();
        checkSelection();
        const host = hosts.get(environmentId);
        if (!host) throw new AccountError("not_found");
        return { mcpUrl: host.mcpUrl, linkedAt: host.state.linkedAt };
      });
    },
    disconnect: ({ accountId }) => locked(async () => {
      if (!credentials && !challenge) return snapshot();
      assertAccount(accountId);
      await signOut();
      return snapshot();
    }),
  };

  return {
    handlers,
    close: ({ revoke = false } = {}) => locked(async () => {
      closed = true;
      // Local trials must revoke a redeemed grant even if verification or discovery failed.
      if (revoke && credentials) await signOut();
      else release();
      // An earlier sign-out may have cleared storage without confirming revocation.
      if (revoke && trialCleanupIncomplete) throw new AccountError("unavailable");
    }),
  };
}
