"use client";

import { Activity, ArrowLeft, Cable, KeyRound, ListChecks, MessageSquarePlus, Monitor, RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLayoutEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { dashboardFragment } from "../../lib/login-destination";
import { ModelSettings } from "./model-settings";
import { time } from "./time";

const titles = {
  items: "Work", inbox: "Activity", feedback: "Feedback", t3: "T3 Code", connections: "Sources", models: "Deputy models",
  google: "Google", slack: "Slack",
} as const;
type Pane = keyof typeof titles;
type Props = {
  count: number;
  now: string;
  noticeTarget?: "google" | "t3";
  panes: Record<Exclude<Pane, "models">, ReactNode>;
};
const navigation = [
  { title: "Workspace", entries: [["items", ListChecks], ["inbox", Activity], ["feedback", MessageSquarePlus]] },
  { title: "Settings", entries: [["t3", Monitor], ["connections", Cable], ["models", KeyRound]] },
] as const;

// Reuse the sign-in allowlist. Subsections and owner action links keep their original URLs.
export function dashboardDestination(hash: string, noticeTarget?: Props["noticeTarget"]) {
  const id = dashboardFragment(hash).slice(1);
  const pane: Pane = id === "digest" ? "inbox" : id.startsWith("itm_") ? "items"
    : Object.hasOwn(titles, id) ? id as Pane : noticeTarget ?? "items";
  return { pane, target: id || pane };
}

export function DashboardTarget({ count, now, noticeTarget, panes }: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [route, setRoute] = useState(() => dashboardDestination(""));
  const [seen, setSeen] = useState<Pane[]>(["items"]);
  const scroller = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { pane, target } = route;
  const source = pane === "google" || pane === "slack";
  const active = source ? "connections" : pane;
  const refreshable = pane === "items" || pane === "inbox" || pane === "connections" || pane === "feedback";

  useLayoutEffect(() => {
    function reveal() {
      const next = dashboardDestination(window.location.hash, noticeTarget);
      setRoute(next);
      // Keep drafts, replies and pending consent alive. An unopened pane never mounts its controls.
      setSeen((views) => views.includes(next.pane) ? views : [...views, next.pane]);
    }
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, [noticeTarget]);

  useLayoutEffect(() => {
    const node = target !== pane && document.getElementById(target);
    if (node) {
      node.focus({ preventScroll: true });
      node.scrollIntoView({ block: "nearest" });
    } else {
      if (scroller.current) scroller.current.scrollTop = 0;
      if (window.location.hash || noticeTarget) heading.current?.focus({ preventScroll: true });
    }
  }, [pane, target, noticeTarget]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row md:pr-3 md:pb-3">
      <nav aria-label="Dashboard" className="hidden min-w-0 shrink-0 flex-col gap-6 px-3 pb-1 md:flex md:w-56 md:overflow-y-auto md:pt-4 lg:w-60">
        {navigation.map(({ title, entries }) => (
          <div className="flex flex-col gap-0.5" key={title}>
            <p className="px-3 pb-2 text-xs font-medium text-foreground/65">{title}</p>
            {entries.map(([key, Icon]) => (
              <a key={key} aria-current={key === active ? "page" : undefined} href={"#" + key}
                className="flex items-center gap-2 rounded-lg px-3 py-2 text-foreground/75 hover:bg-foreground/5 focus-visible:outline-2 aria-[current=page]:bg-foreground/10 aria-[current=page]:font-semibold aria-[current=page]:text-foreground">
                <Icon aria-hidden className="size-4" />{titles[key]}
                {key === "items" && count > 0 && <span className="ml-auto text-xs font-normal text-foreground/65 tabular-nums">{count}</span>}
              </a>
            ))}
          </div>
        ))}
      </nav>
      <section aria-labelledby="dashboard-title" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card md:rounded-2xl">
        <div className="flex min-h-11 shrink-0 items-center gap-2 bg-background px-3 pb-1 md:min-h-14 md:border-b md:border-foreground/[.07] md:bg-transparent md:px-6 md:pb-0">
          {source ? (
            <Button asChild variant="ghost" size="icon-sm" className="-ml-2">
              <a aria-label="Back to sources" title="Back to sources" href="#connections"><ArrowLeft aria-hidden /></a>
            </Button>
          ) : (
            <select aria-label="Dashboard view" className="mr-auto min-h-9 w-52 min-w-0 rounded-lg px-1 text-sm font-medium focus-visible:outline-2 md:hidden"
              value={active} onChange={(event) => { window.location.hash = event.target.value; }}>
              {navigation.map(({ title, entries }) => (
                <optgroup key={title} label={title}>
                  {entries.map(([key]) => <option value={key} key={key}>{titles[key]}</option>)}
                </optgroup>
              ))}
            </select>
          )}
          <h2 className={`min-w-0 grow truncate text-base font-semibold outline-none ${source ? "" : "max-md:sr-only"}`}
            id="dashboard-title" tabIndex={-1} ref={heading}>{titles[pane]}</h2>
          {refreshable && <>
            <span className="hidden text-xs text-foreground/65 md:inline" aria-live="polite">
              {pending ? "Refreshing…" : "Updated " + time(now) + " Berlin time"}
            </span>
            <Button aria-label="Refresh dashboard" title="Refresh dashboard" className="-mr-1 text-foreground/70 md:-mr-2"
              type="button" variant="ghost" size="icon" disabled={pending}
              onClick={() => startTransition(() => router.refresh())}>
              <RefreshCw aria-hidden className={pending ? "motion-safe:animate-spin" : undefined} />
            </Button>
          </>}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 [overflow-wrap:anywhere] sm:px-6 sm:py-5" ref={scroller}>
          {seen.map((view) => (
            <div key={view} id={view} hidden={pane !== view}>
              {view === "models" ? <ModelSettings active={pane === "models"} /> : panes[view]}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
