import { join } from "node:path";
import type { Board, MessageView } from "@vercel/board";
import type { LocalBackend } from "@vercel/board/backend-local";
import { sha256 } from "./crypto";
import { maskReviewText } from "./deputy-model";
import { configuredOwnerScope } from "./owner-scope";

export const feedbackChannel = "deputy/rsi";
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

// Board 0.87 continues local task bookkeeping after a write resolves. Keep one
// handle per process like the ledger. Closing it per request races SQLite reads.
type Handle = { dir: string; backend: LocalBackend; board: Board; users: number };
let active: Handle | undefined;

export async function closeFeedbackBoard() {
  const previous = active;
  active = undefined;
  if (previous && !previous.users) await previous.backend.close();
}

export async function withBoard<T>(run: (board: Board, owner: string) => Promise<T>) {
  const owner = configuredOwnerScope();
  const root = process.env.DEPUTY_STORE_DIR;
  if (!owner || !root) throw new Error("Deputy's private feedback board is unavailable.");
  const { board } = await import("@vercel/board");
  const { local } = await import("@vercel/board/backend-local");
  const dir = join(root, "factory", owner);
  const previous = active;
  if (active?.dir !== dir) {
    const backend = local({ dir });
    active = { dir, backend, board: board({ backend }), users: 0 };
  }
  const handle = active;
  handle.users++;
  try {
    if (previous && previous !== handle && !previous.users) await previous.backend.close();
    return await run(handle.board, owner);
  } finally {
    handle.users--;
    if (!handle.users && handle !== active) await handle.backend.close();
  }
}

function feedback(message: MessageView, replies: MessageView[] = []): Feedback {
  const { feedback: id, state: status, item } = message.labels;
  const [title, details] = message.text.split("\n");
  if (message.channel !== feedbackChannel || !itemId.test(id) || !title || !details ||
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

function feedbackId(owner: string, text: string) {
  return `itm_${sha256(JSON.stringify([feedbackChannel, owner, text])).slice(0, 16)}`;
}

// A current label is only a candidate. Admission also checks the original post.
export function cloudCandidate(root: MessageView, owner: string) {
  if (root.channel !== feedbackChannel || root.re || !root.noSync || root.deleted || root.editedAt ||
      root.labels.cloud !== "yes" || root.labels.feedback !== feedbackId(owner, root.text)) return;
  return feedback(root);
}

export async function cloudReport(board: Board, root: MessageView, owner: string) {
  const report = cloudCandidate(root, owner);
  if (!report) return;
  // On the pinned local Board, an unedited post's revision is its creation
  // index. Forward poll replays that event's labels. A tail read substitutes
  // today's labels, and task creation and claims change even genuine versions.
  if (!Number.isSafeInteger(root.revision) || root.revision < 1 || String(root.revision) !== root.id) return;
  const { events: [first] } = await board.poll({
    channel: feedbackChannel, after: String(root.revision - 1), wait: 0, label: { feedback: report.id },
  });
  const original = first?.message;
  if (first?.type !== "message.posted" || first.cursor !== root.id || original?.id !== root.id ||
      original.version !== root.revision || original.text !== root.text || original.labels.state !== "open" ||
      original.labels.item !== undefined || !cloudCandidate(original, owner)) return;
  return report;
}

// Create the report and its durable admission task in a single Board write.
// Saves and chat observations remain plain posts, even on a later duplicate.
export async function postFeedback(input: { title: string; details: string }, autoqueue: boolean) {
  const title = clean(input.title, 160);
  const details = clean(input.details, 2_000);
  return withBoard(async (board, owner) => {
    const text = `${title}\n${details}`;
    const id = feedbackId(owner, text);
    const post = { id, text, noSync: true, labels: { feedback: id, state: "open", ...(autoqueue && { cloud: "yes" }) } };
    let root;
    try {
      root = autoqueue ? (await board.tasks.create(feedbackChannel, post)).task : await board.post(feedbackChannel, post);
    } catch (error) {
      const { BoardError } = await import("@vercel/board");
      if (!(error instanceof BoardError && error.code === "duplicate_id")) throw error;
      root = await board.posted(id);
    }
    const { message, replies } = await board.thread(root.id, { limit: 10 });
    // This flag only tells the route to try admission. admitFeedback checks
    // the original creation event before any work can enter the ledger.
    return { feedback: feedback(message, replies), queue: autoqueue && message.labels.cloud === "yes" };
  });
}

async function feedbackPage(board: Board, limit: number, before?: string) {
  const page = await board.threads({ channel: feedbackChannel, limit, before });
  // Board returns each page oldest first, starting with the newest page.
  const items = page.threads.reverse().map(({ message, last, replies }) =>
    ({ ...feedback(message, last ? [last] : []), noteCount: replies }));
  return { items, older: page.older ?? undefined };
}

export function listFeedbackPage(limit: number, before?: string) {
  return withBoard(board => feedbackPage(board, limit, before));
}

export async function listFeedback() {
  return withBoard(async (board) => {
    const rows: Feedback[] = [];
    let before: string | undefined;
    do {
      const page = await feedbackPage(board, 100, before);
      rows.push(...page.items);
      before = page.older;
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
