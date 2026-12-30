import type { DatabaseSync } from "node:sqlite";

import { maskReviewText } from "../deputy-model";
import type { EnabledModel } from "../model-settings";
import type { Store } from "../store";
import type { HubRecentMetrics } from "../tool-diagnostics";
import { hubAreas, type HubArea } from "./contracts";
import { groupExchanges } from "./groups";
import { chatImportContext } from "./hosted";
import { substantive } from "./live-review-eligibility";
import { MIRROR_WINDOW_DAYS } from "./mirror-wire";

const reviewLimit = 5;
const counts = () => ({ work: 0, research: 0, projects: 0, personal: 0 });
type Finding = { area: HubArea; summary: string };

/** A single paid summary covers the entire claim. Apply every eligibility
 * check to the complete set, never a filtered join that drops a member. */
function recentClaims(db: DatabaseSync, owner: string, model: EnabledModel, now: number) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'hub_reviews'").get()) return [];
  return db.prepare(`
    SELECT json_group_array(json_array(key, arrived, conversation)) AS members, min(summary) AS summary
    FROM hub_reviews JOIN hub_review_control USING (owner)
    WHERE owner = ? AND activation = ? AND revision = ? AND claim IS NOT NULL
    GROUP BY claim
    HAVING count(*) BETWEEN 1 AND 12 AND count(DISTINCT summary) = 1
      AND count(*) = count(*) FILTER (WHERE state = 'reviewed' AND expires > ? AND arrived > activation
        AND started BETWEEN arrived AND ? AND length(summary) BETWEEN 1 AND 400)
    ORDER BY max(key) DESC LIMIT 80
  `).all(owner, model.enabledAt, model.revision, now, now);
}

export type HubScope = { source?: "whatsapp" | "lrz"; area?: HubArea };

/** Reconstruct full discussions before filtering. The newest Archive marker
 * hides earlier members even when a later message resurfaces the exchange. */
export function activeImports(store: Store, owner: string, now: number, scope: HubScope = {}, metrics?: HubRecentMetrics) {
  const rows = chatImportContext(store, owner, now);
  const messages = Array.from(rows.values(), (row) => row.message);
  let archivedGroups = 0, filteredGroups = 0;
  const groups = groupExchanges(messages, () => true).flatMap((group) => {
    if (group.quiet) {
      archivedGroups++;
      return [];
    }
    const { source, area } = rows.get(group.areaKey)!.message;
    if ((source !== "whatsapp" && source !== "lrz") || !area || !hubAreas.includes(area) ||
        (scope.source && scope.source !== source) || (scope.area && scope.area !== area)) {
      filteredGroups++;
      return [];
    }
    const members = group.members.filter((row) => row.key > group.archived && !row.quiet)
      .map((row) => rows.get(row.key)!);
    if (!members.length) archivedGroups++;
    return members.length ? [{ source, area, members } as const] : [];
  });
  if (metrics) Object.assign(metrics, { archivedGroups, filteredGroups, matchedGroups: groups.length });
  return groups;
}

export type ActiveImports = ReturnType<typeof activeImports>;

/** No messages, keys, conversation data or timeline previews in this output. */
export function recentHub(db: DatabaseSync, owner: string, model: EnabledModel, now: number, groups: ActiveImports, metrics?: HubRecentMetrics) {
  const activeDiscussions = { whatsapp: counts(), lrz: counts() };
  let preActivationMessages = 0;
  const eligible = new Map<string, ActiveImports[number]>();
  for (const group of groups) {
    activeDiscussions[group.source][group.area]++;
    if (group.source !== "whatsapp") continue;
    for (const { message, arrived } of group.members) {
      const sent = Date.parse(message.occurredAt);
      if (sent > model.enabledAt && sent <= now && arrived > model.enabledAt && arrived <= now)
        eligible.set(message.key, group);
      else if (sent <= model.enabledAt || arrived <= model.enabledAt) preActivationMessages++;
    }
  }

  const seen = new Set<string>();
  const seenAreas = new Set<HubArea>();
  const first: Finding[] = [], rest: Finding[] = [];
  for (const record of recentClaims(db, owner, model, now)) {
    const members = JSON.parse(String(record.members)) as [string, number, string][];
    const group = eligible.get(members[0][0]);
    if (!group || !members.every(([key, arrived, conversation]) => {
      const row = group.members.find(({ message }) => message.key === key);
      return eligible.get(key) === group && row?.arrived === arrived &&
        row.message.conversationKey === conversation && substantive(row.message);
    })) continue;
    const summary = maskReviewText(String(record.summary)).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
    if (!summary || summary.length > 400 || /[\w.-]+:\/\/|@[\w.-]+|[a-f0-9]{24,}/iu.test(summary) || seen.has(summary)) continue;
    seen.add(summary);
    const { area } = group;
    (seenAreas.has(area) ? rest : first).push({ area, summary });
    seenAreas.add(area);
  }
  if (metrics) Object.assign(metrics, { reviewLimit, preActivationMessages });
  return {
    windowDays: MIRROR_WINDOW_DAYS, activeDiscussions,
    reviewsSince: new Date(Math.max(model.enabledAt, now - MIRROR_WINDOW_DAYS * 86_400_000)).toISOString(),
    untrustedWhatsAppReviews: [...first, ...rest].slice(0, reviewLimit),
  };
}
