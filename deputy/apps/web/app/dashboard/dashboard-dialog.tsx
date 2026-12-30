"use client";

import { X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

export function DashboardDialog({ title, trigger, iconLabel, children }: {
  title: string;
  trigger?: ReactNode;
  iconLabel?: string;
  children: ReactNode;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const dialog = panel.current;
    if (!open || !dialog) return;
    dialog.showModal();
    const close = () => dialog.close();
    // Drop the modal focus trap before the dashboard moves focus to the new pane.
    window.addEventListener("hashchange", close, true);
    return () => window.removeEventListener("hashchange", close, true);
  }, [open]);

  return (
    <>
      <Button aria-haspopup="dialog" aria-label={iconLabel ?? title} className="self-start" onClick={() => setOpen(true)}
        size={iconLabel ? "icon-sm" : "sm"} type="button" variant={iconLabel ? "ghost" : "outline"}>
        {trigger ?? title}
      </Button>
      {open && (
        <dialog ref={panel} aria-labelledby={titleId} onClose={() => setOpen(false)}
          className="m-auto max-h-[85dvh] w-[min(42rem,94vw)] rounded-2xl bg-card p-4 text-sm text-foreground [overflow-wrap:anywhere] backdrop:bg-black/35 sm:p-6">
          <div className="mb-4 flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold" id={titleId}>{title}</h2>
            <Button aria-label="Close" onClick={() => panel.current?.close()} size="icon-sm" type="button" variant="ghost">
              <X aria-hidden />
            </Button>
          </div>
          {children}
        </dialog>
      )}
    </>
  );
}
