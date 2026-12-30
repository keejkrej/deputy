import { describe, expect, it } from "vitest";

import { localProjection } from "../agent/lib/hub/areas";
import type { HubMessage, HubQuery } from "../agent/lib/hub/contracts";
import { groupLocalMessages } from "../agent/lib/hub/groups";
import { chatReadingOrder } from "../agent/lib/hub/order";

const start = Date.parse("2026-12-20T14:00:00Z");
function message(id: number, text: string, patch: Partial<HubMessage> = {}): HubMessage {
  const occurredAt = patch.occurredAt ?? new Date(start + id * 1_000).toISOString();
  const source = patch.source ?? "whatsapp";
  const key = occurredAt.replace(/[:.]/g, "") + "-" + source + "-" + id.toString(16).padStart(24, "0");
  return {
    key, source, occurredAt, receivedAt: occurredAt, text, type: "message.received",
    network: "WhatsApp", account: "account-a", conversationKey: "a".repeat(64),
    chatKind: "group", chatId: "room", chatName: "Team", sender: "Sam", senderId: "sam",
    area: "personal", areaMethod: "fallback",
    channel: "review", delivery: "local", method: "rules", needsReview: false,
    reason: null, predictedChannel: null, confirmed: false, status: "local",
    sessionId: null, itemId: null, ...patch,
  };
}
const feed = (rows: HubMessage[], query: HubQuery = {}) =>
  groupLocalMessages(rows, { view: "discussions", visibility: "all", ...query });
const details = (rows: HubMessage[], first: HubMessage, query: HubQuery = {}) =>
  groupLocalMessages(rows, { discussionKey: first.key, ...query });
const work = { area: "work", areaMethod: "topic" } as const;
const post = "https://x.com/author/status/123?s=20";
const link = (id: number) => message(id, post, { areaMethod: "topic", defaultArea: "work" });

function hosted(id: number, text: string, patch: Partial<HubMessage> = {}) {
  const row = message(id, text, { status: "queued", delivery: "batch", ...patch });
  return { ...row, key: "hosted-" + row.key };
}

describe("chat previews", () => {
  it("only joins adjacent visible messages with a known matching sender, never by display name", () => {
    for (const create of [message, hosted]) {
      const rows = ["one", "one", "two", "two", null, null].map((senderId, i) =>
        create(i, post, { senderId, sender: "Pat" }));
      const [result] = feed(rows).messages;
      expect(result.discussionPreview).toStrictEqual(rows.slice(1).map(({ key, sender, occurredAt, text }, i) => ({
        key, sender, occurredAt, text, ...(i === 2 && { sameSender: true }),
      })));
      for (const senderId of ["private-id", "id".repeat(150)]) {
        const fallback = create(7, post, { sender: senderId.slice(0, 256), senderId });
        expect(feed([rows[0], fallback]).messages[0].discussionPreview?.[1].sender).toBeNull();
      }
    }
  });

  it("shows a continuous window of five with the selected receipt in place, even for older matches", () => {
    const rows = Array.from({ length: 10 }, (_, i) => hosted(i, "Update " + i + " " + post, {
      sender: i % 2 ? "Lee" : "Sam", senderId: i % 2 ? "lee" : "sam",
      ...(i === 2 && { status: "delivered", sessionId: "private-session", channel: "requests",
        searchMatch: true, needsReview: true, mentionsOwner: true }),
    }));
    const preview = rows.map(({ key, sender, occurredAt, text }) => ({ key, sender, occurredAt, text }));
    expect(feed(rows).messages[0].discussionPreview).toStrictEqual(preview.slice(-5));
    for (const query of [{ q: "Update 2" }, { status: "delivered" }, { channel: "requests" }, { needsReview: true }] as const) {
      const [result] = feed(rows, query).messages;
      expect(result).toMatchObject({
        key: rows[2].key, discussionKey: rows[0].key, discussionLatestKey: rows[9].key, discussionCount: 10,
        discussionMixedDelivery: true, status: "delivered",
      });
      expect(result.discussionPreview).toStrictEqual(preview.slice(2, 7));
    }
    const quiet = [...rows.slice(0, -1), { ...rows[9], quiet: true, quietDiscussionKey: rows[0].key }];
    expect(feed(quiet, { visibility: "main" })).toMatchObject({ messages: [], quietCount: 1 });
    expect(feed(quiet, { visibility: "quiet" }).messages[0].discussionPreview).toStrictEqual(preview.slice(-5));
    expect(groupLocalMessages(rows, {}).messages[0]).not.toHaveProperty("discussionPreview");
    expect(details(rows, rows[0]).messages[0]).not.toHaveProperty("discussionPreview");
  });

  it("keeps the original and display truncation flags without splitting Unicode in a DM", () => {
    const dm = { chatKind: "dm" } as const;
    const a = message(1, "Could you", { ...dm, truncated: true });
    const b = message(2, "x".repeat(511) + "📨", { ...dm, linkedMessageKey: a.key.split("Z-")[1], sender: null });
    const [result] = feed([b, a]).messages;
    expect(result.discussionPreview).toStrictEqual([
      { key: a.key, sender: a.sender, occurredAt: a.occurredAt, text: a.text, truncated: true },
      { key: b.key, sender: null, occurredAt: b.occurredAt, text: "x".repeat(511), truncated: true },
    ]);
    expect(details([b, a], a).messages).toEqual([b, a]);
    expect(feed([a]).messages[0]).not.toHaveProperty("discussionPreview");
  });

  it("uses sent times for hosted chat bubbles without changing receipt keys or paging order", () => {
    const a = hosted(1, "Second " + post);
    const b = { ...hosted(2, "First " + post), occurredAt: new Date(start).toISOString() };
    const [result] = feed([a, b]).messages;
    expect(result).toMatchObject({
      key: b.key, discussionKey: a.key, discussionLatestKey: b.key, discussionEndedAt: b.receivedAt,
      discussionPreview: [{ key: b.key, occurredAt: b.occurredAt }, { key: a.key, occurredAt: a.occurredAt }],
    });
    const originals = details([a, b], a).messages;
    expect(chatReadingOrder(originals)).toEqual([b, a]);
    expect(originals).toEqual([b, a]);
  });

  it("uses the same order for tied hosted originals and previews while retaining the detail cursor", () => {
    const occurredAt = new Date(start).toISOString();
    const rows = [hosted(1, post, { occurredAt }), hosted(2, post, { occurredAt }), hosted(3, post, { occurredAt })];
    const page = details(rows, rows[0], { limit: 2 });
    expect(chatReadingOrder(page.messages)).toEqual([rows[1], rows[2]]);
    expect(page.messages).toEqual([rows[2], rows[1]]);
    expect(page.nextCursor).toBe(rows[1].key);
    expect(feed(rows).messages[0].discussionPreview?.map((row) => row.key)).toEqual(rows.map((row) => row.key));
  });

  it("omits previews for mail and non-chat events even when they claim a chat kind", () => {
    for (const patch of [
      { source: "imap", chatKind: "email" }, { source: "gmail", chatKind: "dm" },
      { source: "calendar", chatKind: "group" }, { type: "event.updated", chatKind: "dm" },
    ] as const) {
      const rows = [hosted(1, post, patch), hosted(2, post, patch)];
      for (const row of feed(rows).messages) expect(row).not.toHaveProperty("discussionPreview");
    }
  });
});

describe("hosted discussions", () => {
  it("keeps a discussion stable across handoff while preserving each receipt and separating local copies", () => {
    const a = hosted(1, "Could you", { status: "delivered", sessionId: "session-a", itemId: "item-a" });
    const b = hosted(2, "check the build?", { delivery: "digest" });
    const local = message(1, a.text);
    const unprefixed = message(3, a.text, { status: "queued", delivery: "batch" });
    const rows = [local, a, unprefixed, b];
    expect(feed(rows).total).toBe(3);
    expect(feed(rows, { status: "delivered" }).messages).toMatchObject([{
      discussionKey: a.key, discussionLatestKey: b.key, discussionCount: 2, discussionMixedDelivery: true,
      key: a.key, sessionId: "session-a", status: "delivered",
    }]);
    expect(details(rows, a).messages).toEqual([b, a]);
    expect(details(rows, local).messages).toEqual([local]);
    const delivered = { ...b, status: "delivered" as const, delivery: a.delivery, sessionId: "session-b" };
    expect(feed([a, delivered]).messages).toMatchObject([{ discussionKey: a.key, discussionCount: 2 }]);
    expect(feed([a, delivered]).messages[0].discussionMixedDelivery).toBeFalsy();
    expect(details([a, delivered], a).messages).toEqual([delivered, a]);
  });

  it("uses only scoped authoritative Gmail threads and sorts by receipt time without changing sent times", () => {
    const mail = { source: "gmail", chatKind: "email", type: "message.labeled", chatName: "Subject" } as const;
    const a = hosted(1, "First body", mail);
    const b = { ...hosted(2, "Reply body", { ...mail, chatName: "Re: Subject" }), occurredAt: new Date(start).toISOString() };
    const other = hosted(3, "Other body", { ...mail, account: "account-b" });
    const rows = [a, b, other];
    expect(feed(rows).messages).toMatchObject([
      { key: other.key, discussionCount: 1, text: "" },
      { key: b.key, discussionCount: 2, text: "", discussionEndedAt: b.receivedAt },
    ]);
    expect(feed(rows).messages[1]).not.toHaveProperty("discussionPreview");
    expect(details(rows, a).messages).toEqual([b, a]);
    expect(feed([a, b].map((row) => ({ ...row, conversationKey: null }))).total).toBe(2);
  });

  it("keeps hosted receipts visible and never groups unsupported events, accounts or unscoped chats", () => {
    const a = hosted(1, "Could you", { source: "beeper" });
    const b = hosted(2, "send the report?", { source: "beeper" });
    const rows = [a, b, hosted(3, "Thanks!"), hosted(4, post)];
    expect(feed(rows, { visibility: "main" })).toMatchObject({ total: 3, quietCount: 0 });
    for (const patch of [{ account: "account-b" }, { chatId: "other" }, { conversationKey: null }]) {
      expect(feed([a, { ...b, ...patch }]).total).toBe(2);
    }
    expect(feed([a, b].map((row) => ({ ...row, chatKind: "event" as const }))).total).toBe(2);
    expect(feed([a, b].map((row) => ({ ...row, key: row.key.slice("hosted-".length) }))).total).toBe(2);
    expect(feed([a, { ...b, occurredAt: new Date(start - 90_000).toISOString() }]).total).toBe(2);
  });

  it("resurfaces a new queued receipt of the same post after an owner dismissal", () => {
    const a = hosted(1, post, { quiet: true, quietMethod: "owner" });
    const b = hosted(2, post);
    expect(feed([a], { visibility: "main" })).toMatchObject({ total: 0, quietCount: 1 });
    expect(feed([a, b], { visibility: "main" })).toMatchObject({
      total: 1, quietCount: 0,
      messages: [{ key: b.key, discussionKey: a.key, discussionCount: 2, quiet: false, status: "queued" }],
    });
  });
});

describe("local discussions", () => {
  it("recovers a split request, classifies it together and keeps an unrelated DM separate", () => {
    const dm = { chatKind: "dm" } as const;
    const a = message(1, "Could you", dm);
    const b = message(2, "check the", dm);
    const c = message(3, "Work update?", { ...dm, ...work });
    const d = message(4, "Dinner tonight?", dm);
    const rows = [c, a, d, b];
    expect(feed(rows)).toMatchObject({
      total: 2, dmCount: 2, areaCounts: { work: 1, personal: 1, research: 0, projects: 0 },
      messages: [
        { key: d.key, discussionCount: 1, area: "personal" },
        { key: c.key, discussionCount: 3, discussionKey: a.key, area: "work",
          discussionStartedAt: a.occurredAt, discussionEndedAt: c.occurredAt },
      ],
    });
    expect(details(rows, a).messages).toEqual([c, b, a]);
    expect(feed(rows, { area: "work" }).messages).toHaveLength(1);
    expect(feed([...rows].reverse())).toEqual(feed(rows));
  });

  it("joins explicit English and German link introductions and project captions, leaving unrelated links alone", () => {
    for (const lead of ["Can you check:", "Kannst du dir das ansehen?"]) {
      const a = message(1, lead);
      expect(details([a, link(2)], a).messages).toEqual([link(2), a]);
      expect(feed([a, message(2, "Unrelated news " + post)]).total).toBe(2);
      expect(feed([a, message(2, post + " https://example.org")]).total).toBe(2);
      expect(feed([a, { ...link(2), senderId: "lee" }]).total).toBe(2);
    }
    const caption = localProjection({ payload: JSON.stringify(message(3, "for Projects")) });
    expect(feed([link(1), caption], { visibility: "main" }).messages)
      .toMatchObject([{ area: "projects", discussionCount: 2, quiet: false }]);
    expect(feed([link(1), message(2, "für die Party")]).total).toBe(2);
    expect(feed([message(1, "Dinner tonight?"), link(2)]).total).toBe(2);
    expect(feed([link(1), message(2, "https://x.com/other/status/789"), caption]).total).toBe(3);
    expect(feed([{ ...link(1), area: "work", areaMethod: "owner" }, caption]).total).toBe(2);
  });

  it("shows a bare X post with its standalone project label in either order, even when searching for the caption", () => {
    for (const create of [message, hosted]) {
      for (const [label, url, area] of [
        ["work", post, "work"], ["#PROJECTS!", "https://twitter.com/author/status/456", "projects"],
        ["Research.", "https://mobile.x.com/author/status/789", "research"],
      ] as const) {
        for (const pair of [[url, label], [label, url]]) {
          const rows = pair.map((text, i) => localProjection({
            payload: JSON.stringify(create(1 + i * 3, text, { chatKind: "dm" })),
          }));
          const search = rows.map((row) => ({ ...row, searchMatch: row.text === label }));
          for (const page of [feed(rows, { visibility: "main" }), feed(search, { visibility: "main", area, q: label })]) {
            expect(page).toMatchObject({
              total: 1, quietCount: 0, messages: [{
                discussionCount: 2, area, areaMethod: "topic", quiet: false,
                discussionPreview: pair.map((text) => ({ text })),
              }],
            });
          }
          expect(details(rows, rows[0]).messages).toEqual([...rows].reverse());
          expect(rows.find((row) => row.text === url)?.area).toBe("personal");
        }
      }
    }
  });

  it("keeps an ambiguous or unrelated post separate and respects project and sender boundaries", () => {
    const a = link(1);
    const label = message(4, "Work", work);
    for (const patch of [
      { senderId: "other" }, { senderId: null }, { account: "other" }, { chatId: "other" },
      { conversationKey: "b".repeat(64) }, { area: "research", areaMethod: "owner" },
      { area: "projects", areaMethod: "topic" }, { area: "personal", areaMethod: "owner" },
      { text: post + " and some news" }, { text: "https://x.com.example.org/user/status/123" },
      { text: "https://github.com/example/project/issues/42" }, { text: post + " https://example.org" },
      { truncated: true },
    ] as const) expect(feed([{ ...a, ...patch }, label]).total).toBe(2);
    for (const text of ["Work update", "New Work", "Work or Research"]) {
      expect(feed([a, { ...label, text }]).total).toBe(2);
    }
    expect(feed([a, message(92, label.text, work)]).total).toBe(2);
    expect(feed([a, message(2, "Unrelated", { senderId: "other" }), label]).total).toBe(3);
    expect(feed([a, message(2, "https://x.com/other/status/789"), label]).total).toBe(3);
    const unrelated = message(5, "https://x.com/other/status/789");
    expect(feed([a, label, unrelated], { visibility: "quiet" }).messages).toMatchObject([{ key: unrelated.key }]);
  });

  it("keeps a fresh project caption and repost together without pulling in the older post", () => {
    for (const create of [message, hosted]) {
      for (const labelFirst of [true, false]) {
        const old = create(1, post, { areaMethod: "topic" });
        const later = 2 * 86_400;
        const label = create(later + (labelFirst ? 0 : 3), "work", work);
        const repost = create(later + (labelFirst ? 3 : 0), "https://twitter.com/author/status/123", { areaMethod: "topic" });
        const other = create(later + 1, "Another chat", { conversationKey: "b".repeat(64), chatId: "another" });
        const pair = labelFirst ? [label, repost] : [repost, label];
        const rows = [old, other, label, repost];
        const page = feed(rows, { visibility: "main", area: "work" });
        expect(page.messages).toMatchObject([{
          discussionKey: pair[0].key, discussionCount: 2, discussionPreview: pair.map(({ key }) => ({ key })),
        }]);
        expect(details(rows, pair[0]).messages).toEqual([...pair].reverse());
        expect(details(rows, old).messages).toEqual([old]);
        if (create === message) expect(feed(rows, { visibility: "quiet" }).messages).toMatchObject([{ key: old.key }]);
      }
    }
  });

  it("does not join a standalone project label across an acknowledgement in either order", () => {
    const old = link(1);
    for (const labelFirst of [true, false]) {
      const label = message(labelFirst ? 86_400 : 86_403, "Work", work);
      const repost = link(labelFirst ? 86_403 : 86_400);
      for (const senderId of ["other", label.senderId]) {
        const ack = message(86_401, "OK", { senderId });
        const rows = [old, repost, ack, label];
        expect(feed(rows, { visibility: "main" }).messages).toMatchObject([{ key: label.key, discussionCount: 1 }]);
        expect(details(rows, old).messages).toEqual([repost, old]);
        expect(details([repost, ack, label], label).messages).toEqual([label]);
      }
    }
  });

  it("keeps uncaptioned duplicates, explicit replies and stale or foreign captions on their own terms", () => {
    const old = link(1);
    const repost = link(86_400);
    const label = message(86_403, "Projects", { area: "projects", areaMethod: "topic" });
    const reply = { ...label, linkedMessageKey: old.key.split("Z-")[1] };
    for (const following of [
      { ...label, senderId: "other" }, { ...label, truncated: true }, message(86_491, "Work", work),
    ]) expect(details([old, repost, following], old).messages).toEqual([repost, old]);
    expect(details([old, repost, reply], old).messages).toEqual([reply, repost, old]);
    const owner = { ...repost, area: "research", areaMethod: "owner" } as const;
    expect(details([old, owner, label], old).messages).toEqual([owner, old]);
    expect(details([old, repost], old).messages).toEqual([repost, old]);
  });

  it("keeps follow-up actions with a request while separating new questions and conflicting projects", () => {
    for (const [lead, action, independent] of [
      ["Can you check the build?", "and send me the logs", "and can you pick up dinner?"],
      ["Kannst du den Build prüfen?", "und bitte auch die Logs", "und wann ist das Abendessen?"],
    ]) {
      const a = message(1, lead);
      const b = message(2, action);
      expect(details([a, b], a).messages).toEqual([b, a]);
      expect(feed([a, message(2, independent)]).total).toBe(2);
      expect(feed([a, { ...b, senderId: "lee" }]).total).toBe(2);
      expect(feed([{ ...a, ...work }, { ...b, area: "projects", areaMethod: "topic" }]).total).toBe(2);
    }
  });

  it("returns to the same sender's unfinished request across just one brief interruption", () => {
    const aside = message(2, "Meeting postponed", { senderId: "lee" });
    for (const [lead, completion] of [
      ["Can you check", "the current build?"], ["Kannst du", "die Logs schicken?"],
      ["Can you check the build?", "and send me the logs"],
    ]) {
      const a = message(1, lead);
      const b = message(3, completion);
      expect(details([a, aside, b], a).messages).toEqual([b, a]);
      expect(details([a, aside, { ...b, linkedMessageKey: aside.key.split("Z-")[1] }], aside)
        .messages.map((row) => row.key)).toEqual([b.key, aside.key]);
      expect(feed([a, aside, message(32, completion)]).total).toBe(3);
      expect(feed([a, aside, message(3, "Next week", { senderId: "kim" }), message(4, completion)]).total).toBe(4);
      expect(feed([a, aside, { ...b, conversationKey: "b".repeat(64) }]).total).toBe(3);
      expect(feed([a, aside, message(3, "Dinner tonight?")]).total).toBe(3);
    }
    expect(feed([link(1), { ...aside, text: "https://example.org" }, message(3, "for Projects")]).total).toBe(3);
  });

  it("uses a single normalized object across intervening topics and a scoped reply before proximity", () => {
    const a = message(1, "https://github.com/Team/Repo/issues/42?utm=one", work);
    const b = message(2, "https://github.com/team/repo/issues/43");
    const c = message(3, "Fixed https://github.com/team/repo/issues/42#issuecomment-1", { senderId: "lee" });
    const d = message(4, "Checking this now", { linkedMessageKey: b.key.split("Z-")[1], senderId: "lee" });
    const e = message(5, "https://github.com/different/repo/issues/42");
    const f = message(6, a.text + " " + b.text);
    const rows = [a, b, c, d, e, f];
    expect(feed(rows).total).toBe(4);
    expect(details(rows, a).messages).toEqual([c, a]);
    expect(details(rows, b).messages).toEqual([d, b]);
    expect(feed(rows, { area: "work" }).messages[0]).toMatchObject({ area: "work", key: c.key });
  });

  it("keeps a cross-reference in its reply thread without redirecting the cited issue", () => {
    const a = message(1, "https://github.com/team/repo/issues/42");
    const b = message(2, "https://github.com/team/repo/issues/43");
    const reply = message(3, "Related to " + b.text, { linkedMessageKey: a.key.split("Z-")[1] });
    const followup = message(4, "Fixed " + b.text + "#issuecomment-1", { senderId: "lee" });
    const rows = [followup, reply, b, a];
    expect(details(rows, a).messages).toEqual([reply, a]);
    expect(details(rows, b).messages).toEqual([followup, b]);
  });

  it("keeps sender, time and explicit topic boundaries, including after a reaction", () => {
    const a = message(1, "Can you check", work);
    const b = message(2, "👍", { senderId: "lee" });
    const c = message(3, "the current build?");
    const rows = [a, b, c];
    expect(details(rows, a).messages).toEqual([c, a]);
    for (const patch of [
      { senderId: "lee" }, { senderId: null }, { area: "research", areaMethod: "topic" },
      { linkedMessageKey: "whatsapp-" + "0".repeat(24) },
    ] as const) {
      expect(details([a, b, { ...c, ...patch }], a).messages).toEqual([a]);
    }
    expect(feed([a, message(601, c.text)]).total).toBe(2);
    expect(feed([message(1, "Please post the budget."), message(2, "Can you review the report?")]).total).toBe(2);
    expect(feed([message(1, "@Sam please review."), message(2, "@Sam let's plan lunch.")]).total).toBe(2);
  });

  it("does not cross source, account, chat, visibility or missing conversation boundaries", () => {
    const a = message(1, "https://linear.app/team/issue/ABC-123/title");
    const b = message(2, "https://linear.app/team/issue/abc-123?ref=test");
    expect(feed([a, b]).total).toBe(1);
    for (const patch of [
      { account: "account-b" }, { source: "beeper" }, { network: "Other" }, { chatId: "another" },
      { conversationKey: "b".repeat(64) }, { chatKind: "dm" }, { status: "queued" },
    ] as const) {
      expect(feed([a, { ...b, ...patch }]).total).toBe(2);
      expect(feed([a, { ...b, ...patch, linkedMessageKey: a.key.split("Z-")[1] }]).total).toBe(2);
    }
    expect(feed([a, b].map((row) => ({ ...row, conversationKey: null }))).total).toBe(2);
    expect(feed([a, message(2, "https://linear.app/different/issue/ABC-123")]).total).toBe(2);
  });

  it("uses only scoped email thread identity, suppresses list bodies and keeps full originals for details", () => {
    const mail = { source: "lrz", chatKind: "email", chatName: "Update", area: "research", areaMethod: "source" } as const;
    const a = message(1, "Early private mail", mail);
    const b = message(2, "Other private mail", { ...mail, conversationKey: "b".repeat(64) });
    const c = message(3, "Late private mail", { ...mail, chatName: "Re: Updated title", sender: "Lee" });
    const d = message(4, "Another account", { ...mail, account: "account-b" });
    const rows = [a, b, c, d];
    const page = feed(rows, { chatKind: "email" });
    expect(page).toMatchObject({ total: 3, emailCount: 3, areaCounts: { research: 3 }, quietCount: 0 });
    expect(page.messages.map((row) => row.text)).toEqual(["", "", ""]);
    for (const row of page.messages) expect(row).not.toHaveProperty("discussionPreview");
    expect(details(rows, a).messages).toEqual([c, a]);
    expect(feed([a, b].map((row) => ({ ...row, conversationKey: null }))).total).toBe(2);
  });

  it("splits conflicting project tags and owner choices in one IMAP thread while retaining untagged replies", () => {
    const mail = (id: number, chatName: string, owner?: HubMessage["area"]) => localProjection({
      payload: JSON.stringify(message(id, "", { source: "lrz", chatKind: "email", chatName, chatId: null })),
      owner_area: owner,
    });
    const a = mail(1, "[Projects] Launch");
    const b = mail(2, "Re: Launch");
    const c = mail(3, "[Work] Update");
    const d = mail(4, "Re: Update");
    const rows = [a, b, c, d];
    expect(feed(rows)).toMatchObject({
      total: 2, areaCounts: { projects: 1, work: 1, research: 0 },
      messages: [{ area: "work", discussionCount: 2 }, { area: "projects", discussionCount: 2 }],
    });
    expect(details(rows, a).messages).toEqual([b, a]);
    expect(details(rows, c).messages).toEqual([d, c]);
    const search = rows.map((row) => ({ ...row, searchMatch: row.chatName.includes("Work") }));
    expect(feed(search, { area: "work", q: "Work" }).messages)
      .toMatchObject([{ key: c.key, discussionKey: c.key, discussionCount: 2 }]);
    expect(feed([mail(5, "Re: Update", "research"), mail(6, "Re: Update", "personal")]).messages)
      .toMatchObject([{ area: "personal", areaMethod: "owner" }, { area: "research", areaMethod: "owner" }]);
  });

  it("resolves owner corrections before filtering and never joins conflicting assignments", () => {
    const a = message(1, "Could you", { area: "research", areaMethod: "conversation" });
    const b = message(2, "send the report?", { area: "projects", areaMethod: "owner" });
    expect(feed([a, b], { area: "projects" })).toMatchObject({
      total: 1, areaCounts: { projects: 1, research: 0 },
      messages: [{ discussionCount: 2, areaMethod: "owner", area: "projects" }],
    });
    expect(feed([{ ...a, areaMethod: "owner" }, b]).total).toBe(2);
    expect(details([a, b], a).messages).toEqual([b, a]);
  });

  it("uses Quiet for bare posts and acknowledgements, with owner promotion and project context taking priority", () => {
    const a = link(1);
    const other = message(2, "https://x.com/other/status/789", { areaMethod: "topic" });
    const reaction = message(3, "Thanks! 🙏");
    const visible = [
      message(4, "Thanks, can you check this?"), message(5, "OK at 7pm"), message(6, "Thanks!", { mentionsOwner: true }),
      message(7, "Thanks!", { source: "lrz", chatKind: "email" }), message(8, "https://example.org/?test=1"),
    ];
    const rows = [a, other, reaction, ...visible];
    expect(groupLocalMessages(rows, { view: "discussions" })).toMatchObject({ total: 5, quietCount: 3 });
    expect(feed(rows, { visibility: "quiet" }).messages.map((row) => row.key)).toEqual([reaction.key, other.key, a.key]);
    expect(feed(rows).total).toBe(8);
    expect(feed([{ ...a, quiet: false }], { visibility: "main" }).messages)
      .toMatchObject([{ quiet: false, quietMethod: "owner", area: "personal" }]);
    const context = message(9, "Use this for our project", { area: "work", areaMethod: "source" });
    expect(feed([{ ...a, quiet: true }, context], { visibility: "main" })).toMatchObject({
      quietCount: 0, messages: [{ area: "work", discussionCount: 2, quiet: false, quietMethod: "rules" }],
    });
    expect(feed([context, link(10)], { visibility: "main" }).messages).toMatchObject([
      { area: "work", discussionCount: 2, quiet: false },
    ]);
  });

  it("returns to the first post by its object ID and ignores lookalike domains", () => {
    const a = link(1);
    const b = message(2, "https://x.com/author/status/124");
    const c = message(3, "For Projects: https://twitter.com/author/status/123?utm=abc",
      { area: "projects", areaMethod: "topic", senderId: "lee" });
    const d = message(4, "https://x.com.example.org/author/status/123");
    const rows = [a, b, c, d];
    expect(feed(rows)).toMatchObject({ total: 3, areaCounts: { projects: 1, personal: 2 }, quietCount: 1 });
    expect(details(rows, a).messages).toEqual([c, a]);
    expect(feed(rows, { area: "projects" }).quietCount).toBe(0);
  });

  it("preserves manual visibility through linked reactions, then resurfaces substantive replies", () => {
    const a = link(1);
    const reply = { linkedMessageKey: a.key.split("Z-")[1], senderId: "lee" };
    const b = message(2, "👍", reply);
    for (const quiet of [true, false]) {
      const rows = [{ ...a, quiet }, b];
      expect(feed(rows).messages).toMatchObject([{ discussionCount: 2, quiet, quietMethod: "owner" }]);
      expect(feed([...rows, message(3, "Please check this for Work", { ...reply, ...work })]).messages)
        .toMatchObject([{ discussionCount: 3, area: "work", quiet: false, quietMethod: "rules" }]);
    }
  });

  it("honors same-second parent links even when both replies sort ahead of their targets", () => {
    const occurredAt = new Date(start).toISOString();
    const a = message(3, "Question", { occurredAt });
    const b = message(2, "First response", { occurredAt, linkedMessageKey: a.key.split("Z-")[1] });
    const c = message(1, "Second response", { occurredAt, linkedMessageKey: b.key.split("Z-")[1] });
    const rows = [c, a, b];
    expect(feed(rows).messages).toMatchObject([{ discussionLatestKey: a.key, discussionKey: c.key, discussionCount: 3 }]);
    expect(feed(rows).messages[0].discussionPreview?.map((row) => row.key)).toEqual([a.key, b.key, c.key]);
    expect(details(rows, c).messages).toEqual([a, b, c]);
    expect(chatReadingOrder(details(rows, c).messages)).toEqual([a, b, c]);
  });

  it("bounds weak continuations even during a rapid burst", () => {
    const rows = Array.from({ length: 11 }, (_, i) => message(i, "Could you"));
    expect(feed(rows).messages.map((row) => row.discussionCount)).toEqual([1, 5, 5]);
  });

  it("filters after grouping, keeps the full thread accessible and never exposes private search flags", () => {
    const a = message(1, "Could you", { channel: "requests", needsReview: true, searchMatch: true });
    const b = message(2, "send the draft?", { ...work, channel: "updates", searchMatch: false });
    const rows = [b, a];
    expect(feed(rows).messages).toMatchObject([{ key: b.key, needsReview: true }]);
    for (const query of [{ q: "could" }, { channel: "requests" }, { needsReview: true }]) {
      const page = feed(rows, query);
      expect(page).toMatchObject({
        reviewCount: 1, messages: [{ discussionKey: a.key, key: a.key, discussionLatestKey: b.key,
          discussionCount: 2, discussionEndedAt: b.occurredAt, area: "work" }],
      });
      expect(page.messages[0]).not.toHaveProperty("searchMatch");
    }
    expect(details(rows, a, { limit: 1 })).toMatchObject({ messages: [{ key: b.key }], total: 2, nextCursor: b.key });
    expect(details(rows, a, { cursor: b.key }).messages[0]).not.toHaveProperty("searchMatch");
    expect(details(rows, b).messages).toEqual([]);
  });

  it("counts Quiet, areas and types with the intent and review filters that navigation retains", () => {
    const request = message(1, "Please check Work", { ...work, channel: "requests", needsReview: true });
    const acknowledgement = message(2, "OK", { channel: "review", needsReview: true });
    const other = message(3, "Dinner tonight?", { channel: "plans", chatKind: "dm" });
    const mail = message(4, "", { source: "lrz", chatKind: "email", channel: "lrz",
      conversationKey: "b".repeat(64), area: "research", areaMethod: "source" });
    const rows = [mail, other, acknowledgement, request];
    const query = { channel: "requests", needsReview: true, source: "whatsapp" };
    const main = feed(rows, { ...query, visibility: "main" });
    expect(main).toMatchObject({
      total: 1, quietCount: 0, reviewCount: 1, groupCount: 1, dmCount: 0, emailCount: 1,
      areaCounts: { work: 1, personal: 0, research: 0 }, messages: [{ key: request.key }],
    });
    expect(feed(rows, { ...query, visibility: "quiet" }).total).toBe(main.quietCount);
    expect(feed(rows, { ...query, visibility: "all", needsReview: false })).toMatchObject({
      total: 0, reviewCount: 1, quietCount: 0, dmCount: 0, groupCount: 0, emailCount: 1,
      areaCounts: { work: 0, personal: 0 }, channelCounts: { plans: 1 },
    });
    expect(feed(rows, { ...query, visibility: "all", channel: "review" })).toMatchObject({
      total: 1, quietCount: 1, areaCounts: { personal: 1, work: 0 }, channelCounts: { requests: 1, review: 1 },
    });
    expect(feed(rows, { source: "lrz", conversationKey: mail.conversationKey! })).toMatchObject({
      total: 1, emailCount: 1, groupCount: 2, dmCount: 1, areaCounts: { research: 1, work: 0, personal: 0 },
    });
  });

  it("uses the displayed discussion end for search ordering and cursors, including older matches", () => {
    const a = message(1, "Could you", { searchMatch: true });
    const b = message(2, "Could you meet?", { conversationKey: "b".repeat(64), searchMatch: true });
    const c = message(3, "send the draft?", { searchMatch: false });
    const rows = [b, a, c];
    const first = feed(rows, { q: "could", limit: 1 });
    expect(first).toMatchObject({
      nextCursor: c.key, newestAt: c.occurredAt,
      messages: [{ key: a.key, discussionLatestKey: c.key, discussionEndedAt: c.occurredAt }],
    });
    expect(feed(rows, { q: "could", limit: 1, cursor: first.nextCursor! })).toMatchObject({
      nextCursor: null, messages: [{ key: b.key }],
    });
  });

  it("paginates equal timestamps once per discussion and bounds previews without dropping large originals", () => {
    const occurredAt = new Date(start).toISOString();
    const rows = Array.from({ length: 10 }, (_, id) => message(id, "Entry " + id, { occurredAt }));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = feed(rows, { limit: 3, cursor: cursor ?? undefined });
      expect(page.total).toBe(10);
      seen.push(...page.messages.map((row) => row.key));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(rows.map((row) => row.key).reverse());
    const long = Array.from({ length: 4 }, (_, id) => message(id, post + " " + "x".repeat(90_000)));
    const list = feed(long);
    expect(list.messages).toMatchObject([{ discussionCount: 4, truncated: true }]);
    expect(list.messages[0].text).toHaveLength(512);
    const first = details(long, long[0]);
    expect(first.messages).toHaveLength(2);
    expect(first.nextCursor).toBe(long[2].key);
    const second = details(long, long[0], { cursor: first.nextCursor! });
    expect(second.nextCursor).toBeNull();
    expect([...first.messages, ...second.messages]).toEqual([...long].reverse());
  });
});
