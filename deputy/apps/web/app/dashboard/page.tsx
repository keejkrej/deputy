import { Inbox, MessageCircle } from "lucide-react";
import { headers } from "next/headers";

import { getStore } from "../../../../agent/lib/store";
import { OwnerGate } from "@/app/_components/owner-gate";
import { Button } from "@/components/ui/button";
import { connectorNotice } from "@/lib/connector-forms";
import { loadDashboard } from "@/lib/dashboard";
import { hasOwnerSession } from "@/lib/owner";
import { Connections, GoogleSource, SlackSource, T3Workspace } from "./connections";
import { DashboardTarget } from "./dashboard-target";
import { Feedback } from "./feedback";
import { Activity, Work } from "./work";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata = { title: "Dashboard · deputy" };

type Props = { searchParams: Promise<{ notice?: string | string[] }> };

export default function DashboardPage(props: Props) {
  return (
    <OwnerGate>
      <DashboardView {...props} />
    </OwnerGate>
  );
}

async function DashboardView({ searchParams }: Props) {
  const { notice: code } = await searchParams;
  const notice = typeof code === "string" && connectorNotice(code) ? code : undefined;
  const data = await loadDashboard(getStore());
  return (
    <main className="mx-auto flex h-dvh w-full max-w-7xl flex-col text-sm text-foreground">
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 px-3 sm:h-14 sm:px-6">
        <h1 className="pl-11 text-base font-semibold tracking-tight">deputy <span className="ml-1 font-normal text-foreground/65">Dashboard</span></h1>
        <nav aria-label="Deputy" className="flex items-center gap-1">
          <Button asChild size="sm" variant="ghost">
            <a aria-label="Hub" href="/hub" title="Hub"><Inbox aria-hidden /><span className="hidden sm:inline">Hub</span></a>
          </Button>
          <Button asChild size="sm" variant="ghost">
            <a aria-label="Chat" href="/" title="Chat"><MessageCircle aria-hidden /><span className="hidden sm:inline">Chat</span></a>
          </Button>
        </nav>
      </header>
      <DashboardTarget
        count={data.items.length}
        now={data.now}
        noticeTarget={notice?.startsWith("google-") ? "google" : notice?.startsWith("t3-") ? "t3" : undefined}
        panes={{
          items: <Work data={data} />,
          inbox: <Activity data={data} />,
          feedback: <FeedbackPane />,
          t3: <T3Workspace data={data} notice={notice?.startsWith("t3-") ? notice : undefined} />,
          connections: <Connections data={data} />,
          google: <GoogleSource data={data} notice={notice?.startsWith("google-") ? notice : undefined} />,
          slack: <SlackSource data={data} />,
        }}
      />
    </main>
  );
}

async function FeedbackPane() {
  if (!hasOwnerSession(await headers())) return <p>Sign in as the owner to see feedback.</p>;
  try {
    const { feedbackStatus } = await import("../../lib/feedback-status");
    return <Feedback {...await feedbackStatus()} />;
  } catch {
    return <p role="alert">Couldn’t load feedback. Refresh the dashboard to try again.</p>;
  }
}
