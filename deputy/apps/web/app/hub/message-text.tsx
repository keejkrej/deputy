import type { ReactNode } from "react";
import type { HubMessage } from "@/lib/hub-types";

// Match the entire token, including the host and path. Never make a link out
// of the valid-looking prefix of a different URL.
const post = /^https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/(?:\w+|i\/web)\/status\/[1-9]\d{0,19}(?:\/(?:photo|video)\/\d+)?\/?(?:[?#](?:[\w+~.,:&=#?@/-]|%[\da-f]{2})+)?$/i;

export function MessageText({ chatKind, text, truncated }: Pick<HubMessage, "chatKind" | "text" | "truncated">) {
  if (!text) return "No text available";
  if (chatKind !== "dm" && chatKind !== "group") return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(/(?:^|\s)[[({"'<«‘“„]*(https?:\/\/\S+)/gi)) {
    let end = match.index + match[0].length;
    // Both a clipped preview and Beeper's import cap can split a post ID.
    if (end === text.length && (truncated || text.length === 100_000)) continue;
    const start = end - match[1].length;
    if (match[1].includes("...")) continue;
    while (/[)\]}>"'’”»,.!?:;。！？、，]/.test(text[end - 1])) end--;
    const link = text.slice(start, end);
    if (!post.test(link)) continue;
    parts.push(text.slice(cursor, start),
      <a key={start} href={link.replace(/^http:/i, "https:")} target="_blank" rel="noopener noreferrer"
        referrerPolicy="no-referrer" dir="ltr" title="Open post on X in a new tab"
        className="text-blue-700 underline underline-offset-2 hover:decoration-2 focus-visible:outline-2 dark:text-blue-300">{link}</a>);
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts;
}
