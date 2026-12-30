import { describe, expect, it } from "vitest";

import { CatalogError, findTrigger, matches, parseCatalog } from "../agent/lib/broker/triggers";
import { normalizeEvent } from "../agent/lib/broker/envelope";
import { shippedCatalog, shippedFiles } from "./helpers";

const envelope = (source: string, body: Record<string, unknown>) => normalizeEvent(source, body, new Date("2026-12-17T10:00:00Z"));

describe("trigger parsing and validation", () => {
  it("parses the shipped triggers in file order", () => {
    const catalog = shippedCatalog();
    const names = catalog.triggers.map((t) => t.name);
    expect(names).toEqual([...names].sort());
    expect(names).toEqual(expect.arrayContaining(["manual-task", "paper-meeting"]));
    const paper = catalog.triggers.find((t) => t.name === "paper-meeting")!;
    expect(paper.sources).toEqual(["calendar"]);
    expect(paper.types).toEqual(["event.ended"]);
    expect(paper.deliver).toBe("immediate");
    expect(paper.enrich).toEqual(["memory_lookup"]);
    expect(paper.render).toEqual({ maxStringChars: 125_000, budgetChars: 160_000 });
  });

  it("accepts batch delivery and defaults notify to once", () => {
    const catalog = shippedCatalog({
      triggers: { "mail.yaml": "name: mail\non: { source: gmail }\ndeliver: { batch: 30 }\nprompt: manual-task.md\n" },
    });
    const mail = catalog.triggers.find((t) => t.name === "mail")!;
    expect(mail.deliver).toEqual({ batch: 30 });
    expect(mail.notify).toBe("once");
  });

  it("reports every problem at once", () => {
    const files = shippedFiles({
      triggers: {
        "a.yaml": "name: not-a\non: { source: x }\ndeliver: immediate\nprompt: missing.md\n",
        "b.yaml": "name: b\non: { source: x }\ndeliver: immediate\nprompt: bad.md\nenrich: [calendar_event]\nmatch: { field: subject, regex: '(' }\n",
        "c.yaml": "name: c\non: { source: x }\ndeliver: sometimes\nprompt: manual-task.md\n",
        "d.yaml": "name: d\non: { source: x }\ndeliver: immediate\nprompt: manual-task.md\nmatch: { field: subject, equals: a, contains: b }\n",
        "e.yaml": "name: e\non: { source: x }\ndeliver: immediate\nprompt: manual-task.md\nsurprise: true\n",
        "f.yaml": "name: f\non: [unclosed\n",
      },
      prompts: { "bad.md": "Hello {{nope}}" },
    });
    let error: unknown;
    try {
      parseCatalog(files);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CatalogError);
    const message = (error as Error).message;
    expect(message).toContain('a.yaml: name "not-a" must match the file name');
    expect(message).toContain("a.yaml: prompt prompts/missing.md does not exist");
    expect(message).toContain("prompts/bad.md: unknown variable {{nope}}");
    expect(message).toContain('b.yaml: unknown enricher "calendar_event"');
    expect(message).toContain("b.yaml: regex (");
    expect(message).toMatch(/c\.yaml: .*deliver/);
    expect(message).toMatch(/d\.yaml: .*exactly one of equals, in, contains, regex/);
    expect(message).toMatch(/e\.yaml: .*surprise/);
    expect(message).toMatch(/f\.yaml: YAML/);
  });

  it("requires the system prompts", () => {
    const files = shippedFiles();
    delete (files.prompts as Record<string, string>)["digest.md"];
    expect(() => parseCatalog(files)).toThrow("prompts/digest.md is missing");
  });
});

describe("matching", () => {
  const event = envelope("calendar", {
    id: "evt-1",
    type: "event.ended",
    subject: "Weekly Paper sync",
    actor: "Owner",
    data: { calendar: "work", attendees: ["a@example.com", "b@example.com"], minutes: 30 },
  });

  it("supports equals, in, contains, regex, ignoreCase and dot paths", () => {
    expect(matches(event, { field: "data.calendar", equals: "work" })).toBe(true);
    expect(matches(event, { field: "data.minutes", equals: 30 })).toBe(true);
    expect(matches(event, { field: "data.calendar", in: ["home", "work"] })).toBe(true);
    expect(matches(event, { field: "subject", contains: "paper" })).toBe(false);
    expect(matches(event, { field: "subject", contains: "paper", ignoreCase: true })).toBe(true);
    expect(matches(event, { field: "subject", regex: "\\bpaper\\b", flags: "i" })).toBe(true);
    expect(matches(event, { field: "data.attendees", equals: "b@example.com" })).toBe(true);
    expect(matches(event, { field: "data.missing.deep", equals: "x" })).toBe(false);
  });

  it("combines all and any", () => {
    expect(matches(event, { all: [{ field: "actor", equals: "Owner" }, { any: [{ field: "subject", contains: "draft" }, { field: "subject", contains: "Paper" }] }] })).toBe(true);
    expect(matches(event, { all: [{ field: "actor", equals: "Owner" }, { field: "subject", contains: "draft" }] })).toBe(false);
  });

  it("routes to the first matching trigger by source, type and match", () => {
    const catalog = shippedCatalog();
    expect(findTrigger(catalog, event)?.name).toBe("paper-meeting");
    expect(findTrigger(catalog, envelope("calendar", { type: "event.ended", subject: "Standup" }))).toBeNull();
    expect(findTrigger(catalog, envelope("calendar", { type: "event.started", subject: "Paper sync" }))).toBeNull();
    expect(findTrigger(catalog, envelope("manual", { type: "task", text: "do it" }))?.name).toBe("manual-task");
    expect(findTrigger(catalog, envelope("gmail", { type: "message" }))).toBeNull();
  });
});
