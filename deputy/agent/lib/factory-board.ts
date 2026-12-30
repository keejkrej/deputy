import { join } from "node:path";
import type { Board, MessageView } from "@vercel/board";
import { sha256 } from "./crypto";
import { maskReviewText } from "./deputy-model";
import { configuredOwnerScope } from "./owner-scope";

const channel = "deputy/rsi";
const itemId = /^itm_[a-f0-9]{16}$/;
const changed = "Feedback has changed. Check its status before continuing.";

export interface Feedback {
  id: string;
  title: string;
  details: string;
  status: "open" | "linked" | "done" | "dismissed";
  itemId?: string;
  createdAt: string;
  /** Latest ten replies on a thread, latest one in a list preview. */
  notes: string[];
  /** Total reply count supplied by Board on list previews. */
  noteCount?: number;
}

export class FeedbackInputError extends Error {}

function clean(value: string, limit: number) {
  const text = value.normalize("NFKC").trim().replace(/[\r\n\t ]+/g, " ");
  if (!text || text.length > limit || maskReviewText(text) !== text ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|[a-z][a-z\d+.-]*:\/\/|[\w-]{32,}|(?:^|\s)(?:user|assistant|system|tool)\s*:|\b(?:password|passcode|secret|private[ _-]?key|otp|pairing code)\b/iu.test(text)) {
    throw new FeedbackInputError("Use a short description without secrets, links, contact details or transcripts.");
  }
  return text;
}

// No HTTP listener, sync adapters, or watches. Only the authenticated app and Eve
// use this local Board. Its SQLite file survives restarts on the Railway volume.
async function withBoard<T>(run: (board: Board, owner: string) => Promise<T>) {
  const owner = configuredOwnerScope();
  const root = process.env.DEPUTY_STORE_DIR;
  if (!owner || !root) throw new Error("Deputy's private feedback board is unavailable.");
  const { board } = await import("@vercel/board");
  const { local } = await import("@vercel/board/backend-local");
  const backend = local({ dir: join(root, "factory", owner) });
  try {
    return await run(board({ backend }), owner);
  } finally {
    await backend.close();
  }
}

function feedback(message: MessageView, replies: MessageView[] = []): Feedback {
  const { feedback: id, state: status, item } = message.labels;
  const [title, details] = message.text.split("\n");
  if (message.channel !== channel || !itemId.test(id) || !title || !details ||
      (item !== undefined && item !== id) || ((status === "linked" || status === "done") && !item) ||
      (status !== "open" && status !== "linked" && status !== "done" && status !== "dismissed")) {
    throw new Error("Invalid feedback thread.");
  }
  return { id, title, details, status, ...(item && { itemId: item }), createdAt: message.createdAt,
    notes: replies.map((reply) => reply.text) };
}

async function read(board: Board, root: MessageView) {
  const { message, replies } = await board.thread(root.id, { limit: 10 });
  return feedback(message, replies);
}

export async function createFeedback(input: { title: string; details: string }) {
  return (await postFeedback(input, false)).feedback;
}

// The initial post alone can opt a report in. Reposting a historical or
// chat-created thread must not silently authorize cloud work. The label also
// lets a retry recover if the queue write failed after a successful post.
export async function postFeedback(input: { title: string; details: string }, autoqueue: boolean) {
  const title = clean(input.title, 160);
  const details = clean(input.details, 2_000);
  return withBoard(async (board, owner) => {
    const text = `${title}\n${details}`;
    const id = `itm_${sha256(JSON.stringify([channel, owner, text])).slice(0, 16)}`;
    const labels = { feedback: id, state: "open", ...(autoqueue && { cloud: "yes" }) };
    const root = await board.post(channel, { id, text, noSync: true, labels });
    const { message, replies } = await board.thread(root.id, { limit: 10 });
    return { feedback: feedback(message, replies), queue: autoqueue && message.labels.cloud === "yes" };
  });
}

export async function listFeedback() {
  return withBoard(async (board) => {
    // Board returns each page oldest first, starting with the newest page.
    const rows: Feedback[] = [];
    let before: string | undefined;
    do {
      const page = await board.threads({ channel, limit: 100, before });
      for (const { message, last, replies } of page.threads.reverse()) {
        rows.push({ ...feedback(message, last ? [last] : []), noteCount: replies });
      }
      before = page.older ?? undefined;
    } while (before);
    return rows;
  });
}

export async function getFeedback(id: string) {
  if (!itemId.test(id)) return null;
  return withBoard(async (board) => {
    const { BoardError } = await import("@vercel/board");
    try {
      return await read(board, await board.posted(id));
    } catch (error) {
      if (error instanceof BoardError && error.code === "post_not_found") return null;
      throw error;
    }
  });
}

export async function appendFeedback(id: string, details: string) {
  const text = clean(details, 2_000);
  if (!itemId.test(id)) throw new FeedbackInputError("Invalid feedback ID.");
  return withBoard(async (board) => {
    const root = await board.posted(id);
    const { status } = feedback(root);
    if (status !== "open" && status !== "linked") throw new FeedbackInputError("Feedback is closed.");
    await board.reply(root.id, { id: sha256(JSON.stringify([id, text])), text, noSync: true });
    return read(board, root);
  });
}

// Keep status and the ledger binding in one conditional Board write. A stale
// approval or concurrent edit cannot reopen a closed thread or replace its link.
async function transition(
  id: string, state: "linked" | "done" | "dismissed", expected?: "open" | "linked",
) {
  if (!itemId.test(id)) throw new FeedbackInputError("Invalid feedback ID.");
  return withBoard(async (board) => {
    const root = await board.posted(id);
    const { status } = feedback(root);
    if (status === state) return read(board, root);
    if (status === "done" || status === "dismissed" || (expected && status !== expected) ||
        (state === "done" && status !== "linked")) throw new FeedbackInputError(changed);
    const { BoardError } = await import("@vercel/board");
    try {
      const set: Record<string, string> = state === "linked" ? { state, item: id } : { state };
      await board.label(root.id, { set, if: { state: status } });
    } catch (error) {
      if (!(error instanceof BoardError && error.code === "label_conflict")) throw error;
      const latest = await read(board, root);
      if (latest.status === state) return latest;
      throw new FeedbackInputError(changed);
    }
    return read(board, root);
  });
}

export async function linkFeedback(id: string, itemId: string) {
  if (id !== itemId) throw new FeedbackInputError("Feedback and work IDs must match.");
  return transition(id, "linked", "open");
}

export function closeFeedback(id: string, status: "done" | "dismissed", expected?: "open" | "linked") {
  return transition(id, status, expected);
}
