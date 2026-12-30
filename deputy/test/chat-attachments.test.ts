import { describe, expect, it, vi } from "vitest";
import { blockFileTransfer, textOnlyChat } from "../apps/web/lib/chat-attachments";

const controls = () => ({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
const text = { types: ["text/plain"], files: [], items: [{ kind: "string" }] };
const file = { types: ["Files"], files: [{}], items: [{ kind: "file" }] };

describe("chat attachments", () => {
  it("uses text-only chat on Railway while retaining attachment support for sandbox builds", () => {
    expect(textOnlyChat({ RAILWAY_SERVICE_ID: "service" })).toBe(true);
    expect(textOnlyChat({ RAILWAY_PROJECT_ID: "project" })).toBe(true);
    expect(textOnlyChat({ RAILWAY_ENVIRONMENT_ID: "environment" })).toBe(true);
    expect(textOnlyChat({ RAILWAY_PUBLIC_DOMAIN: "deputy.example" })).toBe(true);
    expect(textOnlyChat({ NODE_ENV: "development" })).toBe(false);
    expect(textOnlyChat({ NODE_ENV: "production" })).toBe(false);
  });

  it("leaves ordinary paste and dragged text alone", () => {
    const event = controls();
    expect(blockFileTransfer({ ...event, clipboardData: text })).toBe(false);
    expect(blockFileTransfer({ ...event, dataTransfer: text })).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();
  });

  it("blocks pasted images and file drops before the composer can create an attachment", () => {
    for (const data of [file, { ...file, files: [], items: [] }, { ...file, files: [], types: [] }]) {
      const event = controls();
      expect(blockFileTransfer({ ...event, clipboardData: data })).toBe(true);
      expect(blockFileTransfer({ ...event, dataTransfer: data })).toBe(true);
      expect(event.preventDefault).toHaveBeenCalledTimes(2);
      expect(event.stopPropagation).toHaveBeenCalledTimes(2);
    }
  });

  it("allows native text insertion when a clipboard also includes an image", () => {
    const event = controls();
    expect(blockFileTransfer({ ...event, clipboardData: { ...file, types: ["Files", "text/plain"] } })).toBe(true);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
  });
});
