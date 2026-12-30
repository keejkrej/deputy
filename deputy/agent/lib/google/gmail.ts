import { z } from "zod";

import { GoogleError } from "./oauth";
import type { PollContext } from "./poll";
import { gmailLabel } from "./status";

const MAX_MESSAGES = 50;
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const HistoryId = z.string().regex(/^\d+$/);
const MessageId = z.object({ id: Id });
const PageToken = z.string().min(1).optional();
const Labels = z.object({ labels: z.array(z.object({ name: z.string(), id: Id, type: z.string() })) });
const Profile = z.object({ historyId: HistoryId });
const Messages = z.object({ messages: z.array(MessageId).default([]), nextPageToken: PageToken });
const History = z.object({
  historyId: HistoryId, nextPageToken: PageToken,
  history: z.array(z.object({
    messagesAdded: z.array(z.object({ message: MessageId })).default([]),
    labelsAdded: z.array(z.object({ message: MessageId, labelIds: z.array(z.string()) })).default([]),
  })).default([]),
});
const Message = z.object({
  id: Id, threadId: Id, labelIds: z.array(z.string()).default([]), internalDate: z.string().regex(/^\d+$/),
  snippet: z.string().optional(),
  payload: z.object({ headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]) }),
});

interface GmailCursor {
  labelId: string;
  historyId: string;
  /** Present while rebuilding the initial 24-hour window. */
  after?: number;
  /** Previous history watermark during a full label scan following an expired history cursor. */
  recoveryFrom?: string;
  pageToken?: string;
  /** A large history record can label many messages. Finish this list before requesting the next page. */
  pending?: string[];
}

function endpoint(path: string, params: Record<string, string>) {
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
  url.search = new URLSearchParams(params).toString();
  return url;
}

async function start(ctx: PollContext<GmailCursor>, labelId: string, recoveryFrom?: string) {
  // Capture the baseline before enumerating the label, so changes during pagination appear in history.
  const profile = Profile.parse(await ctx.read(endpoint("profile", { fields: "historyId" })));
  const cursor: GmailCursor = {
    labelId, historyId: profile.historyId,
    ...(recoveryFrom ? { recoveryFrom } : { after: Math.floor(+ctx.now / 1000) - 86_400 }),
  };
  await ctx.checkpoint(cursor);
  return cursor;
}

async function page(ctx: PollContext<GmailCursor>, cursor: GmailCursor): Promise<GmailCursor> {
  const { labelId, historyId, after, pageToken } = cursor;
  const pagination = { maxResults: "25", ...(pageToken ? { pageToken } : {}) };
  if (after !== undefined || cursor.recoveryFrom) {
    const list = Messages.parse(await ctx.read(endpoint("messages", {
      labelIds: labelId, fields: "messages/id,nextPageToken", ...pagination,
      ...(after !== undefined ? { q: `after:${after}` } : {}),
    })));
    return {
      ...cursor, pageToken: list.nextPageToken, pending: list.messages.map(({ id }) => id),
    };
  }
  const url = endpoint("history", {
    labelId, startHistoryId: historyId, ...pagination,
    fields: "history(messagesAdded(message/id),labelsAdded(message/id,labelIds)),historyId,nextPageToken",
  });
  url.searchParams.append("historyTypes", "labelAdded");
  url.searchParams.append("historyTypes", "messageAdded");
  const list = History.parse(await ctx.read(url));
  const pending = new Set<string>();
  for (const change of list.history) {
    for (const { message } of change.messagesAdded) pending.add(message.id);
    for (const { message, labelIds } of change.labelsAdded) if (labelIds.includes(labelId)) pending.add(message.id);
  }
  return {
    labelId, pending: [...pending],
    historyId: list.nextPageToken ? historyId : list.historyId,
    pageToken: list.nextPageToken,
  };
}

async function readMessage(ctx: PollContext<GmailCursor>, id: string, cursor: GmailCursor) {
  let response: unknown;
  try {
    if (cursor.recoveryFrom) {
      // The received date cannot tell us when an older message acquired the label. Compare its
      // last modification ID instead. Unchanged historical mail never needs a preview.
      const metadata = Profile.parse(await ctx.read(endpoint(`messages/${id}`, { fields: "historyId" })));
      if (BigInt(metadata.historyId) <= BigInt(cursor.recoveryFrom)) return;
    }
    // Limit the response to headers and a preview. No MIME bodies or attachments are downloaded.
    response = await ctx.read(endpoint(`messages/${id}`, {
      format: "full", fields: "id,threadId,labelIds,internalDate,snippet,payload/headers",
    }));
  } catch (error) {
    if (error instanceof GoogleError && error.status === 404) return; // deleted while queued
    throw error;
  }
  const message = Message.parse(response);
  // Recheck the label after the history lookup. It might already have been removed.
  if (!message.labelIds.includes(cursor.labelId) || message.labelIds.some((l) => ["TRASH", "SPAM", "DRAFT", "SENT"].includes(l))) return;
  const header = (name: string) => message.payload.headers.find((h) => h.name.toLowerCase() === name)?.value;
  await ctx.emit({
    id: message.id, type: "message.labeled", occurredAt: new Date(Number(message.internalDate)).toISOString(),
    subject: header("subject")?.slice(0, 1000) ?? "(no subject)",
    url: `https://mail.google.com/mail/u/0/#all/${message.threadId}`,
    data: { message_id: message.id, thread_id: message.threadId, from: header("from")?.slice(0, 256), snippet: message.snippet?.slice(0, 1000) },
  });
}

/** Process only the configured custom label. Beyond the initial window, include newly labeled older mail too. */
export async function pollGmail(ctx: PollContext<GmailCursor>) {
  const labels = Labels.parse(await ctx.read(endpoint("labels", { fields: "labels(id,name,type)" })));
  const labelId = labels.labels.find((label) => label.type === "user" && label.name === gmailLabel())?.id;
  if (!labelId) throw new GoogleError("Create the custom Gmail label shown on the dashboard to enable intake.");
  let cursor: GmailCursor = ctx.cursor?.labelId === labelId ? ctx.cursor : await start(ctx, labelId);
  let budget = MAX_MESSAGES;
  for (let n = 0; n < 5 && budget > 0; n++) {
    if (!cursor.pending?.length) {
      const previousToken = cursor.pageToken;
      try {
        cursor = await page(ctx, cursor);
      } catch (error) {
        if (!(error instanceof GoogleError)) throw error;
        if (error.status === 404 && cursor.after === undefined && !cursor.recoveryFrom) {
          // The old baseline expired. Page through the entire custom label, with no received-date cutoff.
          cursor = await start(ctx, labelId, cursor.historyId);
          continue;
        }
        if (error.status === 400 && cursor.pageToken) {
          cursor = { ...cursor, pageToken: undefined };
          await ctx.checkpoint(cursor);
          continue;
        }
        throw error;
      }
      if (previousToken && cursor.pageToken === previousToken) {
        await ctx.checkpoint({ ...cursor, pageToken: undefined, pending: undefined });
        throw new GoogleError("Gmail repeated a page token. Retrying this window next run.");
      }
      await ctx.checkpoint(cursor);
    }
    const ids = cursor.pending ?? [];
    const cost = cursor.recoveryFrom ? 2 : 1; // metadata and at most one preview per unseen message
    let count = 0;
    for (const id of ids) {
      if (!(await ctx.received(id))) {
        if (budget < cost) break;
        await readMessage(ctx, id, cursor);
        budget -= cost;
      }
      count++;
    }
    cursor = { ...cursor, pending: ids.length > count ? ids.slice(count) : undefined };
    if (!cursor.pending && !cursor.pageToken) return { complete: true, cursor: { labelId, historyId: cursor.historyId } };
    await ctx.checkpoint(cursor);
  }
  return { complete: false, cursor };
}
