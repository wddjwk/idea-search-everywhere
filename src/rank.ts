/**
 * Ranking for the All tab and for results that arrive without an index score.
 *
 * `matchText` / `scoreIndices` / `fuzzyMatch` are OpenIDEA's `src/ui/match.ts`
 * and `src/features/search/common/rank.ts`; `mixItems` is its
 * `src/features/search/everywhere/model.ts`, with the section order and the
 * symbol weights adapted to Search Everywhere's six sections.
 */

import { MIXED } from "./taxonomy";
import type { Section } from "./types";

/** Text results sit far below symbol results, whatever their own score. */
export const TEXT_WEIGHT = 350;

/** An exact name match outranks everything else in its section. */
export const EXACT_WEIGHT = 4000;
/** Every other symbol keeps the index's order, one point per position. */
export const POSITION_WEIGHT = 3000;

export interface LocalMatch {
  score: number;
  indices: number[];
}

export interface MatchOptions {
  /**
   * Reject scattered subsequences: every fragment of the query must be a
   * substring or start at a word / camel-hump boundary (IDEA's matcher for
   * Find Action, where "main" must not match "sMArt step INto").
   */
  wordAligned?: boolean;
}

/** Prefers a contiguous substring, then word/camel-hump starts, then a plain subsequence. */
export function fuzzyMatch(text: string, query: string): number[] | null {
  if (!query) return [];
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  const at = t.indexOf(q);
  if (at >= 0) return Array.from({ length: q.length }, (_, i) => at + i);
  return humpMatch(text, q) ?? subsequence(t, q);
}

/** Like `fuzzyMatch` without the loose subsequence fallback. */
export function wordMatch(text: string, query: string): number[] | null {
  if (!query) return [];
  const q = query.toLowerCase();
  const at = text.toLowerCase().indexOf(q);
  if (at >= 0) return Array.from({ length: q.length }, (_, i) => at + i);
  return humpMatch(text, q);
}

function isWordStart(text: string, i: number): boolean {
  if (i === 0) return true;
  const prev = text[i - 1]!;
  const c = text[i]!;
  if (/[\s_\-./\\:]/.test(prev)) return true;
  return c !== c.toLowerCase() && prev === prev.toLowerCase();
}

function humpMatch(text: string, q: string): number[] | null {
  const out: number[] = [];
  const t = text.toLowerCase();
  let qi = 0;
  let i = 0;
  while (qi < q.length && i < t.length) {
    if (t[i] === q[qi] && (qi === 0 ? isWordStart(text, i) || i === 0 : out[out.length - 1] === i - 1 || isWordStart(text, i))) {
      out.push(i);
      qi++;
    }
    i++;
  }
  return qi === q.length ? out : null;
}

function subsequence(t: string, q: string): number[] | null {
  const out: number[] = [];
  let qi = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      out.push(i);
      qi++;
    }
  }
  return qi === q.length ? out : null;
}

/** Every run of matched characters after the first starts a word. */
export function isWordAligned(text: string, indices: readonly number[]): boolean {
  if (isContiguous(indices)) return true;
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k]!;
    if (k > 0 && indices[k - 1] === i - 1) continue;
    if (i !== 0 && !/[\s_\-./\\:]/.test(text[i - 1]!) && !isUpper(text, i)) return false;
  }
  return true;
}

function isContiguous(indices: readonly number[]): boolean {
  for (let i = 1; i < indices.length; i++) if (indices[i] !== indices[i - 1]! + 1) return false;
  return true;
}

export function scoreIndices(text: string, query: string, indices: readonly number[]): number {
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  let score: number;
  if (lower === q) score = 1000;
  else if (lower.startsWith(q)) score = 800;
  else if (isContiguous(indices)) score = 600 - Math.min(100, indices[0] ?? 0) * 2;
  else {
    const starts = indices.filter((i) => i === 0 || /[\s_\-./\\:]/.test(text[i - 1]!) || isUpper(text, i)).length;
    score = starts >= Math.min(2, indices.length) ? 400 + starts * 10 : 200 - spread(indices);
  }
  if (text.slice(indices[0] ?? 0).startsWith(query)) score += 5; // case-exact bonus
  return score - Math.min(60, text.length);
}

function isUpper(text: string, i: number) {
  const c = text[i]!;
  return c !== c.toLowerCase() && text[i - 1] === text[i - 1]!.toLowerCase();
}

function spread(indices: readonly number[]): number {
  if (indices.length < 2) return 0;
  return Math.min(150, indices[indices.length - 1]! - indices[0]! - indices.length + 1);
}

/** Multi-word aware match: every whitespace-separated token must match. */
export function matchText(text: string, query: string, opts: MatchOptions = {}): LocalMatch | null {
  const q = query.trim();
  if (!q) return { score: 0, indices: [] };
  const fuzzy = (t: string, p: string) => {
    const hit = fuzzyMatch(t, p);
    return hit && (!opts.wordAligned || isWordAligned(t, hit)) ? hit : null;
  };
  const whole = fuzzy(text, q);
  if (whole) return { score: scoreIndices(text, q, whole), indices: whole };
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;
  const all = new Set<number>();
  let score = 0;
  for (const t of tokens) {
    const hit = fuzzy(text, t);
    if (!hit) return null;
    hit.forEach((i) => all.add(i));
    score += scoreIndices(text, t, hit);
  }
  return { score: Math.round(score / tokens.length) - 50, indices: [...all].sort((a, b) => a - b) };
}

/** Stable sort by score descending. */
export function byScore<T extends { score: number }>(items: T[]): T[] {
  return items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => b.item.score - a.item.score || a.i - b.i)
    .map((x) => x.item);
}

/** A row of any section, as far as weighting is concerned. */
export interface Weighted {
  section: Section;
  /** The name the query is matched against. */
  label: string;
  /** The path shown under it, for file rows. */
  rel?: string;
}

/**
 * The weight a row carries into the All tab's fusion. Symbol sections and
 * actions take their order from the source, so an exact name pins the row to
 * the top and every other row decays by its position.
 */
export function weightOf(row: Weighted, query: string, position: number): number {
  switch (row.section) {
    case "text":
      return TEXT_WEIGHT;
    case "types":
    case "functions":
    case "symbols":
    case "actions":
      return (row.label.toLowerCase() === query.trim().toLowerCase() ? EXACT_WEIGHT : POSITION_WEIGHT) - position;
    case "files": {
      const name = matchText(row.label, query)?.score;
      if (name !== undefined) return name;
      const rel = row.rel ? matchText(row.rel, query)?.score : undefined;
      return (rel ?? 0) - 200;
    }
  }
}

export interface Mixed<T extends Weighted> {
  item: T;
  section: Section;
  weight: number;
}

/**
 * The All tab's results interleaved by weight. Within a section the source's
 * order wins (the index already ranks with recency etc.), so weights are
 * clamped to be non-increasing; ties keep the section order.
 */
export function mixItems<T extends Weighted>(sections: ReadonlyMap<Section, readonly T[]>, query: string): Mixed<T>[] {
  const out: Array<Mixed<T> & { rank: number; i: number }> = [];
  MIXED.forEach((id, rank) => {
    let cap = Infinity;
    (sections.get(id) ?? []).forEach((item, position) => {
      cap = Math.min(cap, weightOf(item, query, position));
      out.push({ item, section: id, weight: cap, rank, i: out.length });
    });
  });
  return out
    .sort((a, b) => b.weight - a.weight || a.rank - b.rank || a.i - b.i)
    .map(({ item, section, weight }) => ({ item, section, weight }));
}
