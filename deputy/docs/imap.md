# Private IMAP reader

The optional Mac listener uses the system SSH client to run a fixed Python reader on a trusted host. The remote host connects to IMAP on port 993 with TLS verification, selects the Inbox read-only and fetches messages with `BODY.PEEK`. The mailbox login stays on that host. Anyone with write access to the private adapter or the reader code can change the mail destination. Review both before starting the listener.

## Setup

1. On the reader host, provide `/usr/bin/python3` with the standard library and time zone data. Store a JSON file with `username` and `password` under `~/.config/<profile>/<file>`. The directory and file must be owned by the SSH user with modes `0700` and `0600`. Use a read-only mailbox credential where supported. Keep credentials out of the checkout, web app and Railway environment.
2. On the Mac, verify the reader host key and provision public-key access for the local account. The listener uses strict host verification and ignores SSH configuration, agents and prompts. Use a DNS name that resolves directly.
3. Create `~/.config/deputy/imap.json` in the local account's home. Use mode `0700` for the directory and `0600` for the file. Do not use symlinks. Replace the example names with the trusted reader, mail server and credential location.

```json
{
  "sshHost": "reader.example.org",
  "host": "imap.example.org",
  "profile": "example",
  "file": "mail.json"
}
```

The example reads `~/.config/example/mail.json` on the remote host. The optional `domain` field adds a domain prefix to an unqualified username. Profiles and files are single names without slashes. The adapter contains no credentials.

4. In `deputy/`, run `DEPUTY_HUB_IMAP=1 npm run dev:hub`. Check **Accounts** for a successful scan. An unreadable profile, invalid name, SSH failure or mailbox error leaves mail sync unavailable. Investigate locally without copying diagnostics into public issues.
5. The local store keeps up to 30 days of incoming mail. [Hosted sync](../README.md#sync-mac-history-to-railway) requires separate setup and permission to upload message content.

## Upgrading an existing private collector

Keep the existing private store, credential file and sync profile. Match the original host, file, username and domain exactly. For a collector that used a login-only identity and a fixed sync endpoint, add a `legacy` object to the private adapter before starting the new code.

```json
{
  "network": "Previous local network label",
  "origin": "https://deputy.example.org"
}
```

Use the original network label and verified destination for that collector. The origin must be a canonical HTTPS origin without a trailing slash. This restores the original mailbox identity and lets sync recognize retained rows matching the previous network and host. New installs should omit `legacy` so mail identities include the server name. Avoid changing providers in a populated store.

An existing sync profile that lacks an origin uses the pinned legacy origin. Profiles with a saved origin always keep their destination. The environment value `DEPUTY_HUB_SYNC_ORIGIN` is read only when preparing a new sync profile. After startup, run `node scripts/hub-sync.ts --dry-run` and check counts and exclusions before resuming the uploader. Confirm the hosted counts with `--verify` after authorized sync. No database migration or credential rotation is required.
