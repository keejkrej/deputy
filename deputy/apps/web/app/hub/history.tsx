import { Component, createRef, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Loaded } from "./use-hub";

type Props = { page?: Loaded; children: ReactNode };
type Position = { node: Element; top: number };
type Snapshot = { view: HTMLElement; focused: boolean; anchors: Position[] | "latest" } | null;

// The newest page and any open originals update independently. Capture visible
// elements just before DOM changes so a delayed reply, prepend or eviction
// doesn't move the text being read. No message identifiers enter the DOM.
export class AnchoredMessages extends Component<Props, object, Snapshot> {
  private root = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(previous: Props): Snapshot {
    if (previous.children === this.props.children || (previous.page && previous.page === this.props.page)) return null;
    const root = this.root.current!;
    const view = root.closest<HTMLElement>("[role=region]");
    if (!view) return null;
    const bounds = view.getBoundingClientRect();
    const anchors: Position[] = [];
    for (const node of view.querySelectorAll("[data-bubble], [data-original]")) {
      const { top, bottom } = node.getBoundingClientRect();
      if (top >= bounds.bottom) break;
      if (bottom <= bounds.top) continue;
      anchors.push({ node, top });
    }
    const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 1;
    const prepend = this.props.page && previous.page && this.props.page.pages > previous.page.pages;
    const latest = previous.page && (!previous.page.messages.length || (atBottom && !prepend));
    return { view, focused: view.contains(document.activeElement), anchors: latest ? "latest" : anchors };
  }

  componentDidUpdate(_props: Props, _state: object, snapshot?: Snapshot) {
    if (!snapshot) return;
    const { view, anchors, focused } = snapshot;
    if (focused && document.activeElement === document.body) view.focus({ preventScroll: true });
    if (anchors === "latest") {
      view.scrollTop = view.scrollHeight;
    } else {
      const anchor = anchors.find(({ node }) => node.isConnected);
      if (anchor) view.scrollTop += anchor.node.getBoundingClientRect().top - anchor.top;
    }
  }

  render() {
    return <div className={this.props.page ? "flow-root min-h-full" : "space-y-5"} ref={this.root}>{this.props.children}</div>;
  }
}

export function MessageHistory({ page, children }: Props) {
  const view = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  useLayoutEffect(() => {
    const element = view.current!;
    element.scrollTop = element.scrollHeight;
    function updateAway() {
      setAway(element.scrollHeight - element.scrollTop - element.clientHeight > element.clientHeight / 2);
    }
    const size = new ResizeObserver(updateAway);
    size.observe(element);
    size.observe(element.firstElementChild!);
    element.addEventListener("scroll", updateAway);
    return () => {
      size.disconnect();
      element.removeEventListener("scroll", updateAway);
    };
  }, []);
  return (
    <>
      <div ref={view} aria-label="Message history" role="region" tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-6 [overflow-anchor:none] focus-visible:outline-2 focus-visible:-outline-offset-2 sm:px-6 lg:px-9">
        <AnchoredMessages page={page}>{children}</AnchoredMessages>
      </div>
      {away && <Button className="absolute bottom-4 right-4 rounded-full" onClick={() => {
        view.current!.scrollTop = view.current!.scrollHeight;
      }} size="sm"><ArrowDown aria-hidden />Latest</Button>}
    </>
  );
}
