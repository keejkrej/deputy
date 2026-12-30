import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HubMessage } from "../agent/lib/hub";

vi.mock("@/lib/utils", () => import("../apps/web/lib/utils"));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));

const { MessageBubble, MessageBody } = await vi.importActual<{
  MessageBubble: ComponentType<{ message: HubMessage; fragment: HubMessage }>;
  MessageBody: ComponentType<{ message: HubMessage }>;
}>("../apps/web/app/hub/message-row.tsx");

const post = "https://x.com/test_user/status/1234567890123456789";
const chat: HubMessage = {
  key: "test", source: "whatsapp", network: "WhatsApp", type: "message.received", chatKind: "dm",
  occurredAt: "2026-09-10T10:11:12Z", receivedAt: "2026-09-10T10:11:12Z", chatId: "test", chatName: "Example",
  sender: "Example", senderId: "example-id", text: post, account: null, channel: "social", conversationKey: null,
  delivery: "local", status: "local", method: null, predictedChannel: null, needsReview: false, confirmed: false,
  reason: null, itemId: null, sessionId: null,
};

function render(text: string, fields: Partial<HubMessage> = {}) {
  const message = { ...chat, text, ...fields };
  return [
    renderToStaticMarkup(createElement(MessageBubble, { message, fragment: message })),
    renderToStaticMarkup(createElement(MessageBody, { message })),
  ];
}

describe("Hub chat post links", () => {
  it("keeps the query and fragment in a private, ordinary link in both views", () => {
    const url = post + "?t=mock%2Btoken&s=20#reply";
    const escaped = url.replace("&", "&amp;");
    const request = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
    try {
      for (const html of render(url)) {
        expect(html).toContain(`href="${escaped}"`);
        expect(html).toContain(`>${escaped}</a>`);
        expect(html).toContain('target="_blank"');
        expect(html).toContain('rel="noopener noreferrer"');
        expect(html).not.toMatch(/<(?:img|iframe|link|script)\b|\sping=/);
      }
      expect(request).not.toHaveBeenCalled();
    } finally {
      request.mockRestore();
    }
  });

  it("keeps escaped text, line breaks, punctuation and the original spelling around multiple posts", () => {
    const other = "http://mobile.twitter.com/i/web/status/678/photo/1";
    for (const html of render(`🗒️ <b>Übersicht</b> (“${post}”).\n${other}!`, { chatKind: "group" })) {
      expect(html).toContain("🗒️ &lt;b&gt;Übersicht&lt;/b&gt; (“<a ");
      expect(html).toContain(`>${post}</a>”).\n<a `);
      expect(html).toContain(`href="${other.replace("http:", "https:")}"`);
      expect(html).toContain(`>${other}</a>!`);
    }
  });

  it("uses each grouped bubble’s own text and clipping flag, independent of the caption", () => {
    const caption = { ...chat, text: "A caption", truncated: true };
    const link = renderToStaticMarkup(createElement(MessageBubble, { message: caption, fragment: chat }));
    expect(link).toContain(`href="${post}"`);
    expect(link).not.toContain(caption.text);
    const plain = renderToStaticMarkup(createElement(MessageBubble, { message: chat, fragment: caption }));
    expect(plain).toContain(caption.text + "…");
    expect(plain).not.toContain(post);
  });

  it("leaves lookalikes, embedded URLs, script text and malformed posts inert", () => {
    const invalid = [
      "https://x.com.example.test/a/status/123", "https://x.com@other.test/a/status/123",
      "https://user@twitter.com/a/status/123", "https://x.com:444/a/status/123",
      "https://х.com/a/status/123", "https://x.com/a/status/", "https://x.com/redirect?url=" + post,
      "javascript:" + post, "ftp://x.com/a/status/123", "https://example.test/" + post, "mailto:example@test.invalid",
      post + "abc", post + "/../login", post + "?bad=%Q", post + "…", post + "...",
    ];
    for (const html of render(invalid.join(" "))) expect(html).not.toContain("<a ");
  });

  it("never links a clipped status ID or query, but keeps complete earlier links", () => {
    const other = "https://www.twitter.com/i/status/456";
    for (const cut of [post, post + "?t=abc"]) {
      for (const html of render(`${other} ${cut}`, { truncated: true })) {
        expect(html.match(/href="[^"]+"/g)).toEqual([`href="${other}"`]);
        expect(html).toContain(cut);
      }
    }
    expect(render(post.padStart(100_000))[1]).not.toContain("<a ");
  });

  it("leaves the IMAP subject button and original email body as plain text", () => {
    const [preview, body] = render(post, { chatKind: "email", source: "lrz", chatName: "Subject" });
    expect(preview).toContain("Subject");
    expect(preview).not.toContain(post);
    expect(body).toContain(post);
    expect(body).not.toContain("<a ");
  });
});
