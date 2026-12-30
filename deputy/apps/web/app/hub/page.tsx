import { LayoutDashboard, MessageCircle } from "lucide-react";
import catalog from "../../../../generated/catalog.json";
import { OwnerGate } from "@/app/_components/owner-gate";
import { Button } from "@/components/ui/button";
import { Accounts } from "./connectors";
import { showHubSource } from "./labels";
import { Messages } from "./messages";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata = { title: "Message hub · deputy" };

const channels = [...Object.keys(catalog.triggers).map((file) => file.replace(/\.ya?ml$/, "")), "digest", "unrouted"].filter(showHubSource);

export default function HubPage() {
  const local = process.env.NODE_ENV === "development";
  const review = local && process.env.DEPUTY_BEEPER_LOCAL === "1" && !process.env.RAILWAY_SERVICE_ID;
  const mode = review ? "private" : process.env.NODE_ENV === "production" ? "hosted" : "development";
  return (
    <OwnerGate>
      <main className="mx-auto flex h-dvh w-full max-w-7xl flex-col text-sm text-foreground">
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 px-3 sm:h-14 sm:px-6">
          <h1 className={`text-base font-semibold tracking-tight ${local ? "" : "pl-11"}`}>deputy <span className="ml-1 font-normal text-foreground/65">Hub</span></h1>
          <nav className="flex items-center gap-1">
            <Accounts local={local} />
            <Button asChild size="sm" variant="ghost">
              <a aria-label="Dashboard" href="/dashboard" title="Dashboard">
                <LayoutDashboard aria-hidden /><span className="hidden sm:inline">Dashboard</span>
              </a>
            </Button>
            <Button asChild size="sm" variant="ghost">
              <a aria-label="Chat" href="/" title="Chat"><MessageCircle aria-hidden /><span className="hidden sm:inline">Chat</span></a>
            </Button>
          </nav>
        </header>
        <Messages channels={channels} mode={mode} />
      </main>
    </OwnerGate>
  );
}
