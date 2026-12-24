import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AutoDreamCard, DREAM_WARNING } from "@/app/components/dream";
import { Rail } from "@/app/components/nav";
import { resetUpdatesForTest } from "@/app/components/updates";
import { DISMISSED_RUN_KEY, Projects } from "@/app/screens/projects";
import { hrefOf, parseRoute } from "@/lib/router";

/**
 * The Projects screen and the auto dream card on Settings, against a faked
 * host. Nothing here reaches a real host, a model or the claude CLI. Every
 * name, path and repository is invented.
 */

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const GARDEN = {
  slug: "elmwood-garden",
  name: "Elmwood Garden",
  repoUrl: "github.com/jane-doe/elmwood-garden",
  shelf: "WRK/ELM",
  tag: "elmwood",
  description: "The allotment planner.",
  archived: false,
  memoryCount: 12,
  localPaths: ["/Users/jane/code/elmwood-garden"],
};

const MAPLE = {
  slug: "maple-street",
  name: "Maple Street",
  repoUrl: null,
  shelf: "WRK/MAP",
  tag: "maple-street",
  description: null,
  archived: false,
  memoryCount: 3,
  localPaths: ["/Users/jane/code/maple-street", "/Users/jane/code/maple-worktree"],
};

interface FakeOptions {
  projects?: Array<typeof GARDEN | typeof MAPLE>;
  current?: string | null;
  auto?: boolean;
  ready?: number;
  /** What GET /host/projects/:slug/dream answers, past the defaults. */
  preview?: Record<string, unknown>;
  /** Run states GET /host/dream/project answers, one per call, the last repeated. */
  runs?: unknown[];
  /** What GET /host/dream says of the most recent auto dream failure. */
  lastAutoFailure?: unknown;
  /** What GET /host/dream/all answers, past the defaults. */
  allPreview?: Record<string, unknown>;
  /** What memory.browse answers for an input. */
  browse?: (input: Record<string, unknown>) => unknown[];
}

function fakeHost(options: FakeOptions = {}) {
  const calls: Call[] = [];
  let list = [...(options.projects ?? [GARDEN])];
  const runs = [...(options.runs ?? [{ run: null, active: false }])];
  let settings = { auto: options.auto ?? false, provider: "claude-cli", ollamaUrl: "http://127.0.0.1:11434", ollamaModel: null as string | null };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url === "/host/dream" && method === "GET") return json({ ...settings, lastAutoFailure: options.lastAutoFailure ?? null });
      if (url === "/host/dream/settings") {
        if ((init?.headers as Record<string, string> | undefined)?.["content-type"] !== "application/json") return json({ error: "Expected JSON" }, 415);
        const patch = body as Record<string, unknown>;
        if (typeof patch["ollamaUrl"] === "string" && !patch["ollamaUrl"].includes("127.0.0.1")) {
          return json({ error: "Refused: the endpoint must be on this machine." }, 400);
        }
        settings = { ...settings, ...patch } as typeof settings;
        return json(settings);
      }
      if (url === "/host/dream/project") return json(runs.length > 1 ? runs.shift() : runs[0]);
      if (url === "/host/dream/all" && method === "GET") {
        return json({ provider: "claude-cli", ollamaModel: null, problem: null, projects: 38, sessions: 120, run: null, active: false, ...options.allPreview });
      }
      if (url === "/host/dream/all" && method === "POST") {
        const run = { kind: "all", project: "elmwood-garden", projects: 38, pid: 52, provider: "claude-cli", total: 120, done: 0, queued: 0, startedAt: "2026-12-24T11:00:00.000Z", finishedAt: null, error: null };
        return json({ started: true, sessions: 120, projects: 38, run, active: true }, 202);
      }
      const projectRoute = /^\/host\/projects\/([^/]+)\/(dream|delete)$/.exec(url);
      if (projectRoute) {
        const slug = decodeURIComponent(projectRoute[1]!);
        const project = list.find((entry) => entry.slug === slug);
        if (!project) return json({ ok: false, error: { code: "not_found", message: `No project ${slug}.` } }, 404);
        if (projectRoute[2] === "delete" && method === "POST") {
          list = list.filter((entry) => entry.slug !== slug);
          return json({
            ok: true,
            deleted: {
              slug,
              name: project.name,
              folders: project.localPaths,
              unlinked: slug === "maple-street" ? 2 : 0,
              unlinkedCalls: [],
              shelf: { name: project.shelf, removed: slug !== "elmwood-garden", kept: slug === "elmwood-garden" ? "it holds 12 entries" : null },
              tag: { name: project.tag, removed: true, kept: null },
            },
          });
        }
        if (projectRoute[2] === "dream" && method === "GET") {
          return json({ project: slug, provider: "claude-cli", ollamaModel: null, problem: null, sessions: 12, run: null, active: false, ...options.preview });
        }
        if (projectRoute[2] === "dream" && method === "POST") {
          const run = { project: slug, pid: 51, provider: "claude-cli", total: 12, done: 0, queued: 0, startedAt: "2026-12-24T09:00:00.000Z", finishedAt: null, error: null };
          return json({ started: true, sessions: 12, run, active: true }, 202);
        }
      }
      if (url === "/host/updates") return json({ enabled: false, installed: null, latest: null, updateAvailable: false, checkedAt: null, error: null, command: null });
      if (url === "/rpc") {
        const tool = (body as { tool: string }).tool;
        if (tool === "memory.projects") {
          return json({
            ok: true,
            tool,
            result: {
              projects: list,
              current: options.current ? { slug: options.current, via: "path" } : null,
              localPathsAvailable: true,
            },
          });
        }
        if (tool === "memory.draft_context") {
          const ready = Array.from({ length: options.ready ?? 0 }, (_, index) => ({ session: `s-${index}`, notes: 0, transcript: true }));
          return json({ ok: true, tool, result: { job: "extract", ready, transcripts: true, incognito: false, next: "" } });
        }
        if (tool === "memory.review") return json({ ok: true, tool, result: { state: "pending", proposals: [], groups: [] } });
        if (tool === "memory.browse") {
          const input = (body as { input: Record<string, unknown> }).input;
          return json({ ok: true, tool, result: { notice: "", order: "asc", items: options.browse?.(input) ?? [], nextCursor: null, anchor: null } });
        }
      }
      return json({ error: `No fake for ${url}` }, 404);
    }),
  );
  return calls;
}

beforeEach(() => {
  resetUpdatesForTest();
});

afterEach(() => {
  window.localStorage.removeItem(DISMISSED_RUN_KEY);
});

describe("the projects route", () => {
  it("is /projects, and sits in the rail after Library", () => {
    expect(parseRoute("/projects")).toEqual({ name: "projects" });
    expect(hrefOf({ name: "projects" })).toBe("/projects");
    fakeHost();
    render(<Rail current={{ name: "projects" }} />);
    const links = screen.getAllByRole("link").map((link) => link.textContent);
    expect(links.indexOf("Projects")).toBe(links.indexOf("Library") + 1);
    expect(screen.getByRole("link", { name: "Projects" }).getAttribute("aria-current")).toBe("page");
  });
});

describe("the Projects screen", () => {
  it("lists each project with its repository, shelf link, tag, count and folders, and says auto dream is off", async () => {
    const calls = fakeHost({ ready: 2 });
    render(<Projects />);

    await screen.findByText("Elmwood Garden");
    expect(screen.getByText("github.com/jane-doe/elmwood-garden")).toBeTruthy();
    expect(screen.getByRole("link", { name: "WRK/ELM" }).getAttribute("href")).toBe("/library/WRK/ELM");
    expect(screen.getByText("#elmwood")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show the 12 memories of Elmwood Garden" }).textContent).toBe("12, show");
    expect(screen.getByText("/Users/jane/code/elmwood-garden")).toBeTruthy();
    expect(screen.queryByText("This session works in this project.")).toBeNull();
    await screen.findByText(/Auto dream is off/);
    expect(screen.getByRole("link", { name: "Change it in Settings" }).getAttribute("href")).toBe("/settings");
    await screen.findByText("2 finished sessions wait for extraction across the library.");
    // Opening the screen writes nothing.
    expect(calls.filter((call) => call.method === "POST" && call.url !== "/rpc")).toEqual([]);
    expect(screen.getByRole("button", { name: "Delete Elmwood Garden" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dream Elmwood Garden" })).toBeTruthy();
  });

  it("names the project the session works in when the host says so, and says when auto dream is on", async () => {
    fakeHost({ current: "elmwood-garden", auto: true });
    render(<Projects />);
    await screen.findByText("This session works in this project.");
    await screen.findByText(/Auto dream is on/);
  });

  it("points at /reverie:setup when no project is registered", async () => {
    fakeHost({ projects: [] });
    render(<Projects />);
    await screen.findByText("No projects yet");
    expect(screen.getByText(/Run \/reverie:setup in Claude Code/)).toBeTruthy();
  });
});

describe("deleting projects", () => {
  it("asks first, saying what goes and what stays, then deletes by JSON post and refreshes the list", async () => {
    const calls = fakeHost({ projects: [GARDEN, MAPLE] });
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete Maple Street" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete Maple Street?")).toBeTruthy();
    expect(within(dialog).getByText(/Goes: the project, its 2 folders on this machine, and its tag and shelf, only where they were made for it and hold nothing\./)).toBeTruthy();
    expect(within(dialog).getByText(/Stays: every memory \(3 filed with it\)/)).toBeTruthy();
    // Nothing is deleted until the owner says yes.
    expect(calls.filter((call) => call.url.endsWith("/delete"))).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Maple Street" }));
    await screen.findByText("Deleted Maple Street.");
    expect(screen.getByText("2 memories were unlinked from it and stay in the library.")).toBeTruthy();
    const posted = calls.filter((call) => call.url.endsWith("/delete"));
    expect(posted).toEqual([{ url: "/host/projects/maple-street/delete", method: "POST", body: {} }]);
    await waitFor(() => expect(screen.queryByText("Maple Street")).toBeNull());
    expect(screen.getByText("Elmwood Garden")).toBeTruthy();
  });

  it("deletes several ticked projects behind one confirm, and says which shelf stayed and why", async () => {
    const calls = fakeHost({ projects: [GARDEN, MAPLE] });
    render(<Projects />);
    fireEvent.click(await screen.findByLabelText("Select Elmwood Garden"));
    fireEvent.click(screen.getByLabelText("Select Maple Street"));
    expect(screen.getByText("2 projects selected.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete 2 projects?")).toBeTruthy();
    expect(within(dialog).getByText(/their 3 folders on this machine/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete 2 projects" }));

    await screen.findByText("Deleted 2 projects.");
    expect(screen.getByText("The shelf WRK/ELM stays: it holds 12 entries.")).toBeTruthy();
    expect(calls.filter((call) => call.url.endsWith("/delete")).map((call) => call.url)).toEqual([
      "/host/projects/elmwood-garden/delete",
      "/host/projects/maple-street/delete",
    ]);
    await screen.findByText("No projects yet");
  });
});

describe("dreaming a project", () => {
  it("asks first, repeating the warning, naming the provider and how many sessions, then starts and shows progress", async () => {
    const calls = fakeHost({
      runs: [
        { run: null, active: false },
        { run: { project: "elmwood-garden", pid: 51, provider: "claude-cli", total: 12, done: 2, queued: 1, startedAt: "2026-12-24T09:00:00.000Z", finishedAt: null, error: null }, active: true },
        { run: { project: "elmwood-garden", pid: 51, provider: "claude-cli", total: 12, done: 12, queued: 4, startedAt: "2026-12-24T09:00:00.000Z", finishedAt: "2026-12-24T09:30:00.000Z", error: null }, active: false },
      ],
    });
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Dream Elmwood Garden" }));

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText(/12 sessions of Elmwood Garden will be read, oldest first, one at a time\./);
    const warning = within(dialog).getByText(/^Activating might send data to models\./);
    expect(warning.className).toContain("text-warning");
    expect(warning.textContent).toContain("Claude CLI, which sends the transcripts to Anthropic");
    expect(within(dialog).getByText(/Drafts go to Review, and nothing is kept until you say yes there\./)).toBeTruthy();
    expect(calls.filter((call) => call.method === "POST" && call.url.endsWith("/dream"))).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Dream Elmwood Garden" }));
    await screen.findByText("Dreaming 1 of 12.");
    expect(calls.filter((call) => call.method === "POST" && call.url.endsWith("/dream"))).toEqual([
      { url: "/host/projects/elmwood-garden/dream", method: "POST", body: {} },
    ]);
    // One run at a time: the button waits while it runs.
    expect((screen.getByRole("button", { name: "Dream Elmwood Garden" }) as HTMLButtonElement).disabled).toBe(true);

    await screen.findByText("Dreaming 3 of 12. 1 draft so far, waiting in Review.", {}, { timeout: 4000 });
    await screen.findByText("Read 12 sessions: 4 drafts in Review.", {}, { timeout: 4000 });
  }, 15_000);

  it("shows a project dream already going under the header when the screen opens mid-run", async () => {
    fakeHost({
      runs: [
        { run: { project: "elmwood-garden", pid: 51, provider: "claude-cli", total: 12, done: 4, queued: 0, startedAt: "2026-12-24T09:00:00.000Z", finishedAt: null, error: null }, active: true },
      ],
    });
    render(<Projects />);
    await screen.findByText("Elmwood Garden: Dreaming 5 of 12.");
    expect(screen.getByText("Dreaming 5 of 12.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Dream Elmwood Garden" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the finished run's outcome on the card, with why sessions failed, until it is dismissed", async () => {
    const reason = "The claude command is not signed in, so the Claude CLI provider cannot run. Run claude auth login in a terminal, then try again.";
    const finished = {
      project: "elmwood-garden",
      pid: 51,
      provider: "claude-cli",
      total: 1,
      done: 1,
      queued: 0,
      startedAt: "2026-12-24T09:00:00.000Z",
      finishedAt: "2026-12-24T09:00:02.000Z",
      error: null,
      failed: 1,
      lastFailure: reason,
    };
    fakeHost({ runs: [{ run: finished, active: false }] });
    const { unmount } = render(<Projects />);
    await screen.findByText("Read 1 session: 0 drafts in Review.");
    const failure = screen.getByText(`1 failed: ${reason}`);
    expect(failure.className).toContain("text-negative");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByText("Read 1 session: 0 drafts in Review.")).toBeNull());
    expect(screen.queryByText(`1 failed: ${reason}`)).toBeNull();

    // Still dismissed on the next visit, and back for the next run.
    unmount();
    fakeHost({ runs: [{ run: finished, active: false }] });
    const again = render(<Projects />);
    await screen.findByText("Elmwood Garden");
    await waitFor(() => expect(screen.queryByText("Read 1 session: 0 drafts in Review.")).toBeNull());
    again.unmount();
    fakeHost({ runs: [{ run: { ...finished, startedAt: "2026-12-24T10:00:00.000Z", failed: 0, lastFailure: null, queued: 2 }, active: false }] });
    render(<Projects />);
    await screen.findByText("Read 1 session: 2 drafts in Review.");
  });

  it("says when a run stopped short, and why", async () => {
    fakeHost({
      runs: [
        {
          run: {
            project: "elmwood-garden",
            pid: 51,
            provider: "ollama",
            total: 5,
            done: 2,
            queued: 1,
            startedAt: "2026-12-24T09:00:00.000Z",
            finishedAt: "2026-12-24T09:05:00.000Z",
            error: "The silo could not be opened.",
            failed: 1,
            lastFailure: "Ollama at http://127.0.0.1:11434/api/chat answered 404. Is the model \"llama3.2\" pulled?",
          },
          active: false,
        },
      ],
    });
    render(<Projects />);
    await screen.findByText("Read 2 sessions: 1 draft in Review. Local, no cost. It stopped after 2 of 5: The silo could not be opened.");
    expect(screen.getByText('1 failed: Ollama at http://127.0.0.1:11434/api/chat answered 404. Is the model "llama3.2" pulled?')).toBeTruthy();
  });

  it("says when the provider cannot run, and offers no way to start", async () => {
    fakeHost({
      preview: { provider: "ollama", ollamaModel: "llama3.2", problem: "Refused: the endpoint must be on this machine.", sessions: 5 },
    });
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Dream Elmwood Garden" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Refused: the endpoint must be on this machine.");
    expect(within(dialog).getByText(/The transcripts are read by Ollama \(llama3\.2\), on this machine\./)).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Dream Elmwood Garden" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("Dream all", () => {
  const SIGNED_OUT = "The claude command is not signed in, so the Claude CLI provider cannot run. Run claude auth login in a terminal, then try again.";
  const allRun = (extra: Record<string, unknown>) => ({
    kind: "all",
    project: "maple-street",
    projects: 38,
    pid: 52,
    provider: "claude-cli",
    total: 120,
    done: 13,
    queued: 0,
    startedAt: "2026-12-24T11:00:00.000Z",
    finishedAt: null,
    error: null,
    failed: 0,
    lastFailure: null,
    ...extra,
  });

  it("asks first from the header, with the warning, the provider, the projects and the sessions, then starts and shows progress", async () => {
    const calls = fakeHost({
      projects: [GARDEN, MAPLE],
      runs: [
        { run: null, active: false },
        { run: allRun({}), active: true },
        { run: allRun({ done: 120, queued: 7, finishedAt: "2026-12-24T12:00:00.000Z", failed: 2, lastFailure: "Ollama answered 404." }), active: false },
      ],
    });
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Dream all" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Dream all projects?")).toBeTruthy();
    await within(dialog).findByText(/120 sessions across 38 projects will be read, project by project, each project's oldest first, one at a time\./);
    const warning = within(dialog).getByText(/^Activating might send data to models\./);
    expect(warning.className).toContain("text-warning");
    expect(warning.textContent).toContain("Claude CLI, which sends the transcripts to Anthropic");
    expect(
      within(dialog).getByText("Sessions read before are not read again, so running it later picks up only the ones that are new or failed since."),
    ).toBeTruthy();
    expect(calls.filter((call) => call.method === "POST" && call.url === "/host/dream/all")).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Dream all projects" }));
    await screen.findByText("Dreaming Elmwood Garden, 1 of 120 sessions across 38 projects.");
    expect(calls.filter((call) => call.method === "POST" && call.url === "/host/dream/all")).toEqual([{ url: "/host/dream/all", method: "POST", body: {} }]);

    // While it runs: the card it reads says so, and every Dream button waits, saying why.
    await screen.findByText("Dreaming Maple Street, 14 of 120 sessions across 38 projects.", {}, { timeout: 4000 });
    expect(screen.getByText("The Dream buttons on the cards wait until it ends: one dream runs at a time.")).toBeTruthy();
    expect(screen.getAllByText("Dream all is reading this project's sessions now.")).toHaveLength(1);
    for (const name of ["Dream Elmwood Garden", "Dream Maple Street", "Dream all"]) {
      const button = screen.getByRole("button", { name }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(button.title).toBe("Dream all is running over every project. One dream runs at a time.");
    }

    await screen.findByText("Dream all read 120 sessions across 38 projects: 7 drafts in Review.", {}, { timeout: 4000 });
    expect(screen.getByText("2 failed: Ollama answered 404.").className).toContain("text-negative");
    expect(screen.queryByText("Dream all is reading this project's sessions now.")).toBeNull();
    // The cards keep no outcome of their own for Dream all.
    expect(screen.getAllByRole("button", { name: "Dismiss" })).toHaveLength(1);
    expect((screen.getByRole("button", { name: "Dream Maple Street" }) as HTMLButtonElement).disabled).toBe(false);
  }, 15_000);

  it("shows a run already going when the screen opens mid-run, without a click", async () => {
    fakeHost({ projects: [GARDEN, MAPLE], runs: [{ run: allRun({ done: 42, total: 199 }), active: true }] });
    render(<Projects />);
    await screen.findByText("Dreaming Maple Street, 43 of 199 sessions across 38 projects.");
    expect(screen.getByText("The Dream buttons on the cards wait until it ends: one dream runs at a time.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Dream all" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a run started elsewhere once the window comes back into view", async () => {
    fakeHost({ projects: [GARDEN, MAPLE], runs: [{ run: null, active: false }, { run: allRun({ done: 42, total: 199 }), active: true }] });
    render(<Projects />);
    await screen.findByRole("button", { name: "Dream all" });
    await waitFor(() => expect((screen.getByRole("button", { name: "Dream all" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.focus(window);
    await screen.findByText("Dreaming Maple Street, 43 of 199 sessions across 38 projects.");
  });

  it("shows the run going when Dream all is clicked while one already runs", async () => {
    fakeHost({
      projects: [GARDEN, MAPLE],
      runs: [{ run: null, active: false }],
      allPreview: { run: allRun({ done: 42, total: 199 }), active: true },
    });
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Dream all" }));
    await screen.findByText("Dreaming Maple Street, 43 of 199 sessions across 38 projects.");
  });

  it("keeps a stopped run's outcome under the header, with why, until it is dismissed", async () => {
    fakeHost({
      projects: [GARDEN, MAPLE],
      runs: [{ run: allRun({ done: 14, failed: 1, lastFailure: SIGNED_OUT, error: SIGNED_OUT, finishedAt: "2026-12-24T11:20:00.000Z" }), active: false }],
    });
    render(<Projects />);
    await screen.findByText("Dream all read 14 sessions across 38 projects: 0 drafts in Review. It stopped after 14 of 120.");
    expect(screen.getByText(`1 failed: ${SIGNED_OUT}`).className).toContain("text-negative");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByText(/Dream all read 14 sessions/)).toBeNull());
    expect(window.localStorage.getItem(DISMISSED_RUN_KEY)).toBe("2026-12-24T11:00:00.000Z");
  });

  it("disables the confirm when the claude command is signed out, and says so", async () => {
    fakeHost({ allPreview: { problem: SIGNED_OUT } });
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Dream all" }));
    const dialog = await screen.findByRole("dialog");
    expect((await within(dialog).findByText(SIGNED_OUT)).className).toContain("text-negative");
    expect(within(dialog).getByText(/^Activating might send data to models\./)).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Dream all projects" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says when nothing is left to dream in any project, and offers no way to start", async () => {
    fakeHost({ allPreview: { projects: 0, sessions: 0 } });
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Dream all" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("No session is left to dream in any project: every one was read before, or none is there.");
    expect((within(dialog).getByRole("button", { name: "Dream all projects" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("the confirm dialog", () => {
  it("is roomy: up to 600px wide with a margin in a narrow window, larger body text, taller buttons, and labelled by its title", async () => {
    fakeHost();
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete Elmwood Garden" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.className).toContain("sm:max-w-[600px]");
    expect(dialog.className).toContain("max-w-[calc(100%-2rem)]");
    expect(dialog.className).toContain("p-6");
    expect(dialog.className).not.toContain("sm:max-w-sm");
    expect(within(dialog).getByText(/^Goes: the project/).parentElement!.className).toContain("leading-relaxed");
    expect(within(dialog).getByRole("button", { name: "Cancel" }).className).toContain("h-9");
    const title = within(dialog).getByText("Delete Elmwood Garden?");
    expect(dialog.getAttribute("aria-labelledby")).toBe(title.id);
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("the auto dream card", () => {
  it("shows the most recent auto dream failure as one plain line", async () => {
    fakeHost({
      lastAutoFailure: {
        session: "4b2e7c1d-9a8f-4e6d-b5c4-3a2b1c0d9e8f",
        at: "2026-12-23T18:40:00.000Z",
        outcome: "failed:exit_1",
        reason: "The claude command is not signed in, so the Claude CLI provider cannot run. Run claude auth login in a terminal, then try again.",
      },
    });
    render(<AutoDreamCard />);
    const line = await screen.findByText(
      "The last auto dream that failed, on 2026-12-23: The claude command is not signed in, so the Claude CLI provider cannot run. Run claude auth login in a terminal, then try again.",
    );
    expect(line.tagName).toBe("P");
  });

  it("says nothing of failures when none is recorded", async () => {
    fakeHost();
    render(<AutoDreamCard />);
    await screen.findByLabelText("Draft memories after each session");
    expect(screen.queryByText(/The last auto dream that failed/)).toBeNull();
  });

  it("starts off, with the warning right under the switch and the review sentence", async () => {
    fakeHost();
    render(<AutoDreamCard />);
    const box = (await screen.findByLabelText("Draft memories after each session")) as HTMLInputElement;
    await waitFor(() => expect(box.disabled).toBe(false));
    expect(box.checked).toBe(false);
    const warning = screen.getByText(DREAM_WARNING);
    expect(warning.className).toContain("text-warning");
    expect(DREAM_WARNING).toBe(
      "Activating might send data to models. The session's transcript is read by the provider you choose below.",
    );
    expect(screen.getByText("Drafts still go to Review, and nothing is kept until you say yes there.")).toBeTruthy();
    const select = screen.getByLabelText("Provider") as HTMLSelectElement;
    expect(select.value).toBe("claude-cli");
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual(["Claude CLI", "Ollama (local endpoint)"]);
    expect(screen.queryByLabelText("Endpoint URL")).toBeNull();
  });

  it("turns auto dream on with a JSON post", async () => {
    const calls = fakeHost();
    render(<AutoDreamCard />);
    const box = (await screen.findByLabelText("Draft memories after each session")) as HTMLInputElement;
    await waitFor(() => expect(box.disabled).toBe(false));
    fireEvent.click(box);
    await waitFor(() => expect(box.checked).toBe(true));
    expect(calls.find((call) => call.url === "/host/dream/settings")).toMatchObject({ method: "POST", body: { auto: true } });
  });

  it("shows the endpoint and model fields for Ollama, saves them, and shows a refusal", async () => {
    const calls = fakeHost();
    render(<AutoDreamCard />);
    const select = (await screen.findByLabelText("Provider")) as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: "ollama" } });

    const url = (await screen.findByLabelText("Endpoint URL")) as HTMLInputElement;
    expect(url.value).toBe("http://127.0.0.1:11434");
    fireEvent.change(screen.getByLabelText("Model name"), { target: { value: "llama3.2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved.");
    expect(calls.filter((call) => call.url === "/host/dream/settings").at(-1)).toMatchObject({
      body: { ollamaUrl: "http://127.0.0.1:11434", ollamaModel: "llama3.2" },
    });

    fireEvent.change(url, { target: { value: "http://models.example.test:11434" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Refused: the endpoint must be on this machine.");
  });
});

function memoryEntry(call: string, title: string, kind: string, extra: Record<string, unknown> = {}) {
  const [section, shelf, day] = call.split("/");
  return {
    id: `id-${call}`,
    call,
    shelf: `${section}/${shelf}`,
    occurredOn: day,
    kind,
    state: "active",
    trust: "stated",
    scope: "project",
    scopeRef: "elmwood-garden",
    title,
    excerpt: `${title}.`,
    tags: [],
    pinned: false,
    lastConfirmedAt: "2026-12-27T10:00:00.000Z",
    ...extra,
  };
}

describe("what a dream costs, on the Projects screen", () => {
  it("shows the estimate in the dream confirm: sessions times the average per session", async () => {
    fakeHost({ preview: { estimate: { local: false, perSessionUsd: 0.65, totalUsd: 7.8, basedOn: 0 } } });
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Dream Elmwood Garden" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText(
      "Cost: about $7.80, 12 sessions at about $0.65 each (a starting guess until a dream records what it cost).",
    );
  });

  it("shows the estimate in the Dream all confirm, from past runs, and local for Ollama", async () => {
    fakeHost({ allPreview: { estimate: { local: false, perSessionUsd: 0.5, totalUsd: 60, basedOn: 14 } } });
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Dream all" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Cost: about $60.00, 120 sessions at about $0.50 each (the average of the last 14 sessions dreamed).");
  });

  it("says the cost is local for an Ollama dream", async () => {
    fakeHost({ preview: { provider: "ollama", ollamaModel: "llama3.2", estimate: { local: true, perSessionUsd: 0, totalUsd: 0, basedOn: 0 } } });
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Dream Elmwood Garden" }));
    await within(await screen.findByRole("dialog")).findByText("Cost: local, no cost.");
  });

  it("says what a finished run cost", async () => {
    fakeHost({
      runs: [
        {
          run: {
            project: "elmwood-garden",
            pid: 51,
            provider: "claude-cli",
            total: 9,
            done: 9,
            queued: 18,
            startedAt: "2026-12-24T09:00:00.000Z",
            finishedAt: "2026-12-24T09:30:00.000Z",
            error: null,
            failed: 0,
            lastFailure: null,
            costUsd: 5.876,
          },
          active: false,
        },
      ],
    });
    render(<Projects />);
    await screen.findByText("Read 9 sessions: 18 drafts in Review. Cost about $5.88.");
  });
});

describe("a project's memories", () => {
  it("open from the count, grouped by kind with the overview first, newest first, each a link", async () => {
    const { groupProjectMemories } = await import("@/app/components/project-memories");
    const onShelf = [
      memoryEntry("WRK/ELM/2026-11-02/001", "Use pnpm, not npm", "fact"),
      memoryEntry("WRK/ELM/2026-12-10/001", "Keep the planner offline first", "fact"),
      memoryEntry("WRK/ELM/2026-10-01/001", "Elmwood Garden overview", "reference"),
      memoryEntry("WRK/ELM/2026-12-01/001", "First public release", "episode"),
      memoryEntry("WRK/ELM/2026-11-20/001", "Prefers short commit subjects", "preference"),
      memoryEntry("WRK/ELM/2026-09-01/001", "Old note", "fact", { state: "superseded" }),
    ];
    const tagged = [memoryEntry("LIF/GTH/2026-12-24/001", "Plot sketch on the train", "reference"), onShelf[0]];
    const calls: Array<Record<string, unknown>> = [];
    fakeHost({
      browse: (input) => {
        calls.push(input);
        return input["shelf"] === "WRK/ELM" ? onShelf : tagged;
      },
    });
    render(<Projects />);
    fireEvent.click(await screen.findByRole("button", { name: "Show the 12 memories of Elmwood Garden" }));
    const panel = await screen.findByLabelText("Memories of Elmwood Garden");
    expect(calls).toEqual(
      expect.arrayContaining([expect.objectContaining({ shelf: "WRK/ELM" }), expect.objectContaining({ tags: ["elmwood"] })]),
    );
    const headings = within(panel).getAllByRole("heading").map((heading) => heading.textContent);
    expect(headings).toEqual(["Overview 1", "Decisions 2", "Preferences 1", "Milestones 1", "References 1"]);
    const decisions = within(within(panel).getByRole("region", { name: "Decisions" })).getAllByRole("link");
    expect(decisions.map((link) => link.getAttribute("href"))).toEqual(["/memory/WRK/ELM/2026-12-10/001", "/memory/WRK/ELM/2026-11-02/001"]);
    expect(within(panel).queryByText("Old note")).toBeNull();

    expect(groupProjectMemories([]).length).toBe(0);
  });
});
