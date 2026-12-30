import { describe, expect, it } from "vitest";

import { DEFERRED_PREFIX, dryRun, ingest, MAX_DEFERRED_FAILURES, runDeferredEnrichments, type BrokerDeps, type DeferredEvent } from "../agent/lib/broker/broker";
import { CatalogError, findTrigger } from "../agent/lib/broker/triggers";
import { normalizeEvent } from "../agent/lib/broker/envelope";
import { getItem } from "../agent/lib/items";
import { memory, recordingStarter, shippedCatalog, tempStore } from "./helpers";

const COAUTHOR = "coauthor@example.org";
const ENV = { PAPER_MEETING_ATTENDEES: `${COAUTHOR}, second@example.org` };

function setup() {
  const clock = { now: new Date("2026-12-17T12:00:00Z") };
  const store = tempStore();
  const starter = recordingStarter();
  const deps: BrokerDeps = {
    store,
    catalog: shippedCatalog({}, ENV),
    memory: () => memory,
    startSession: starter.startSession,
    now: () => clock.now,
  };
  const advance = (minutes: number) => {
    clock.now = new Date(clock.now.getTime() + minutes * 60_000);
  };
  return { store, deps, calls: starter.calls, clock, advance };
}

describe("paper-meeting trigger matching (env-based)", () => {
  const event = (subject: string, emails: string[] = []) =>
    normalizeEvent("calendar", { id: "e", type: "event.ended", subject, data: { attendee_emails: emails } });

  it("matches the default title regex case-insensitively", () => {
    const catalog = shippedCatalog({}, {});
    expect(findTrigger(catalog, event("Manuscript revisions"))?.name).toBe("paper-meeting");
    expect(findTrigger(catalog, event("PAPER sync"))?.name).toBe("paper-meeting");
    expect(findTrigger(catalog, event("Standup"))).toBeNull();
    // Whole words only (plural allowed): "Drafts review" matches, "Paperwork" and "redraft" don't.
    expect(findTrigger(catalog, event("Drafts review"))?.name).toBe("paper-meeting");
    expect(findTrigger(catalog, event("Paperwork deadline"))).toBeNull();
    expect(findTrigger(catalog, event("Redraft budget"))).toBeNull();
  });

  it("matches any attendee in PAPER_MEETING_ATTENDEES, case-insensitively", () => {
    const catalog = shippedCatalog({}, ENV);
    expect(findTrigger(catalog, event("Weekly sync", ["Coauthor@Example.org"]))?.name).toBe("paper-meeting");
    expect(findTrigger(catalog, event("Weekly sync", ["stranger@example.org"]))).toBeNull();
  });

  it("disables the attendee clause when the variable is unset or empty", () => {
    for (const env of [{}, { PAPER_MEETING_ATTENDEES: " , " }]) {
      const catalog = shippedCatalog({}, env);
      expect(findTrigger(catalog, event("Weekly sync", [COAUTHOR]))).toBeNull();
    }
  });

  it("lets PAPER_MEETING_TITLE_REGEX override the title regex", () => {
    const catalog = shippedCatalog({}, { PAPER_MEETING_TITLE_REGEX: "(?i)^journal club" });
    expect(findTrigger(catalog, event("Journal Club: week 3"))?.name).toBe("paper-meeting");
    expect(findTrigger(catalog, event("Paper sync"))).toBeNull();
  });

  it("fails loading on an invalid regex or entry from the environment, without echoing the value", () => {
    const bad = () => shippedCatalog({}, { PAPER_MEETING_TITLE_REGEX: "(secret-pattern" });
    expect(bad).toThrow(CatalogError);
    expect(bad).toThrow("regex from PAPER_MEETING_TITLE_REGEX");
    expect(bad).not.toThrow("secret-pattern");
    expect(() => shippedCatalog({}, { PAPER_MEETING_ATTENDEES: "a@example.org, b c@example.org" })).toThrow("PAPER_MEETING_ATTENDEES has an invalid entry");
  });
});

describe("paper meeting delivery", () => {
  const body = {
    id: "cal-paper",
    type: "event.ended",
    occurredAt: "2026-12-17T11:00:00Z",
    subject: "Draft review",
    data: { description: "Proposed agenda", attendee_emails: [COAUTHOR] },
  };

  it("delivers immediately and asks the owner for evidence when only the calendar entry is available", async () => {
    const { deps, calls, store } = setup();
    const first = await ingest("calendar", body, deps);
    expect(first).toMatchObject({ status: "accepted", trigger: "paper-meeting", deliver: "immediate", notify: "once" });
    expect(first).not.toHaveProperty("deferred");
    expect((await ingest("calendar", body, deps)).status).toBe("duplicate");
    expect(await store.list(DEFERRED_PREFIX)).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.message).toContain("Proposed agenda");
    expect(calls[0]!.message).toContain("waiting_owner");
    expect(calls[0]!.message).toContain("Never guess decisions or start a thread from the calendar entry alone");
    expect(calls[0]!.message).toContain("memory_lookup");
  });

  it("preserves supplied notes and a long transcript inside the data fence", async () => {
    const { deps, calls } = setup();
    const transcript = "An example. ".repeat(7_000) + "Final decision.";
    await ingest("calendar", { ...body, data: { ...body.data, notes: "Keep figure 2. ```", transcript } }, deps);
    expect(calls[0]!.message).toContain("Keep figure 2.");
    expect(calls[0]!.message).toContain("Final decision.");
    expect(calls[0]!.message.match(/```/g)).toHaveLength(2);
  });

  async function seedDeferred({ store, clock }: ReturnType<typeof setup>) {
    const at = clock.now.toISOString();
    await store.put<DeferredEvent>(DEFERRED_PREFIX + "cal-paper", {
      event: normalizeEvent("calendar", body, clock.now),
      trigger: "paper-meeting",
      pending: [{ name: "retired_enricher", after: "30m" }],
      attempts: { retired_enricher: 1 },
      firstAttemptAt: at,
      dueAt: at,
    });
  }

  it("delivers an existing deferred meeting when its previous enricher has been removed", async () => {
    const ctx = setup();
    await seedDeferred(ctx);
    const result = await runDeferredEnrichments(ctx.deps);
    expect(result.delivered).toHaveLength(1);
    const item = await getItem(ctx.store, result.delivered[0]!.itemId!);
    expect(item?.trigger).toBe("paper-meeting");
    expect(ctx.calls[0]!.message).toContain("Draft review");
    expect(await ctx.store.list(DEFERRED_PREFIX)).toEqual([]);
  });

  it("backs off a failing deferred delivery and moves it to the digest after five failures", async () => {
    const ctx = setup();
    await seedDeferred(ctx);
    const { deps, store, advance } = ctx;
    const failing: BrokerDeps = { ...deps, startSession: async () => { throw new Error("eve unavailable"); } };
    for (let failure = 1; failure <= MAX_DEFERRED_FAILURES; failure++) {
      const run = await runDeferredEnrichments(failing);
      expect(run.failed).toEqual([expect.objectContaining({ error: "eve unavailable", failures: failure, gaveUp: failure === MAX_DEFERRED_FAILURES })]);
      expect((await runDeferredEnrichments(failing)).failed).toEqual([]);
      advance(15 * 2 ** (failure - 1));
    }
    expect(await store.list(DEFERRED_PREFIX)).toEqual([]);
    const queued = await store.list("queue/digest/");
    expect(queued).toHaveLength(1);
    expect((await store.get(queued[0]!))?.value).toMatchObject({ trigger: "paper-meeting", event: { id: body.id } });
  });
});

describe("dry-run of a synthetic calendar event", () => {
  const body = { id: "cal-dry", type: "event.ended", occurredAt: "2026-12-17T11:00:00Z", subject: "Weekly sync", data: { calendar_id: "cal-dry", attendee_emails: [COAUTHOR] } };

  it("shows the match (env values as a count only) and the enrichment plan, without writing", async () => {
    const { deps, store } = setup();
    const result = await dryRun("calendar", body, deps);
    expect(result).toMatchObject({ trigger: "paper-meeting", deliver: "immediate", notify: "once" });
    expect(result.match).toEqual([
      {
        trigger: "paper-meeting",
        explain: {
          result: true,
          any: [
            { result: false, condition: { field: "subject", env: "PAPER_MEETING_TITLE_REGEX", regex: "\\b(paper|draft|manuscript)s?\\b", flags: "i", default: true } },
            { result: true, condition: { field: "data.attendee_emails", env: "PAPER_MEETING_ATTENDEES", values: 2 } },
          ],
        },
      },
    ]);
    expect(JSON.stringify(result.match)).not.toContain("second@example.org");
    expect(result.enrichment.map((entry) => [entry.name, entry.status])).toEqual([
      ["memory_lookup", "done"],
    ]);
    expect(await store.list("")).toEqual([]);
  });
});
