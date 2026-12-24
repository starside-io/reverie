import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { tools as coreTools } from "@reverie/core";
import { encodeClaudeFolder, openHostDb, readDreamLedger, readProjectDream, startMiniHost, type ClaudeRunner } from "@reverie/mini-host";

/**
 * `reverie dream --project <slug>`: the run the Projects screen starts. The
 * claude CLI never runs (a stub stands in for the spawn), and the host's
 * launcher is checked with node:child_process mocked, so no process starts.
 * Claude Code's folder is a throwaway one (CLAUDE_CONFIG_DIR). Every
 * session, path and name is invented.
 */

const spawned: Array<{ command: string; args: string[]; options: { env: NodeJS.ProcessEnv; detached: boolean } }> = [];

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args: string[], options: { env: NodeJS.ProcessEnv; detached: boolean }) => {
      spawned.push({ command, args, options });
      return { pid: 7373, once: () => undefined, unref: () => undefined };
    }),
  };
});

const { run } = await import("../src/main.js");
type Io = import("../src/main.js").Io;
const { spawnDreamDetached } = await import("../src/hook.js");

const RULE = "Never push to main without a review in this repo.";

function transcript(projectsDir: string, cwd: string, sessionId: string, day: string, owner: string[]): void {
  const folder = join(projectsDir, encodeClaudeFolder(cwd));
  mkdirSync(folder, { recursive: true });
  const lines = owner.flatMap((text, index) => [
    { type: "user", cwd, message: { role: "user", content: text }, timestamp: `${day}T09:0${index}:00.000Z` },
    { type: "assistant", cwd, message: { role: "assistant", content: [{ type: "text", text: "Understood." }] }, timestamp: `${day}T09:0${index}:30.000Z` },
  ]);
  writeFileSync(join(folder, `${sessionId}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

/**
 * What a claude run does in host.db once it proposes a session's last page
 * through the MCP tools: the session stops waiting for extraction.
 */
function proposeLastPage(env: NodeJS.ProcessEnv, args: string[]): void {
  const session = args[1]!.match(/session, ([\w-]+),/)![1]!;
  const host = openHostDb(env["REVERIE_HOST_DB_PATH"]);
  try {
    const key = coreTools.shared.READY_FOR_EXTRACTION_KEY;
    const row = host.db.prepare(`SELECT "value" FROM "value" WHERE "key" = ?`).get(key) as { value: string } | undefined;
    const ready = row ? (JSON.parse(row.value) as string[]) : [];
    host.db.prepare(`UPDATE "value" SET "value" = ? WHERE "key" = ?`).run(JSON.stringify(ready.filter((id) => id !== session)), key);
  } finally {
    host.close();
  }
}

function throwaway() {
  const dir = mkdtempSync(join(tmpdir(), "reverie-project-dream-"));
  const project = join(dir, "code", "lighthouse-app");
  mkdirSync(project, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    REVERIE_DB_PATH: join(dir, "reverie.db"),
    REVERIE_HOST_DB_PATH: join(dir, "host.db"),
    CLAUDE_CONFIG_DIR: join(dir, "claude"),
  };
  delete env["REVERIE_DREAMING"];
  const output = { out: "", err: "" };
  const runs: Array<{ args: string[]; cwd: string }> = [];
  const runClaude: ClaudeRunner = async (_claude, args, options) => {
    runs.push({ args, cwd: options.cwd });
    proposeLastPage(env, args);
    return { code: 0 };
  };
  const io: Io = {
    env,
    cwd: dir,
    out: (text: string) => void (output.out += text),
    err: (text: string) => void (output.err += text),
    dream: { claudePath: "/stub/claude", runClaude },
  };
  return { dir, project, env, io, output, runs, projectsDir: join(dir, "claude", "projects") };
}

describe("reverie dream --project", () => {
  it("walks the project's past sessions oldest first, one line each, whether auto dream is on or off", async () => {
    const world = throwaway();
    const host = await startMiniHost({ env: world.env });
    try {
      await host.api.invoke("memory.set_projects", { action: "create", slug: "lighthouse-app", name: "Lighthouse App", folders: [world.project] });
    } finally {
      await host.close();
    }
    const long = ["Set up the lighthouse map.", "Good, thanks.", RULE, "Rename the tile helper."];
    transcript(world.projectsDir, world.project, "e5000000-0000-4000-8000-000000000002", "2026-05-02", long);
    transcript(world.projectsDir, world.project, "e5000000-0000-4000-8000-000000000001", "2026-04-11", long);
    transcript(world.projectsDir, world.project, "e5000000-0000-4000-8000-000000000003", "2026-06-20", ["Hello."]);

    expect(await run(["dream", "--project", "lighthouse-app"], world.io)).toBe(0);
    expect(world.output.out.split("\n").filter(Boolean)).toEqual([
      "1/3  e5000000-0000-4000-8000-000000000001  nothing",
      "2/3  e5000000-0000-4000-8000-000000000002  nothing",
      "3/3  e5000000-0000-4000-8000-000000000003  skipped:short",
      "Read 3 sessions of lighthouse-app: 0 drafts wait in review.",
    ]);
    expect(world.runs.map((entry) => entry.cwd)).toEqual([world.project, world.project]);
    expect(world.runs[0]!.args[1]).toContain("e5000000-0000-4000-8000-000000000001");

    const after = await startMiniHost({ env: world.env });
    try {
      expect(Object.keys(readDreamLedger(after.store)).sort()).toEqual([
        "e5000000-0000-4000-8000-000000000001",
        "e5000000-0000-4000-8000-000000000002",
        "e5000000-0000-4000-8000-000000000003",
      ]);
      expect(readProjectDream(after.store).run).toMatchObject({ project: "lighthouse-app", total: 3, done: 3 });
      expect(await coreTools.shared.readyForExtraction(after.ports)).toEqual([]);
    } finally {
      await after.close();
    }

    // Run again: nothing is left to read.
    world.output.out = "";
    expect(await run(["dream", "--project", "lighthouse-app"], world.io)).toBe(0);
    expect(world.output.out).toBe("No session of lighthouse-app is left to dream.\n");
    expect(world.runs).toHaveLength(2);
  });

  it("refuses without a slug, and for a project that is not there", async () => {
    const world = throwaway();
    expect(await run(["dream", "--project"], world.io)).toBe(2);
    expect(await run(["dream", "--project", "nobody"], world.io)).toBe(1);
    expect(world.output.err).toContain("No project nobody.");
  });
});

describe("reverie dream --all", () => {
  const SIGNED_OUT = "Failed to authenticate: this login expired. Run `claude auth login` to sign in again";

  async function twoProjects() {
    const world = throwaway();
    const harbour = join(world.dir, "code", "harbour-notes");
    mkdirSync(harbour, { recursive: true });
    const host = await startMiniHost({ env: world.env });
    try {
      await host.api.invoke("memory.set_projects", { action: "create", slug: "lighthouse-app", name: "Lighthouse App", folders: [world.project] });
      await host.api.invoke("memory.set_projects", { action: "create", slug: "harbour-notes", name: "Harbour Notes", folders: [harbour] });
    } finally {
      await host.close();
    }
    const long = ["Set up the lighthouse map.", "Good, thanks.", RULE, "Rename the tile helper."];
    transcript(world.projectsDir, world.project, "e5000000-0000-4000-8000-000000000002", "2026-05-02", long);
    transcript(world.projectsDir, world.project, "e5000000-0000-4000-8000-000000000001", "2026-04-11", long);
    // The harbour project's only session is older than any of the lighthouse's: it goes first.
    transcript(world.projectsDir, harbour, "f6000000-0000-4000-8000-000000000001", "2026-03-01", long);
    return world;
  }

  it("walks every project in order, one line per session with its project, with claude and its sign-in check stubbed", async () => {
    const world = await twoProjects();
    const asked: string[] = [];
    world.io.dream = {
      ...world.io.dream,
      claudeSignedIn: async (claude: string) => {
        asked.push(claude);
        return true;
      },
    };
    expect(await run(["dream", "--all"], world.io)).toBe(0);
    expect(world.output.out.split("\n").filter(Boolean)).toEqual([
      "1/3  harbour-notes  f6000000-0000-4000-8000-000000000001  nothing",
      "2/3  lighthouse-app  e5000000-0000-4000-8000-000000000001  nothing",
      "3/3  lighthouse-app  e5000000-0000-4000-8000-000000000002  nothing",
      "Read 3 sessions across 2 projects: 0 drafts wait in review.",
    ]);
    expect(asked).toEqual(["/stub/claude"]);
    expect(world.runs).toHaveLength(3);

    const after = await startMiniHost({ env: world.env });
    try {
      expect(readProjectDream(after.store).run).toMatchObject({ kind: "all", project: "lighthouse-app", projects: 2, total: 3, done: 3 });
    } finally {
      await after.close();
    }

    world.output.out = "";
    expect(await run(["dream", "--all"], world.io)).toBe(0);
    expect(world.output.out).toBe("No session of any project is left to dream.\n");
  });

  it("stops the whole run on a sign-in failure, and leaves the rest to dream", async () => {
    const world = await twoProjects();
    const runs: string[][] = [];
    world.io.dream = {
      claudePath: "/stub/claude",
      claudeSignedIn: async () => true,
      runClaude: async (_claude: string, args: string[]) => {
        runs.push(args);
        return { code: 1, output: SIGNED_OUT };
      },
    };
    expect(await run(["dream", "--all"], world.io)).toBe(0);
    const lines = world.output.out.split("\n").filter(Boolean);
    expect(lines[0]).toMatch(/^1\/3  harbour-notes  f6000000-0000-4000-8000-000000000001  failed:exit_1: The claude command is not signed in/);
    expect(lines.slice(1)).toEqual([
      "Read 1 session across 2 projects: 0 drafts wait in review.",
      "1 failed: The claude command is not signed in, so the Claude CLI provider cannot run. Run claude auth login in a terminal, then try again.",
      "Stopped after 1 of 3. The rest wait for the next run.",
    ]);
    expect(runs).toHaveLength(1);

    const after = await startMiniHost({ env: world.env });
    try {
      expect(readProjectDream(after.store).run).toMatchObject({ kind: "all", done: 1, total: 3, failed: 1, error: expect.stringContaining("not signed in") });
    } finally {
      await after.close();
    }
  });

  it("refuses before any session when the claude command is signed out", async () => {
    const world = await twoProjects();
    world.io.dream = { ...world.io.dream, claudeSignedIn: async () => false };
    expect(await run(["dream", "--all"], world.io)).toBe(1);
    expect(world.output.err).toContain("The claude command is not signed in");
    expect(world.runs).toEqual([]);
  });
});

describe("the host's launcher for a project dream", () => {
  it("starts this binary's dream command detached, with REVERIE_DREAMING set, and answers its pid", () => {
    spawned.length = 0;
    const pid = spawnDreamDetached(["--project", "lighthouse-app"], { cwd: tmpdir(), env: { HOME: "/nowhere" } });
    expect(pid).toBe(7373);
    expect(spawned).toHaveLength(1);
    const call = spawned[0]!;
    expect(call.command).toBe(process.execPath);
    expect(call.args.slice(-3)).toEqual(["dream", "--project", "lighthouse-app"]);
    expect(call.options.detached).toBe(true);
    expect(call.options.env["REVERIE_DREAMING"]).toBe("1");
  });

  it("starts Dream all the same way", () => {
    spawned.length = 0;
    expect(spawnDreamDetached(["--all"], { cwd: tmpdir(), env: { HOME: "/nowhere" } })).toBe(7373);
    expect(spawned[0]!.args.slice(-2)).toEqual(["dream", "--all"]);
    expect(spawned[0]!.options.detached).toBe(true);
  });
});
