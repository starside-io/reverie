import { useCallback, useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";

import {
  dream,
  projects as projectsHost,
  type AllDreamPreview,
  type DreamEstimate,
  type DreamProvider,
  type DreamSettings,
  type ProjectDeleted,
  type ProjectDreamPreview,
  type ProjectDreamRun,
  type ProjectDreamState,
} from "@/client";
import { ConfirmDialog } from "@/app/components/confirm";
import { DREAM_WARNING_LEAD } from "@/app/components/dream";
import { ProjectMemories } from "@/app/components/project-memories";
import { PageHeader } from "@/app/components/page-header";
import { Failure, Loading } from "@/app/components/states";
import { EmptyState } from "@/ds/empty-state";
import { SectionCard } from "@/ds/section-card";
import { hrefOf, shelfHref, useLinkHandler } from "@/lib/router";
import { invalidate, useRpc } from "@/lib/use-rpc";
import type { ProjectEntry, ProjectsResult, ReadySessionsResult } from "@/types";
import { Button } from "@/ui/button";

/**
 * Projects: the registry memory.projects returns. Each project with its
 * repository, shelf (a link into the Library), tag, memory count and the
 * folders registered on this machine. The count opens the project's memories
 * on its card, grouped by kind (ProjectMemories). Projects are made and changed in
 * /reverie:setup; here they can be deleted, one or several at once, each
 * delete behind a confirm that says what goes and what stays, and a
 * project's past Claude Code sessions can be dreamed, behind a confirm that
 * repeats the warning, names the provider and says how many sessions will be
 * read. One dream runs at a time, in the background on the host; its
 * progress is plain text on the project's card, and once it ends, what it
 * read, what went to Review and what failed and why, until the next run or
 * until the owner dismisses it. Says whether auto dream is
 * on, and how many finished sessions wait for extraction across the library.
 *
 * Dream all, in the header, is the same run over every project that is not
 * archived, in the same one slot: its confirm says how many projects and
 * sessions, its progress and its outcome are plain text under the header,
 * the card of the project it is reading says so, and the cards' own Dream
 * buttons wait until it ends.
 *
 * A run already going when the screen opens, or started elsewhere while it
 * is open, shows the same way: the state is asked for on open, when the
 * window comes back into view, and now and then while nothing runs.
 */

/** How often a running project dream is asked how far it got. */
const DREAM_POLL_MS = 2000;

/**
 * How often the screen asks whether a dream started while nothing ran: one
 * started from a terminal, another window or a hook shows without a reload.
 */
const DREAM_IDLE_POLL_MS = 10_000;

/** Where the start time of the last finished run the owner dismissed is kept. */
export const DISMISSED_RUN_KEY = "reverie.dream.dismissed";

function readDismissed(): string | null {
  try {
    return window.localStorage.getItem(DISMISSED_RUN_KEY);
  } catch {
    return null;
  }
}

const PROVIDER_LABEL: Record<DreamProvider, string> = {
  "claude-cli": "Claude CLI",
  ollama: "Ollama",
};

export function Projects() {
  const projects = useRpc<ProjectsResult>("memory.projects");
  const waiting = useRpc<ReadySessionsResult>("memory.draft_context", { job: "extract" });
  const [auto, setAuto] = useState<DreamSettings | null>(null);
  const onLink = useLinkHandler();

  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [toDelete, setToDelete] = useState<ProjectEntry[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteReport, setDeleteReport] = useState<string[] | null>(null);

  const [toDream, setToDream] = useState<{ project: ProjectEntry; preview: ProjectDreamPreview | null; error: string | null } | null>(null);
  const [starting, setStarting] = useState(false);
  const [dreamState, setDreamState] = useState<ProjectDreamState | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(readDismissed);
  const [toDreamAll, setToDreamAll] = useState<{ preview: AllDreamPreview | null; error: string | null } | null>(null);

  function dismissRun(run: ProjectDreamRun) {
    setDismissed(run.startedAt);
    try {
      window.localStorage.setItem(DISMISSED_RUN_KEY, run.startedAt);
    } catch {
      // Dismissed for this page only.
    }
  }

  useEffect(() => {
    void dream
      .settings()
      .then(setAuto)
      .catch(() => setAuto(null));
  }, []);

  const refreshDream = useCallback(() => {
    void projectsHost
      .dreamState()
      .then(setDreamState)
      .catch(() => undefined);
  }, []);

  // Asked when the screen opens, and again whenever the window comes back
  // into view, so a run already going shows at once.
  useEffect(() => {
    refreshDream();
    const onVisible = () => {
      if (document.visibilityState === "visible") refreshDream();
    };
    window.addEventListener("focus", refreshDream);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", refreshDream);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshDream]);

  // Poll often while a run is going, and now and then while none is, so one
  // started elsewhere shows too; once it stops, the waiting count may have moved.
  const wasActive = useRef(false);
  const reloadWaiting = waiting.reload;
  useEffect(() => {
    const active = dreamState?.active ?? false;
    if (wasActive.current && !active) reloadWaiting();
    wasActive.current = active;
    const timer = setInterval(refreshDream, active ? DREAM_POLL_MS : DREAM_IDLE_POLL_MS);
    return () => clearInterval(timer);
  }, [dreamState?.active, refreshDream, reloadWaiting]);

  /** A preview that finds a run already going says so on the screen too, not only in its dialog. */
  function adoptRunning(preview: { run?: ProjectDreamRun | null; active?: boolean }) {
    if (preview.active && preview.run) setDreamState({ run: preview.run, active: true });
  }

  if (projects.error) return <Failure error={projects.error} />;
  if (!projects.data) return <Loading lines={6} />;

  const list = projects.data.projects;
  const current = projects.data.current?.slug ?? null;
  const ready = waiting.data?.ready.length ?? null;
  const chosen = list.filter((project) => selected.has(project.slug));

  function toggle(slug: string, on: boolean) {
    setSelected((before) => {
      const next = new Set(before);
      if (on) next.add(slug);
      else next.delete(slug);
      return next;
    });
  }

  function askDelete(targets: ProjectEntry[]) {
    setDeleteError(null);
    setToDelete(targets);
  }

  async function confirmDelete() {
    if (!toDelete) return;
    setDeleting(true);
    setDeleteError(null);
    const done: ProjectDeleted[] = [];
    const failed: string[] = [];
    for (const project of toDelete) {
      try {
        done.push(await projectsHost.remove(project.slug));
      } catch (caught) {
        failed.push(`Could not delete ${project.name}: ${caught instanceof Error ? caught.message : String(caught)}`);
      }
    }
    setDeleting(false);
    if (done.length === 0 && failed.length > 0) {
      setDeleteError(failed.join(" "));
      return;
    }
    setToDelete(null);
    setSelected(new Set());
    setDeleteReport([...deleteSummary(done), ...failed]);
    invalidate();
  }

  async function askDream(project: ProjectEntry) {
    setToDream({ project, preview: null, error: null });
    try {
      const preview = await projectsHost.dreamPreview(project.slug);
      adoptRunning(preview);
      setToDream({ project, preview, error: null });
    } catch (caught) {
      setToDream({ project, preview: null, error: caught instanceof Error ? caught.message : String(caught) });
    }
  }

  async function confirmDream() {
    if (!toDream) return;
    setStarting(true);
    try {
      const answer = await projectsHost.dream(toDream.project.slug);
      setDreamState({ run: answer.run, active: answer.active });
      setToDream(null);
    } catch (caught) {
      setToDream({ ...toDream, error: caught instanceof Error ? caught.message : String(caught) });
      // Refused because a run holds the slot: show that run.
      refreshDream();
    } finally {
      setStarting(false);
    }
  }

  async function askDreamAll() {
    setToDreamAll({ preview: null, error: null });
    try {
      const preview = await projectsHost.dreamAllPreview();
      adoptRunning(preview);
      setToDreamAll({ preview, error: null });
    } catch (caught) {
      setToDreamAll({ preview: null, error: caught instanceof Error ? caught.message : String(caught) });
    }
  }

  async function confirmDreamAll() {
    if (!toDreamAll) return;
    setStarting(true);
    try {
      const answer = await projectsHost.dreamAll();
      setDreamState({ run: answer.run, active: answer.active });
      setToDreamAll(null);
    } catch (caught) {
      setToDreamAll({ ...toDreamAll, error: caught instanceof Error ? caught.message : String(caught) });
      refreshDream();
    } finally {
      setStarting(false);
    }
  }

  const running = dreamState?.active ? (dreamState.run?.project ?? null) : null;
  const allRun = dreamState?.run?.kind === "all" ? dreamState.run : null;
  const allActive = allRun !== null && (dreamState?.active ?? false);
  const projectRun = dreamState?.run && dreamState.run.kind !== "all" ? dreamState.run : null;
  const nameOf = (slug: string) => list.find((project) => project.slug === slug)?.name ?? slug;
  const busyReason = dreamState?.active && dreamState.run ? holderText(dreamState.run) : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Projects"
        description="The projects Reverie knows, with the shelf and tag each one files under and the folders that hold it on this machine. Add or change them with /reverie:setup in Claude Code."
        action={
          list.length > 0 ? (
            <Button variant="outline" disabled={running !== null} title={busyReason ?? "Dream every project"} onClick={() => void askDreamAll()}>
              <DreamIcon />
              Dream all
            </Button>
          ) : undefined
        }
      />

      {projectRun && running === projectRun.project ? (
        <div className="space-y-1 text-sm" role="status">
          <p className="text-foreground">{`${nameOf(projectRun.project)}: ${runText(projectRun, true)}`}</p>
          <p className="text-muted-foreground">The other Dream buttons wait until it ends: one dream runs at a time.</p>
        </div>
      ) : null}

      {allRun && (allActive || allRun.startedAt !== dismissed) ? (
        <div className="space-y-1 text-sm" role="status">
          <p className={allActive ? "text-foreground" : "text-muted-foreground"}>{allRunText(allRun, allActive, nameOf(allRun.project))}</p>
          {allActive ? (
            <p className="text-muted-foreground">The Dream buttons on the cards wait until it ends: one dream runs at a time.</p>
          ) : (
            <>
              {failureText(allRun) ? <p className="text-negative">{failureText(allRun)}</p> : null}
              <Button variant="ghost" size="sm" className="-ml-2" onClick={() => dismissRun(allRun)}>
                Dismiss
              </Button>
            </>
          )}
        </div>
      ) : null}

      <div className="text-muted-foreground space-y-1 text-sm">
        {auto ? (
          <p>
            {auto.auto
              ? "Auto dream is on: when a session in one of these projects ends, memories are drafted from it and wait in Review."
              : "Auto dream is off: memories are drafted from finished sessions only when you run /reverie:dream, or dream a project here."}{" "}
            <a href={hrefOf({ name: "settings" })} onClick={onLink} className="text-foreground underline underline-offset-2">
              Change it in Settings
            </a>
            .
          </p>
        ) : null}
        {ready !== null && ready > 0 ? (
          <p>
            {ready === 1 ? "1 finished session waits" : `${ready} finished sessions wait`} for extraction across the
            library.
          </p>
        ) : null}
      </div>

      {deleteReport ? (
        <div className="space-y-1 text-sm" role="status">
          {deleteReport.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      ) : null}

      {list.length === 0 ? (
        <EmptyState
          title="No projects yet"
          description="Run /reverie:setup in Claude Code to register a project: its repository, its shelf and tag, and the folders on this machine that hold it."
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <p className="text-muted-foreground">
              {chosen.length === 0
                ? "Tick projects to delete several at once."
                : `${chosen.length} ${chosen.length === 1 ? "project" : "projects"} selected.`}
            </p>
            {chosen.length > 0 ? (
              <>
                <Button size="sm" variant="destructive" onClick={() => askDelete(chosen)}>
                  Delete selected
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                  Clear selection
                </Button>
              </>
            ) : null}
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            {list.map((project) => (
              <ProjectCard
                key={project.slug}
                project={project}
                current={project.slug === current}
                localPathsAvailable={projects.data?.localPathsAvailable ?? false}
                onLink={onLink}
                selected={selected.has(project.slug)}
                onSelect={(on) => toggle(project.slug, on)}
                onDelete={() => askDelete([project])}
                onDream={() => void askDream(project)}
                dreamDisabled={running !== null}
                dreamDisabledReason={busyReason}
                run={
                  projectRun?.project === project.slug && (running === project.slug || projectRun.startedAt !== dismissed)
                    ? projectRun
                    : null
                }
                runActive={projectRun !== null && running === project.slug}
                beingReadByAll={allActive && allRun?.project === project.slug}
                onDismissRun={() => dreamState?.run && dismissRun(dreamState.run)}
              />
            ))}
          </div>
        </>
      )}

      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setToDelete(null);
        }}
        title={toDelete && toDelete.length === 1 ? `Delete ${toDelete[0]!.name}?` : `Delete ${toDelete?.length ?? 0} projects?`}
        action={toDelete && toDelete.length === 1 ? `Delete ${toDelete[0]!.name}` : `Delete ${toDelete?.length ?? 0} projects`}
        destructive
        pending={deleting}
        onConfirm={() => void confirmDelete()}
      >
        {toDelete ? <DeleteText projects={toDelete} /> : null}
        {deleteError ? <p className="text-negative">{deleteError}</p> : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={toDream !== null}
        onOpenChange={(open) => {
          if (!open && !starting) setToDream(null);
        }}
        title={toDream ? `Dream ${toDream.project.name}?` : "Dream"}
        action={toDream ? `Dream ${toDream.project.name}` : "Dream"}
        pending={starting}
        disabled={!dreamCanStart(toDream?.preview ?? null)}
        onConfirm={() => void confirmDream()}
      >
        {toDream ? <DreamText name={toDream.project.name} preview={toDream.preview} /> : null}
        {toDream?.error ? <p className="text-negative">{toDream.error}</p> : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={toDreamAll !== null}
        onOpenChange={(open) => {
          if (!open && !starting) setToDreamAll(null);
        }}
        title="Dream all projects?"
        action="Dream all projects"
        pending={starting}
        disabled={!dreamCanStart(toDreamAll?.preview ?? null)}
        onConfirm={() => void confirmDreamAll()}
      >
        {toDreamAll ? <DreamAllText preview={toDreamAll.preview} /> : null}
        {toDreamAll?.error ? <p className="text-negative">{toDreamAll.error}</p> : null}
      </ConfirmDialog>
    </div>
  );
}

function dreamCanStart(preview: { problem: string | null; sessions: number; active: boolean } | null): boolean {
  return preview !== null && preview.problem === null && preview.sessions > 0 && !preview.active;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** What the owner is told after a delete: what went, what stayed and why. */
function deleteSummary(done: ProjectDeleted[]): string[] {
  if (done.length === 0) return [];
  const unlinked = done.reduce((sum, entry) => sum + entry.unlinked, 0);
  const lines = [
    done.length === 1 ? `Deleted ${done[0]!.name}.` : `Deleted ${plural(done.length, "project", "projects")}.`,
  ];
  if (unlinked > 0) {
    lines.push(`${plural(unlinked, "memory was", "memories were")} unlinked from ${done.length === 1 ? "it" : "them"} and stay in the library.`);
  }
  for (const entry of done) {
    for (const home of [entry.shelf, entry.tag]) {
      if (home && !home.removed && home.kept) {
        const what = home === entry.shelf ? `The shelf ${home.name}` : `The tag #${home.name}`;
        lines.push(`${what} stays: ${home.kept}.`);
      }
    }
  }
  return lines;
}

function DeleteText({ projects }: { projects: ProjectEntry[] }) {
  const folders = projects.reduce((sum, project) => sum + project.localPaths.length, 0);
  const memories = projects.reduce((sum, project) => sum + project.memoryCount, 0);
  const one = projects.length === 1;
  return (
    <>
      {one ? null : (
        <ul className="text-foreground list-disc pl-5">
          {projects.map((project) => (
            <li key={project.slug}>{project.name}</li>
          ))}
        </ul>
      )}
      <p>
        Goes: {one ? "the project" : "the projects"},{" "}
        {folders === 0
          ? `${one ? "its" : "their"} folders on this machine (none is registered)`
          : `${one ? "its" : "their"} ${plural(folders, "folder", "folders")} on this machine`}
        , and {one ? "its" : "their"} tag and shelf, only where they were made for {one ? "it" : "them"} and hold nothing.
      </p>
      <p>
        Stays: every memory{memories > 0 ? ` (${memories} filed with ${one ? "it" : "them"})` : ""}. A memory scoped to{" "}
        {one ? "the project" : "one of them"} stays in the library, linked to no project. Nothing on disk is touched.
      </p>
    </>
  );
}

/** Why another dream cannot start while `run` is going, in words. */
function holderText(run: ProjectDreamRun): string {
  return run.kind === "all"
    ? "Dream all is running over every project. One dream runs at a time."
    : `A dream is already running for ${run.project}. One runs at a time.`;
}

function providerText(preview: { provider: DreamProvider; ollamaModel: string | null }): string {
  return preview.provider === "ollama"
    ? `Ollama${preview.ollamaModel ? ` (${preview.ollamaModel})` : ""}, on this machine`
    : "Claude CLI, which sends the transcripts to Anthropic, as any Claude Code session does";
}

/** Dollars, to the cent. */
export function usd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

/** What a dream of `sessions` sessions will cost, before it runs: sessions times the average per session. */
export function estimateText(estimate: DreamEstimate | undefined, sessions: number): string | null {
  if (!estimate || sessions === 0) return null;
  if (estimate.local) return "Cost: local, no cost.";
  const basis =
    estimate.basedOn === 0
      ? "a starting guess until a dream records what it cost"
      : `the average of the last ${plural(estimate.basedOn, "session", "sessions")} dreamed`;
  return `Cost: about ${usd(estimate.totalUsd)}, ${plural(sessions, "session", "sessions")} at about ${usd(estimate.perSessionUsd)} each (${basis}).`;
}

/** What a finished run cost, as a sentence, or nothing when the host did not say. */
function costText(run: ProjectDreamRun): string {
  if (run.provider === "ollama") return " Local, no cost.";
  return typeof run.costUsd === "number" ? ` Cost about ${usd(run.costUsd)}.` : "";
}

function DreamText({ name, preview }: { name: string; preview: ProjectDreamPreview | null }) {
  if (preview === null) return <p>Looking for the sessions of {name} on this machine.</p>;
  return (
    <>
      <p className="text-warning">
        {DREAM_WARNING_LEAD} The transcripts are read by {providerText(preview)}.
      </p>
      <p>
        {preview.sessions === 0
          ? `No session of ${name} is left to dream: every one in its folders was read before, or none is there.`
          : `${plural(preview.sessions, "session", "sessions")} of ${name} will be read, oldest first, one at a time. Sessions with nothing worth keeping are skipped.`}
      </p>
      {estimateText(preview.estimate, preview.sessions) ? <p className="text-foreground">{estimateText(preview.estimate, preview.sessions)}</p> : null}
      {preview.problem ? <p className="text-negative">{preview.problem}</p> : null}
      {preview.active && preview.run ? <p className="text-negative">{holderText(preview.run)}</p> : null}
      <p>Drafts go to Review, and nothing is kept until you say yes there. This works whether auto dream is on or off.</p>
    </>
  );
}

function DreamAllText({ preview }: { preview: AllDreamPreview | null }) {
  if (preview === null) return <p>Looking for the sessions of every project on this machine.</p>;
  return (
    <>
      <p className="text-warning">
        {DREAM_WARNING_LEAD} The transcripts are read by {providerText(preview)}.
      </p>
      <p>
        {preview.sessions === 0
          ? "No session is left to dream in any project: every one was read before, or none is there."
          : `${plural(preview.sessions, "session", "sessions")} across ${plural(preview.projects, "project", "projects")} will be read, project by project, each project's oldest first, one at a time. Sessions with nothing worth keeping are skipped.`}
      </p>
      {estimateText(preview.estimate, preview.sessions) ? <p className="text-foreground">{estimateText(preview.estimate, preview.sessions)}</p> : null}
      <p>Sessions read before are not read again, so running it later picks up only the ones that are new or failed since.</p>
      {preview.problem ? <p className="text-negative">{preview.problem}</p> : null}
      {preview.active && preview.run ? <p className="text-negative">{holderText(preview.run)}</p> : null}
      <p>Drafts go to Review, and nothing is kept until you say yes there. This works whether auto dream is on or off.</p>
    </>
  );
}

/** A cloud with Zs, in the stroke style of the other icons. */
function DreamIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-4"
    >
      <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
      <path d="M7.5 12.5h3l-3 3h3" strokeWidth="1.5" />
      <path d="M13 10.5h2l-2 2h2" strokeWidth="1.5" />
    </svg>
  );
}

function runText(run: ProjectDreamRun, active: boolean): string {
  if (active) {
    if (run.total === 0) return "Dreaming: finding its sessions.";
    const at = Math.min(run.done + 1, run.total);
    return `Dreaming ${at} of ${run.total}.${run.queued > 0 ? ` ${plural(run.queued, "draft", "drafts")} so far, waiting in Review.` : ""}`;
  }
  if (run.finishedAt === null) return `The last dream stopped after ${run.done} of ${run.total} sessions.`;
  if (run.done === 0 && run.error) return `The dream did not run: ${run.error}`;
  const read = `Read ${plural(run.done, "session", "sessions")}: ${plural(run.queued, "draft", "drafts")} in Review.${costText(run)}`;
  // A stop for the same reason the last session failed is said once, on the failure line.
  const why = run.error && run.error !== run.lastFailure ? run.error : null;
  if (run.done < run.total) return `${read} It stopped after ${run.done} of ${run.total}${why ? `: ${why}` : "."}`;
  return why ? `${read} ${why}` : read;
}

/** Dream all's line under the header: where it is while it runs, what it read once it ends. */
function allRunText(run: ProjectDreamRun, active: boolean, name: string): string {
  const projects = run.projects ?? 0;
  const across = `across ${plural(projects, "project", "projects")}`;
  if (active) {
    if (run.total === 0) return "Dream all: finding the sessions of every project.";
    const at = Math.min(run.done + 1, run.total);
    return `Dreaming ${name}, ${at} of ${run.total} sessions ${across}.${run.queued > 0 ? ` ${plural(run.queued, "draft", "drafts")} so far, waiting in Review.` : ""}`;
  }
  if (run.finishedAt === null) return `The last Dream all stopped after ${run.done} of ${run.total} sessions.`;
  if (run.done === 0 && run.error) return `Dream all did not run: ${run.error}`;
  const read = `Dream all read ${plural(run.done, "session", "sessions")} ${across}: ${plural(run.queued, "draft", "drafts")} in Review.${costText(run)}`;
  const why = run.error && run.error !== run.lastFailure ? run.error : null;
  if (run.done < run.total) return `${read} It stopped after ${run.done} of ${run.total}${why ? `: ${why}` : "."}`;
  return why ? `${read} ${why}` : read;
}

/** The failure line of a finished run: how many failed, and why the last one did. Null when none did. */
function failureText(run: ProjectDreamRun): string | null {
  const failed = run.failed ?? 0;
  if (failed === 0) return null;
  return `${failed} failed: ${run.lastFailure ?? "no reason was given."}`;
}

function ProjectCard({
  project,
  current,
  localPathsAvailable,
  onLink,
  selected,
  onSelect,
  onDelete,
  onDream,
  dreamDisabled,
  dreamDisabledReason,
  run,
  runActive,
  beingReadByAll,
  onDismissRun,
}: {
  project: ProjectEntry;
  current: boolean;
  localPathsAvailable: boolean;
  onLink: (event: React.MouseEvent<HTMLAnchorElement>) => void;
  selected: boolean;
  onSelect: (on: boolean) => void;
  onDelete: () => void;
  onDream: () => void;
  dreamDisabled: boolean;
  /** Why Dream waits, when it does. */
  dreamDisabledReason: string | null;
  run: ProjectDreamRun | null;
  runActive: boolean;
  /** Dream all is reading this project's sessions now. */
  beingReadByAll: boolean;
  onDismissRun: () => void;
}) {
  const failure = run && !runActive ? failureText(run) : null;
  const [showMemories, setShowMemories] = useState(false);
  return (
    <SectionCard
      title={
        <span className="flex items-center gap-2">
          <input
            type="checkbox"
            className="accent-primary size-4"
            aria-label={`Select ${project.name}`}
            checked={selected}
            onChange={(event) => onSelect(event.currentTarget.checked)}
          />
          {project.name}
        </span>
      }
      description={project.description ?? undefined}
      action={
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Dream ${project.name}`}
            title={dreamDisabled && dreamDisabledReason ? dreamDisabledReason : `Dream ${project.name}`}
            disabled={dreamDisabled}
            onClick={onDream}
          >
            <DreamIcon />
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label={`Delete ${project.name}`} title={`Delete ${project.name}`} onClick={onDelete}>
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
        </div>
      }
    >
      <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
        <dt className="text-muted-foreground">Repository</dt>
        <dd className="break-all">{project.repoUrl ?? "None recorded."}</dd>

        <dt className="text-muted-foreground">Shelf</dt>
        <dd>
          {project.shelf ? (
            <a href={shelfHref(project.shelf)} onClick={onLink} className="font-mono text-xs underline underline-offset-2">
              {project.shelf}
            </a>
          ) : (
            "None."
          )}
        </dd>

        <dt className="text-muted-foreground">Tag</dt>
        <dd>{project.tag ? `#${project.tag}` : "None."}</dd>

        <dt className="text-muted-foreground">Memories</dt>
        <dd>
          {project.memoryCount > 0 ? (
            <button
              type="button"
              className="tabular-nums underline underline-offset-2"
              aria-expanded={showMemories}
              aria-label={`${showMemories ? "Hide" : "Show"} the ${project.memoryCount} memories of ${project.name}`}
              onClick={() => setShowMemories((open) => !open)}
            >
              {project.memoryCount}, {showMemories ? "hide" : "show"}
            </button>
          ) : (
            <span className="tabular-nums">0</span>
          )}
        </dd>

        <dt className="text-muted-foreground">Folders here</dt>
        <dd>
          {project.localPaths.length > 0 ? (
            <ul className="space-y-0.5">
              {project.localPaths.map((path) => (
                <li key={path} className="font-mono text-xs break-all">
                  {path}
                </li>
              ))}
            </ul>
          ) : localPathsAvailable ? (
            "No folder on this machine is registered for it."
          ) : (
            "This host keeps no folders."
          )}
        </dd>
      </dl>
      {showMemories ? (
        <div className="mt-4 border-t pt-3">
          <ProjectMemories project={project} />
        </div>
      ) : null}
      {run ? (
        <div className="mt-3 space-y-1 text-sm" role="status">
          <p className="text-muted-foreground">{runText(run, runActive)}</p>
          {failure ? <p className="text-negative">{failure}</p> : null}
          {runActive ? null : (
            <Button variant="ghost" size="sm" className="-ml-2" onClick={onDismissRun}>
              Dismiss
            </Button>
          )}
        </div>
      ) : null}
      {beingReadByAll ? (
        <p className="text-foreground mt-3 text-sm" role="status">
          Dream all is reading this project's sessions now.
        </p>
      ) : null}
      {current ? <p className="text-muted-foreground mt-3 text-sm">This session works in this project.</p> : null}
      {project.archived ? <p className="text-muted-foreground mt-3 text-sm">This project is archived.</p> : null}
    </SectionCard>
  );
}
