# Deputy

**Deputy is an independent, unofficial client based on [T3 Code](https://github.com/pingdotgg/t3code). T3 Tools, Inc. has no affiliation with Deputy and does not endorse or maintain it.**

Deputy tracks work for one owner. During the pilot, you talk to Deputy in one chat, review proposed T3 Code tasks and decide which to run. Railway hosts the web app, [Eve](https://eve.dev/docs/guides/deployment/self-hosting) and the work ledger.

For a first run see [Local development](#local-development). For hosting see [Deploying on Railway](#deploying-on-railway). Replace `https://deputy.example.org` in the examples with your own HTTPS origin.

## First sign-in

1. Open the dashboard and select **Sign in with Railway**. Use the same Railway account that owns this deployment. Approve identity access in the same browser within ten minutes.
2. The dashboard, Hub and T3 Connect work without a Deputy API key. For chat and routine agent work, [enable a model](#deputy-models) first. Ask “Which machines are connected? Please only list them.” An empty list is normal on a fresh deployment.
3. [Sign in to T3 Connect](#t3-connect) to discover your devices and authorize each one you want Deputy to use. [Google](#google-calendar-and-gmail) and [Slack](#slack) are optional and have separate permissions.

Railway login requests only [`openid`](https://docs.railway.com/integrations/oauth/scopes-and-user-consent). Deputy verifies the signed identity against a single configured Railway user ID. No project, workspace or offline access is requested. The chat and dashboard share a secure, HTTP-only eight-hour cookie. Use the account menu to sign out.

## One chat on web and Android

Open **chat** and ask “What needs me, and what would you do next?” Deputy checks open work, summarizes results and can propose several independent T3 actions together. Web and the [Android app](apps/mobile/) share one ongoing text chat per owner through `POST /eve/v1/chat/primary`. Opening chat sends no message. The Hub, connections and settings stay on the web.

Eve's default idle timeout is 30 full days from creation or the end of the last turn. Chat cannot time out while a turn is open, including while a decision is pending. After that timeout or an explicit `/end` control, the next access opens one fresh chat history for both clients. Older turns and their rolling summary may be unavailable. Approved preferences, open work and the deployed profile snapshot are stored independently and carry over.

In the Android app, tap **Sign in with Railway**. Your system browser reuses your Deputy sign-in or opens Railway. Select **Continue to Deputy** to return to the same chat. Only continue if you started sign-in from the app. Android can read and send messages and approve proposals for 30 days. A new Android sign-in replaces the previous one. To revoke access, choose **Sign out of Android** in the web account menu.

Deputy keeps its existing Railway callback. The app uses [PKCE with S256](https://www.rfc-editor.org/rfc/rfc7636) and a fixed Android callback. The browser returns a single-use authorization code valid for 90 seconds. The app exchanges it with its own verifier over HTTPS and keeps the resulting chat credential in secure storage.

### Review proposed work

1. Check each start or follow-up, including the target, complete message, model policy and access level. **Full access** allows commands and edits without further prompts. A device grant establishes capability only.
2. Select the actions to run and choose **Approve selected**, or **Skip all**. Unselected actions are skipped. Optional feedback explains skips. Dependent work waits for a verified result and another decision.
3. Check Deputy's receipts. A start or text follow-up needs its own [signed-in approval](agent/lib/owner-approval.ts), even for Supervised work. Each approval is single-use, bound to the exact proposal and destination, and expires 24 hours after proposal creation. Typed replies and previous decisions cannot authorize calls. An approved call can still fail. Check T3 before retrying uncertain deliveries.
4. Deputy checks confirmed runs in the background. Return to chat for results, failures and next choices. A completed run needs review. Pending questions and permissions stay in the original T3 thread. Use T3's native `request_secret` card or complete a credential step locally. Never paste secrets into chat.

**Pending launches from before the Full Access update.** An older card can still show Supervised. If you try to approve it, Eve withdraws the proposal without starting a thread or retrying. Ask Deputy for a fresh proposal and check the access level before approving it.

Incoming messages, manual ingest, schedules and the daily digest can surface work for review. They cannot start T3 threads or send follow-ups. Synced Hub history and its optional WhatsApp reviews do not create tasks. You can still [start a thread directly](#start-work-and-check-the-reply) from the web dashboard.

### What carries over

- **Current work.** Eve [summarizes older context](agent/agent.ts) as the conversation grows. At each owner turn, [fresh work references](agent/memory/work.ts) flag up to eight open items, prioritizing decisions and blockers. Deputy can look up the ledger and read relevant T3 results on demand. A summary never grants permission.
- **Preferences.** Ask “What have you saved about how I work?” or request a correction. Deputy proposes one [preference change](agent/lib/personal-memory.ts) at a time. Each save, replacement or removal needs its own approval. Feedback alone saves nothing as a preference. Up to 24 short notes are stored encrypted and recalled in owner chat. Forgetting a note removes it from future preference recall without deleting earlier messages or approval records.
- **Historical profile.** Builds use an empty snapshot by default. A private deployment can opt into a [separate memory repository](#private-memory). Current instructions and approved corrections take precedence over older notes.

### Feedback on Deputy

Open **Dashboard → Feedback** or tell Deputy what slowed you down. For example, “Record that the connection status stays stale after reconnecting.” During owner chat Deputy can also [notice recurring friction](agent/skills/feedback/SKILL.md) and add a short observation to an existing thread. Keep private details out. Entries are stored as plain text and may enter the configured model's context when Deputy reads them. They grant no permissions and never become approved preferences.

**Cloud work publishes code to a public repository.** Use only feedback safe to make public. Choose **Submit to cloud** to report a bug or feature. Include an example and the expected behavior. Open **Agent conversation** on the report to see handoffs, checks and questions as they arrive. A placeholder such as “test” prompts for details without starting a coding job.

The [owner form](apps/web/app/api/feedback/route.ts) sends `submitToCloud: true` only for **Submit to cloud**. Choose **Save only** to keep a report on the private board. **Save feedback** on an older form or with cloud work disabled also saves without queuing a job. If an explicit cloud submission is interrupted, Eve recovers it from the private board. Saved-only reports and chat observations stay off the queue until you request a run. Submitting the same title and details again reuses the thread and cannot start a second job. Check its status and choose **Run in cloud** for an eligible older report. If the thread is closed, describe what changed in a new report.

**T3 Code.** Choose **Ask T3 in chat** and send the editable message, or ask Deputy directly to use T3. Preparing the proposal reserves the issue for T3 if the cloud worker hasn't claimed it. Check the target, task and mode before approving. Every start and follow-up still needs your approval and uses a connected subscription. Deputy follows the confirmed run. A completed run or draft PR leaves verification, merge and deployment to you.

#### Cloud factory setup and limits

This adapts [Eve Board Factory](https://github.com/vercel/eve/tree/main/apps/templates/eve-board-factory-template) to the [private Board](agent/lib/factory-board.ts) on Railway. Private [Board tasks](agent/lib/factory-tasks.ts) track triage, implementation, checks, review and publication. There is no general Board sync to GitHub or Slack. The cloud path works while your devices are offline.

1. If upgrading an existing queue, follow [the migration and rollback guide](docs/factory.md) first. Enable the [Deputy model](#deputy-models) and set `DEPUTY_CLOUD_FACTORY=1` on the owner-configured Railway service. Leave it unset to disable cloud intake and processing.
2. The [workflow](../.github/workflows/deputy-factory.yml) and [identity checks](apps/web/lib/github-workflow.ts) are pinned to this public repository and its main branch. A fork needs its own audited repository bindings. Set the Actions repository secret `DEPUTY_FACTORY_URL` to the HTTPS origin of your Deputy deployment, without a path. GitHub authenticates with a short-lived OIDC identity. Keep model keys in Deputy.
3. Enable Actions and **Allow GitHub Actions to create and approve pull requests**. The workflow only creates draft PRs. Protect the main branch and review any changes to the workflow and runner before merging.
4. Use **Run workflow** with `self_test` checked to verify identity and run the offline suite on unchanged source. This claims no feedback, sends no model prompt and publishes nothing. `modelReady` reports whether Deputy could load a configured model. An unchecked manual run can pick up real work.

**New starts.** With cloud work enabled, `DEPUTY_FACTORY_DISPATCH=paused` accepts submissions and repairs the queue without starting new work. Use `triage` for new triage only. Set `active` or leave the mode unset to allow both triage and runner claims. Existing jobs can finish in all three modes.

**Timing and cost.** Eve [checks for one report](agent/schedules/cloud-factory.ts) every minute. A GitHub-hosted runner checks for one actionable report every ten minutes. GitHub can delay runs. The [queue](agent/lib/cloud-queue.ts) allows five triage starts and, separately, five runner claims per UTC day. Manual retries count. Reports above either limit wait in their current queue until the next UTC day. A delayed job can start triage one day and use a runner slot the next.

Each phase uses at most one paid [model call](agent/lib/cloud-models.ts) with fresh context and no automatic model retries. A complete attempt can use four calls for triage, file selection, editing and independent review. Provider and hosting costs still apply. The workflow uses [standard GitHub-hosted runners, free in public repositories](https://docs.github.com/en/billing/concepts/product-billing/github-actions). Idle polls still start a workflow. Disable the workflow as well as the Railway flag to stop polling.

**Privacy and review.** The selected model can receive the report, triage summary, eligible file names, selected source and a diff with check results. This workflow excludes chat history, Hub messages and the owner's profile snapshot. The board and handoffs stay private. Branch names are random and PR metadata omits the original report. Generated changes, test fixtures and workflow logs are public. Screening is best effort and a change could reveal information from a report. The worker can propose up to 20 edits to TypeScript, TSX, CSS or Markdown under `deputy/agent/`, `deputy/apps/web/` and `deputy/test/`. Agent and web type checks and Vitest run in a disposable offline container with an empty profile snapshot. After passing checks and independent review, the publisher can open a draft PR. It never approves, merges or deploys the change.

**Recovery.** Read the latest handoff. If `main` advanced before publication, choose **Retry in cloud** to work against the new source. A runner claim expires after 30 minutes. If publication is uncertain, Deputy blocks another cloud or T3 run even after expiry. Check GitHub for a draft and recent `deputy/factory-*` branches before dismissing the report.

## Dashboard

**Work** shows decisions first, followed by results ready for review and tasks in progress. On a phone, use the view picker below the header. Open **Activity** for WhatsApp reviews, the daily digest and recent events. A review can cover several messages. Imported history in **Hub** does not create tasks or events.

**Sources** lists imports and configured services. Choose **Add connection** to set up Google or Slack. Use **Refresh dashboard** to update Work, Activity or Sources without losing drafts in another view. Chat can check connection status. Manage access on the signed-in web dashboard under **T3 Code** or **Google**.

## Deputy models

1. Sign in as the owner and open **Dashboard → Deputy models**. Enter your OpenAI API key in `OPENAI_API_KEY` or your Anthropic API key in `ANTHROPIC_API_KEY`. **Save key** stores it encrypted in the ledger. Keep it out of chat, Git, CI and service variables. T3 uses its own connections.
2. Choose **Test key** to list available models. The suggested defaults are OpenAI `gpt-6.3-astra` with Low effort and Anthropic `claude-opus-5-6` with Low effort. Choose an available model if the default is missing. Saving and testing send no prompts and leave paid use off on first setup.
3. **Enable paid use** authorizes direct calls to the selected provider for chat, routine work, eligible new WhatsApp reviews and [cloud feedback](#cloud-factory-setup-and-limits) when enabled. Only **Switch model** changes the active choice. **Pause** stops new paid calls. Replacing or removing the active key clears the selection.

**WhatsApp reviews.** For [synced WhatsApp messages](#sync-mac-history-to-railway) sent after enablement, Deputy waits for 15 minutes of quiet in an exchange. It can send up to 12 related incoming messages per review, clipped to 2,000 characters each, at most once per minute. Masking is best effort. Reviews skip older history, paused periods, IMAP mail and Gmail. Open **Message details** for the private summary. These reviews have no tools and cannot reply or start T3 work.

**If reviews pause**, correct the provider's billing, key permissions or model access. Use **Resume reviews** or **Switch model** while paid use is still active to retry confirmed rejections. Pausing and re-enabling starts with new arrivals. Deputy backs off on confirmed rate limits and leaves unconfirmed calls alone to avoid duplicate charges.



## T3 Connect

Sign in once to discover your T3 Connect devices. Authorize only the machines you want Deputy to use. Deputy looks up each machine's managed address automatically. You don't need a gateway machine, links between hosts or any URLs to paste.

**Why does T3 ask again?** Railway sign-in identifies Deputy's owner. Deputy uses T3's CLI sign-in flow to read your device directory. In the [T3 version Deputy uses](#t3-client-source-and-attribution), that credential cannot open an interactive T3 session. **Needs authorization** means Deputy needs T3's [outside-agent permission](https://t3.codes/docs/outside-agents) for that machine. Leave the host's **Require approval for new devices** setting as it is.

1. In **Dashboard → T3 Code**, choose **Sign in to T3 Connect**. Leave the dashboard open and select **Open T3 verification**. On the T3 site, enter the short code shown in Deputy and approve the sign-in you just started. If the timer expires, cancel and start again. Keep codes out of chat. Never copy a browser cookie, CLI session or access token to Railway.
2. **Your devices** loads automatically. Discovery reads the account directory without contacting hosts or requesting approvals. If a machine is missing, sign in to the same account on it, enable [T3 Code → Settings → Sharing & access → T3 Connect](https://t3.codes/docs/remote-access) and select **Refresh** in Deputy. Keep the target machine awake with T3 running. Use T3's background service for unattended work.
3. Select a device marked **Needs authorization**. Check the environment ID if names match. Choose **Authorize Full access** only on a device you trust for work that can run commands and edit files without asking each time. T3's grant also includes [settings and source-control write permissions](#permissions-and-renewal).
4. On T3's approval page, verify the device, choose **Full access** and approve within ten minutes. T3 may show other levels. Deputy requires Full access for a new grant. Finish in the browser signed in to Deputy, even if the target is another computer. Deputy registers the Railway callback `https://deputy.example.org/eve/v1/t3/callback` automatically.
5. Look for **Device authorized for Full access.** Select the device again if its projects did not load. **Authorized** means a grant is on file. **Ready** after project loading confirms the host responded. If it is offline, start T3 there and choose **Retry loading projects**.

The saved level applies to future dashboard launches on that machine. Existing **Supervised** grants keep working at that level until expiry or revocation. To upgrade one, select **Authorize Full access** and approve Full access in T3. Installing this version leaves grants, host settings and running threads unchanged.

### Start work and check the reply

1. Choose **Scratch (no project)** on the selected device. With **Prompt** empty, select **Use test prompt** to fill it with “Reply with READY. Do not use tools or change files.” Review the text and select **Start full-access thread** once. An existing Supervised grant shows **Start supervised thread** instead. This button starts a real thread directly with the host's model provider, without another chat approval.
2. In the same tab, select **Check reply** and look for `READY`. If it is still running, check again in a moment. Deputy verifies the original run ID before showing a reply. Use **Open in T3 Code** for a truncated or unavailable answer, a newer run or an approval request.
3. Open **Work** to see the thread. Deputy checks the status of confirmed runs automatically. A completed run still needs review. You can also ask Deputy in chat to summarize a thread on the named machine.

For repository work, select an existing project. Each launch creates an ordinary top-level T3 thread, separate from T3's native subagent hierarchy. T3 chooses the workspace using the project's settings, including worktrees. With Full access, T3 can run project and worktree setup commands automatically. Review those settings before starting work.

**Model selection.** Deputy checks the target host's live catalog and access level. An approved explicit choice takes precedence over a saved project model. Resolve an unavailable selection in T3 before launching. Without a selection, Deputy tries Astra then Opus. It skips exhausted options when T3 reports applicable limits. A listed model may still have no quota.

The [delegation guide](agent/skills/t3-delegation/SKILL.md) pairs each provider with three levels of work. Routine tasks use Low and normal work uses High on either model. Complex work uses Astra Persistent or Opus High with Ultracode. Ultracode requires advertised support and approved Full access. Supervised Opus stays at High. Check the launch receipt for limitations.

**Unconfirmed launch.** Check the target in T3 first. If you still need to retry, wait for the displayed delay and resubmit the exact same prompt for the same project, device and mode in the same tab. Deputy reuses the request ID for up to 30 minutes and keeps the last 16 pending requests. A different tab, lost tab storage, a changed prompt or a later retry can create another thread. Resolve any uncertainty before renewing or upgrading access. Deputy blocks replaying an unconfirmed request under a new grant.

**Chat and background work.** Deputy proposes Full Access for new threads on machines where you've already granted it. Ask for Supervised to limit a task. Deputy also uses Supervised when the device grant or a safety constraint requires it. It checks available models in the same mode it proposes. [Approve each start or follow-up in chat](#review-proposed-work). Within the approved task, Full Access lets the worker run routine commands and edits without asking each time. This policy leaves device grants and existing thread permissions unchanged. Background checks never send instructions to T3.

**Follow-up messages.** Approve each send in a live owner chat. The requested mode must match the thread's current mode. The thread must be idle, writable and unarchived, in default interaction mode with no pending requests. Handle approvals and questions in the original T3 thread. For credentials use T3's native `request_secret` card or complete the step locally. Never type secrets into Deputy chat or Slack.

### Permissions and renewal

The [directory client](t3-connect/session.ts) uses T3's published client code and a separate server sign-in with `openid`, `profile`, `email` and `offline_access`. It only looks up managed devices. [Device authorization](agent/lib/t3/account-grant.ts) grants `orchestration:read` and `orchestration:operate` on one host. Full access also grants `settings:write` and `source-control:write`. Deputy verifies the host's identity and limits [MCP operations](agent/lib/t3/account-mcp.ts) to project and thread work. For read-only access use [Advanced MCP access](#advanced-mcp-access).

**Renew access.** The directory client refreshes its own sign-in when possible. [Outside-agent grants normally last 30 days](https://t3.codes/docs/outside-agents) and need fresh consent. Select the device to see the expiry. Choose **Renew Full access** and approve **Full access** in T3. If the grant expired, the device was added back or the form is out of date, reload Deputy and choose **Authorize Full access**. Deputy requests revocation of the previous grant after a successful replacement. If renewal fails, the previous grant may still be active.

**Disconnect.** Signing out of Deputy leaves T3 connected. To remove one device's grant, revoke it on that host under **T3 Code → Settings → Sharing & access**. To remove the account or switch accounts, select **Disconnect → Disconnect account** in Deputy. Deputy clears the connection and requests revocation of its account and device grants. If the dashboard says **Signed out** with a warning, check your T3 account for an active Deputy sign-in and revoke any remaining grants on the affected devices. If Deputy couldn’t confirm sign-out, reload the dashboard to check the connection. Manually added MCP grants stay connected.

### Advanced MCP access

Use **Advanced MCP access** for a separate manual connection, such as a read-only integration. Copy that machine's **MCP URL** from **T3 Code → Settings → Sharing & access**, or run `t3 mcp url --json` there. Enter a short label such as `work` and the managed `https://prod-<16 hex>.t3coderelay.com/mcp` URL in Deputy. Select **Continue to T3** and approve within ten minutes in the same signed-in browser. Choose **Supervised** to launch coding tasks or **Read only** for inspection. This optional route can also reach linked environments by ID.

[Individual MCP grants last 30 days](https://t3.codes/docs/outside-agents). A daily check from 07:30 Berlin time opens a `waiting_owner` item when fewer than five days remain or T3 rejects the token. In **Dashboard → T3 Code**, pick **Renew access** on the machine to authorize again. **Replace URL** requires confirmation and a new approval. **Forget** removes Deputy's saved access. Revoke the grant separately in T3 under **Settings → Sharing & access**.

For tracked work on a directly connected **manual** MCP machine with event support, Deputy subscribes to `thread.run_settled`. Signed events arrive at `POST /eve/v1/t3/events/:label`. Deputy renews the short leases and checks thread state with T3 before following up. Set `DEPUTY_T3_EVENTS=false` to disable these subscriptions. Status checks for confirmed T3 Connect and manual MCP runs continue independently, without a model call. Older links alone do not enable monitoring. A plain-text question may appear as a result to review if T3 reports no pending input.

## Message hub

For an existing installation with custom channel identifiers, set `DEPUTY_HUB_AREA_ALIASES` on both the app and collector. Use three distinct lowercase ASCII words of 2–32 letters each, comma-separated. For example, `studio,lab,team` maps to Work, Research and Projects respectively. Keep real identifiers private.

In your signed-in chat, ask “What's come in from the Hub, and which tasks would you propose?” With sync and a paid Deputy model enabled, [the overview](agent/tools/hub_recent.ts) counts active synced WhatsApp and IMAP discussions by area over the rolling 30-day window. You can narrow it to a source or area. Counts include unreviewed traffic and imported history. Earlier Archive markers can exclude an exchange even after the web view regroups it. A new reply can resurface a discussion while its older archived messages stay hidden.

The overview samples up to five existing WhatsApp reviews from the current uninterrupted paid period across areas. Both message and arrival times must follow enablement. These summaries can repeat source wording. Masking is best effort. The lookup runs no new reviews and includes no IMAP summaries.

### Reading an excerpt in chat

1. The server checks its private SQLite mirror and prepares up to four choices. Only metadata about each choice goes into the overview, including source, area, time, size and model. The lookup never opens your live accounts or loads attachments.
2. Choose a specific exchange in a follow-up message. Review the separate [excerpt request](agent/tools/hub_excerpt.ts) and select **Allow excerpt** or **Skip**. A typed answer alone cannot release text. Each choice expires after ten minutes. Changes to the exchange, access or selected model can require a new overview.
3. Approval shares up to five recent messages from that one exchange, at most 1,600 characters after best-effort redaction, with the selected API model in the ongoing chat. This can include older synced WhatsApp text or IMAP Inbox mail excluded from automatic reviews. Long lines, quoted replies and sensitive material may be omitted. Excerpts and summaries can remain in chat history beyond the Hub's 30-day window. Sharing an excerpt never approves a T3 action.

Open **Hub** from chat or the dashboard. **All channels** shows active discussions across all work areas. Use **Search messages** to find a chat, sender or phrase. Choose a channel or use **Filters** to narrow the results.

Select a timestamp to see **Message details**, including source and delivery status. Use **Read more**, **Show all … messages** or an IMAP subject to read the originals. The panel opens on the right and fills the screen on phones.

On desktop, hover over a bubble to reveal **…**. Choose **Change channel** to move that message in the hub. Related replies may appear with it. For IMAP threads with several messages, choose **… → View thread**, select the message's timestamp, pick a channel and choose **Save channel**.

Open **Archive** below the channels or in the mobile channel picker to see lower-priority discussions across all four channels. Choose **… → Archive** to set aside a whole exchange and **… → Restore** to bring it back. A new reply can also restore it. Archiving skips pending WhatsApp reviews but cannot recall a sent request. The channel label, source chat, broker delivery and expiry stay unchanged.

The hub hides [Gmail](#google-calendar-and-gmail) from conversations, search, filters and counts. You can still manage Google in the dashboard. An existing Gmail connection keeps its label filter and `#gmail-labeled` queue.

**Hosted review** combines the signed-in owner's [synced Mac history](#sync-mac-history-to-railway) with seven days of broker receipts. Day headings and page breaks use message time for imports and receipt time for broker discussions. Bubble timestamps show sent time. Hosted channel, Archive and WhatsApp intent changes stay on Railway. Pins and editing group defaults are local only.

**Local review** runs with `npm run dev:hub` on loopback. It keeps Beeper imports and optional IMAP mail in private SQLite for 30 days. Upload requires a separate opt-in. Both local and synced imports can automatically archive short acknowledgments and standalone X links.

**Broker delivery** runs separately. The broker batches incoming hosted Beeper messages by trigger. A batch can span several conversations even though the hub displays each conversation separately. By default, the collection window lasts 15 minutes from the trigger's oldest queued message. The next 15-minute sweep hands a batch to an unattended agent. **Delivered** means the session received the batch. Work may still be in progress.

### WhatsApp and other Beeper chats

1. Run [Beeper Server or Desktop](https://developers.beeper.com/desktop-api/) on the same machine as Deputy. For a [local trial](#local-development), keep both services on loopback. Complete sign-in and [device verification](https://help.beeper.com/en_US/quick-references/how-to-verify-a-beeper-app) in Beeper. If WhatsApp is missing, link it in Beeper first.
2. In [the local hub](http://127.0.0.1:3000/hub), open **Accounts → Beeper → Find accounts** and choose which accounts to connect. By default, Deputy starts with new incoming messages.
3. For local history, review the list of selected accounts eligible for their first import. Check **Import incoming messages from the past 30 days** to include every account on that list. Choose **Connect selected** or **Save selection**. You can also opt in later without changing accounts by checking the same box and choosing **Import history**.
4. Open **Filters** and choose **Groups** or **DMs**. For local or synced imports, choose **… → View conversation** to see the messages around the selected one. The local panel header also offers **Pin chat** or **Unpin chat**. Times use Europe/Berlin.
5. To stop importing from all accounts, choose **Disconnect → Disconnect Beeper**. Beeper stays signed in. Existing messages and queued work stay in Deputy.

Deputy checks Beeper about every ten seconds. It keeps text or an attachment label, skips outgoing messages and never downloads media or replies through Beeper. The broker deduplicates events for seven days and keeps event records for 30 days. The listener also keeps a hash of each imported message's identifiers to prevent reimports after a long outage. Queued work, items and agent sessions can retain message text longer.

### IMAP on the local Mac

Follow [IMAP setup](docs/imap.md) to bind your reader and mailbox. Start the local listener with `DEPUTY_HUB_IMAP=1 npm run dev:hub`. Check the status under **Accounts** before enabling history sync. Stop the listener and restart without the flag to stop collecting mail. Existing imports stay in the local database until expiry.

### Review a local import

The local hub keeps a rolling 30 days of incoming chats and IMAP mail, ordered by message time. Expired messages disappear from view immediately. The running listener and dashboard reads remove expired rows in batches. **Filters** shows the date range of matching messages. Open **Accounts → Beeper** to compare the requested dates, chats checked and messages imported.

A fresh Beeper installation may index only a few messages, so Deputy reads individual chat timelines. For a **Partial import**, check that Beeper is running and select **Refresh accounts** to retry unresolved chats. History is limited to what Beeper can retrieve.

In a group message's details, choose **Group default**, pick a channel and select **Save group default**. Individual corrections take priority.

**Local only** messages stay out of agent queues, including after a restart. Local rules provide the initial classification. On supported Macs, Apple Intelligence can refine eligible messages on the device. Run `DEPUTY_APPLE_TRIAGE=0 npm run dev:hub` to use rules alone.

### Sync Mac history to Railway

The optional [Mac uploader](scripts/hub-sync.ts) sends up to 30 days of incoming WhatsApp chats and verified IMAP Inbox mail to your hosted Hub. It includes readable text, names, subjects, times, classification and organization choices. Beeper and mailbox credentials, attachments, other chats and Gmail stay out of the upload. Imports bypass broker and agent queues. [Paid WhatsApp reviews](#deputy-models) require separate enablement.

1. From `deputy/` on the Mac with Node 26, start Beeper and run `DEPUTY_HUB_IMAP=1 npm run dev:hub` against the existing private store. Restart an older listener to pick up mailbox verification. Select exactly one WhatsApp identity and wait for a complete IMAP check.
2. In another terminal run `node scripts/hub-sync.ts --dry-run`. Check the counts and investigate `excluded`, `invalid` or `unverifiedImap` rows. Within ten minutes of the IMAP check, run `DEPUTY_HUB_SYNC_ORIGIN=https://deputy.example.org node scripts/hub-sync.ts --prepare` once with the verified origin, without a trailing slash. It pins the origin, store, WhatsApp identity and IMAP mailbox and creates a private bearer in `~/.config/deputy/hub-sync/config.json` (file `0600`, directory `0700`). Neither command uploads messages. For an existing private config, follow the [migration notes](docs/imap.md) before upgrading.
3. For initial provisioning, authenticate the Railway CLI and use `railway status` to verify the linked project, `deputy` service and `production` environment. In a private shell with tracing off, supply the verified `DEPUTY_OWNER_RAILWAY_USER_ID` through the environment. Pipe both independent digests to Railway. Keep the bearer on the Mac. Pin the [owner scope](agent/lib/owner-scope.ts) once and never regenerate it automatically on deployment or owner changes.

   ```sh
   set -eo pipefail
   node scripts/hub-sync.ts --digest |
     railway variable set DEPUTY_HUB_SYNC_SHA256 --stdin --skip-deploys
   node -e '
     const owner = process.env.DEPUTY_OWNER_RAILWAY_USER_ID
     if (!owner || owner.trim() !== owner) throw new Error("Check owner ID")
     const scope = JSON.stringify(["deputy:owner:v1", "railway", owner])
     process.stdout.write(require("node:crypto").createHash("sha256").update(scope).digest("hex"))
   ' | railway variable set DEPUTY_HUB_SYNC_OWNER_SHA256 --stdin --skip-deploys
   ```

4. [Deploy once](#update-the-existing-service) and verify owner sign-in. On the Mac run `node scripts/hub-sync.ts --once`, then `node scripts/hub-sync.ts --verify`. Expect `matches: true` and `invalid: 0` for the counts and content check. Run `node scripts/hub-sync.ts --watch` for updates about every 30 seconds. Keep Beeper, the local listener and watcher running and restart all three after reboot.

Replays update the same import. A message received independently by the broker can appear twice. Stopping sync or deleting a local message leaves the hosted copy until 30 days after message time. To stop new uploads, stop the watcher and remove the bearer digest from Railway, then redeploy. Queued reviews can still run. Select **Pause** in [Deputy models](#deputy-models) to stop new paid calls.

### Evaluate triage offline

This evaluator scores chat **intent**. Its legacy `channel` field accepts `requests`, `plans`, `updates`, `social` or `review`. The four work channels and discussion grouping are outside this evaluation.

Keep the private dataset outside the checkout. From `deputy/` with Node 26, run `node scripts/eval-triage.ts /path/to/dataset`. It scores the local rules and prints aggregate JSON without opening the hub, starting Eve or contacting a service. Add `--apple` to refine eligible messages with the local Mac helper (`generated/apple-triage`), or `--predictions FILE` to score a separate JSONL file of `{id,channel}` for every case.

Use one JSON object per line in each file. Match rows by unique ID across `cases.jsonl` (`{id,kind,text}`, with kind `dm` or `group`) and `references.jsonl` (`{id,channel,provenance}`). Use an intent for `owner` or `consensus` references and `null` for `unresolved`. Model consensus is provisional. Pass `--labels FILE` to override any subset with owner judgments such as `{"id":"case_a","channel":"plans","provenance":"owner"}`. Add `--owner-only` to measure agreement with the owner alone.

Coverage is the fraction scored. Unresolved cases are excluded. With no eligible labels, accuracy and macro F1 are `null`. The confusion matrix has reference rows and prediction columns. Macro F1 averages intents present on either side. The `unique` scores give equal weight to each chat kind and normalized text pair, excluding and counting pairs with conflicting references. Both views include DM and group breakdowns.

## Google Calendar and Gmail

1. In a dedicated [Google Cloud project](https://console.cloud.google.com/apis/library), enable **Google Calendar API**, **Gmail API**, or both. Configure the OAuth consent screen. If the app is in Testing, add the owner as a test user. External apps in Testing [receive seven-day refresh tokens](https://developers.google.com/identity/protocols/oauth2#expiration) for these permissions.
2. Create a [Web application OAuth client](https://console.cloud.google.com/apis/credentials). Add this exact [authorized redirect URI](https://developers.google.com/identity/protocols/oauth2/web-server).

   ```text
   https://deputy.example.org/eve/v1/google/callback
   ```

3. In the Railway service's **Variables**, set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` and deploy the changes. For Gmail, create the custom label `Deputy` in Gmail first. To choose another name, set `DEPUTY_GMAIL_LABEL` to the exact label.
4. Open **Dashboard → Google**. Select only the services you want, choose **Continue to Google** and approve read access in the same signed-in browser. Check **Last checked** after the next 15-minute poll.

| Service | Permission and behavior |
| --- | --- |
| Calendar | `calendar.events.owned.readonly` allows reading events on owned calendars. Deputy checks the primary calendar for ended, timed meetings. It skips cancelled, declined, all-day and over-20-hour events. Titles containing paper, draft or manuscript (including plurals), or matching attendee addresses, trigger a follow-up. Other meetings stay out of the digest. |
| Gmail | `gmail.readonly` grants mailbox-wide read access. Deputy filters by the chosen label and imports headers and a preview. It skips sent mail, drafts, spam and trash. It does not retrieve attachments, modify mail or send replies. Selected messages are summarized in batches after a 15-minute collection window. |

Both services start with a 24-hour window. Calendar overlaps the last successful scan by two hours and catches up in day-sized windows. Gmail history also picks up newly labeled older messages. If history expires, Deputy rescans the chosen label and skips previously imported messages. An older message that changed in another way while labeled can also appear during recovery. No Pub/Sub topic or Google webhook is required.

To test Gmail, apply the label to a received message after the first sync. Check the inbox before expecting a batched item. To customize meetings, set `PAPER_MEETING_TITLE_REGEX` or `PAPER_MEETING_ATTENDEES` (comma-separated addresses kept in Railway). A calendar invitation is only context. If there are no notes or transcript, Deputy asks for the decisions in a `waiting_owner` item. Identify the meeting and share the relevant decisions in your owner chat.

**Reconnect Google** renews the same account or adds a service. To switch accounts or remove a service, **Disconnect Google** first. Revocation affects the project's grant across the connected services. If revocation cannot be confirmed, check [Google account connections](https://myaccount.google.com/connections).

## Slack

Create a [Slack app](https://api.slack.com/apps) in one workspace. Set `SLACK_TEAM_ID` to the workspace ID and `SLACK_OWNER_USER_ID` to your member ID in Railway. Enable either direction or both.

- **Incoming tasks.** Under **App Home**, enable the Messages tab and allow users to send messages. Grant the bot `im:history`. Set `SLACK_SIGNING_SECRET` from **Basic Information** in Railway and deploy the variables before configuring **Event Subscriptions**. Enter the following request URL, let Slack verify it and subscribe to the [`message.im` bot event](https://docs.slack.dev/reference/events/message.im/).

  ```text
  https://deputy.example.org/eve/v1/slack/events
  ```

- **Private alerts and digest.** Grant the bot [`chat:write`](https://docs.slack.dev/reference/methods/chat.postMessage/). Install or reinstall the app after changing permissions. Put its **Bot User OAuth Token** in `SLACK_BOT_TOKEN` in Railway. Alerts go only to the configured owner, with a status or count and a link back to Deputy. Approve work inside Deputy or T3.

Install the app even if you only enabled incoming tasks. Deploy variable changes, then check **Dashboard → Slack**. Configured means the settings are present. Test incoming tasks by sending a short text DM to the app from the owner account. Only signed owner DMs in the chosen workspace are accepted. Bot messages, edits and channel posts are ignored.

With `eve start`, a minute job drains incoming messages and checks for pending alerts. On Railway, [Eve Workflow](agent/lib/slack/workflow.ts) handles retry waits across restarts. It allows one owner alert attempt per minute and stops after eight attempts. The item or digest holds the delivery receipt. A lost Slack response can still cause a duplicate even when Deputy reuses the message ID. Check **Dashboard → Slack** and Railway logs for errors.

Remove `SLACK_BOT_TOKEN` and redeploy to stop outgoing alerts. Pending alerts can resume if you later restore the same workspace and owner. Remove `SLACK_SIGNING_SECRET` to disable incoming tasks. Local `eve dev` does not run schedules automatically. File, Blob and older Workflow specs without rate limits use the minute job for retries.


## Deploying on Railway

### Update the existing service

Run the full build and test suite on macOS, Linux or WSL2 with Node 26.x, npm, Git and `tar`. The client uses private Unix sockets and POSIX file permissions. On Windows, use the Linux filesystem inside WSL2. The first client build needs access to GitHub's source archive service.

Run from the root of a clean Git checkout. Sign in with the [Railway CLI](https://docs.railway.com/cli/up) and confirm the project, service and environment before uploading.

```sh
cd deputy
npm ci
npm test
npm run typecheck
npm run build
npm run build:web
```

`npm test` runs Vitest and the isolated T3 client suite. `npm run typecheck` covers the agent, web app and client. `npm run build` builds the message listener, T3 client and Eve. `npm run build:web` checks the production Next build.

### Private memory

Normal builds and tests generate an empty, ignored snapshot. A release must choose exactly one memory mode. For an existing private deployment, keep using its private repository. Choosing empty memory for an update removes the previous embedded profile.

- Set `DEPUTY_PRIVATE_MEMORY_DIR` to the absolute root of a separate, trusted Git repository outside this checkout. The [snapshot script](scripts/snapshot-memory.mjs) reads committed Markdown at its current HEAD from `profile/`, `skills/`, top-level `repos/` and selected device notes. It excludes symlinks, hidden paths, local drafts and raw thread ledgers. Review those committed notes before deployment. An invalid path or an empty selection stops the release.
- For a service with no private profile, set `DEPUTY_EMPTY_MEMORY=1` instead.

From `deputy/`, set the mode and the IDs in your private shell. Stage first to inspect the package. Replace the example paths and remove the private staging copy after inspection.

```sh
export DEPUTY_PRIVATE_MEMORY_DIR=/absolute/path/to/private-notes
npm run deploy -- --stage /absolute/path/to/new-private-stage
npm run deploy -- --project "$PROJECT_ID" --service "$SERVICE_ID" --environment production --detach
```

The [uploader](scripts/railway.mjs) verifies application sources against the committed `deputy/` subtree before deployment. It uploads only an allowlist of build inputs and the snapshot from a temporary directory, then removes the directory. Keep the staging area, build context and image private. Never publish the snapshot or put private memory in the checkout, public CI, or a repository secret. Redeploy after updating the private notes.

`--detach` returns after starting the deployment. Confirm success in Railway, then [verify the service](#verify-a-deployment). With one mounted volume, expect a short interruption during replacement.

### T3 client source and attribution

The [source preparation script](t3-connect/source.mjs) pins [T3 Code revision `f15c6d2654`](https://github.com/pingdotgg/t3code/tree/f15c6d2654f8bcc8def977ddcbdc0d434e7245b9). It verifies the archive's SHA-256 before extraction and the selected files' SHA-256 on every build. The cache under `t3-connect/node_modules/` is disposable. If verification fails, discard that cache and retry with the pinned revision. Investigate a repeated mismatch before changing either checksum.

[The client build](t3-connect/build.mjs) reads upstream public configuration and bundles the selected code for Node 26. The source is © 2026 T3 Tools Inc., distributed under the [MIT license](https://github.com/pingdotgg/t3code/blob/f15c6d2654f8bcc8def977ddcbdc0d434e7245b9/LICENSE). The deployment includes `t3-connect/bundle/client.mjs` and `NOTICE.txt` with the upstream and dependency licenses. The upstream checkout, desktop profile and CLI credentials are excluded. To inspect the release files locally, run `npm run assets`, `npm run build:connect` and `node scripts/railway.mjs --stage <new-private-directory>`. The staging directory can include untracked application files. It contains private memory only when the private memory directory is configured. Remove it after inspection.

### Recreate the service

Use your own project and service IDs, domain and region in deployment commands, redirect URIs, webhooks and variables.

| Setting | Value |
| --- | --- |
| Service | `deputy` in `production`, Dockerfile `Dockerfile`, use the image's start command |
| Network | One public HTTPS domain targeting `PORT=8080` |
| Storage | One 5 GB volume mounted at `/data`, one replica in the volume's region |
| Health and recovery | `/healthz`, 120-second startup timeout, restart on failure up to 10 times |
| Deployment | No overlap, 15-second drain, sleeping disabled, no Railway cron |

Create an empty service and link the CLI to the intended project, service and production environment first. Confirm the target with `railway status`. For a **new** linked service, the following commands provision the region, volume and generated domain.

```sh
railway scale --service deputy --environment production eu-west=1 --json
railway volume add --mount-path /data --json
railway domain --port 8080 --service deputy --environment production --json
```

Verify the replica count again after attaching the volume. Keep exactly one replica, even if the same region appears under two names. Persist the table's deployment settings on the service. Railway has [deprecated legacy service config files](https://docs.railway.com/infrastructure-as-code).

### Variables and login registration

Use the service's **Variables** tab or [`railway variable set KEY --stdin --skip-deploys`](https://docs.railway.com/cli/variable) on a verified link. Keep secret values out of chat, Git, shell arguments and logs. Apply grouped changes with one deployment. See [the example environment](.env.example) for names.

| Variable | Value |
| --- | --- |
| `PUBLIC_BASE_URL` | Canonical HTTPS origin, for example `https://deputy.example.org`. Defaults to HTTPS on `RAILWAY_PUBLIC_DOMAIN`. |
| `PORT` | Match the public domain's target port. The example uses `8080`. |
| `DEPUTY_ENCRYPTION_KEY` | 32 random bytes in standard padded base64. Keep a secure backup alongside the recovery plan. Changing it makes stored provider tokens and [model keys](#deputy-models) unreadable. |
| `DEPUTY_SESSION_SECRET` | Another 32 random bytes in base64url. Rotating it signs out every browser. |
| `DEPUTY_INGEST_TOKEN_MANUAL` | A third independent 32-byte random base64url value, scoped to manual intake. |
| `DEPUTY_RAILWAY_CLIENT_ID`, `DEPUTY_RAILWAY_CLIENT_SECRET` | The confidential Railway Web client's credentials. |
| `DEPUTY_OWNER_RAILWAY_USER_ID` | The owner's `data.me.id` from `railway api 'query { me { id } }' --compact`. Never use the workspace ID or an email address. |
| `DEPUTY_HUB_SYNC_SHA256`, `DEPUTY_HUB_SYNC_OWNER_SHA256` | Optional [Mac history sync](#sync-mac-history-to-railway) bearer digest and independently pinned Railway owner scope. Both use lowercase SHA-256 hex. |

To [register a Railway OAuth app](https://docs.railway.com/integrations/oauth/creating-an-app), use **Workspace settings → Developer → New OAuth App**, choose **Web**, and register this exact redirect URI.

```text
https://deputy.example.org/api/auth/callback/railway
```

Deputy uses authorization code with PKCE and checks the signed Railway subject, issuer, audience, nonce and expiry. The confidential client uses `client_secret_basic`. No Railway CLI token belongs in the container.

For a separate deployment without Railway login, omit **all four** Railway login settings including `DEPUTY_SESSION_SECRET` and use an independent `DEPUTY_OWNER_TOKEN` (32 random bytes encoded as base64url). This enables owner-token login and owner API bearer access. Defining any Railway login setting, even empty, disables token mode. Cloud feedback requires Railway login.

### Verify a deployment

```sh
BASE=https://deputy.example.org
curl --fail --silent --show-error "$BASE/healthz"
curl --fail --silent --show-error "$BASE/eve/v1/health"
curl --silent --output /dev/null --write-out '%{http_code}\n' "$BASE/eve/v1/info"
```

Expect `{"ok":true}`, a successful Eve health response and `401` for the anonymous info request. The health endpoint tests the web process, database read and Eve worker. Sign in and check [Deputy models](#deputy-models). A chat request uses paid inference when enabled. If T3 is already connected, refresh **Your devices** to verify the account survived the deployment. Select an authorized device to check project listing without launching a thread.

When the manual token is already present in the shell environment, the following dry run verifies routing without starting work, querying private memory or sending a notification.

```sh
node --input-type=module <<'JS'
const token = process.env.DEPUTY_INGEST_TOKEN_MANUAL
if (!token) throw new Error("Missing manual source token")
const response = await fetch("https://deputy.example.org/eve/v1/events/manual/dry-run", {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify({ type: "task", id: "route-check", text: "Check routing only" }),
  redirect: "error"
})
if (!response.ok) throw new Error(`Dry run returned HTTP ${response.status}`)
const { trigger, deliver } = await response.json()
if (trigger !== "manual-task" || deliver !== "immediate") throw new Error("Unexpected route")
console.log(trigger, deliver)
JS
```

## Operating Deputy

To investigate a reply, Hub lookup or T3 handoff on an authorized machine, follow the [backend debugging guide](docs/diagnostics.md).

[The launcher](scripts/start.mjs) checks required settings and volume placement, then runs Next, one `eve start` process, a [private T3 client](scripts/connect.mjs) and the [message listener](scripts/hub-worker.ts). Next serves the dashboard, hub and chat on the public port and forwards `/eve/v1/*` to Eve on loopback. Workflow callbacks stay private. The T3 client runs with a fresh home and communicates over a private Unix socket. The launcher provides `DEPUTY_T3_SOCKET` automatically.

The listener requires a local Beeper API for chat intake. Railway cannot reach a laptop's loopback address. The Deputy image builds the listener and leaves Beeper installation and sign-in separate. Check the hub's connection state independently of `/healthz`. If the listener exits, restart Deputy. Keep local test sessions and keys off Railway.

If Next or Eve exits unexpectedly, the service exits so Railway can restart it. If the T3 client fails to start or crashes, the dashboard and chat stay available. Check **Your devices** separately because `/healthz` can stay green. Inspect Railway logs, correct the cause and restart the service to retry T3 Connect.

### Storage

| Location | Contents |
| --- | --- |
| `/data/deputy/deputy.db` | SQLite ledger, synced Hub history and reviews, encrypted preferences, model keys and provider tokens including T3 device grants, Android session digests, approval records, connection state, job queues, event IDs, item history and digest receipts |
| `/data/deputy/factory/<owner scope>/local.db` | Private Board feedback, replies and resolution status. Threads persist independently of the 90-day closed work item retention. |
| `/data/workflow` | Eve's local workflow database, including sessions, approvals, pending turns and Slack retry waits |
| `/data/t3-connect` | The T3 directory sign-in, encrypted with a key derived from `DEPUTY_ENCRYPTION_KEY`. The directory client saves refreshed credentials here. |

The [store](agent/lib/store.ts) retains a legacy Blob backend for installations with `BLOB_READ_WRITE_TOKEN` or `BLOB_STORE_ID`. The Railway launcher always uses SQLite. Setting a Blob variable does not import data.

**Hub rollout.** On first startup with this release, before workers start, [the launcher](scripts/ledger-snapshot.ts) copies an existing ledger including committed WAL changes to `/data/deputy/.before-hub-v1/deputy.db` on the same volume (directory `0700`, file `0600`). Startup stops if the copy or SQLite checks fail. This happens once per volume and covers the ledger only. The launcher removes the copy after 48 hours or at the next compatible startup. If rolling back to an older launcher, ensure cleanup at expiry. For ledger recovery, stop writers, preserve the current database and sidecars, and verify compatibility, permissions and the original encryption key in isolation before restoring.

**Recovery.** Monitor space on the volume. Check [Railway volume backups](https://docs.railway.com/volumes/backups) and choose a retention schedule under **Backups**. Take a backup before changing storage or upgrading Eve. Preserve the encryption key separately. Restore the entire volume together with compatible application and Eve versions. Keep any recovery copy isolated from production credentials and schedules until cutover. Recheck health, owner login, recent items, sessions and connector status after recovery. Keep the [Eve version pinned](https://eve.dev/docs/guides/deployment/workflow-worlds) while sessions are in progress.

**Unreadable T3 session.** Check the mounted volume, the original encryption key and file permissions. The container's `node` user (UID and GID 1000) needs access to `/data/t3-connect` (mode `0700`) and `credentials.v1` inside it (mode `0600`). Restore access or a known-good backup and restart. If recovery is impossible, revoke Deputy's directory sign-in and the related device grants in T3. Stop the service, move that single credentials file to private backup storage and restart. Sign in to T3 from the dashboard and authorize the devices again. Never print the credentials file or replace the shared encryption key to reset this one connection.

**Troubleshooting.** For a failed health check, inspect Railway deployment logs for missing settings, an unwritable volume or child exit. For sign-in failure, retry from the canonical HTTPS origin in a single browser, check the exact redirect URI and verify the owner ID. For missing work, open **the dashboard**, check the latest poll or probe, inbox, open items and last digest. For a failed rollout, redeploy the last compatible image using the same volume and secrets.

### Events and permissions

External senders use `POST /eve/v1/events/:source` with `Authorization: Bearer <source token>` and JSON. Append `/dry-run` to preview routing. `manual` uses its own token. Additional sources require `DEPUTY_INGEST_TOKENS`, a JSON object mapping source names to unique tokens of at least 32 characters without whitespace. The names `manual`, `slack`, `t3`, `whatsapp` and `beeper` are reserved. In production, the built-in Google and Beeper connectors call the broker directly.

- Source names start with a lowercase letter or digit and permit lowercase letters, digits, hyphens and underscores up to 64 characters. A body can contain up to 256 KiB. Only `type` is required. Supply a stable provider `id` for seven-day deduplication by source and ID. Without one, the body determines the ID. See [the envelope schema](agent/lib/broker/envelope.ts).
- Successful posts return `202` on acceptance and `200` on a duplicate. Invalid data returns `400`, an invalid token `401`, and an unconfigured source `503`.
- [Triggers](triggers/) match in filename order. First match wins. Each YAML name matches its filename and points to a [prompt](prompts/). Rules support nested `all` and `any`, field comparisons, regexes, environment-backed values and `memory_lookup`. Delivery can be immediate, batched or deferred to the digest. Unmatched calendar events are ignored. Other unmatched sources join the digest.
- The broker checks batches, machine health and due follow-ups every 15 minutes. Closed items expire after 90 days.
- At 08:00 Europe/Berlin, the [daily digest](agent/schedules/digest.ts) runs if queued events or open items exist. Deputy records the selected events and the Eve session before sending. A slow turn can finish after the schedule returns. The matching settlement updates the dashboard and acknowledges only the events shown. After a restart, the broker checks the saved session every 15 minutes until it can reconcile the receipt. Failed, cancelled and undelivered events stay queued along with events that did not fit. If Eve's session history has expired, a later digest can repeat events.
- [Unattended sessions](agent/lib/sessionKind.ts) retain their restrictions even when opened from the dashboard. They can use [allowlisted T3 reads](agent/lib/t3/policy.ts) and record suggestions in the ledger. They cannot start or continue T3 work, approve requests or change preferences. Only a signed-in owner chat can read thread messages. The agent has no default shell or sandbox tools.

Explicit chat rules take precedence over automatic classification. To give a chat its own queue, copy [the requests trigger](triggers/requests.yaml) to `triggers/alerts.yaml`. Set `name: alerts` and replace its match with `match: { field: data.chat_id, in: { env: DEPUTY_HUB_MATCH_PRIORITY_CHATS } }`. Set `DEPUTY_HUB_MATCH_PRIORITY_CHATS` to a comma-separated list of chat IDs from **Message details** on local chats or broker receipts, outside Git. Synced imports omit these IDs. To match a participant instead, use `data.sender_id`. Keep the silent batch delivery, no enrichers and the [message review prompt](prompts/messages.md). Rebuild and restart after changing triggers.

### Local development

Use the full checkout and [build prerequisites](#update-the-existing-service) on macOS, Linux or WSL2. Run `npm ci` in `deputy/`. Export development-only variables from a private environment, set `PUBLIC_BASE_URL=http://127.0.0.1:3000` and run `npm run dev:web`. The Next dev integration starts Eve. Keep this loopback-only because local development permits access without owner login. Use `npm run dev` for Eve alone.

The test and build commands regenerate the snapshot and trigger bundle. Run `npm run test:connect` for client tests in a fresh temporary home with simulated providers. No account is needed for these tests.

**Local message hub.** After `npm ci`, run `npm run dev:hub` from `deputy/` to start the listener alongside Next and Eve. Open [the hub](http://127.0.0.1:3000/hub) on this machine. Local development skips owner login. Keep the server on loopback and use a trusted machine.

By default, the [local launcher](scripts/hub-local.ts) saves SQLite data in `deputy/.eve/hub-local/deputy.db` and its development key in `deputy/.eve/hub-local/local.key` in this checkout. Keep this ignored directory and backups private. Restart from the same checkout to reuse the trial. For a separate store, supply both an absolute, private `DEPUTY_STORE_DIR` and a fresh `DEPUTY_ENCRYPTION_KEY`.

- **Beeper Server.** Deputy detects a private installation at `~/.local/share/deputy/beeper/` with `bin/beeper` and `config/`. For another installation, put the [official CLI](https://github.com/beeper/cli) on `PATH`, set `BEEPER_CLI_CONFIG_DIR` to its absolute private configuration directory and use `DEPUTY_BEEPER_TARGET` if the local target name differs from `server`. For a new installation, run `beeper setup --server --install` in that environment. Its sign-in token has read and write permissions. Deputy uses read-only CLI commands and GET requests.
- **Beeper Desktop.** Create a read-only token in **Settings → Integrations**. Supply it privately as `BEEPER_ACCESS_TOKEN` before starting Deputy. This takes precedence over the CLI. Set `BEEPER_BASE_URL` for a loopback origin other than `http://127.0.0.1:23373`.

Follow [the connection steps](#whatsapp-and-other-beeper-chats). Eve development servers do not run scheduled jobs automatically. Gmail does not poll on a timer and the Beeper listener uses [local review](#review-a-local-import). Run `npm test` to check routing and batch delivery with fixtures. Stop the local app with Ctrl+C. Beeper runs separately and keeps its own sign-in.

After a reboot, start the configured private Beeper Server and then Deputy from the same `deputy/` checkout. Keep the profile and local key private. Raw CLI status output can contain credentials.

```sh
profile="$HOME/.local/share/deputy/beeper"
env -i HOME="$profile/home" TMPDIR="$profile/tmp" PATH="$profile/bin:$PATH" \
  BEEPER_CLI_CONFIG_DIR="$profile/config" "$profile/bin/beeper" targets start server && npm run dev:hub
```

To resume [IMAP](#imap-on-the-local-mac) as well, use `DEPUTY_HUB_IMAP=1 npm run dev:hub` after `&&`. Running that command directly also resumes any saved Beeper subscriptions. If no Beeper accounts are selected, IMAP sync runs on its own.

**Optional on-device check.** On an Apple silicon Mac with macOS 26 or later, Apple Intelligence enabled and Xcode command line tools installed, run this from `deputy/`. It compares rules and on-device classification against labels for 50 synthetic English and German messages. It does not measure accuracy on your chats.

```sh
DEPUTY_TEST_APPLE_TRIAGE=1 ./node_modules/.bin/vitest run --reporter=verbose --silent=false test/apple-triage-device.test.ts
```

**Optional local T3 trial.** Use the same development environment with a separate trial sign-in.

1. Run `npm run start:connect-local` in a separate terminal. Export the printed `DEPUTY_T3_SOCKET` assignment in the development server's shell. Use a fresh private directory for `DEPUTY_STORE_DIR` (absolute path), `DEPUTY_STORE=sqlite` and a development-only `DEPUTY_ENCRYPTION_KEY`. Start `npm run dev:web`.
2. Sign in from the local dashboard. The directory client uses its own temporary home and encryption key. The sign-in is separate from Railway and any installed T3 app. Discovery lists account devices. The local client blocks device authorization and host operations by default.
3. A fresh anonymous loopback session can test discovery only. New Full access grants require a signed-in Deputy owner. The trial client also requires the exact environment ID of one owner-selected host in a private file named `allowed-environment` beside the socket with mode `0600` before it will resolve that host. This file alone cannot authorize work.
4. Choose **Disconnect → Disconnect account** while the host and local client are still online, then stop the trial with Ctrl+C. Normal client shutdown attempts to revoke only the temporary directory sign-in and removes its temporary files. The development store is separate. If interrupted or revocation fails, review the trial sign-in and revoke any outstanding trial grant under **Sharing & access** on the host.

[Live MCP integration tests](test/t3.integration.test.ts) are also opt-in. The OAuth test reads `DEPUTY_T3_PAIRING_CODE` and `DEPUTY_T3_MCP_URL`. The adapter test uses `DEPUTY_T3_TOKEN_FILE` pointing to a private, short-lived, read-only credential file outside the repository. Keep live test output private and revoke the test grant afterward.
