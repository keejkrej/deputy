"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DEPUTY_DEFAULT_MODELS, modelAfterTest } from "../../../../agent/lib/deputy-model-default";
import type {
  ModelProvider, ModelSettingsErrorCode, ModelSettingsRequest, ModelSettingsResponse, ModelSettingsStatus,
} from "../../lib/model-settings-api";
import { modelErrors, modelRequest } from "./model-request";

const providers = ["openai", "anthropic"] as const;
const names = { openai: "OpenAI", anthropic: "Anthropic" };
const muted = "text-xs text-foreground/70";
const select = "h-9 w-full min-w-0 truncate rounded-md border bg-background px-2 text-sm font-normal focus-visible:outline-2";
type Run = (request: ModelSettingsRequest) => Promise<Extract<ModelSettingsResponse, { ok: true }> | undefined>;
type Props = {
  status: ModelSettingsStatus; busy?: ModelSettingsRequest["action"]; runAction: Run;
  rejectedKey?: ModelProvider; cancelKey: (provider: ModelProvider) => void;
};

function KeyRow({ status, provider, rejectedKey, cancelKey, runAction }: Props & { provider: ModelProvider }) {
  const [edit, setEdit] = useState<"replace" | "remove">();
  const input = useRef<HTMLInputElement>(null);
  const configured = status.configured[provider];
  const name = names[provider];
  const selected = status.selection?.provider === provider;
  const rejected = provider === rejectedKey && (!configured || edit === "replace");

  useEffect(() => {
    function clear() { if (input.current) input.current.value = ""; }
    window.addEventListener("pagehide", clear);
    return () => window.removeEventListener("pagehide", clear);
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    // The unnamed input is never controlled, prefilled or serialized by a browser form.
    const apiKey = input.current!.value.trim();
    input.current!.value = "";
    if (await runAction({ action: "save", provider, apiKey, version: status.version })) setEdit(undefined);
  }

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3" role="group" aria-label={name}>
      <div className="flex min-w-32 grow items-baseline gap-2">
        <span className="font-medium">{name}</span>
        <span className={muted}>{configured ? "Key saved" : "No key"}</span>
      </div>
      {!configured || edit === "replace" ? (
        <form autoComplete="off" className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto sm:flex-1 sm:flex-nowrap"
          method="post" onSubmit={save}>
          <Input aria-label={name + " API key"} autoCapitalize="none" autoComplete="off" autoCorrect="off"
            aria-invalid={rejected || undefined} aria-describedby={rejected ? provider + "-key-error" : undefined}
            className="min-w-36 flex-1" placeholder={provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"}
            ref={input} required spellCheck={false} type="password" />
          <Button aria-label={"Save " + name + " key"} type="submit" variant="outline">Save key</Button>
          {edit && <Button onClick={() => {
            setEdit(undefined);
            cancelKey(provider);
          }} type="button" variant="ghost">Cancel</Button>}
        </form>
      ) : edit === "remove" ? (
        <div className="flex flex-wrap items-center gap-2">
          Remove the {name} key?
          <Button onClick={async () => {
            if (await runAction({ action: "remove", provider, version: status.version })) setEdit(undefined);
          }} variant="destructive">Remove key</Button>
          <Button onClick={() => setEdit(undefined)} variant="ghost">Cancel</Button>
        </div>
      ) : (
        <div className="flex gap-2">
          <Button aria-label={"Replace " + name + " key"} onClick={() => setEdit("replace")} variant="outline">Replace</Button>
          <Button aria-label={"Remove " + name + " key"} onClick={() => setEdit("remove")} variant="ghost">Remove</Button>
        </div>
      )}
      {rejected && <p className="basis-full text-amber-800 dark:text-amber-300" id={provider + "-key-error"} role="alert">
        Deputy couldn’t save the {name} key. Paste just the API key value. Nothing was sent to {name}.
      </p>}
      {selected && edit && <p className="basis-full text-xs text-amber-800 dark:text-amber-300">
        Changing this key clears the selected model and pauses paid use.
      </p>}
    </div>
  );
}

type Choice = { provider: ModelProvider; model: string; models?: string[] };

export function ModelControls({ status, busy, rejectedKey, cancelKey, runAction }: Props) {
  const { configured, selection, enabled, alert } = status;
  const [choice, setChoice] = useState<Choice>();
  const saved = providers.filter((id) => configured[id]);
  const provider = choice?.provider ?? selection?.provider ?? saved[0];
  const model = choice?.model ?? selection?.model ?? "";
  const models = choice?.models ?? (model ? [model] : []);
  const current = selection && selection.provider === provider && selection.model === model;
  const retry = alert && current && enabled;

  async function updateKey(request: ModelSettingsRequest) {
    const result = await runAction(request);
    if (result && request.action === "save") setChoice({ provider: request.provider, model: "" });
    if (result && request.action === "remove") setChoice(undefined);
    return result;
  }

  async function test() {
    const result = await runAction({ action: "test", provider, version: status.version });
    const models = result?.models ?? [];
    setChoice({ provider, models, model: modelAfterTest(provider, models, model, result?.status.selection ?? null) });
  }

  return (
    <fieldset className="min-w-0 divide-y [overflow-wrap:anywhere]" disabled={!!busy}>
      <div className="flex items-center justify-between gap-2 py-3">
        <div className="min-w-0">
          <p className="font-medium">{enabled ? "Active" : "Paused"}{selection && ` · ${names[selection.provider]} ${selection.model}`}</p>
          <p className={muted}>Keys are used only by Deputy. T3 agents use their existing connections.</p>
        </div>
        {enabled && <Button onClick={() => void runAction({ action: "disable", version: status.version })} variant="outline">Pause</Button>}
      </div>
      {providers.map((id) => <KeyRow key={id} provider={id} status={status} rejectedKey={rejectedKey}
        cancelKey={cancelKey} runAction={updateKey} />)}
      {saved.length > 0 && (
        <div className="space-y-2 py-3">
          {alert && (
            <p className="text-amber-800 dark:text-amber-300" role="alert">
              WhatsApp reviews paused. {alert === "quota" ? modelErrors.quota_exceeded :
                alert === "auth" ? `Check the active ${names[selection?.provider ?? provider]} key and its model permissions.` :
                modelErrors.invalid_model}
              {" "}Resume reviews or switch models to retry rejected requests. Pausing and re-enabling starts with new arrivals.
            </p>
          )}
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-2 sm:grid-cols-[minmax(7rem,1fr)_auto_minmax(0,2fr)_auto]">
            <label className="min-w-0 space-y-1 font-medium">
              Provider
              <select className={select} value={provider} onChange={(event) => {
                const next = event.target.value as ModelProvider;
                setChoice({ provider: next, model: selection?.provider === next ? selection.model : "" });
              }}>
                {saved.map((id) => <option key={id} value={id}>{names[id]}</option>)}
              </select>
            </label>
            <Button onClick={test} variant="outline">{busy === "test" ? "Testing…" : "Test key"}</Button>
            <label className="col-span-full min-w-0 space-y-1 font-medium sm:col-span-1">
              Model
              <select className={select} disabled={!models.length} value={model}
                onChange={(event) => setChoice({ provider, models, model: event.target.value })}>
                <option disabled value="">{models.length ? "Choose a model" : "Test key to list models"}</option>
                {models.map((id) => <option key={id} value={id}>{id}</option>)}
              </select>
            </label>
            {(!enabled || !current || retry) && (
              <Button className="col-span-full sm:col-span-1" disabled={!model}
                onClick={() => void runAction({ action: "select", provider, model, enabled: true, version: status.version })}>
                {retry ? "Resume reviews" : enabled ? "Switch model" : "Enable paid use"}
              </Button>
            )}
          </div>
          {model === DEPUTY_DEFAULT_MODELS[provider] && (
            <p className={muted}>Deputy uses Low reasoning effort for this model in chat and message reviews.</p>
          )}
          {!model && !!choice?.models?.length && (
            <p className={muted}>{models.includes(DEPUTY_DEFAULT_MODELS[provider])
              ? `Choose ${DEPUTY_DEFAULT_MODELS[provider]} for Low reasoning effort or select another model.`
              : `This key does not list ${DEPUTY_DEFAULT_MODELS[provider]}. Choose an available model.`}</p>
          )}
          <p className={muted}>
            Testing only lists models. Paid use covers Deputy’s chat and routine work. Deputy also sends eligible new WhatsApp
            messages to the selected provider for review. Reviews skip older messages and IMAP mail and can’t send replies or run tools.
          </p>
        </div>
      )}
    </fieldset>
  );
}

export function shouldRefreshModelSummary(
  previous: ModelSettingsStatus | undefined, current: ModelSettingsStatus | undefined, error?: ModelSettingsErrorCode,
) {
  if (!current) return error === "forbidden" || error === "changed" || error === "missing_key";
  if (!previous) return Boolean(current.alert);
  return previous.version !== current.version || (previous.alert ?? null) !== (current.alert ?? null);
}

type Feedback = {
  version?: string; notice?: string; error?: ModelSettingsErrorCode; provider?: ModelProvider; rejectedKey?: ModelProvider;
};

// Saving checks the format locally. Never keep the API key or the full request in component state.
export function modelFailureFeedback(request: ModelSettingsRequest, error: ModelSettingsErrorCode): Feedback {
  if (request.action === "save" && error === "invalid_key") return { version: request.version, rejectedKey: request.provider };
  if (request.action === "status" || error === "forbidden") return { error };
  return { version: request.version, error, provider: "provider" in request ? request.provider : undefined };
}

export function cancelKeyFeedback(previous: Feedback, provider: ModelProvider): Feedback {
  return previous.rejectedKey === provider ? {} : previous;
}

export function checkedModelFeedback(previous: Feedback, version: string): Feedback {
  return previous.version === version ? previous : {};
}

export function observeModelVisibility(active: boolean, update: (visible: boolean) => void) {
  let visible: boolean | undefined;
  function change(next: boolean) {
    if (visible === next) return;
    visible = next;
    update(next);
  }
  const check = () => change(active && !document.hidden);
  const hide = () => change(false);
  check();
  document.addEventListener("visibilitychange", check);
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", check);
  return () => {
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", check);
  };
}

export function ModelSettings({ active = true }: { active?: boolean }) {
  const router = useRouter();
  const [status, setStatus] = useState<ModelSettingsStatus>();
  const [busy, setBusy] = useState<ModelSettingsRequest["action"]>();
  const [{ error, notice, provider, rejectedKey }, setFeedback] = useState<Feedback>({});
  const [gate, setGate] = useState<"hidden" | "checking" | "ready">("hidden");
  const [editor, setEditor] = useState(0);
  const inView = useRef(false);
  const flight = useRef<{ controller: AbortController; action: ModelSettingsRequest["action"] } | null>(null);
  const confirmed = useRef<ModelSettingsStatus | undefined>(undefined);

  // Keep the dashboard summary current without remounting this editor.
  const refreshDashboard = useEffectEvent(() => router.refresh());
  useEffect(() => {
    if (shouldRefreshModelSummary(confirmed.current, status, error)) refreshDashboard();
    if (status || error === "forbidden") confirmed.current = status;
  }, [status, error]);

  const run: Run = useCallback(async (request: ModelSettingsRequest) => {
    if (!inView.current || flight.current) return;
    const controller = new AbortController();
    flight.current = { controller, action: request.action };
    setBusy(request.action);
    if (request.action === "status") setGate("checking");
    else setFeedback({});
    const result = await modelRequest(request, controller.signal);
    if (controller.signal.aborted) return;
    flight.current = null;
    setBusy(undefined);
    if (request.action === "status") setGate("ready");
    if (!result.ok) {
      setFeedback(modelFailureFeedback(request, result.code));
      if (request.action === "status" || ["forbidden", "changed", "missing_key"].includes(result.code) ||
        (request.action !== "test" && ["timeout", "unavailable"].includes(result.code))) setStatus(undefined);
      return;
    }
    // Keep an unchanged owner's unsaved input in its password field. Discard drafts if
    // a different configuration was loaded, even if its provider and model look identical.
    if (request.action === "status" && confirmed.current && confirmed.current.version !== result.status.version) {
      setEditor(value => value + 1);
    }
    setStatus(result.status);
    const { version } = result.status;
    if (request.action === "status") setFeedback(previous => checkedModelFeedback(previous, version));
    if (request.action === "save") setFeedback({ version, notice: `${names[request.provider]} key saved. Test the key to list models.` });
    if (request.action === "test") setFeedback({ version, notice: result.models?.length ?
      `${names[request.provider]} key accepted.` : `${names[request.provider]} accepted the key but listed no compatible models.` });
    if (request.action === "remove") setFeedback({ version, notice: `${names[request.provider]} key removed.` });
    return result;
  }, []);

  useLayoutEffect(() => observeModelVisibility(active, visible => {
    inView.current = visible;
    setGate(visible ? "checking" : "hidden");
    // A check started before the tab was hidden can no longer authorize this view.
    if (!visible && flight.current?.action === "status") {
      flight.current.controller.abort();
      flight.current = null;
      setBusy(undefined);
    }
  }), [active]);

  useEffect(() => {
    // Let a submitted edit settle before re-reading. Never replay it on return.
    if (active && gate === "checking" && !busy) void run({ action: "status" });
  }, [active, gate, busy, run]);

  useEffect(() => () => {
    flight.current?.controller.abort();
    flight.current = null;
  }, []);

  const ready = active && gate === "ready";
  return (
    <>
      {active && !ready && <p className="text-foreground/70" role="status">Checking model settings…</p>}
      {status && <div hidden={!ready} inert={!ready}>
        <ModelControls key={editor} status={status} busy={ready ? busy : "status"} rejectedKey={rejectedKey}
          cancelKey={id => setFeedback(previous => cancelKeyFeedback(previous, id))} runAction={run} />
      </div>}
      {ready && notice && <p className={muted} role="status">{notice}</p>}
      {ready && error && <p className="text-amber-800 dark:text-amber-300" role="alert">
        {provider && <span className="font-medium">{names[provider]} · </span>}{modelErrors[error]}{" "}
        {(!status || error === "timeout" || error === "unavailable") && <button className="cursor-pointer underline underline-offset-4" onClick={() => {
          setFeedback({});
          if (error === "forbidden") window.location.reload();
          else void run({ action: "status" });
        }}>Refresh</button>}
      </p>}
    </>
  );
}
