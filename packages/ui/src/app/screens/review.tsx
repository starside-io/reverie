import { Fragment, useMemo, useState } from "react";

import { CallNumber, NativeSelect } from "@/app/components/fields";
import { PageHeader } from "@/app/components/page-header";
import { Failure, Loading } from "@/app/components/states";
import { RpcError, host, rpc, type BulkDecisionAnswer } from "@/client";
import { EmptyState } from "@/ds/empty-state";
import { verbOf, when } from "@/lib/format";
import { memoryHref, useLinkHandler } from "@/lib/router";
import { invalidate, useRpc } from "@/lib/use-rpc";
import type { ProjectsResult, ReviewItem, ReviewResult, ReviewStep } from "@/types";
import { Button } from "@/ui/button";

/**
 * The review queue (docs/SPEC.md section 20): proposals grouped by the
 * session or the event they were drafted from, each with its verb, its
 * proposed shelf and its quote. memory.review lists them.
 *
 * Confirm and reject go through the mini-host's decision route,
 * POST /host/review/:id/:decision, which runs memory.decide with
 * confirmedByUser set: the owner clicking is the yes. Confirming runs the
 * tool the proposal names; a refused write leaves it pending and says why.
 * When a proposal carries parts of its own (an occasion, notes about a
 * guest), each part has its own choice, and the decision goes to
 * memory.decide over /rpc with those choices, since the host route takes
 * none.
 *
 * Bulk actions, on the waiting list: a checkbox per proposal, Select all,
 * one per project and one per session heading, Accept selected, Reject
 * selected, and "Accept all for <project>" on each project. They post every
 * decision at once to POST /host/review/bulk, which runs memory.decide for
 * each, goes on past a refusal, and answers per id; one summary line says
 * what happened. Proposals are put under the project they are scoped to.
 *
 * Near identical drafts (Dream all reading two sessions that said the same
 * thing) are shown as one: same tool and proposed shelf, and the same
 * normalised title, or titles and bodies with a token Jaccard of at least
 * SIMILAR_JACCARD. The one shown is the most complete; "+N similar" expands
 * the rest. Accepting a collapsed one accepts it and rejects the rest;
 * rejecting it rejects them all. Expanded, each is decided on its own.
 */

type Payload = Record<string, unknown> & {
  draft?: {
    quote?: string;
    source?: { label?: string; kind?: string };
    newTags?: string[];
    questions?: string[];
    job?: string;
  };
};

type Outcome = { kind: "confirmed"; committed: string | null } | { kind: "rejected" } | { kind: "refused"; message: string };

/** A decision made on this screen, kept in view after its proposal leaves the waiting list. */
interface Decided {
  id: string;
  title: string;
  outcome: Exclude<Outcome, { kind: "refused" }>;
}

function payloadOf(item: ReviewItem): Payload {
  return item.payload && typeof item.payload === "object" ? (item.payload as Payload) : {};
}

/** The shelf a proposal would land on: its own for an add, the target's for a change. */
function proposedShelf(item: ReviewItem): string | null {
  const payload = payloadOf(item);
  if (typeof payload["shelf"] === "string") return payload["shelf"];
  const target = typeof payload["call"] === "string" ? payload["call"] : item.call;
  if (typeof target === "string") return target.split("/").slice(0, 2).join("/");
  if (item.tool === "memory.remember") return "DSK/RET (Returns)";
  return null;
}

interface Group {
  id: string;
  title: string;
  detail: string | null;
  items: ReviewItem[];
}

function groupsOf(review: ReviewResult): Group[] {
  const groups = new Map<string, Group>();
  const loose: ReviewItem[] = [];
  for (const item of review.proposals) {
    if (!item.group) {
      loose.push(item);
      continue;
    }
    const known = review.groups.find((entry) => entry.id === item.group?.id);
    const group = groups.get(item.group.id) ?? {
      id: item.group.id,
      title: item.group.title,
      detail: known?.detail ?? item.group.detail ?? null,
      items: [],
    };
    group.items.push(item);
    groups.set(item.group.id, group);
  }
  const out = [...groups.values()];
  if (loose.length > 0) out.push({ id: "none", title: "Not part of a session or event", detail: null, items: loose });
  return out;
}

/** At or above this token Jaccard of title and body, two drafts are shown as one. Starting value. */
export const SIMILAR_JACCARD = 0.8;

function textOf(item: ReviewItem): { title: string; body: string; quote: string } {
  const payload = payloadOf(item);
  return {
    title: typeof payload["title"] === "string" ? payload["title"] : (item.summary ?? ""),
    body: typeof payload["body"] === "string" ? payload["body"] : "",
    quote: payload.draft?.quote ?? "",
  };
}

/** Lowercased, accents dropped, every run of anything but letters and digits one space. */
export function normaliseText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function tokenJaccard(a: string, b: string): number {
  const left = new Set(normaliseText(a).split(" ").filter(Boolean));
  const right = new Set(normaliseText(b).split(" ").filter(Boolean));
  if (left.size === 0 && right.size === 0) return 1;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/** Two drafts say the same thing: same tool and shelf, and the same title or near the same words. */
export function nearIdentical(a: ReviewItem, b: ReviewItem): boolean {
  if (a.tool !== b.tool || proposedShelf(a) !== proposedShelf(b)) return false;
  const left = textOf(a);
  const right = textOf(b);
  if (left.title && normaliseText(left.title) === normaliseText(right.title) && normaliseText(left.body) === normaliseText(right.body)) return true;
  return tokenJaccard(`${left.title} ${left.body}`, `${right.title} ${right.body}`) >= SIMILAR_JACCARD;
}

/** A draft shown once, with the near identical ones behind it. */
export interface Cluster {
  best: ReviewItem;
  others: ReviewItem[];
}

/** The most said (title, body and quote), then the newest. */
function completeness(item: ReviewItem): number {
  const text = textOf(item);
  return text.title.length + text.body.length + text.quote.length;
}

/** Collapses near identical drafts, in the order they came. Each cluster's best is its most complete. */
export function collapseSimilar(items: readonly ReviewItem[]): Cluster[] {
  const clusters: ReviewItem[][] = [];
  for (const item of items) {
    const home = clusters.find((cluster) => cluster.some((member) => nearIdentical(member, item)));
    if (home) home.push(item);
    else clusters.push([item]);
  }
  return clusters.map((members) => {
    const sorted = [...members].sort(
      (a, b) => completeness(b) - completeness(a) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
    );
    return { best: sorted[0]!, others: sorted.slice(1) };
  });
}

/** The project a proposal is scoped to, or null. */
export function projectOf(item: ReviewItem): string | null {
  const payload = payloadOf(item);
  return payload["scope"] === "project" && typeof payload["scopeRef"] === "string" ? payload["scopeRef"] : null;
}

interface ProjectSection {
  slug: string | null;
  groups: Array<Group & { clusters: Cluster[] }>;
}

/** Waiting proposals by project, then by session or event, with near identical drafts collapsed per project. */
function sectionsOf(review: ReviewResult): ProjectSection[] {
  const byProject = new Map<string | null, ReviewItem[]>();
  for (const item of review.proposals) {
    const slug = projectOf(item);
    byProject.set(slug, [...(byProject.get(slug) ?? []), item]);
  }
  const ordered = [...byProject.entries()].sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)));
  return ordered.map(([slug, items]) => {
    const clusters = collapseSimilar(items);
    const groups = groupsOf({ ...review, proposals: clusters.map((cluster) => cluster.best) }).map((group) => ({
      ...group,
      clusters: group.items.map((item) => clusters.find((cluster) => cluster.best.id === item.id)!),
    }));
    return { slug, groups };
  });
}

/** What a bulk request decides: a collapsed cluster accepted is its best confirmed and the rest rejected. */
export function bulkDecisions(
  clusters: readonly Cluster[],
  selected: ReadonlySet<string>,
  expanded: ReadonlySet<string>,
  decision: "confirm" | "reject",
): Array<{ id: string; decision: "confirm" | "reject" }> {
  const out: Array<{ id: string; decision: "confirm" | "reject" }> = [];
  for (const cluster of clusters) {
    if (expanded.has(cluster.best.id)) {
      for (const item of [cluster.best, ...cluster.others]) if (selected.has(item.id)) out.push({ id: item.id, decision });
      continue;
    }
    if (!selected.has(cluster.best.id)) continue;
    out.push({ id: cluster.best.id, decision });
    for (const other of cluster.others) out.push({ id: other.id, decision: "reject" });
  }
  return out;
}

/** "Accepted 12, rejected 2, 1 refused: <reason>." */
export function bulkSummary(answer: BulkDecisionAnswer): string {
  if (answer.message) return answer.message;
  const parts: string[] = [];
  if (answer.confirmed > 0) parts.push(`accepted ${answer.confirmed}`);
  if (answer.rejected > 0) parts.push(`rejected ${answer.rejected}`);
  if (answer.refused > 0) {
    const first = answer.results.find((entry) => !entry.ok);
    const reason = first && !first.ok ? first.error.message.replace(/\.$/, "") : "no reason was given";
    parts.push(`${answer.refused} refused: ${reason}`);
  }
  if (parts.length === 0) return "Nothing was decided.";
  const text = parts.join(", ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

export function Review() {
  const [state, setState] = useState<"pending" | "confirmed" | "discarded">("pending");
  const review = useRpc<ReviewResult>("memory.review", { state });
  const projects = useRpc<ProjectsResult>("memory.projects");
  const [decided, setDecided] = useState<Decided[]>([]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [summary, setSummary] = useState<{ text: string; ok: boolean } | null>(null);
  const onLink = useLinkHandler();

  const pending = state === "pending";
  const sections = useMemo(() => (review.data && pending ? sectionsOf(review.data) : []), [review.data, pending]);
  const allClusters = sections.flatMap((section) => section.groups.flatMap((group) => group.clusters));
  const nameOf = (slug: string) => projects.data?.projects.find((project) => project.slug === slug)?.name ?? slug;
  const withProjects = sections.some((section) => section.slug !== null);

  /** The ids a checkbox for these clusters stands for: the best of a collapsed one, every one of an expanded one. */
  const idsOf = (clusters: readonly Cluster[]) =>
    clusters.flatMap((cluster) => (expanded.has(cluster.best.id) ? [cluster.best, ...cluster.others].map((item) => item.id) : [cluster.best.id]));
  const allSelected = (ids: string[]) => ids.length > 0 && ids.every((id) => selected.has(id));
  const setMany = (ids: string[], on: boolean) =>
    setSelected((before) => {
      const next = new Set(before);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });

  const selectedCount = bulkDecisions(allClusters, selected, expanded, "confirm").filter((entry) => entry.decision === "confirm").length;

  async function runBulk(clusters: readonly Cluster[], chosen: ReadonlySet<string>, decision: "confirm" | "reject") {
    const decisions = bulkDecisions(clusters, chosen, expanded, decision);
    if (decisions.length === 0) return;
    setBulkBusy(true);
    setSummary(null);
    try {
      const answer = await host.decideMany(decisions);
      setSummary({ text: bulkSummary(answer), ok: answer.refused === 0 && !answer.message });
      setSelected(new Set());
    } finally {
      setBulkBusy(false);
      invalidate();
    }
  }

  const proposalRow = (item: ReviewItem, group: Group, extra: { similar?: number; cluster?: Cluster } = {}) => (
    <Proposal
      key={item.id}
      item={item}
      onDecided={(entry) => setDecided((current) => [entry, ...current])}
      parts={(review.data?.groups.find((entry) => entry.id === group.id)?.steps ?? []).filter(
        (step) => step.proposalId === item.id && step.part !== "memory",
      )}
      {...(pending
        ? {
            selected: selected.has(item.id),
            onSelect: (on: boolean) => setMany([item.id], on),
          }
        : {})}
      {...(extra.cluster && extra.cluster.others.length > 0
        ? {
            similar: extra.cluster.others.length,
            expanded: expanded.has(item.id),
            // Collapsed, deciding this one decides the rest: they are rejected.
            ...(expanded.has(item.id) ? {} : { alsoReject: extra.cluster.others.map((other) => other.id) }),
            onExpand: () =>
              setExpanded((before) => {
                const next = new Set(before);
                if (next.has(item.id)) next.delete(item.id);
                else next.add(item.id);
                return next;
              }),
          }
        : {})}
    />
  );

  return (
    <div>
      <PageHeader
        title="Review"
        description="What a model drafted waits here for your yes or no. Nothing below is in the library until you confirm it."
        action={
          <NativeSelect
            aria-label="Which proposals"
            value={state}
            onChange={(event) => {
              setState(event.target.value as typeof state);
              setSelected(new Set());
              setSummary(null);
            }}
          >
            <option value="pending">Waiting</option>
            <option value="confirmed">Confirmed</option>
            <option value="discarded">Rejected</option>
          </NativeSelect>
        }
      />
      {summary ? (
        <p role="status" className={`mb-4 text-sm ${summary.ok ? "text-foreground" : "text-negative"}`}>
          {summary.text}
        </p>
      ) : null}
      {decided.length > 0 ? (
        <section aria-label="Decided just now" aria-live="polite" className="bg-muted/50 mb-6 rounded-lg border p-3 text-sm">
          <h2 className="mb-1 font-medium">Decided just now</h2>
          <ul className="space-y-1">
            {decided.map((entry) => (
              <li key={entry.id}>
                {entry.outcome.kind === "confirmed" ? "Confirmed" : "Rejected"}: {entry.title}.
                {entry.outcome.kind === "confirmed" && entry.outcome.committed ? (
                  <>
                    {" "}
                    Shelved as{" "}
                    <a
                      href={memoryHref(entry.outcome.committed)}
                      onClick={onLink}
                      className="text-thread hover:underline"
                    >
                      <CallNumber call={entry.outcome.committed} />
                    </a>
                    .
                  </>
                ) : null}
                {entry.outcome.kind === "rejected" ? " Nothing was written." : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {review.error ? <Failure error={review.error} /> : null}
      {review.loading ? <Loading lines={4} /> : null}
      {review.data && review.data.proposals.length === 0 ? (
        <EmptyState
          title={pending ? "Nothing is waiting" : "Nothing here"}
          description={pending ? "Proposals appear here when an assistant drafts memories from a session." : undefined}
        />
      ) : null}

      {pending && allClusters.length > 0 ? (
        <div className="bg-card mb-6 flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              className="accent-primary size-4"
              checked={allSelected(idsOf(allClusters))}
              onChange={(event) => setMany(idsOf(allClusters), event.currentTarget.checked)}
            />
            Select all
          </label>
          <span className="text-muted-foreground">{selectedCount === 0 ? "None selected." : `${selectedCount} selected.`}</span>
          <Button size="sm" disabled={bulkBusy || selectedCount === 0} onClick={() => void runBulk(allClusters, selected, "confirm")}>
            Accept selected
          </Button>
          <Button size="sm" variant="outline" disabled={bulkBusy || selectedCount === 0} onClick={() => void runBulk(allClusters, selected, "reject")}>
            Reject selected
          </Button>
        </div>
      ) : null}

      <div className="space-y-8">
        {pending
          ? sections.map((section) => {
              const clusters = section.groups.flatMap((group) => group.clusters);
              const ids = idsOf(clusters);
              const name = section.slug === null ? "Not tied to a project" : nameOf(section.slug);
              const groups = section.groups.map((group) => (
                <section key={group.id} aria-label={group.title} className="space-y-3">
                  <header className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      className="accent-primary mt-1.5 size-4"
                      aria-label={`Select all in ${group.title}`}
                      checked={allSelected(idsOf(group.clusters))}
                      onChange={(event) => setMany(idsOf(group.clusters), event.currentTarget.checked)}
                    />
                    <div>
                      <h2 className="font-heading text-lg font-semibold">{group.title}</h2>
                      {group.detail ? <p className="text-muted-foreground text-sm">{group.detail}</p> : null}
                    </div>
                  </header>
                  <ul className="space-y-3">
                    {group.clusters.map((cluster) => (
                      <Fragment key={cluster.best.id}>
                        {proposalRow(cluster.best, group, { cluster })}
                        {expanded.has(cluster.best.id) ? cluster.others.map((other) => proposalRow(other, group)) : null}
                      </Fragment>
                    ))}
                  </ul>
                </section>
              ));
              if (!withProjects) return <div key="all" className="space-y-8">{groups}</div>;
              return (
                <section key={section.slug ?? "none"} aria-label={`Project ${name}`} className="space-y-4">
                  <header className="flex flex-wrap items-center gap-3 border-b pb-2">
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        className="accent-primary size-4"
                        aria-label={`Select all for ${name}`}
                        checked={allSelected(ids)}
                        onChange={(event) => setMany(ids, event.currentTarget.checked)}
                      />
                      <span className="font-heading text-xl font-semibold">{name}</span>
                    </label>
                    {section.slug !== null ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={bulkBusy}
                        onClick={() => void runBulk(clusters, new Set(clusters.map((cluster) => cluster.best.id)), "confirm")}
                      >
                        Accept all for {name}
                      </Button>
                    ) : null}
                  </header>
                  {groups}
                </section>
              );
            })
          : review.data
            ? groupsOf(review.data).map((group) => (
                <section key={group.id} aria-label={group.title} className="space-y-3">
                  <header>
                    <h2 className="font-heading text-lg font-semibold">{group.title}</h2>
                    {group.detail ? <p className="text-muted-foreground text-sm">{group.detail}</p> : null}
                  </header>
                  <ul className="space-y-3">{group.items.map((item) => proposalRow(item, group))}</ul>
                </section>
              ))
            : null}
      </div>
    </div>
  );
}

function Proposal({
  item,
  parts,
  onDecided,
  selected,
  onSelect,
  similar,
  expanded,
  onExpand,
  alsoReject,
}: {
  item: ReviewItem;
  parts: ReviewStep[];
  onDecided: (entry: Decided) => void;
  /** Set on the waiting list, where bulk actions are. */
  selected?: boolean;
  onSelect?: (on: boolean) => void;
  /** How many near identical drafts sit behind this one, collapsed. */
  similar?: number;
  expanded?: boolean;
  onExpand?: () => void;
  /** Near identical drafts rejected along with whatever is decided here. */
  alsoReject?: string[];
}) {
  const onLink = useLinkHandler();
  const payload = payloadOf(item);
  const draft = payload.draft ?? {};
  const shelf = proposedShelf(item);
  const [choices, setChoices] = useState<boolean[]>(() => parts.map(() => true));
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const title = typeof payload["title"] === "string" ? payload["title"] : (item.summary ?? item.tool);

  const setOutcome = async (outcome: Outcome) => {
    if (outcome.kind === "refused") {
      setRefusal(outcome.message);
      return;
    }
    if (alsoReject && alsoReject.length > 0) {
      await host.decideMany(alsoReject.map((id) => ({ id, decision: "reject" as const })));
    }
    onDecided({ id: item.id, title, outcome });
  };

  const decide = async (decision: "confirm" | "reject") => {
    setBusy(true);
    setRefusal(null);
    try {
      if (parts.length === 0) {
        const answer = await host.decide(item.id, decision);
        await setOutcome(
          answer.ok
            ? decision === "confirm"
              ? { kind: "confirmed", committed: answer.committed ?? null }
              : { kind: "rejected" }
            : { kind: "refused", message: answer.message ?? "Refused" },
        );
      } else {
        const occasion = parts.findIndex((part) => part.part === "occasion");
        const notes = parts
          .map((part, index) => ({ part, index }))
          .filter((entry) => entry.part.part === "note")
          .map((entry) => (choices[entry.index] ? "confirm" : "reject"));
        const result = await rpc<{ state: string; committed?: { call: string } | null }>("memory.decide", {
          proposalId: item.id,
          decision,
          pending: {
            ...(occasion >= 0 ? { occasion: choices[occasion] ? "confirm" : "reject" } : {}),
            ...(notes.length > 0 ? { notes } : {}),
          },
          confirmedByUser: true,
        });
        await setOutcome(
          result.state === "confirmed"
            ? { kind: "confirmed", committed: result.committed?.call ?? null }
            : { kind: "rejected" },
        );
      }
    } catch (error) {
      await setOutcome({ kind: "refused", message: error instanceof RpcError ? error.message : String(error) });
    } finally {
      setBusy(false);
      invalidate();
    }
  };

  const facts = [
    typeof payload["kind"] === "string" ? payload["kind"] : null,
    typeof payload["occurredOn"] === "string" ? payload["occurredOn"] : null,
    Array.isArray(payload["tags"]) && payload["tags"].length > 0
      ? (payload["tags"] as string[]).map((tag) => `#${tag}${draft.newTags?.includes(tag) ? " (new tag)" : ""}`).join(" ")
      : null,
    Array.isArray(payload["attendees"]) && payload["attendees"].length > 0
      ? `with ${(payload["attendees"] as unknown[]).map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).join(", ")}`
      : null,
  ].filter(Boolean);

  return (
    <li className="bg-card rounded-lg border p-4" aria-label={item.summary ?? item.tool}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="flex items-baseline gap-2 font-medium">
          {onSelect ? (
            <input
              type="checkbox"
              className="accent-primary size-4 self-center"
              aria-label={`Select ${title}`}
              checked={selected ?? false}
              onChange={(event) => onSelect(event.currentTarget.checked)}
            />
          ) : null}
          {verbOf(item.tool)}
          {shelf ? <span className="text-muted-foreground font-normal"> on {shelf}</span> : null}
        </p>
        <p className="text-muted-foreground text-xs">
          {item.tool}, queued {when(item.createdAt)}
        </p>
      </div>
      {typeof payload["title"] === "string" ? <p className="mt-1">{payload["title"]}</p> : null}
      {item.summary ? <p className="text-muted-foreground mt-1 text-sm">{item.summary}</p> : null}
      {typeof payload["body"] === "string" ? (
        <p className="mt-2 text-sm whitespace-pre-wrap">{payload["body"]}</p>
      ) : null}
      {facts.length > 0 ? <p className="text-muted-foreground mt-1 text-xs">{facts.join(" · ")}</p> : null}
      {draft.quote ? (
        <blockquote className="border-border mt-3 border-l-2 pl-3 text-sm italic">
          {draft.quote}
          {draft.source?.label ? (
            <span className="text-muted-foreground block text-xs not-italic">from {draft.source.label}</span>
          ) : null}
        </blockquote>
      ) : null}
      {draft.questions && draft.questions.length > 0 ? (
        <p className="mt-2 text-sm">Open questions: {draft.questions.join("; ")}</p>
      ) : null}

      {parts.length > 0 && item.state === "pending" ? (
        <fieldset className="mt-3 space-y-1 text-sm">
          <legend className="text-muted-foreground text-xs">Also in this proposal, each decided on its own</legend>
          {parts.map((part, index) => (
            <label key={`${part.part}:${part.noteIndex ?? 0}`} className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1"
                checked={choices[index] ?? true}
                onChange={(event) =>
                  setChoices((current) => current.map((value, at) => (at === index ? event.target.checked : value)))
                }
              />
              <span>
                {part.summary} <span className="text-muted-foreground text-xs">({part.tool}, run by whoever confirms)</span>
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}

      {similar ? (
        <p className="mt-2 text-sm">
          <Button variant="ghost" size="sm" className="-ml-2" aria-expanded={expanded ?? false} onClick={onExpand}>
            {expanded ? "Hide the similar ones" : `+${similar} similar`}
          </Button>
          {expanded ? null : (
            <span className="text-muted-foreground">
              {" "}
              Accepting this one rejects the {similar === 1 ? "other" : `other ${similar}`}.
            </span>
          )}
        </p>
      ) : null}
      {item.state === "pending" ? (
        <div className="mt-3 flex gap-2">
          <Button disabled={busy} onClick={() => void decide("confirm")}>
            Confirm
          </Button>
          <Button variant="outline" disabled={busy} onClick={() => void decide("reject")}>
            Reject
          </Button>
        </div>
      ) : null}
      {item.state !== "pending" ? (
        <p className="text-muted-foreground mt-2 text-sm">
          {item.state === "confirmed" ? "Confirmed" : "Rejected"}
          {item.decidedAt ? ` ${when(item.decidedAt)}` : ""}.
          {item.call ? (
            <>
              {" "}
              Now{" "}
              <a href={memoryHref(item.call)} onClick={onLink} className="hover:underline">
                <CallNumber call={item.call} />
              </a>
              .
            </>
          ) : null}
        </p>
      ) : null}
      {refusal ? (
        <p className="text-destructive mt-2 text-sm" role="alert">
          {refusal}
        </p>
      ) : null}
    </li>
  );
}
