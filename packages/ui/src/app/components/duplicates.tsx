import { useState } from "react";

import { ConfirmDialog } from "@/app/components/confirm";
import { CallNumber, NativeSelect, ShelfSelect } from "@/app/components/fields";
import { duplicates as duplicatesHost, type DuplicateGroup, type DuplicateSweep } from "@/client";
import { SectionCard } from "@/ds/section-card";
import { memoryHref, useLinkHandler } from "@/lib/router";
import { invalidate } from "@/lib/use-rpc";
import type { ProjectEntry, SectionEntry } from "@/types";
import { Button } from "@/ui/button";

/**
 * The Front desk's duplicate sweep: active memories that say the same thing,
 * on the same shelf and in the same scope, found by the host
 * (GET /host/duplicates), optionally on one shelf or in one project. Each
 * group picks the one to keep, the most complete by default, then either
 * merges the others into it behind a confirm that says what a merge does
 * (memory.merge, once per memory folded in), or is marked as not duplicates,
 * which the host remembers so the group is not shown again.
 */

type Sweep = DuplicateSweep & { asked: { shelf: string; project: string } };

export function DuplicatesCard({ sections, projects }: { sections: readonly SectionEntry[]; projects: readonly ProjectEntry[] }) {
  const [shelf, setShelf] = useState("");
  const [project, setProject] = useState("");
  const [sweep, setSweep] = useState<Sweep | null>(null);
  const [finding, setFinding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<string | null>(null);

  async function find(asked = { shelf, project }) {
    setFinding(true);
    setError(null);
    try {
      const answer = await duplicatesHost.find({
        ...(asked.shelf ? { shelf: asked.shelf } : {}),
        ...(asked.project ? { project: asked.project } : {}),
      });
      setSweep({ ...answer, asked });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setFinding(false);
    }
  }

  const done = (line: string) => {
    setReport(line);
    void find(sweep?.asked ?? { shelf, project });
  };

  return (
    <SectionCard
      title="Duplicates"
      description="Active memories on the same shelf, in the same scope, that say nearly the same thing. Merge each group into the one you keep, or mark it as not duplicates."
    >
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setReport(null);
          void find();
        }}
      >
        <ShelfSelect
          aria-label="Shelf to look on"
          sections={sections}
          value={shelf}
          onChange={(event) => setShelf(event.target.value)}
          emptyLabel="Every shelf"
          className="w-56"
        />
        <NativeSelect aria-label="Project to look in" value={project} onChange={(event) => setProject(event.target.value)} className="w-48">
          <option value="">Every project</option>
          {projects.map((entry) => (
            <option key={entry.slug} value={entry.slug}>
              {entry.name}
            </option>
          ))}
        </NativeSelect>
        <Button type="submit" variant="outline" disabled={finding}>
          {finding ? "Looking" : "Find duplicates"}
        </Button>
      </form>

      {error ? <p className="text-negative mt-3 text-sm">{error}</p> : null}
      {report ? (
        <p className="mt-3 text-sm" role="status">
          {report}
        </p>
      ) : null}
      {sweep ? (
        <div className="mt-4 space-y-4">
          <p className="text-muted-foreground text-sm">
            {sweep.groups.length === 0
              ? `No duplicates among ${sweep.scanned} active ${sweep.scanned === 1 ? "memory" : "memories"}.`
              : `${sweep.groups.length} ${sweep.groups.length === 1 ? "group" : "groups"} among ${sweep.scanned} active memories.`}
            {sweep.truncated ? " Only the first part of the library was read: pick a shelf or a project to look further." : ""}
          </p>
          <ul className="space-y-4">
            {sweep.groups.map((group) => (
              <GroupRow key={group.key} group={group} onDone={done} />
            ))}
          </ul>
        </div>
      ) : null}
    </SectionCard>
  );
}

function GroupRow({ group, onDone }: { group: DuplicateGroup; onDone: (line: string) => void }) {
  const onLink = useLinkHandler();
  const [keep, setKeep] = useState(group.keep);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const others = group.members.filter((member) => member.call !== keep);
  const kept = group.members.find((member) => member.call === keep)!;

  async function merge() {
    setBusy(true);
    setError(null);
    try {
      const answer = await duplicatesHost.merge(keep, others.map((member) => member.call));
      const merged = answer.results.filter((entry) => entry.ok).length;
      const refused = answer.results.filter((entry) => !entry.ok);
      setConfirming(false);
      invalidate();
      onDone(
        `Merged ${merged} into ${answer.kept}.` +
          (refused.length > 0 ? ` ${refused.length} refused: ${refused[0]!.error?.message ?? "no reason was given."}` : ""),
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function dismiss() {
    setBusy(true);
    setError(null);
    try {
      await duplicatesHost.dismiss(group.members.map((member) => member.id));
      onDone(`Marked ${group.members.length} memories on ${group.shelf} as not duplicates. They will not be shown together again.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="rounded-lg border p-3" aria-label={`Duplicates on ${group.shelf}: ${kept.title}`}>
      <fieldset>
        <legend className="text-muted-foreground mb-2 text-xs">
          {group.shelf}
          {group.scopeRef ? `, ${group.scope} ${group.scopeRef}` : ""}. Pick the one to keep.
        </legend>
        <ul className="space-y-2">
          {group.members.map((member) => (
            <li key={member.id} className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                className="accent-primary mt-1"
                name={`keep-${group.key}`}
                aria-label={`Keep ${member.call}`}
                checked={keep === member.call}
                onChange={() => setKeep(member.call)}
              />
              <div className="min-w-0">
                <a href={memoryHref(member.call)} onClick={onLink} className="hover:underline">
                  <CallNumber call={member.call} className="text-muted-foreground mr-2" />
                  <span className="font-medium">{member.title}</span>
                </a>
                <p className="text-muted-foreground">{member.excerpt}</p>
                <p className="text-muted-foreground text-xs">
                  {member.kind}, {member.sources} {member.sources === 1 ? "source" : "sources"}, written {member.createdAt.slice(0, 10)}
                </p>
              </div>
            </li>
          ))}
        </ul>
      </fieldset>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" disabled={busy} onClick={() => setConfirming(true)}>
          Merge
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void dismiss()}>
          Not duplicates
        </Button>
      </div>
      {error ? <p className="text-negative mt-2 text-sm">{error}</p> : null}

      <ConfirmDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!busy) setConfirming(open);
        }}
        title={`Merge ${others.length === 1 ? "1 memory" : `${others.length} memories`} into ${keep}?`}
        action={`Merge into ${keep}`}
        pending={busy}
        onConfirm={() => void merge()}
      >
        <p>
          Keeps <span className="text-foreground">{kept.title}</span> ({keep}) under its number.
        </p>
        <ul className="text-foreground list-disc pl-5">
          {others.map((member) => (
            <li key={member.id}>
              {member.title} ({member.call})
            </li>
          ))}
        </ul>
        <p>
          {others.length === 1 ? "That memory is" : "Those memories are"} folded into it: their sources and quotes, tags,
          people and links move to {keep}, and their call numbers become aliases that still open {keep}. Their rows are
          removed; their history keeps what they said. A merge is not undone from here.
        </p>
      </ConfirmDialog>
    </li>
  );
}
