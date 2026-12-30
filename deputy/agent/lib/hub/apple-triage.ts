import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { channels, LocalClassifierUnavailable, modelEligible, type Channel, type LocalClassifier } from "./classifier";

function startHelper() {
  try {
    return spawn(resolve("generated/apple-triage"), [], {
      env: {}, stdio: ["pipe", "pipe", "ignore"],
    });
  } catch {
    throw new LocalClassifierUnavailable();
  }
}

/** A refusal applies to one message. A broken helper must leave pending work for a new process. */
export function createAppleTriage(): { classify: LocalClassifier; close: () => void } | null {
  if (process.platform !== "darwin" || process.env.DEPUTY_APPLE_TRIAGE !== "1") return null;
  const child = startHelper();
  let closed = false;
  let pending: {
    accept: (channel: Channel | null) => void;
    reject: (error: LocalClassifierUnavailable) => void;
    timer: NodeJS.Timeout;
  } | undefined;
  function close() {
    if (closed) return;
    closed = true;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new LocalClassifierUnavailable());
      pending = undefined;
    }
    child.kill("SIGKILL");
  }
  child.on("error", close);
  child.once("close", close);
  child.stdin.on("error", close);
  const replies = createInterface({ input: child.stdout });
  replies.on("error", close);
  replies.once("close", close);
  replies.on("line", (line) => {
    const channel = channels.find((name) => name === line);
    if (!pending || (!channel && line !== "-")) return close();
    clearTimeout(pending.timer);
    pending.accept(channel ?? null);
    pending = undefined;
  });

  const classify: LocalClassifier = async (text, chatKind) => {
    // One result in flight. A timed-out process is discarded so late answers cannot
    // be assigned to the next message. Keep provider metadata out of the subprocess.
    if (closed || pending) throw new LocalClassifierUnavailable();
    if (!modelEligible(text, chatKind)) return null;
    return new Promise<Channel | null>((accept, reject) => {
      pending = { accept, reject, timer: setTimeout(close, 15_000) };
      try {
        child.stdin.write(chatKind + " " + JSON.stringify(text) + "\n");
      } catch {
        close();
      }
    });
  };
  return { classify, close };
}
