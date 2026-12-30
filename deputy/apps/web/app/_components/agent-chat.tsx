"use client";

import { SessionNotActiveError, type MessagePart } from "eve/client";
import {
  activeTurn,
  activity,
  failure,
  interactions,
  session,
  turns,
  type Activity,
} from "eve/events";
import { useEveAgent } from "eve/react";
import { AlertCircleIcon, BrainIcon, InboxIcon, LayoutDashboardIcon, SquareIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
  ConversationTopFade,
} from "@/components/ai-elements/conversation";
import { Message, MessageContent } from "@/components/ai-elements/message";
import {
  PromptInput,
  PromptInputButton,
  type PromptInputMessage,
  PromptInputSubmit,
  PromptInputTextarea,
  usePromptInputAttachments,
} from "@/components/ai-elements/prompt-input";
import { Button } from "@/components/ui/button";
import { Trace, TraceIcon, TraceLine, TraceTitle } from "@/components/ui/trace";
import { blockFileTransfer } from "@/lib/chat-attachments";
import { feedbackDraft } from "@/lib/feedback-draft";
import { cn } from "@/lib/utils";
import { AgentMessage, type AgentAnswer } from "./agent-message";
import { answerOutcome, canAnswer, currentReview, type AnswerReceipt } from "./answer-delivery";
import { isPilotApproval } from "./pilot-decisions";
import { WEB_CHAT_AGENT } from "@/app/eve-agent";

const DEFAULT_AGENT_NAME = "deputy";
const AGENT_NAME = WEB_CHAT_AGENT ?? DEFAULT_AGENT_NAME;

export function AgentChat({
  sessionId,
  textOnly,
}: {
  readonly sessionId?: string;
  readonly textOnly: boolean;
}) {
  const [cancellationError, setCancellationError] = useState<string>();
  const [endedSessionId, setEndedSessionId] = useState<string>();
  const [hasInputText, setHasInputText] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (window.location.pathname !== "/") return;
    const draft = feedbackDraft(window.location.hash);
    if (!draft || !input.current || input.current.value) return;
    input.current.value = draft;
    setHasInputText(true);
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  }, []);
  const [fileRejected, setFileRejected] = useState(false);
  const handleTransfer = textOnly ? (event: ClipboardEvent | DragEvent) => {
    if (blockFileTransfer(event) && event.type !== "dragover") setFileRejected(true);
  } : undefined;
  const submitted = useRef(new Set<string>());
  const [receipts, setReceipts] = useState<AnswerReceipt[]>([]);
  const [refreshReview, setRefreshReview] = useState(false);
  const agent = useEveAgent({
    agent: WEB_CHAT_AGENT,
    prewarm: !textOnly && hasInputText,
    initialSession:
      sessionId === undefined
        ? undefined
        : {
            sessionId,
            streamIndex: 0,
          },
    resume: sessionId !== undefined,
  });
  const latestView = useRef<typeof agent.view | null>(null);
  useLayoutEffect(() => {
    latestView.current = agent.view;
    return () => { latestView.current = null; };
  }, [agent.view]);

  const isBusy = agent.status === "busy";
  // A turn waiting on a person is open while the store is idle; it still takes steering and Stop.
  const turnOpen = activeTurn(agent.view) !== undefined;
  const isResuming = agent.status === "resuming";
  const isEmpty = agent.messages.length === 0;
  const lastMessage = agent.messages.at(-1);
  const isPendingAssistantShell =
    lastMessage?.role === "assistant" && lastMessage.parts.length === 0;
  const now = activity(agent.view);
  // Show what the agent is doing until its message has something to show, unless it waits on you.
  const showPendingThinking =
    isBusy &&
    now.kind !== "waiting-on-interaction" &&
    (lastMessage?.role !== "assistant" || isPendingAssistantShell);
  const failed =
    isBusy || isResuming ? undefined : failure(agent.view, turns(agent.view).at(-1)?.turnId);
  const turnFailure =
    failed?.code === "MODEL_CALL_FAILED"
      ? failed.hint !== undefined
        ? `${failed.message} ${failed.hint}`
        : "The model is temporarily unavailable. Please try again."
      : failed?.message;
  const errorMessage = cancellationError ?? agent.error?.message ?? turnFailure;
  const showConversationLayout = isResuming || !isEmpty || errorMessage !== undefined;
  const activeSessionId = sessionId ?? agent.session?.sessionId;
  // A session that ended outside eve never settles its requests, so they stay open, yet it
  // accepts no answer. Once the server says so, stop offering them.
  const sessionEnded =
    session(agent.view).status === "ended" ||
    (endedSessionId !== undefined && endedSessionId === (activeSessionId ?? "")) ||
    (SessionNotActiveError.is(agent.error) && agent.error.code === "session_not_active");
  // Observe only our own answer deliveries. A receipt can arrive before or
  // after its settlement event, including while other requests remain open.
  useEffect(() => {
    if (!receipts.length) return;
    const finished = new Set<AnswerReceipt>();
    let refused = false;
    for (const receipt of receipts) {
      const state = answerOutcome(agent.view, receipt);
      if (state === "pending" && !agent.error && !sessionEnded) continue;
      if (state !== "applied") refused = true;
      for (const id of receipt.ids) submitted.current.delete(id);
      finished.add(receipt);
    }
    if (!finished.size) return;
    setReceipts((current) => current.filter((entry) => !finished.has(entry)));
    if (refused) setCancellationError("Couldn’t apply your response. Check the remaining requests. You can skip expired proposals.");
  }, [agent.view, agent.error, receipts, sessionEnded]);

  const canRespond = (id: string) => !isResuming && !sessionEnded && canAnswer(agent.view, id, receipts);
  const awaitingDecision = agent.messages.some((message) => message.parts.some((part) =>
    isPilotApproval(part) && part.state === "approval" && part.interaction &&
    !part.interaction.answer && canRespond(part.interaction.interactionId)));
  const deciding = awaitingDecision || receipts.length > 0;

  // Optimistic answers can arrive a render after a double tap. Never send
  // part of a stale batch or retry an admitted decision on the next tap.
  const onAnswers = async (answers: readonly AgentAnswer[]) => {
    const ids = new Set(answers.map(({ interactionId }) => interactionId));
    if (!ids.size || ids.size !== answers.length ||
      [...ids].some((id) => !canRespond(id) || submitted.current.has(id))) return false;
    for (const id of ids) submitted.current.add(id);
    setCancellationError(undefined);
    setRefreshReview(false);
    try {
      if (awaitingDecision && answers.some(({ optionId }) => optionId === "approve") &&
        (!activeSessionId || !await currentReview(activeSessionId, ids, agent.view, () => latestView.current))) {
        for (const id of ids) submitted.current.delete(id);
        setRefreshReview(true);
        return false;
      }
      const { deliveryId } = await agent.respond(answers);
      setReceipts((current) => [...current, { deliveryId, ids: [...ids] }]);
      return true;
    } catch (cause) {
      for (const id of ids) submitted.current.delete(id);
      if (SessionNotActiveError.is(cause) && cause.code === "session_not_active") {
        setEndedSessionId(activeSessionId ?? "");
      }
      setCancellationError("Couldn’t confirm your response. Check the chat before retrying.");
      return false;
    }
  };
  // A tool call can ask several questions at once, and its message part holds only the latest.
  const questionsFor = (callId: string) =>
    interactions(agent.view).filter(
      (input) => input.request.kind === "question" && input.call?.callId === callId,
    );

  const requestCancellation = () => {
    setCancellationError(undefined);
    void agent.cancel().catch((error: unknown) => {
      setCancellationError(toErrorMessage(error));
    });
  };

  const handleSubmit = async (message: PromptInputMessage) => {
    const text = message.text.trim();
    if (textOnly && message.files.length) {
      setFileRejected(true);
      return;
    }
    if ((text.length === 0 && message.files.length === 0) || isResuming || sessionEnded || deciding) return;

    setFileRejected(false);
    setHasInputText(false);
    setCancellationError(undefined);
    const options = turnOpen ? { turnPolicy: "steer" as const } : undefined;

    if (message.files.length === 0) {
      await agent.send(text, options);
      return;
    }

    const parts: MessagePart[] = [];
    if (text.length > 0) {
      parts.push({ text, type: "text" });
    }
    for (const file of message.files) {
      parts.push({
        data: file.url,
        filename: file.filename,
        mediaType: file.mediaType,
        type: "file",
      });
    }

    await agent.send(parts, options);
  };

  const composer = (
    <PromptInput maxFiles={textOnly ? 0 : undefined} onSubmit={handleSubmit}>
      <PromptInputTextarea
        ref={input}
        aria-describedby={fileRejected ? "file-rejected" : undefined}
        aria-label="Message"
        className="max-h-[min(12rem,30dvh)] min-h-16 pr-16"
        disabled={isResuming}
        onChange={(event) => setHasInputText(event.currentTarget.value.trim().length > 0)}
        placeholder={awaitingDecision ? "Decide above to send…" : "Message Deputy…"}
      />
      <ComposerAction
        hasInputText={hasInputText}
        canCancel={turnOpen && !deciding}
        disabled={isResuming || deciding}
        onCancel={requestCancellation}
      />
    </PromptInput>
  );

  return (
    <main
      className="flex h-dvh flex-col overflow-hidden bg-background text-foreground"
      onDragOverCapture={handleTransfer}
      onDropCapture={handleTransfer}
      onPasteCapture={handleTransfer}
    >
      <ChatHeader showName={showConversationLayout} />

      {showConversationLayout ? (
        <Conversation
          className="min-h-0 flex-1"
          initial="instant"
          resize={activeSessionId === undefined ? "smooth" : "instant"}
        >
          <ConversationTopFade className="top-14" />
          <ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-4 pt-20 pb-5 sm:px-6">
            {agent.messages.map((message) =>
              showPendingThinking &&
              isPendingAssistantShell &&
              message.id === lastMessage.id ? null : (
                <AgentMessage
                  canRespond={canRespond}
                  key={message.id}
                  message={message}
                  questionsFor={questionsFor}
                  view={agent.view}
                  onAnswers={onAnswers}
                />
              ),
            )}
            {showPendingThinking ? <PendingActivity activity={now} /> : null}
            {errorMessage ? <ErrorMessage message={errorMessage} /> : null}
          </ConversationContent>
          {!awaitingDecision && <ConversationScrollButton className="bottom-2 size-11" />}
        </Conversation>
      ) : null}

      <div
        className={cn(
          "mx-auto w-full px-4 sm:px-6",
          showConversationLayout
            ? "z-20 max-w-3xl shrink-0 bg-background pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-6"
            : "flex max-w-xl flex-1 flex-col items-center justify-center gap-8 pb-[10vh]",
        )}
      >
        {showConversationLayout ? null : (
          <div className="flex flex-col items-center gap-3 text-center">
            <h1 className="font-medium text-5xl tracking-tighter">{AGENT_NAME}</h1>
          </div>
        )}
        <div className="w-full">
          {refreshReview && awaitingDecision && (
            <div className="flex items-center justify-between gap-2 text-sm" role="alert">
              <span>Couldn’t verify the latest requests. No approval was sent.</span>
              <Button className="min-h-11" onClick={() => window.location.reload()} type="button" variant="outline">
                Refresh chat
              </Button>
            </div>
          )}
          {receipts.length > 0 && !awaitingDecision && (
            <p className="mb-2 text-center text-sm text-foreground/70" role="status">Confirming your response…</p>
          )}
          {awaitingDecision && (
            <Button className="mb-1 min-h-11 w-full text-sm" onClick={() => {
              const target = document.querySelector<HTMLElement>("[data-deputy-pending]");
              target?.focus({ preventScroll: true });
              target?.scrollIntoView({ block: "start" });
            }} type="button" variant="ghost">Review pending actions</Button>
          )}
          {sessionEnded ? (
            <a className="flex min-h-11 items-center justify-center underline" href="/">Reopen Deputy</a>
          ) : composer}
          {fileRejected && (
            <p className="mt-2 text-center text-xs text-foreground/75" id="file-rejected" role="status">
              Files can’t be attached here. Paste the relevant text instead.
            </p>
          )}
        </div>
      </div>
    </main>
  );
}

function ComposerAction({
  hasInputText,
  canCancel,
  disabled,
  onCancel,
}: {
  readonly hasInputText: boolean;
  readonly canCancel: boolean;
  readonly disabled: boolean;
  readonly onCancel: () => void;
}) {
  const attachments = usePromptInputAttachments();
  const canSubmit = hasInputText || attachments.files.length > 0;

  if (!canCancel || canSubmit) {
    return <PromptInputSubmit aria-label="Send message" className="size-11" disabled={disabled || !canSubmit} />;
  }

  return (
    <PromptInputButton
      aria-label="Stop"
      className="absolute right-2.5 bottom-2.5 size-11"
      onClick={onCancel}
      variant="outline"
    >
      <SquareIcon className="size-3 fill-current" />
    </PromptInputButton>
  );
}

function ErrorMessage({ message }: { readonly message: string }) {
  return (
    <Message className="max-w-full" from="assistant">
      <MessageContent>
        <div
          className="flex w-full items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm"
          role="alert"
        >
          <AlertCircleIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
          <div>
            <p className="font-medium">Request failed</p>
            <p className="mt-0.5 text-muted-foreground">{message}</p>
          </div>
        </div>
      </MessageContent>
    </Message>
  );
}

function ChatHeader({ showName }: { readonly showName: boolean }) {
  return (
    <header className="pointer-events-none fixed top-0 right-0 left-0 z-20 h-14">
      <div
        className={cn(
          "relative mx-auto flex h-full w-full max-w-3xl items-center pl-16 sm:justify-center sm:px-24",
          showName && "bg-background",
        )}
      >
        {showName ? <span className="truncate text-sm font-medium">{AGENT_NAME}</span> : null}
        <div className="pointer-events-auto fixed top-1.5 right-3 flex items-center gap-1 sm:right-6">
          <Button asChild className="min-h-11 min-w-11" size="sm" variant="ghost">
            <a aria-label="Hub" href="/hub" title="Message hub">
              <InboxIcon aria-hidden className="size-4" />
              <span className="hidden font-normal text-sm md:inline">Hub</span>
            </a>
          </Button>
          <Button asChild className="min-h-11 min-w-11" size="sm" variant="ghost">
            <a aria-label="Dashboard" href="/dashboard" title="Dashboard">
              <LayoutDashboardIcon className="size-4" />
              <span className="hidden font-normal text-sm sm:inline">Dashboard</span>
            </a>
          </Button>
        </div>
      </div>
    </header>
  );
}

function PendingActivity({ activity }: { readonly activity: Activity }) {
  return (
    <Message aria-live="polite" from="assistant">
      <MessageContent>
        <Trace>
          <TraceLine status="running">
            <TraceIcon>
              <BrainIcon />
            </TraceIcon>
            <TraceTitle>{activityLabel(activity)}</TraceTitle>
          </TraceLine>
        </Trace>
      </MessageContent>
    </Message>
  );
}

function activityLabel(activity: Activity): string {
  switch (activity.kind) {
    case "calling":
      return activity.names.join(", ");
    case "waiting-on-tasks":
      return `Waiting on ${activity.tasks.map((task) => task.name).join(", ")}`;
    case "compacting":
      return "Compacting the conversation";
    default:
      return "Thinking";
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unable to cancel the response.";
}
