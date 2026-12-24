import { domain } from "@reverie/core";

import type { MiniHost } from "./host.js";
import type { HostStore } from "./ports/host-store.js";

/**
 * The duplicate sweep, behind the Front desk's "Find duplicates": active
 * memories that say the same thing, grouped so the owner can merge each group
 * into one, or say they are not duplicates.
 *
 * Two memories are candidates only when they sit on the same shelf with the
 * same scope; within that, they are near duplicates when the similarity of
 * their title and body together (core's bodySimilarity, the measure its
 * duplicate guard and consolidate hints use) is at least SWEEP_SIMILARITY.
 * Pairs join into groups. A pair the owner marked "not duplicates" is kept
 * in host.db (the `value` row `duplicates.dismissed`) and never joins a
 * group again.
 *
 * Reads only. Merging goes through memory.merge (server.ts), one absorbed
 * memory at a time, as an assistant would call it.
 */

/** At or above this similarity of title and body, two memories are shown as duplicates. Starting value. */
export const SWEEP_SIMILARITY = 0.8;

/** The most active memories one sweep reads. Starting value: past personal scale for one shelf. */
export const SWEEP_MAX_MEMORIES = 3000;

/** The host.db value that holds the pairs the owner said are not duplicates. */
export const DISMISSED_KEY = "duplicates.dismissed";

/** The most dismissed pairs kept; the oldest drop first. Starting value. */
export const DISMISSED_MAX = 10_000;

/** How much of a body a group shows. */
const EXCERPT_CHARS = 280;

export interface DuplicateMember {
  id: string;
  call: string;
  title: string;
  excerpt: string;
  kind: string;
  occurredOn: string;
  createdAt: string;
  /** Characters of title and body: how much it says. */
  length: number;
  sources: number;
}

export interface DuplicateGroup {
  /** Stable for the same members: their ids, sorted, joined. */
  key: string;
  shelf: string;
  scope: string;
  scopeRef: string | null;
  /** The call number to keep by default: the most complete, then the newest. */
  keep: string;
  /** The lowest similarity of a pair that joined the group, rounded to 3 places. */
  similarity: number;
  /** Most complete first. */
  members: DuplicateMember[];
}

export interface SweepOptions {
  /** One shelf only: "WRK/ELM". */
  shelf?: string;
  /** One project only: its scoped memories and the ones on its shelf. */
  project?: string;
  threshold?: number;
}

export interface SweepResult {
  groups: DuplicateGroup[];
  /** Active memories read. */
  scanned: number;
  /** True when there were more than SWEEP_MAX_MEMORIES and the rest were not read. */
  truncated: boolean;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function dismissedOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

export function readDismissed(store: HostStore): Set<string> {
  return new Set(dismissedOf(store.readValue(DISMISSED_KEY)));
}

/** Remembers that these memories are not duplicates of one another: every pair among them. */
export function dismissDuplicates(store: HostStore, ids: string[]): number {
  const unique = [...new Set(ids)];
  const pairs: string[] = [];
  for (let i = 0; i < unique.length; i += 1) {
    for (let j = i + 1; j < unique.length; j += 1) pairs.push(pairKey(unique[i]!, unique[j]!));
  }
  store.updateValues([DISMISSED_KEY], (current) => {
    const kept = dismissedOf(current[DISMISSED_KEY]).filter((pair) => !pairs.includes(pair));
    const next = [...kept, ...pairs];
    return { [DISMISSED_KEY]: next.slice(Math.max(0, next.length - DISMISSED_MAX)) };
  });
  return pairs.length;
}

function shelfOf(call: string): string {
  return call.split("/").slice(0, 2).join("/");
}

/** Most complete first (the most said, then the most sources), then the newest. */
function byCompleteness(a: DuplicateMember, b: DuplicateMember): number {
  return b.length - a.length || b.sources - a.sources || b.createdAt.localeCompare(a.createdAt) || a.call.localeCompare(b.call);
}

/** Groups near duplicate memories. Pure: the sweep reads the rows, this decides. */
export function groupDuplicates(
  rows: Array<DuplicateMember & { scope: string; scopeRef: string | null; text: string }>,
  dismissed: ReadonlySet<string>,
  threshold: number = SWEEP_SIMILARITY,
): DuplicateGroup[] {
  const buckets = new Map<string, typeof rows>();
  for (const row of rows) {
    const bucket = `${shelfOf(row.call)}\u0000${row.scope}\u0000${row.scopeRef ?? ""}`;
    const list = buckets.get(bucket) ?? [];
    list.push(row);
    buckets.set(bucket, list);
  }

  const groups: DuplicateGroup[] = [];
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    const parent = list.map((_, index) => index);
    const find = (index: number): number => {
      while (parent[index] !== index) {
        parent[index] = parent[parent[index]!]!;
        index = parent[index]!;
      }
      return index;
    };
    const lowest = new Map<number, number>();
    const edges: Array<[number, number, number]> = [];
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if (dismissed.has(pairKey(list[i]!.id, list[j]!.id))) continue;
        const similarity = domain.reconcile.bodySimilarity(list[i]!.text, list[j]!.text);
        if (similarity >= threshold) edges.push([i, j, similarity]);
      }
    }
    for (const [i, j] of edges) parent[find(i)] = find(j);
    for (const [i, , similarity] of edges) {
      const root = find(i);
      lowest.set(root, Math.min(lowest.get(root) ?? 1, similarity));
    }
    const members = new Map<number, typeof rows>();
    list.forEach((row, index) => {
      if (!lowest.has(find(index))) return;
      const root = find(index);
      members.set(root, [...(members.get(root) ?? []), row]);
    });
    for (const [root, found] of members) {
      if (found.length < 2) continue;
      const sorted = found
        .map(({ scope: _scope, scopeRef: _scopeRef, text: _text, ...member }) => member)
        .sort(byCompleteness);
      groups.push({
        key: found.map((row) => row.id).sort().join(","),
        shelf: shelfOf(found[0]!.call),
        scope: found[0]!.scope,
        scopeRef: found[0]!.scopeRef,
        keep: sorted[0]!.call,
        similarity: Math.round((lowest.get(root) ?? 1) * 1000) / 1000,
        members: sorted,
      });
    }
  }
  return groups.sort((a, b) => a.shelf.localeCompare(b.shelf) || a.keep.localeCompare(b.keep));
}

/** Reads the active memories in scope and groups the near duplicates among them. */
export async function sweepDuplicates(host: MiniHost, options: SweepOptions = {}): Promise<SweepResult> {
  const where: Record<string, unknown> = { state: "active" };
  const filters: Array<Record<string, unknown>> = [];
  if (options.shelf) filters.push({ callNumber: { startsWith: `${options.shelf}/` } });
  if (options.project) {
    const project = await host.silo.project.findUnique({ where: { slug: options.project }, select: { shelfId: true } });
    filters.push({
      OR: [{ scope: "project", scopeRef: options.project }, ...(project?.shelfId ? [{ shelfId: project.shelfId }] : [])],
    });
  }
  if (filters.length > 0) where["AND"] = filters;

  const found = await host.silo.memory.findMany({
    where,
    orderBy: { callNumber: "asc" },
    take: SWEEP_MAX_MEMORIES + 1,
    select: {
      id: true,
      callNumber: true,
      title: true,
      body: true,
      kind: true,
      scope: true,
      scopeRef: true,
      occurredOn: true,
      createdAt: true,
      _count: { select: { sources: true } },
    },
  });
  const truncated = found.length > SWEEP_MAX_MEMORIES;
  const rows = found.slice(0, SWEEP_MAX_MEMORIES).map((row) => ({
    id: row.id,
    call: row.callNumber,
    title: row.title,
    excerpt: row.body.length > EXCERPT_CHARS ? `${row.body.slice(0, EXCERPT_CHARS - 3).trimEnd()}...` : row.body,
    kind: row.kind,
    occurredOn: row.occurredOn.toISOString().slice(0, 10),
    createdAt: row.createdAt.toISOString(),
    length: row.title.length + row.body.length,
    sources: row._count.sources,
    scope: row.scope,
    scopeRef: row.scopeRef,
    text: `${row.title}\n${row.body}`,
  }));
  return {
    groups: groupDuplicates(rows, readDismissed(host.store), options.threshold),
    scanned: rows.length,
    truncated,
  };
}
