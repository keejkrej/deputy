import type { HubArea, HubMessage, HubPage } from "@/lib/hub-types";

export const areaNames: Record<HubArea, string> = {
  work: "Work", research: "Research", projects: "Projects", personal: "Personal",
};

export function areaReason({ area, areaMethod, defaultArea, chatKind }: HubMessage) {
  switch (areaMethod) {
    case "source": return chatKind === "email" ? "Mailbox default" : "Source default";
    case "conversation": return chatKind === "group" ? "Group default" : "Conversation default";
    case "topic": return defaultArea && defaultArea !== area && chatKind !== "dm" ? `Topic differs from ${areaNames[defaultArea]}` : "Message topic";
    case "owner": return "Your choice";
    case "fallback": return "No matching work channel";
  }
}

export function intentName(channel: string) {
  if (channel === "review") return "Unclear intent";
  return channel.charAt(0).toUpperCase() + channel.slice(1);
}

export function routeName(page: HubPage, channel: string) {
  return page.receiptWindowDays && page.channels?.includes(channel) ? intentName(channel) : "#" + channel;
}

export function historyWindows(page: HubPage) {
  return `${page.windowDays} days of imports and ${page.receiptWindowDays} days of delivery receipts`;
}

// Gmail remains connected outside the hub. Also omit its delivery route from the catalog.
export function showHubSource(name: string) {
  return name !== "gmail" && name !== "gmail-labeled";
}
