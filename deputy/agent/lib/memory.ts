import { clip } from "./text";

/** A read-only copy of the owner's `self` repo memory, embedded at build time. */
export interface MemorySnapshot {
  readonly createdAt: string;
  readonly commit: string | null;
  readonly files: Readonly<Record<string, string>>;
}

export function listMemory(snapshot: MemorySnapshot, prefix = "") {
  return Object.entries(snapshot.files)
    .filter(([path]) => path.startsWith(prefix))
    .map(([path, content]) => ({ path, chars: content.length, title: firstHeading(content) }));
}

export function readMemory(snapshot: MemorySnapshot, path: string, offset = 0, maxChars = 12_000) {
  const content = snapshot.files[path];
  if (content === undefined) {
    throw new Error(`No memory file ${path}. Use memory_list or memory_search to find paths.`);
  }
  const text = content.slice(offset, offset + maxChars);
  const next = offset + text.length;
  return { path, offset, text, nextOffset: next < content.length ? next : null, totalChars: content.length };
}

/** Case-insensitive search: every term must appear in the line or the path. */
export function searchMemory(snapshot: MemorySnapshot, query: string, maxHits = 20) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const hits: { path: string; line: number; text: string }[] = [];
  for (const [path, content] of Object.entries(snapshot.files)) {
    const lowerPath = path.toLowerCase();
    const lines = content.split("\n");
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index] ?? "";
      const haystack = `${lowerPath} ${line.toLowerCase()}`;
      if (terms.every((term) => haystack.includes(term)) && line.trim()) {
        hits.push({ path, line: index + 1, text: clip(line.trim(), 240) });
        if (hits.length >= maxHits) return hits;
      }
    }
  }
  return hits;
}

const STOPWORDS = new Set(
  "about after again also because been before being between could does doing during each from have having here into just more most other over same should some such than that their them then there these they this those through under until very were what when where which while will with would your".split(
    " ",
  ),
);

/** Paths whose content mentions the most of the text's distinctive words. Deterministic. */
export function relatedMemory(snapshot: MemorySnapshot, text: string, maxPaths = 5) {
  const counts = new Map<string, number>();
  for (const word of text.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) ?? []) {
    if (!STOPWORDS.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const keywords = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([word]) => word);
  if (keywords.length === 0) return [];
  return Object.entries(snapshot.files)
    .map(([path, content]) => {
      const haystack = `${path}\n${content}`.toLowerCase();
      const matched = keywords.filter((word) => haystack.includes(word));
      return { path, matched };
    })
    .filter((entry) => entry.matched.length > 0)
    .sort((a, b) => b.matched.length - a.matched.length || a.path.localeCompare(b.path))
    .slice(0, maxPaths);
}

function firstHeading(content: string): string | null {
  const match = /^#\s+(.+)$/m.exec(content);
  return match?.[1]?.trim() ?? null;
}
