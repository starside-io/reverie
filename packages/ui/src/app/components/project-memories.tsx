import { useEffect, useState } from "react";

import { CallNumber } from "@/app/components/fields";
import { Failure, Loading } from "@/app/components/states";
import { RpcError, rpc } from "@/client";
import { memoryHref, useLinkHandler } from "@/lib/router";
import type { BrowseResult, EntryView, MemoryKind, ProjectEntry } from "@/types";

/**
 * A project's memories, on its card on the Projects screen, grouped by what
 * they are: an overview first, then decisions (facts), preferences,
 * milestones (episodes) and references, then procedures, each newest first.
 *
 * Read with memory.browse, which walks a shelf or a tag: the project's shelf
 * and its tag, every page of each, merged and counted once. A memory scoped
 * to the project that is on neither is not found this way; the card's count
 * (memory.projects) includes it, so the panel says when the two differ.
 */

/** Pages of 100 read per shelf or tag before stopping. */
const MAX_PAGES = 10;

export interface MemoryGroup {
  label: string;
  items: EntryView[];
}

const KIND_GROUPS: Array<{ kind: MemoryKind; label: string }> = [
  { kind: "fact", label: "Decisions" },
  { kind: "preference", label: "Preferences" },
  { kind: "episode", label: "Milestones" },
  { kind: "reference", label: "References" },
  { kind: "procedure", label: "Procedures" },
];

/** Newest day first; within a day, the latest call number first. */
function newestFirst(a: EntryView, b: EntryView): number {
  return b.occurredOn.localeCompare(a.occurredOn) || b.call.localeCompare(a.call);
}

/** Overview first (a title that says overview), then by kind; empty groups left out. */
export function groupProjectMemories(items: readonly EntryView[]): MemoryGroup[] {
  const overview = items.filter((item) => /overview/i.test(item.title));
  const rest = items.filter((item) => !overview.includes(item));
  const groups: MemoryGroup[] = [{ label: "Overview", items: overview }];
  for (const { kind, label } of KIND_GROUPS) groups.push({ label, items: rest.filter((item) => item.kind === kind) });
  return groups.filter((group) => group.items.length > 0).map((group) => ({ ...group, items: [...group.items].sort(newestFirst) }));
}

async function browseAll(input: Record<string, unknown>): Promise<EntryView[]> {
  const out: EntryView[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer: BrowseResult = await rpc<BrowseResult>("memory.browse", { ...input, limit: 100, ...(cursor ? { cursor } : {}) });
    out.push(...answer.items);
    cursor = answer.nextCursor;
    if (!cursor) break;
  }
  return out;
}

/** The project's memories on its shelf and under its tag, counted once, superseded ones left out. */
export async function loadProjectMemories(project: ProjectEntry): Promise<EntryView[]> {
  const reads = [
    ...(project.shelf ? [browseAll({ shelf: project.shelf })] : []),
    ...(project.tag ? [browseAll({ tags: [project.tag] })] : []),
  ];
  const seen = new Map<string, EntryView>();
  for (const list of await Promise.all(reads)) {
    for (const item of list) if (item.state !== "superseded" && !seen.has(item.id)) seen.set(item.id, item);
  }
  return [...seen.values()];
}

export function ProjectMemories({ project }: { project: ProjectEntry }) {
  const onLink = useLinkHandler();
  const [items, setItems] = useState<EntryView[] | null>(null);
  const [error, setError] = useState<RpcError | undefined>(undefined);

  useEffect(() => {
    let live = true;
    loadProjectMemories(project)
      .then((found) => live && setItems(found))
      .catch((caught: unknown) => {
        if (live) setError(caught instanceof RpcError ? caught : new RpcError("memory.browse", "failed", String(caught)));
      });
    return () => {
      live = false;
    };
  }, [project]);

  if (error) return <Failure error={error} />;
  if (items === null) return <Loading lines={3} />;
  if (!project.shelf && !project.tag) {
    return <p className="text-muted-foreground text-sm">This project has no shelf or tag, so its memories cannot be listed here.</p>;
  }
  if (items.length === 0) return <p className="text-muted-foreground text-sm">No active memory is on its shelf or under its tag.</p>;

  return (
    <div className="space-y-4" aria-label={`Memories of ${project.name}`}>
      {groupProjectMemories(items).map((group) => (
        <section key={group.label} aria-label={group.label} className="space-y-1.5">
          <h3 className="text-sm font-medium">
            {group.label} <span className="text-muted-foreground font-normal tabular-nums">{group.items.length}</span>
          </h3>
          <ul className="space-y-1 text-sm">
            {group.items.map((item) => (
              <li key={item.id}>
                <a href={memoryHref(item.call)} onClick={onLink} className="hover:underline">
                  <CallNumber call={item.call} className="text-muted-foreground mr-2" />
                  {item.title}
                </a>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {items.length < project.memoryCount ? (
        <p className="text-muted-foreground text-xs">
          {project.memoryCount - items.length} more are counted for this project: retired or superseded, or scoped to it but on
          another shelf without its tag.
        </p>
      ) : null}
    </div>
  );
}
