import { useEffect, useState } from "react";

import { dream, type DreamSettings } from "@/client";
import { PageHeader } from "@/app/components/page-header";
import { Failure, Loading } from "@/app/components/states";
import { EmptyState } from "@/ds/empty-state";
import { SectionCard } from "@/ds/section-card";
import { hrefOf, shelfHref, useLinkHandler } from "@/lib/router";
import { useRpc } from "@/lib/use-rpc";
import type { ProjectEntry, ProjectsResult, ReadySessionsResult } from "@/types";

/**
 * Projects: the registry memory.projects returns, read only. Each project
 * with its repository, shelf (a link into the Library), tag, memory count and
 * the folders registered on this machine. Projects are made and changed in
 * /reverie:setup, not here. Says whether auto dream is on, and how many
 * finished sessions wait for extraction across the library: the waiting list
 * is not kept per project, so it is not split here.
 */

export function Projects() {
  const projects = useRpc<ProjectsResult>("memory.projects");
  const waiting = useRpc<ReadySessionsResult>("memory.draft_context", { job: "extract" });
  const [auto, setAuto] = useState<DreamSettings | null>(null);
  const onLink = useLinkHandler();

  useEffect(() => {
    void dream
      .settings()
      .then(setAuto)
      .catch(() => setAuto(null));
  }, []);

  if (projects.error) return <Failure error={projects.error} />;
  if (!projects.data) return <Loading lines={6} />;

  const list = projects.data.projects;
  const current = projects.data.current?.slug ?? null;
  const ready = waiting.data?.ready.length ?? null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Projects"
        description="The projects Reverie knows, with the shelf and tag each one files under and the folders that hold it on this machine. Add or change them with /reverie:setup in Claude Code."
      />

      <div className="text-muted-foreground space-y-1 text-sm">
        {auto ? (
          <p>
            {auto.auto
              ? "Auto dream is on: when a session in one of these projects ends, memories are drafted from it and wait in Review."
              : "Auto dream is off: memories are drafted from finished sessions only when you run /reverie:dream."}{" "}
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

      {list.length === 0 ? (
        <EmptyState
          title="No projects yet"
          description="Run /reverie:setup in Claude Code to register a project: its repository, its shelf and tag, and the folders on this machine that hold it."
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {list.map((project) => (
            <ProjectCard
              key={project.slug}
              project={project}
              current={project.slug === current}
              localPathsAvailable={projects.data?.localPathsAvailable ?? false}
              onLink={onLink}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ProjectCard({
  project,
  current,
  localPathsAvailable,
  onLink,
}: {
  project: ProjectEntry;
  current: boolean;
  localPathsAvailable: boolean;
  onLink: (event: React.MouseEvent<HTMLAnchorElement>) => void;
}) {
  return (
    <SectionCard title={project.name} description={project.description ?? undefined}>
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
        <dd className="tabular-nums">{project.memoryCount}</dd>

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
      {current ? <p className="text-muted-foreground mt-3 text-sm">This session works in this project.</p> : null}
      {project.archived ? <p className="text-muted-foreground mt-3 text-sm">This project is archived.</p> : null}
    </SectionCard>
  );
}
