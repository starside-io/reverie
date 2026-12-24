import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { tools as coreTools } from "@reverie/core";
import { encodeClaudeFolder, readDreamLedger, readProjectDream, startMiniHost, type ClaudeRunner } from "@reverie/mini-host";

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
    return { code: 0 };
  };
  const io = {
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
      "1/3  e5000000-0000-4000-8000-000000000001  ran",
      "2/3  e5000000-0000-4000-8000-000000000002  ran",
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
});
