import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HubArea, HubMessage, HubPage, HubQuery } from "../agent/lib/hub";
import { hubSourceFitsKind } from "../agent/lib/hub/contracts";
import { asEvent, parseAccounts } from "../agent/lib/beeper/messages";
import type { BeeperAccount, BeeperStatus } from "../agent/lib/beeper/status";
import { messageDay } from "../apps/web/app/hub/dates";
import { selectionFor } from "../apps/web/app/hub/selection";
import { hubRequest, loadTimeline, messageQuery, type Loaded } from "../apps/web/app/hub/use-hub";

// Vitest runs outside Next's path mapping.
vi.mock("@/lib/utils", () => import("../apps/web/lib/utils"));
vi.mock("@/components/ui/dropdown-menu", () => vi.importActual("../apps/web/components/ui/dropdown-menu.tsx"));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));

const group: HubMessage = {
  key: "example", source: "whatsapp", network: "WhatsApp", type: "message", occurredAt: "2026-09-10T10:11:12Z",
  receivedAt: "2026-09-10T10:12:34Z", account: "work", chatKind: "group", chatId: "team@g.us",
  chatName: "Team <sync>", sender: "Pat", senderId: "member", text: "Check <img src=x onerror=alert()>",
  channel: "plans", delivery: "batch", status: "queued", itemId: null, sessionId: null,
  conversationKey: "a".repeat(64), method: "rules", predictedChannel: "plans", needsReview: false,
  reason: "A time was proposed.", confirmed: false,
};

const areas = ["work", "research", "projects", "personal"] as const satisfies readonly HubArea[];
const actions = { areas, channels: ["requests", "plans", "social", "review"], pinned: new Set<string>(), refresh: vi.fn(), onAuthError: vi.fn() };
const hosted = { ...actions, hosted: true };
const imported: HubMessage = {
  ...group, key: "hosted-2026-09-10T101112000Z-import:whatsapp-" + "1".repeat(24),
  type: "message.received", chatId: null, senderId: "e".repeat(64), account: null,
  status: "imported", delivery: "imported", receivedAt: "2026-09-21T12:15:00Z", area: "research",
};
const { messageOptions } = await vi.importActual<{
  messageOptions: (message: HubMessage, key: string, controls: typeof actions & { hosted?: boolean }) => {
    conversation: string | null;
    channels?: readonly HubArea[];
    setChannel: (area: HubArea) => object;
    move: { label: string; command: object } | null;
  };
}>("../apps/web/app/hub/message-menu.tsx");
type SheetProps = {
  actions?: typeof actions & { hosted?: boolean };
  selection: { message: HubMessage; mode: "details" | "exchange" | "conversation"; key: string };
};

async function message(fields: Partial<HubMessage> = {}, local = false, expanded = false) {
  const row = { ...group, ...fields };
  const props = { message: row, actions: local ? actions : undefined };
  if (expanded) {
    const { DiscussionDetails } = await vi.importActual<{ DiscussionDetails: ComponentType<SheetProps> }>(
      "../apps/web/app/hub/message-sheet.tsx",
    );
    return renderToStaticMarkup(createElement(DiscussionDetails, {
      actions: props.actions, selection: { message: row, mode: "details", key: row.key },
    }));
  }
  const { DiscussionRow } = await vi.importActual<{ DiscussionRow: ComponentType<typeof props> }>(
    "../apps/web/app/hub/discussion.tsx",
  );
  return renderToStaticMarkup(createElement(DiscussionRow, props));
}

async function filters(page: HubPage, selected: HubQuery = {}, mode = "private", channels = ["gmail-labeled", "plans"]) {
  type Props = { page: HubPage; filters: HubQuery; filter: () => void; channels: string[]; mode: string };
  const { Filters } = await vi.importActual<{ Filters: ComponentType<Props> }>("../apps/web/app/hub/filters.tsx");
  return renderToStaticMarkup(createElement(Filters, { page, filters: selected, filter: vi.fn(), channels, mode }));
}

async function picker(accounts: BeeperAccount[]) {
  type Props = {
    accounts: BeeperAccount[]; selected: string[]; onChange: () => void; local: boolean;
    recent?: boolean; onRecentChange?: (checked: boolean) => void;
  };
  const { BeeperAccounts } = await vi.importActual<{ BeeperAccounts: ComponentType<Props> }>("../apps/web/app/hub/connectors.tsx");
  return (selected: string[], local: boolean, recent?: boolean) => renderToStaticMarkup(createElement(BeeperAccounts, {
    accounts, selected, onChange: vi.fn(), local, recent, onRecentChange: recent === undefined ? undefined : vi.fn(),
  }));
}

describe("Message hub", () => {
  it("reads a burst of texts in order with each speaker and no duplicated summary", async () => {
    type Props = { message: HubMessage; actions: typeof actions };
    const { DiscussionRow } = await vi.importActual<{ DiscussionRow: ComponentType<Props> }>(
      "../apps/web/app/hub/discussion.tsx",
    );
    const message = {
      ...group, key: "last-private-key", discussionKey: "first-private-key", discussionCount: 3,
      sender: "Rio", text: "On it!", area: "work", status: "local", delivery: "local",
      discussionPreview: [
        { key: "first-private-key", sender: "Pat", occurredAt: group.occurredAt, text: "Could you check" },
        { key: "next-private-key", sameSender: true, sender: "Pat", occurredAt: group.occurredAt, text: "the draft <today>?" },
        { key: "last-private-key", sender: "Rio", occurredAt: group.receivedAt, text: "On it!" },
      ],
    } as const;
    const html = renderToStaticMarkup(createElement(DiscussionRow, { actions, message }));
    expect(html).toMatch(/Pat[\s\S]*12:11[\s\S]*Could you check[\s\S]*the draft &lt;today&gt;\?[\s\S]*Rio[\s\S]*12:12[\s\S]*On it!/);
    expect(html.match(/>Pat</g)).toHaveLength(1);
    expect(html.match(/>On it!</g)).toHaveLength(1);
    for (const hidden of ["private-key", "<summary", "Routing rule", "Move to Quiet", "Confirm intent"]) expect(html).not.toContain(hidden);
    expect(html.match(/aria-label="Message actions"/g)).toHaveLength(3);
    expect(html.match(/aria-label="Message details,/g)).toHaveLength(3);
    for (const hidden of ["Original messages", "data-original=", "View conversation", "Show 3 originals"]) expect(html).not.toContain(hidden);
  });

  it("uses sender identity to join fragments and keeps distinct DM titles in source details", async () => {
    const preview = await message({
      discussionCount: 3, discussionKey: "demo", discussionPreview: [
        { key: "one", sender: "Alex", occurredAt: group.occurredAt, text: "First" },
        { key: "two", sender: "Alex", occurredAt: group.occurredAt, text: "Second" },
        { key: "three", sender: null, occurredAt: group.occurredAt, text: "Third" },
      ],
    });
    expect(preview.match(/>Alex</g)).toHaveLength(2);
    expect(preview).toContain("Unknown sender");
    const dm = await message({ chatKind: "dm", sender: "Alex", chatName: "Design contact" }, false, true);
    for (const value of ["Alex", "Design contact"]) expect(dm).toContain(value);
  });

  it("keeps provider IDs out of sender and group labels, preserving names and expanded source details", async () => {
    for (const senderId of ["provider-only@example.test", "abc".repeat(100)]) {
      const sender = senderId.slice(0, 256);
      const fields = { sender, senderId, chatName: group.chatId! };
      const preview = await message(fields);
      for (const value of ["Unknown sender", "Unnamed group"]) expect(preview).toContain(value);
      for (const value of [sender, group.chatId!]) expect(preview).not.toContain(value);
      const dm = { ...fields, chatKind: "dm", chatName: sender } as const;
      expect(await message(dm)).not.toContain(sender);
      expect(await message({ ...dm, chatName: "Alex" })).toContain(">Alex<");
      expect(await message({ ...dm, sender: "Alex@example.test" })).toContain(">Alex@example.test<");
      const original = await message(fields, false, true);
      for (const value of [senderId, group.chatId!]) expect(original).toContain(value);
    }
  });

  it("does not attribute incoming Slack DMs to the Deputy chat title", async () => {
    const slack = { source: "slack", chatKind: "dm", chatName: "Deputy", sender: "U123", senderId: "U123" } as const;
    const preview = await message(slack);
    expect(preview).toContain("Unknown sender");
    for (const value of ["Deputy", "U123"]) expect(preview).not.toContain(value);
    expect(await message({ ...slack, sender: "Sam" })).toContain(">Sam<");
    expect(await message(slack, false, true)).toContain("U123");
  });

  it("shows original chat texts by sent time and labels the hosted receipt cursor", async () => {
    const { DiscussionDetails } = await vi.importActual<{ DiscussionDetails: ComponentType<SheetProps> }>(
      "../apps/web/app/hub/message-sheet.tsx",
    );
    const first = { ...group, key: "hosted-b", sender: "Alex", text: "Question?" };
    const second = { ...group, key: "hosted-a", sender: "Jo", text: "Answer!", occurredAt: group.receivedAt };
    const read = vi.spyOn(await import("../apps/web/app/hub/use-hub"), "useHub").mockReturnValue({
      data: { messages: [first, second], nextCursor: "private-cursor", newerCursor: "private-newer" },
      previous: undefined, refresh: vi.fn(), replace: vi.fn(),
    });
    try {
      const html = renderToStaticMarkup(createElement(DiscussionDetails, {
        selection: { message: { ...first, discussionKey: "hosted-a" }, mode: "exchange", key: first.key },
        actions: { ...actions, hosted: true },
      }));
      expect(html).toMatch(/Received earlier[\s\S]*Question\?[\s\S]*Answer!/);
      expect(html).toContain("Received later");
      for (const hidden of ["private-cursor", "private-newer", "Pin chat", "Message channel", "Local only"]) expect(html).not.toContain(hidden);
      expect(JSON.parse(read.mock.calls[0][2]!)).toEqual({ discussionKey: "hosted-a", anchorKey: first.key, excludeGmail: true });
    } finally {
      read.mockRestore();
    }
  });

  it("shows Beeper and local IMAP in Accounts without a Gmail setup link or saved label", async () => {
    const { Connectors } = await vi.importActual<{ Connectors: ComponentType<{ local: boolean }> }>("../apps/web/app/hub/connectors.tsx");
    const read = vi.spyOn(await import("../apps/web/app/hub/use-hub"), "useHub").mockReturnValue({
      data: {
        beeper: { state: "disconnected", accounts: [], selectedAccountIds: [] }, allowRecent: false,
        gmail: { connected: true, label: "private-label" }, lrz: { count: 0 },
      },
      previous: undefined, refresh: vi.fn(), replace: vi.fn(),
    });
    try {
      for (const local of [false, true]) {
        const html = renderToStaticMarkup(createElement(Connectors, { local }));
        expect(html).toContain("Beeper");
        expect(html.includes("IMAP Mail")).toBe(local);
        expect(html.includes("Beeper on this server")).toBe(!local);
        expect(html.includes("on your Mac")).toBe(!local);
        for (const value of ["Gmail", "dashboard#google", "private-label"]) expect(html).not.toContain(value);
      }
    } finally {
      read.mockRestore();
    }
  });

  it("shows Mac imports in hosted Accounts before and after backfill without unrelated server setup", async () => {
    const { Connectors } = await vi.importActual<{ Connectors: ComponentType<{ local: boolean }> }>("../apps/web/app/hub/connectors.tsx");
    const read = vi.spyOn(await import("../apps/web/app/hub/use-hub"), "useHub");
    const empty = { count: 0, lastImportedAt: null };
    const mirror = { whatsapp: empty, lrz: empty, serverConfigured: false };
    const data = {
      mirror, allowRecent: false, gmail: { connected: true, label: "private-label" },
      beeper: { state: "error", accounts: [], selectedAccountIds: [],
        error: "Set BEEPER_CLI_CONFIG_DIR to the private Beeper profile directory." },
    };
    const render = (local = false) => renderToStaticMarkup(createElement(Connectors, { local }));
    try {
      const state = { previous: undefined, refresh: vi.fn(), replace: vi.fn() };
      read.mockReturnValue({ ...state, data });
      const waiting = render();
      for (const label of ["0 messages", "0 emails", "No recent imports"]) expect(waiting).toContain(label);
      expect(waiting).not.toContain("Last import");
      const populated = { ...mirror,
        whatsapp: { count: 1234, lastImportedAt: group.occurredAt },
        lrz: { count: 1, lastImportedAt: group.receivedAt },
      };
      read.mockReturnValue({ ...state, data: { ...data, mirror: populated } });
      const saved = render();
      expect(saved).toMatch(/WhatsApp[\s\S]*1,234 messages[\s\S]*Last import 10 Sept, 12:11[\s\S]*IMAP Inbox[\s\S]*1 email[\s\S]*Last import 10 Sept, 12:12/);
      for (const html of [waiting, saved]) {
        for (const label of ["your Mac", "30 days", "Berlin time", "WhatsApp", "IMAP Inbox", "Refresh import status"]) {
          expect(html).toContain(label);
        }
        expect(html).not.toMatch(/Beeper|BEEPER_CLI|Check setup|Find accounts|Sign in|Connected|Gmail|private-label|Last sync/);
      }
      read.mockReturnValue({ ...state, data: { ...data, mirror: { ...populated, serverConfigured: true } } });
      const both = render();
      expect(both).toMatch(/WhatsApp[\s\S]*IMAP Inbox[\s\S]*Beeper on this server/);
      expect(both).toContain('aria-expanded="false"');
      expect(both).not.toContain("BEEPER_CLI_CONFIG_DIR");
      const local = render(true);
      expect(local).toContain("BEEPER_CLI_CONFIG_DIR");
      expect(local).toContain("Find accounts");
      expect(local).not.toContain("IMAP Inbox");
    } finally {
      read.mockRestore();
    }
  });

  it("keeps stale source details out of Accounts on initial load, failure and authorization loss", async () => {
    const { Connectors } = await vi.importActual<{ Connectors: ComponentType<{ local: boolean }> }>("../apps/web/app/hub/connectors.tsx");
    const read = vi.spyOn(await import("../apps/web/app/hub/use-hub"), "useHub");
    try {
      for (const [error, label] of [[undefined, "Checking accounts"], ["unavailable", "Try again"], ["auth", "Sign in again"]] as const) {
        const previous = { mirror: { whatsapp: { count: 1234 } } };
        read.mockReturnValue({ error, previous, data: error === "auth" ? previous : undefined, refresh: vi.fn(), replace: vi.fn() });
        const html = renderToStaticMarkup(createElement(Connectors, { local: false }));
        expect(html).toContain(label);
        expect(html).not.toMatch(/Beeper|1,234|Gmail|Check setup|Find accounts/);
      }
    } finally {
      read.mockRestore();
    }
  });

  it("recognizes authorization loss on direct Beeper actions in Accounts", async () => {
    const request = vi.spyOn(globalThis, "fetch");
    try {
      for (const status of [401, 403]) {
        request.mockResolvedValueOnce(Response.json({}, { status }));
        await expect(hubRequest("beeper", JSON.stringify({ action: "disconnect" }))).rejects.toThrow(/^auth$/);
      }
    } finally {
      request.mockRestore();
    }
  });

  it("opens one chronological timeline with no outgoing composer, and preserves sparse continuations", async () => {
    type Props = { page: Loaded; pages: number; filtered: boolean; showArea: boolean; visibility: string;
      actions?: typeof actions & { hosted: boolean }; loadEarlier: () => void };
    const { Timeline } = await vi.importActual<{ Timeline: ComponentType<Props> }>("../apps/web/app/hub/messages.tsx");
    const render = (messages: HubMessage[], hosted = false) => renderToStaticMarkup(createElement(Timeline, {
      page: { messages, nextCursor: "private-cursor", pages: 1 }, pages: 1, filtered: true,
      actions: hosted ? { ...actions, hosted } : undefined, showArea: true, visibility: "main", loadEarlier: vi.fn(),
    }));
    const newest = { ...group, key: "new", text: "Second", occurredAt: group.receivedAt };
    const oldest = { ...group, key: "old", text: "First" };
    const html = render([newest, oldest], true);
    expect(html).toMatch(/Load earlier[\s\S]*Received 10 Sept 2026[\s\S]*First[\s\S]*Second/);
    expect(html.match(/>Pat</g)).toHaveLength(1);
    expect(html.match(/data-bubble=/g)).toHaveLength(2);
    for (const hidden of ["private-cursor", "<textarea", "<table", "<summary"]) expect(html).not.toContain(hidden);
    expect(render([{ ...newest, senderId: "another" }, oldest]).match(/>Pat</g)).toHaveLength(2);
    const empty = render([]);
    expect(empty).toContain("Load earlier");
    expect(empty).toContain("No matching messages");
    const waiting = renderToStaticMarkup(createElement(Timeline, {
      page: { messages: [], nextCursor: null, pages: 1 }, pages: 1, filtered: false,
      actions: hosted, showArea: true, visibility: "main", loadEarlier: vi.fn(),
    }));
    expect(waiting).toContain("Open Accounts to check sources and imports.");
    expect(waiting).not.toContain("connected");
  });

  it("adds only the requested older page, refreshes the whole range and never mixes private searches", async () => {
    const first = { ...group, key: "new", discussionKey: "one" };
    const second = { ...group, key: "old", discussionKey: "two" };
    const request = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ messages: [first], nextCursor: "next" }))
      .mockResolvedValueOnce(Response.json({ messages: [first, second], nextCursor: "last" }))
      .mockResolvedValueOnce(Response.json({ messages: [second], nextCursor: "next" }))
      .mockResolvedValueOnce(Response.json({ messages: [], nextCursor: null }))
      .mockResolvedValueOnce(Response.json({ messages: [], nextCursor: null }));
    try {
      const query = messageQuery({ q: "private", view: "discussions", visibility: "main" });
      const head = await loadTimeline(query, 1);
      const older = await loadTimeline(query, 2, { query, page: head });
      expect(older.messages).toEqual([first, second]);
      expect(head.messages).toEqual([first]);
      expect(older.nextCursor).toBe("last");
      const refreshed = await loadTimeline(query, 2, { query, page: older });
      expect(refreshed.messages).toEqual([second]);
      const search = await loadTimeline(messageQuery({ q: "other" }), 3, { query, page: older });
      expect(search.messages).toEqual([]);
      expect(request.mock.calls.map(([url, opts]) => {
        expect(url).toBe("/api/hub/messages");
        const params = JSON.parse(String(opts?.body));
        expect(params.excludeGmail).toBe(true);
        return [params.q, params.cursor];
      })).toEqual([["private", undefined], ["private", "next"], ["private", undefined], ["private", "next"], ["other", undefined]]);
      expect(JSON.parse(messageQuery({ discussionKey: "one" }))).toEqual({ discussionKey: "one", excludeGmail: true });
    } finally {
      request.mockRestore();
    }
  });

  it("offers WhatsApp first with no implicit selection, shows unavailable accounts and explains local delivery", async () => {
    const render = await picker([
      { id: "s1", name: "Team", network: "Signal", status: "reconnect_required" },
      { id: "w1", name: "Personal", network: "WhatsApp", status: "connected" },
    ]);
    const initial = render([], true);
    expect(initial.indexOf("WhatsApp")).toBeLessThan(initial.indexOf("Signal"));
    expect(initial).toContain("Personal");
    expect(initial).not.toContain("checked=");
    expect(initial.match(/disabled=/g)).toHaveLength(1);
    expect(initial).toContain("without sending them to the agent");
    expect(initial).not.toContain("past 30 days");
    const newLocal = render(["w1"], true, false);
    expect(newLocal).toContain("Import incoming messages from the past 30 days");
    expect(newLocal).toContain("WhatsApp (Personal)");
    expect(newLocal.match(/checked=/g)).toHaveLength(1);
    expect(render(["w1"], true, true).match(/checked=/g)).toHaveLength(2);
    expect(render(["w1"], true)).not.toContain("past 30 days");
    const hosted = render(["w1"], false, true);
    expect(hosted.match(/checked=/g)).toHaveLength(1);
    expect(hosted).not.toContain("past 30 days");
    expect(hosted).toContain("after you connect");
    expect(hosted).toContain("every 15 minutes");
    expect(hosted).not.toContain("Local testing");
  });

  it("offers a separate history opt-in for existing accounts that only receive new messages", async () => {
    const render = await picker([
      { id: "s1", name: "Team", network: "Signal", status: "connected", historyRequested: true },
      { id: "w1", name: "Personal", network: "WhatsApp", status: "connected" },
    ]);
    expect(render(["s1"], true, false)).not.toContain("past 30 days");
    const current = render(["s1", "w1"], true, false);
    expect(current.match(/checked=/g)).toHaveLength(2);
    expect(current).toContain("1 selected account eligible for history");
    expect(current).toContain("WhatsApp (Personal)");
    expect(current).not.toContain("Signal (Team)");
    expect(render(["s1", "w1"], true, true).match(/checked=/g)).toHaveLength(3);
  });

  it("binds mixed current and new selections to the consented history accounts and current roster", async () => {
    const roster = "d".repeat(64);
    const status: BeeperStatus = {
      state: "connected", roster, selectedAccountIds: ["s1", "w1"],
      accounts: [
        { id: "s1", name: "Team", network: "Signal", status: "connected", historyRequested: true },
        { id: "w1", name: "Personal", network: "WhatsApp", status: "connected" },
        { id: "w2", name: "Work", network: "WhatsApp", status: "connected" },
      ],
    };
    const initial = selectionFor(status, undefined, true);
    expect(initial.command).toBeNull();
    expect(initial.historyIds).toEqual(["w1"]);
    const existing = { roster, ids: initial.selected, historyAccountIds: initial.historyIds };
    expect(selectionFor(status, existing, true).command).toEqual({
      action: "connect", roster, accountIds: ["s1", "w1"], historyAccountIds: ["w1"],
    });
    const mixed = { ...existing, ids: ["s1", "w1", "w2"] };
    const pending = selectionFor(status, mixed, true);
    expect(pending.command).not.toHaveProperty("historyAccountIds");
    const render = await picker(status.accounts);
    const choices = render(pending.selected, true, false);
    expect(choices).toContain("2 selected accounts eligible for history");
    for (const label of ["WhatsApp (Personal)", "WhatsApp (Work)"]) {
      expect(choices).toContain(label);
      expect(choices.indexOf(label)).toBeLessThan(choices.indexOf("Import incoming messages"));
    }
    expect(choices).not.toContain("Signal (Team)");
    const approved = { ...mixed, historyAccountIds: pending.historyIds };
    expect(selectionFor(status, approved, true).command?.historyAccountIds).toEqual(["w1", "w2"]);
    expect(selectionFor(status, approved, false).command).not.toHaveProperty("historyAccountIds");
    expect(selectionFor({ ...status, roster: "e".repeat(64) }, approved, true).command).toBeNull();
  });

  it("uses the same distinct names in the account picker and message details when two accounts share a name", async () => {
    const accounts = parseAccounts(["first", "second"].map((id) => ({
      accountID: `local-whatsapp_${id}`, network: "WhatsApp", status: "connected", user: { id, fullName: "Personal" },
    })));
    const render = await picker(accounts);
    const choices = render([], true);
    expect(accounts[0].name).not.toEqual(accounts[1].name);
    for (const account of accounts) {
      const event = asEvent(account, { id: "msg", accountID: account.id, chatID: "room", timestamp: group.occurredAt },
        { id: "room", accountID: account.id, type: "group" }, "Hello", "example");
      const details = await message({ account: String(event.data?.account) }, false, true);
      for (const html of [choices, details]) {
        expect(html).toContain(account.name);
        expect(html).not.toContain(account.id);
        expect(html).not.toContain(account.identity);
      }
    }
  });

  it("shows a named group, author, text and queue state while keeping source IDs in the original", async () => {
    const preview = await message({ area: "work" });
    for (const value of ["Team &lt;sync&gt;", "WhatsApp", "Pat", "Check &lt;img", "#Work", "Queued", "Message details"]) {
      expect(preview).toContain(value);
    }
    for (const value of ["<summary", "team@g.us", "member", "#plans", "<img"]) expect(preview).not.toContain(value);
    const original = await message({}, false, true);
    for (const value of ["WhatsApp group via Beeper", "team@g.us", "member", "#plans"]) expect(original).toContain(value);
    for (const value of ["<img", 'href="/s/', "Pin chat", "Confirm channel"]) expect(original).not.toContain(value);
  });

  it("reads a DM without clamping short texts, and links only the escaped session in the original", async () => {
    const dm = {
      chatKind: "dm", chatName: "Pat", chatId: "private", channel: "requests",
      status: "delivered", sessionId: "a/b?c", text: "first line\n" + "x".repeat(300) + "last line",
    } as const;
    const bubble = await message(dm);
    expect(bubble).toContain("last line");
    expect(bubble).toContain("Delivered");
    expect(bubble).not.toContain("line-clamp");
    expect(bubble).not.toContain('href="/s/');
    const original = await message(dm, false, true);
    for (const value of ["WhatsApp DM", "#requests", "Delivered", 'href="/s/a%2Fb%3Fc"', "last line"]) expect(original).toContain(value);
  });

  it("identifies the network behind other Beeper group messages", async () => {
    const fields = { source: "beeper", network: "Signal", channel: "social" };
    expect(await message(fields)).toContain("Signal");
    const html = await message(fields, false, true);
    expect(html).toContain("Signal group via Beeper");
    expect(html).toContain("#social");
  });

  it("uses the original Berlin day and tucks review signals into message details", async () => {
    const occurredAt = "2026-09-10T23:15:00Z";
    expect(messageDay(occurredAt)).toBe("11 Sept 2026");
    const fields = { status: "local", delivery: "local", occurredAt, receivedAt: "2026-09-30T09:00:00Z" } as const;
    const flagged = { ...fields, needsReview: true, method: "apple" } as const;
    const preview = await message(flagged, true);
    for (const value of ["01:15", "Pat"]) expect(preview).toContain(value);
    for (const value of ["30 Sept", "Needs review", "#plans", "A time was proposed."]) expect(preview).not.toContain(value);
    const original = await message(flagged, true, true);
    for (const value of ["Needs review", "#plans", "A time was proposed.", "Apple Intelligence", "Local only", "Message details", "Confirm channel"]) {
      expect(original).toContain(value);
    }
    const fixed = await message({ ...fields, channel: "social", confirmed: true, method: "owner" }, true, true);
    for (const value of ["Your choice", "Original channel", "#social"]) expect(fixed).toContain(value);
    expect(fixed).not.toContain("Needs review");
  });

  it("keeps a custom route intact without offering an invalid confirmation or hiding chat actions", async () => {
    const html = await message({ status: "local", delivery: "local", channel: "alerts", method: "yaml" }, true, true);
    expect(html).toContain("#alerts");
    expect(html).toContain("Routing rule");
    expect(html).not.toContain("Destination channel");
    expect(html).not.toContain("Confirm channel");
    expect(messageOptions({ ...group, status: "local", channel: "alerts" }, group.key, actions).conversation).toBe("View conversation");
  });

  it("keeps pins and channel counts visible, and puts message type, review and intent inside filters", async () => {
    type Props = { page: HubPage; filters: HubQuery; filter: () => void; refresh: () => void };
    const { ChannelOverview, Conversations } = await vi.importActual<Record<string, ComponentType<Props>>>(
      "../apps/web/app/hub/filters.tsx",
    );
    const page: HubPage = {
      messages: [], nextCursor: null, total: 130, areas, areaCounts: { work: 104, research: 26, projects: 0, personal: 0 },
      channels: ["plans", "review"], groupCount: 85, dmCount: 45, reviewCount: 14, oldestAt: group.occurredAt, newestAt: "2026-09-12T10:01:02Z",
      pinned: [{ conversationKey: group.conversationKey!, chatKind: "group", chatName: "Trail crew", network: "WhatsApp", account: "Work", count: 36 }],
    };
    const props = { page, filters: {}, filter: vi.fn(), refresh: vi.fn() };
    const overview = renderToStaticMarkup(createElement(ChannelOverview, props));
    for (const value of ["Work", "104", "130"]) expect(overview).toContain(value);
    for (const value of ["Needs review", "Unclear intent", "Groups", "DMs"]) expect(overview).not.toContain(value);
    const flagged = await filters(page, { needsReview: true, channel: "review" });
    for (const value of ["Groups", "85", "DMs", "45", "Needs review", "14", "Unclear intent", "checked=", "10 Sept 2026", "12 Sept 2026", "Berlin time"]) {
      expect(flagged).toContain(value);
    }
    const chats = renderToStaticMarkup(createElement(Conversations, props));
    for (const value of ["Trail crew", "36"]) expect(chats).toContain(value);
    expect(chats).not.toContain(group.conversationKey);
  });

  it("distinguishes requested dates and actual import progress, pause and completion", async () => {
    type Props = { history: NonNullable<BeeperStatus["history"]>; paused: boolean };
    const { HistoryProgress } = await vi.importActual<{ HistoryProgress: ComponentType<Props> }>(
      "../apps/web/app/hub/connectors.tsx",
    );
    function render(state: Props["history"]["state"], paused: boolean) {
      const history = { state, imported: 32, from: group.occurredAt, until: "2026-10-10T10:11:12Z",
        checkedRooms: 5, totalRooms: 8, incompleteRooms: 2, emptyRooms: 1 };
      return renderToStaticMarkup(createElement(HistoryProgress, { history, paused }));
    }
    expect(render("importing", false)).toContain("Importing from Beeper");
    expect(render("importing", true)).toContain("Import paused");
    const partial = render("partial", false);
    for (const value of ["Partial import", "5 of 8 chats checked", "3 chats", "refresh accounts"]) expect(partial).toContain(value);
    expect(partial).not.toContain("Import complete");
    const complete = render("complete", false);
    for (const value of ["Import complete", "32 messages imported", "Requested", "10 Oct 2026"]) expect(complete).toContain(value);
  });

  it("keeps hosted routes from results, later pages and the active filter without listing unused triggers", async () => {
    const triggers = ["slack", "manual", "paper"];
    const page = { messages: [{ ...group, channel: "observed" }], nextCursor: "more",
      channelCounts: { "later-page": 1 }, channels: actions.channels };
    const archive = await filters({ ...page, windowDays: 30, receiptWindowDays: 7 },
      { visibility: "quiet", channel: "selected" }, "hosted", triggers);
    for (const label of ["Intent or delivery route", "Unclear intent", "Plans", "#selected", "#later-page", "#observed", "Slack"]) {
      expect(archive).toContain(label);
    }
    const receipts = await filters(page, {}, "hosted", triggers);
    expect(receipts).toContain("#observed");
    expect(receipts).not.toMatch(/#plans|Unclear intent/);
    for (const html of [archive, receipts]) expect(html).not.toMatch(/#slack|#manual|#paper/);
    expect(await filters(page, {}, "development", triggers)).toContain("#manual");
  });

  it("hides Gmail setup and delivery filters while retaining support for saved Gmail originals", async () => {
    for (const mode of ["private", "hosted", "development"]) {
      const html = await filters({
        messages: [{ ...group, source: "gmail", channel: "gmail-labeled" }], nextCursor: null,
        sourceCounts: { gmail: 5 }, channelCounts: { "gmail-labeled": 5 }, emailCount: 0,
      }, {}, mode);
      expect(html).not.toMatch(/gmail/i);
      if (mode === "private") expect(html).toContain("IMAP Mail");
      else {
        expect(html).toContain("All routes");
        expect(html).not.toContain("IMAP Mail");
        expect(html).not.toContain("Email");
      }
    }
    const html = await message({
      source: "gmail", network: null, chatKind: "email", chatName: "Schedule", sender: "Pat <pat@example.test>",
      chatId: "thread-77", channel: "gmail-labeled", text: "Please review",
    }, false, true);
    for (const value of ["Gmail", "Schedule", "pat@example.test", "thread-77", "#gmail-labeled", "Email preview"]) {
      expect(html).toContain(value);
    }
  });

  it("shows a local IMAP subject and sender before exposing the plain body in the sheet", async () => {
    const mail: HubMessage = {
      ...group, source: "lrz", network: "IMAP", chatKind: "email", chatName: "Seminar <agenda>",
      chatId: null, sender: "Pat <pat@example.test>", senderId: null, account: "imap.example.org",
      status: "local", delivery: "local", area: "research", areaMethod: "source", channel: "lrz",
      text: "Room change\n<img src='https://example.test/track'>", truncated: true,
      method: null, predictedChannel: null, reason: null,
    };
    const html = await message(mail, true);
    for (const value of ["IMAP Mail", "Seminar &lt;agenda&gt;", "pat@example.test", "Research"]) expect(html).toContain(value);
    for (const value of ["#lrz", "Room change", "https://", mail.conversationKey!]) expect(html).not.toContain(value);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(messageOptions(mail, mail.key, actions).conversation).toBe("View thread");
    expect(messageOptions({ ...mail, discussionCount: 2 }, mail.key, actions).channels).toBeUndefined();
    const body = await message(mail, true, true);
    for (const value of ["Room change", "&lt;img", "truncated", "Message details", "Message channel"]) expect(body).toContain(value);
    for (const value of ["<img", "href=", "Thread ID", "Email preview", "Intent", "Pin chat", "Group default", mail.conversationKey!]) {
      expect(body).not.toContain(value);
    }
  });

  it("separates a group default, an individual channel and intent from context-based DMs", async () => {
    const fields = {
      status: "local", delivery: "local", area: "personal", areaMethod: "topic", defaultArea: "work",
    } as const;
    const preview = await message(fields, true);
    expect(preview).toContain("Personal");
    expect(preview).not.toContain("Plans");
    const html = await message(fields, true, true);
    expect(html).toContain("Plans");
    for (const value of ["Group default", "Work", "Message channel", "Intent"]) expect(html).toContain(value);
    const dm = await message({ ...fields, chatKind: "dm", defaultArea: undefined }, true, true);
    expect(dm).toContain("Message channel");
    expect(dm).not.toContain("Group default");
  });

  it("shows all four local destinations even when empty and gives email its own filter and thread controls", async () => {
    type Props = { page: HubPage; filters: HubQuery; filter: () => void; refresh: () => void };
    const { ChannelOverview, Conversations } = await vi.importActual<Record<string, ComponentType<Props>>>(
      "../apps/web/app/hub/filters.tsx",
    );
    const scope = {
      conversationKey: "b".repeat(64), chatName: "Seminar", chatKind: "email" as const,
      network: "IMAP", account: "imap.example.org", count: 2,
    };
    const page: HubPage = {
      messages: [], nextCursor: null, total: 3, areaCounts: { work: 1, research: 2, projects: 0, personal: 0 },
      areas, channelCounts: { plans: 1, lrz: 2 }, emailCount: 2, groupCount: 1, dmCount: 0, pinned: [scope],
    };
    const props = { page, filters: {}, filter: vi.fn(), refresh: vi.fn() };
    const overview = renderToStaticMarkup(createElement(ChannelOverview, props));
    for (const value of ["Work", "Research", "Projects", "Personal"]) expect(overview).toContain(value);
    expect(overview).not.toContain("#lrz");
    expect(overview).not.toContain("#plans");
    const tabs = await filters(page);
    for (const value of ["All types", "Email", "2", "IMAP Mail"]) expect(tabs).toContain(value);
    expect(renderToStaticMarkup(createElement(Conversations, props))).toContain("Seminar");
    const thread = renderToStaticMarkup(createElement(Conversations, {
      ...props, page: { ...page, scope }, filters: { conversationKey: scope.conversationKey },
    }));
    expect(thread).toContain("Unpin thread");
    expect(thread).not.toContain("IMAP DM");
    expect(thread).not.toContain(scope.conversationKey);
  });

  it("describes IMAP saved mail count without claiming the mailbox is connected", async () => {
    type Props = { summary: { count: number; newestAt: string | null; lastImportedAt: string | null } };
    const { ImapSummary } = await vi.importActual<{ ImapSummary: ComponentType<Props> }>("../apps/web/app/hub/connectors.tsx");
    const populated = renderToStaticMarkup(createElement(ImapSummary, {
      summary: { count: 17, newestAt: group.occurredAt, lastImportedAt: group.receivedAt },
    }));
    for (const value of ["IMAP Mail", "Read-only", "17", "Last import"]) expect(populated).toContain(value);
    expect(populated).not.toContain("Connected");
    const empty = renderToStaticMarkup(createElement(ImapSummary, { summary: { count: 0, newestAt: null, lastImportedAt: null } }));
    expect(empty).toContain("No saved mail");
    expect(empty).not.toContain("Last import");
  });

  it("distinguishes broker delivery and session links from private discussion controls", async () => {
    type Props = { message: HubMessage; actions: typeof actions };
    const { OriginalMessage } = await vi.importActual<{ OriginalMessage: ComponentType<Props> }>("../apps/web/app/hub/message-row.tsx");
    const { DiscussionRow } = await vi.importActual<Record<string, ComponentType<Props>>>(
      "../apps/web/app/hub/discussion.tsx",
    );
    const props = { actions, message: { ...group, area: "work", areaMethod: "topic", defaultArea: "work",
      discussionCount: 3, discussionKey: "private-discussion", status: "delivered", sessionId: "a/b?c" } } as const;
    const row = renderToStaticMarkup(createElement(DiscussionRow, props));
    for (const value of ["3 messages", "WhatsApp", "#Work", "Delivered"]) expect(row).toContain(value);
    expect(row).not.toContain("private-discussion");
    const original = renderToStaticMarkup(createElement(OriginalMessage, props));
    expect(original).toContain('href="/s/a%2Fb%3Fc"');
    expect(original).toContain("Delivered");
    expect(original).not.toContain("Destination channel");
    const local = { ...props.message, status: "local", sessionId: null, channel: "review", needsReview: true, quiet: true } as const;
    const preview = renderToStaticMarkup(createElement(DiscussionRow, { actions, message: local }));
    expect(preview).not.toContain("Quiet");
    for (const value of ["Needs review", "#review", "Unclear intent", "Delivered"]) expect(preview).not.toContain(value);
    const detail = renderToStaticMarkup(createElement(OriginalMessage, { actions, message: local }));
    expect(detail).toContain("Message topic");
    expect(detail).not.toContain("Topic differs from Work");
  });

  it("keeps Archive separate from project channels and clears project and pinned scope", async () => {
    type Props = { page: HubPage; filters: HubQuery; filter: () => void };
    const { ChannelOverview, channelFilter } = await vi.importActual<{
      ChannelOverview: ComponentType<Props>;
      channelFilter: (filters: HubQuery, value?: HubArea | "archive") => HubQuery;
    }>("../apps/web/app/hub/filters.tsx");
    const render = (filters: HubQuery) => renderToStaticMarkup(createElement(ChannelOverview, {
      page: { messages: [], nextCursor: null, quietCount: 17, areas,
        areaCounts: { work: 9, research: 11, projects: 13, personal: 16 } }, filters, filter: vi.fn(),
    }));
    const active = { area: "work", conversationKey: "private", q: "test", source: "whatsapp" } as const;
    const archive = channelFilter(active, "archive");
    expect(archive).toEqual({ q: "test", source: "whatsapp", visibility: "quiet" });
    expect(channelFilter(archive, "projects")).toEqual({ q: "test", source: "whatsapp", area: "projects" });
    expect(channelFilter(archive)).toEqual({ q: "test", source: "whatsapp" });
    const html = render(archive);
    expect(html).toContain('value="archive" selected=""');
    expect(html).toContain("Archive (17)");
    expect(html).toContain(">17<");
    expect(html).not.toContain("Quiet");
    expect(render(active)).not.toContain("Archive (17)");
    expect(render(active)).not.toContain(">17<");
    expect(render({})).toContain(">49<");
    const pin = render({ conversationKey: "private" });
    for (const hidden of [">9<", ">11<", ">13<", ">16<", ">17<", ">49<", 'aria-pressed="true"']) expect(pin).not.toContain(hidden);
    expect(pin).toContain('value="pinned" disabled="" selected=""');
  });

  it("changes just the selected text and archives or restores the entire current exchange", () => {
    const row: HubMessage = { ...group, key: "matched", area: "research", status: "local", discussionCount: 5,
      discussionKey: "first", discussionLatestKey: "latest" };
    const options = messageOptions(row, "clicked", actions);
    expect(options.channels).toEqual(areas);
    expect(options.setChannel("personal")).toEqual({ key: "clicked", scope: "message", area: "personal" });
    expect(options.move).toEqual({ label: "Archive", command: { key: "latest", discussionKey: "first", quiet: true } });
    expect(messageOptions({ ...row, quiet: true }, "clicked", actions).move)
      .toEqual({ label: "Restore", command: { key: "latest", discussionKey: "first", quiet: false } });
    expect(messageOptions({ ...row, status: "queued" }, "clicked", actions)).toMatchObject({
      conversation: null, channels: undefined, move: null,
    });
  });

  it("starts the local sheet at the clicked text and keeps metadata out of the conversation", async () => {
    const { DiscussionDetails } = await vi.importActual<{ DiscussionDetails: ComponentType<SheetProps> }>(
      "../apps/web/app/hub/message-sheet.tsx",
    );
    const clicked = { ...group, key: "second", status: "local", area: "research" } as const;
    const first = { ...clicked, key: "first", text: "First" };
    const row = { ...first, discussionKey: "first", discussionCount: 2 };
    const read = vi.spyOn(await import("../apps/web/app/hub/use-hub"), "useHub").mockReturnValue({
      data: { messages: [clicked, first], nextCursor: null, newerCursor: null },
      previous: undefined, refresh: vi.fn(), replace: vi.fn(),
    });
    try {
      const render = (mode: SheetProps["selection"]["mode"]) => renderToStaticMarkup(createElement(DiscussionDetails, {
        actions, selection: { message: row, key: clicked.key, mode },
      }));
      const conversation = render("conversation");
      expect(JSON.parse(read.mock.calls[0][2]!)).toEqual({ conversationKey: group.conversationKey, anchorKey: "second", excludeGmail: true });
      expect(conversation).toContain("Pin chat");
      expect(conversation).toContain('aria-current="true"');
      expect(conversation.match(/data-original=/g)).toHaveLength(2);
      for (const value of ["Local only", "Message channel", "Save channel", "Group default", "Source details", group.chatId!]) {
        expect(conversation).not.toContain(value);
      }
      const details = render("details");
      expect(JSON.parse(read.mock.calls[1][2]!)).toEqual({ discussionKey: "first", anchorKey: "second", limit: 1, excludeGmail: true });
      expect(details.match(/data-original=/g)).toHaveLength(1);
      expect(details).not.toContain(">First<");
      expect(details).toContain("Message channel");
      expect(details).toContain("Local only");
    } finally {
      read.mockRestore();
    }
  });

  it("uses the selected preview sender for a DM sheet and never widens an unavailable original", async () => {
    const { DiscussionDetails } = await vi.importActual<{ DiscussionDetails: ComponentType<SheetProps> }>(
      "../apps/web/app/hub/message-sheet.tsx",
    );
    const message = {
      ...group, status: "local", chatKind: "dm", sender: "user-001", senderId: "user-001", chatName: "user-001",
      discussionKey: "start", discussionCount: 2, discussionPreview: [
        { key: "start", sender: "Sam", occurredAt: group.occurredAt, text: "One" },
        { key: "second", sender: null, occurredAt: group.receivedAt, text: "Two" },
      ],
    } as const;
    const read = vi.spyOn(await import("../apps/web/app/hub/use-hub"), "useHub").mockReturnValue({
      data: { messages: [], nextCursor: null, newerCursor: null }, previous: undefined, refresh: vi.fn(), replace: vi.fn(),
    });
    try {
      const render = (key: string) => renderToStaticMarkup(createElement(DiscussionDetails, {
        actions, selection: { message, key, mode: "conversation" },
      }));
      const first = render("start"), second = render("second");
      expect(first).toContain(">Sam<");
      expect(second).toContain(">Unknown sender<");
      for (const html of [first, second]) {
        expect(html).toContain("no longer available");
        for (const hidden of ["user-001", ">One<", ">Two<", "data-original="]) expect(html).not.toContain(hidden);
      }
      expect(read).toHaveBeenCalledTimes(2);
      expect(JSON.parse(read.mock.calls[1][2]!)).toEqual({ conversationKey: group.conversationKey, anchorKey: "second", excludeGmail: true });
    } finally {
      read.mockRestore();
    }
  });

  it("hides both stale chat and pinned sources on authorization loss", async () => {
    const { Messages } = await vi.importActual<{ Messages: ComponentType<{ mode: string; channels: string[] }> }>(
      "../apps/web/app/hub/messages.tsx",
    );
    const previous: Loaded = { messages: [group], nextCursor: null, pages: 1, pinned: [{
      conversationKey: "private", chatName: "Private pin", chatKind: "group", network: null, account: null, count: 1,
    }] };
    const read = vi.spyOn(await import("../apps/web/app/hub/use-hub"), "useTimeline").mockReturnValue({
      error: "auth", previous, refresh: vi.fn(), replace: vi.fn(),
    });
    try {
      for (const mode of ["private", "hosted"]) {
        const html = renderToStaticMarkup(createElement(Messages, { mode, channels: [] }));
        expect(html).toContain("Sign in again");
        for (const hidden of ["Private pin", "Message history", "Message navigation", "Pat"]) expect(html).not.toContain(hidden);
      }
    } finally {
      read.mockRestore();
    }
  });

  it("keeps compatible source and type filters in sync with sidebar counts, including Slack DMs", async () => {
    const { compatibleSource } = await vi.importActual<{
      compatibleSource: (source: string, kind: HubQuery["chatKind"]) => boolean;
    }>("../apps/web/app/hub/filters.tsx");
    expect(compatibleSource("slack", "dm")).toBe(true);
    expect(compatibleSource("slack", "group")).toBe(false);
    for (const source of ["slack", "whatsapp", "beeper", "gmail", "lrz", "calendar", "manual"]) {
      for (const kind of ["dm", "group", "email", undefined] as const) {
        expect(compatibleSource(source, kind)).toBe(hubSourceFitsKind(source, kind));
      }
    }
  });

  it("uses the same discussion view for hosted receipts with only presentation controls", async () => {
    type Props = { message: HubMessage; actions: typeof actions & { hosted: boolean } };
    const { OriginalMessage } = await vi.importActual<{ OriginalMessage: ComponentType<Props> }>("../apps/web/app/hub/message-row.tsx");
    const { DiscussionRow } = await vi.importActual<Record<string, ComponentType<Props>>>(
      "../apps/web/app/hub/discussion.tsx",
    );
    const { Messages } = await vi.importActual<{ Messages: ComponentType<{ mode: string; channels: string[] }> }>(
      "../apps/web/app/hub/messages.tsx",
    );
    const host = renderToStaticMarkup(createElement(Messages, { mode: "hosted", channels: ["plans"] }));
    for (const label of ["Search messages", "Filters", "Archive", "All channels"]) expect(host).toContain(label);
    for (const label of ["Local only", "IMAP Mail", "Local hub", "Discussions", "All routes", "Gmail", "Message view", "Quiet", "Main"]) expect(host).not.toContain(label);
    const dev = renderToStaticMarkup(createElement(Messages, { mode: "development", channels: ["plans"] }));
    expect(dev).not.toContain("Discussions");
    const props: Props = {
      actions: { ...actions, hosted: true },
      message: { ...group, area: "work", areaMethod: "source", defaultArea: "work",
        key: "hosted-example", discussionKey: "hosted-group", discussionCount: 2, discussionMixedDelivery: true,
        status: "delivered", sessionId: "work/a?b" },
    };
    const row = renderToStaticMarkup(createElement(DiscussionRow, props));
    for (const label of ["Mixed delivery", "2 messages", "WhatsApp", "Work"]) expect(row).toContain(label);
    expect(row).not.toContain("Delivered");
    const html = renderToStaticMarkup(createElement(OriginalMessage, props));
    for (const label of ["Delivered", "#plans", "Batch", 'href="/s/work%2Fa%3Fb"', "Message channel", "Save channel"]) {
      expect(html).toContain(label);
    }
    for (const label of ["Group default", "Pin chat", "Confirm intent", "View conversation", "Local only"]) {
      expect(html).not.toContain(label);
    }
    const options = messageOptions(props.message, "hosted-clicked", props.actions);
    expect(options.move?.label).toBe("Archive");
    expect(options.conversation).toBeNull();
    expect(options.channels).toEqual(areas);
    expect(messageOptions({ ...props.message, quiet: true }, "hosted-clicked", props.actions).move?.label).toBe("Restore");
    expect(messageOptions({ ...group, discussionKey: "local" }, "local", props.actions).move).toBeNull();
  });

  it("shows imported contacts by message day in the hosted chat and keeps both history windows clear", async () => {
    const { Messages } = await vi.importActual<{ Messages: ComponentType<{ mode: string; channels: string[] }> }>(
      "../apps/web/app/hub/messages.tsx",
    );
    const dm: HubMessage = { ...imported, chatKind: "dm", sender: null, chatName: "Jo" };
    const data: Loaded = {
      messages: [dm], nextCursor: null, pages: 1, areas, channels: actions.channels,
      windowDays: 30, receiptWindowDays: 7, emailCount: 0, channelCounts: { plans: 1, lrz: 0 },
    };
    const read = vi.spyOn(await import("../apps/web/app/hub/use-hub"), "useTimeline").mockReturnValue({
      data, previous: undefined, refresh: vi.fn(), replace: vi.fn(),
    });
    try {
      const html = renderToStaticMarkup(createElement(Messages, { mode: "hosted", channels: [] }));
      expect(html).toMatch(/10 Sept 2026[\s\S]*>Jo<[\s\S]*12:11[\s\S]*WhatsApp[\s\S]*#Research/);
      for (const hidden of ["Received ", "21 Sept", "Imported", "Local only", "Queued", "Gmail", dm.senderId!]) {
        expect(html).not.toContain(hidden);
      }
      const choices = await filters(data, {}, "hosted");
      for (const label of ["Email (0)", "IMAP Mail", "Imported", "Queued", "30 days", "7 days", "Berlin time"]) {
        expect(choices).toContain(label);
      }
      expect(choices).not.toMatch(/gmail|#lrz|Local only/i);
      for (const mode of ["private", "development", "hosted"]) {
        expect(await filters({ messages: [], nextCursor: null }, {}, mode)).not.toContain("Imported");
      }
    } finally {
      read.mockRestore();
    }
  });

  it("anchors imported conversations at the selected message, restricting edits and moving the latest exchange", async () => {
    const { DiscussionDetails } = await vi.importActual<{ DiscussionDetails: ComponentType<SheetProps> }>(
      "../apps/web/app/hub/message-sheet.tsx",
    );
    const last = { ...imported, key: imported.key.replace("101112", "101113"), occurredAt: "2026-09-10T10:11:13Z", text: "Second" };
    const row = { ...imported, discussionKey: imported.key, discussionLatestKey: last.key, discussionCount: 2 };
    const options = messageOptions(row, last.key, hosted);
    expect(options.conversation).toBe("View conversation");
    expect(options.setChannel("personal")).toEqual({ key: last.key, scope: "message", area: "personal" });
    const move = { key: last.key, discussionKey: imported.key };
    expect(options.move).toEqual({ label: "Archive", command: { ...move, quiet: true } });
    expect(messageOptions({ ...row, quiet: true }, last.key, hosted).move)
      .toEqual({ label: "Restore", command: { ...move, quiet: false } });
    expect(messageOptions(row, last.key, actions)).toMatchObject({ channels: undefined, conversation: null, move: null });
    const read = vi.spyOn(await import("../apps/web/app/hub/use-hub"), "useHub").mockReturnValue({
      data: { messages: [last, imported], nextCursor: imported.key, newerCursor: last.key },
      previous: undefined, refresh: vi.fn(), replace: vi.fn(),
    });
    try {
      const render = (mode: SheetProps["selection"]["mode"]) => renderToStaticMarkup(createElement(DiscussionDetails, {
        actions: hosted, selection: { message: row, mode, key: last.key },
      }));
      const conversation = render("conversation");
      expect(JSON.parse(read.mock.calls[0][2]!)).toEqual({ conversationKey: row.conversationKey, anchorKey: last.key, excludeGmail: true });
      expect(conversation).toMatch(/Older messages[\s\S]*Check &lt;img[\s\S]*Second[\s\S]*Newer messages/);
      expect(conversation).toContain('aria-current="true"');
      const details = render("details");
      expect(JSON.parse(read.mock.calls[1][2]!)).toEqual({ discussionKey: row.discussionKey, anchorKey: last.key, limit: 1, excludeGmail: true });
      for (const label of ["WhatsApp group via Beeper", "Team &lt;sync&gt;", "Pat", "Second", "Imported", "21 Sept", "Message channel", "Confirm intent"]) {
        expect(details).toContain(label);
      }
      for (const hidden of ["Received ", "Group default", "Pin chat", "#plans", "Local only", "Open agent session", row.senderId!, row.conversationKey!]) {
        expect(conversation + details).not.toContain(hidden);
      }
    } finally {
      read.mockRestore();
    }
  });

  it("keeps IMAP subjects in hosted chat and plain email bodies and per-message edits in the sheet", async () => {
    const mail: HubMessage = {
      ...imported, key: imported.key.replace("whatsapp", "lrz"), source: "lrz", channel: "lrz", chatKind: "email",
      chatName: "Seminar <agenda>", sender: "Pat <pat@example.test>", network: "IMAP", senderId: null,
      text: "Room change\n<img src='https://example.test/track'>", method: null, predictedChannel: null,
    };
    const options = messageOptions({ ...mail, discussionCount: 2 }, mail.key, hosted);
    expect(options.conversation).toBe("View thread");
    expect(options.channels).toBeUndefined();
    const bubble = await message(mail);
    for (const label of ["IMAP Mail", "Seminar &lt;agenda&gt;", "pat@example.test", "#Research"]) expect(bubble).toContain(label);
    expect(bubble).not.toContain("Room change");
    const { DiscussionDetails } = await vi.importActual<{ DiscussionDetails: ComponentType<SheetProps> }>(
      "../apps/web/app/hub/message-sheet.tsx",
    );
    const body = renderToStaticMarkup(createElement(DiscussionDetails, {
      actions: hosted, selection: { message: mail, mode: "details", key: mail.key },
    }));
    for (const label of ["Room change", "&lt;img", "Imported", "Save channel"]) expect(body).toContain(label);
    expect(body).not.toMatch(/<img|href=|Email preview|#lrz|Intent|Pin thread|Local only|Gmail/);
  });

  it("keeps review summaries in details and attributes the status to imported WhatsApp only", async () => {
    const reviewed = { ...imported, needsReview: true, liveReview: { state: "reviewed", summary: "Confirm the <draft>", intent: "request" } } as const;
    const bubble = await message(reviewed);
    expect(bubble).toContain("Reviewed");
    expect(bubble).not.toContain("Confirm the");
    const original = await message(reviewed, false, true);
    expect(original).toContain("Deputy’s review");
    expect(original).toContain("Awaiting your confirmation");
    expect(original).not.toContain("Needs review");
    expect(original).toContain("Confirm the &lt;draft&gt;");
    expect(original).toContain("Request");
    const blocked = await message({ ...imported, liveReview: { state: "quota" } }, false, true);
    expect(blocked).toContain("Review paused");
    expect(blocked).toContain('href="/dashboard#models"');
    expect(await message({ ...imported, liveReview: { state: "uncertain" } }, false, true)).toContain("unconfirmed");
    for (const other of [{ ...reviewed, source: "lrz", chatKind: "email" as const }, { ...group, liveReview: reviewed.liveReview }]) {
      expect(await message(other, false, true)).not.toContain("Confirm the");
    }
  });

  it("keeps search terms in the request body and never follows a redirect with message queries", async () => {
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ messages: [], nextCursor: null }));
    try {
      const body = JSON.stringify({ q: "private search" });
      await hubRequest("messages", body);
      expect(request).toHaveBeenCalledWith("/api/hub/messages", expect.objectContaining({
        method: "POST", cache: "no-store", redirect: "error", body,
      }));
      request.mockResolvedValue(Response.json({ error: "private error" }, { status: 403 }));
      await expect(hubRequest("messages", body)).rejects.toThrow(/^auth$/);
    } finally {
      request.mockRestore();
    }
  });
});
