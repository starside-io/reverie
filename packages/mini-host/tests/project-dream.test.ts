import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { tools as coreTools } from "@reverie/core";

import {
  CLAUDE_SIGNED_OUT,
  DEFAULT_SESSION_COST_USD,
  DREAM_REASON_MAX,
  averageSessionCost,
  claudeAnswerView,
  claudeDreamArgs,
  parseClaudeJson,
  PROJECT_DREAM_KEY,
  claudeDreamPrompt,
  claudeFailureReason,
  encodeClaudeFolder,
  findProjectSessions,
  parseAuthStatus,
  pendingProjectSessions,
  providerProblem,
  readDreamLedger,
  readDreamSettings,
  readProjectDream,
  recordDream,
  recordDreamRun,
  runAllDream,
  runProjectDream,
  type ClaudeRunner,
} from "../src/dream/index.js";
import type { MiniHost } from "../src/host.js";
import { createApp } from "../src/server.js";
import { auditText, throwawayDir, throwawayHost } from "./harness.js";

/**
 * The project dream (the Projects screen's cloud button) and the project
 * delete route. The claude CLI is never run: a stub stands in for the spawn,
 * and the host's launcher is a function that records what it was asked to
 * start. Ollama is a fake HTTP server on 127.0.0.1. Claude Code's projects
 * folder is a throwaway one. Every transcript, path and name is invented.
 */

const JSON_POST = { method: "POST", headers: { "content-type": "application/json" } } as const;

const OWNER_RULE = "Always run the linter before you commit anything in this repo.";
const LONG = ["Can you look at the failing test in the planner?", "That fixed it, thanks.", OWNER_RULE, "Now rename the helper to plotWidth."];

const hosts: MiniHost[] = [];
const servers: Server[] = [];

afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()!.close();
  while (servers.length > 0) await new Promise((resolve) => servers.pop()!.close(resolve));
});

/** An invented Claude Code transcript, in the folder Claude Code would keep it in for `cwd`. */
function transcript(projectsDir: string, cwd: string, sessionId: string, day: string, ownerTurns: string[] = LONG): string {
  const folder = join(projectsDir, encodeClaudeFolder(cwd));
  mkdirSync(folder, { recursive: true });
  const lines: unknown[] = [];
  let minute = 10;
  for (const text of ownerTurns) {
    lines.push({ type: "user", cwd, sessionId, message: { role: "user", content: text }, timestamp: `${day}T18:${minute}:00.000Z` });
    lines.push({
      type: "assistant",
      cwd,
      sessionId,
      message: { role: "assistant", content: [{ type: "text", text: "Noted, I will do that." }] },
      timestamp: `${day}T18:${minute}:30.000Z`,
    });
    minute += 1;
  }
  const path = join(folder, `${sessionId}.jsonl`);
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return path;
}

interface World {
  host: MiniHost;
  dir: string;
  folder: string;
  projectsDir: string;
}

/** A library with two projects, one nested inside the other's folder, and a few past sessions. */
async function world(): Promise<World> {
  const dir = throwawayDir();
  const host = await throwawayHost({ dir });
  hosts.push(host);
  const folder = join(dir, "code", "elmwood-garden");
  const nested = join(folder, "tools", "seed-cli");
  const other = join(dir, "code", "maple-street");
  for (const path of [folder, nested, other]) mkdirSync(path, { recursive: true });
  await host.api.invoke("memory.set_projects", { action: "create", slug: "elmwood-garden", name: "Elmwood Garden", folders: [folder] });
  await host.api.invoke("memory.set_projects", { action: "create", slug: "seed-cli", name: "Seed CLI", folders: [nested] });
  await host.api.invoke("memory.set_projects", { action: "create", slug: "maple-street", name: "Maple Street", folders: [other] });

  const projectsDir = join(dir, "claude", "projects");
  transcript(projectsDir, folder, "a1000000-0000-4000-8000-000000000002", "2026-03-05");
  transcript(projectsDir, join(folder, "src"), "a1000000-0000-4000-8000-000000000001", "2026-02-10");
  transcript(projectsDir, folder, "a1000000-0000-4000-8000-000000000003", "2026-04-01", ["Short one."]);
  transcript(projectsDir, nested, "b2000000-0000-4000-8000-000000000001", "2026-02-01");
  transcript(projectsDir, other, "c3000000-0000-4000-8000-000000000001", "2026-01-15");
  return { host, dir, folder, projectsDir };
}

/** The session a dream prompt names. */
function promptSession(args: string[]): string {
  return args[1]!.match(/session, ([\w-]+),/)![1]!;
}

/**
 * A claude that extracts as the real one does through the MCP tools: it
 * queues what `drafts` says for the session (none by default), then proposes
 * the last page, which takes the session off the waiting list.
 */
function stubClaude(
  host: MiniHost,
  drafts: Record<string, number> = {},
): { runClaude: ClaudeRunner; runs: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }> } {
  const runs: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  return {
    runs,
    runClaude: async (_claude, args, options) => {
      runs.push({ args, cwd: options.cwd, env: options.env });
      const session = promptSession(args);
      for (let n = 0; n < (drafts[session] ?? 0); n += 1) {
        host.store.propose({ tool: "memory.remember", payload: { invented: true }, summary: `Invented draft ${n}` });
      }
      await coreTools.shared.clearReadyForExtraction(host.ports, session);
      return { code: 0, output: `Queued ${drafts[session] ?? 0} drafts.` };
    },
  };
}

describe("finding a project's past sessions", () => {
  it("reads every transcript whose folder is the project's or inside it, oldest first, and leaves a nested project's to it", async () => {
    const { host, projectsDir } = await world();
    const sessions = await findProjectSessions("elmwood-garden", host.store.listLocalPaths(), projectsDir);
    expect(sessions.map((session) => [session.sessionId, session.startedAt.slice(0, 10)])).toEqual([
      ["a1000000-0000-4000-8000-000000000001", "2026-02-10"],
      ["a1000000-0000-4000-8000-000000000002", "2026-03-05"],
      ["a1000000-0000-4000-8000-000000000003", "2026-04-01"],
    ]);
    expect((await findProjectSessions("seed-cli", host.store.listLocalPaths(), projectsDir)).map((s) => s.sessionId)).toEqual([
      "b2000000-0000-4000-8000-000000000001",
    ]);
    expect(await findProjectSessions("elmwood-garden", host.store.listLocalPaths(), join(projectsDir, "missing"))).toEqual([]);
  });
});

describe("what counts as a session", () => {
  it("is a top-level <id>.jsonl only, never what Claude Code keeps beside it, such as a run's oversized tool results", async () => {
    const { host, folder, projectsDir } = await world();
    const projectFolder = join(projectsDir, encodeClaudeFolder(folder));
    // What a headless run leaves even with --no-session-persistence: <uuid>/tool-results/<file>.
    const results = join(projectFolder, "d9000000-0000-4000-8000-000000000001", "tool-results");
    mkdirSync(results, { recursive: true });
    writeFileSync(join(results, "mcp-plugin_reverie_reverie-memory_draft_context-1.txt"), "{}\n");
    // A transcript-looking file inside it, and a folder named like a transcript, are not sessions either.
    transcript(join(projectFolder, "d9000000-0000-4000-8000-000000000001"), folder, "d9000000-0000-4000-8000-000000000002", "2026-02-11");
    mkdirSync(join(projectFolder, "d9000000-0000-4000-8000-000000000003.jsonl"), { recursive: true });
    writeFileSync(join(projectFolder, "notes.txt"), "not a transcript\n");
    const sessions = await findProjectSessions("elmwood-garden", host.store.listLocalPaths(), projectsDir);
    expect(sessions.map((session) => session.sessionId)).toEqual([
      "a1000000-0000-4000-8000-000000000001",
      "a1000000-0000-4000-8000-000000000002",
      "a1000000-0000-4000-8000-000000000003",
    ]);
  });
});

describe("the project dream, with the claude CLI stubbed", () => {
  it("walks the project's sessions oldest first, one at a time, with auto dream off, and records each", async () => {
    const { host, projectsDir, folder } = await world();
    expect(host.store.readSetting("dream.auto")).toBeUndefined();
    const { runClaude, runs } = stubClaude(host, { "a1000000-0000-4000-8000-000000000002": 2 });
    const lines: string[] = [];

    const result = await runProjectDream(host, "elmwood-garden", {
      projectsDir,
      claudePath: "/stub/claude",
      runClaude,
      pid: 4242,
      alive: () => true,
      onSession: (outcome, index, total) => lines.push(`${index + 1}/${total} ${outcome.outcome}`),
    });

    expect(result).toMatchObject({ ran: true, total: 3, queued: 2 });
    // Settled by what the run left, not by claude's exit code: proposed empty, then drafted.
    expect(lines).toEqual(["1/3 nothing", "2/3 drafted", "3/3 skipped:short"]);
    // The filter ran first: the short session never reached claude.
    expect(runs.map((run) => run.args[1]!.match(/session, ([\w-]+),/)?.[1])).toEqual([
      "a1000000-0000-4000-8000-000000000001",
      "a1000000-0000-4000-8000-000000000002",
    ]);
    // Its own folder (src) is gone from this machine, so it runs in the project's.
    expect(runs[0]!.cwd).toBe(folder);
    expect(runs.every((run) => run.env["REVERIE_DREAMING"] === "1")).toBe(true);

    const ledger = readDreamLedger(host.store);
    expect(ledger["a1000000-0000-4000-8000-000000000001"]?.outcome).toBe("nothing");
    expect(ledger["a1000000-0000-4000-8000-000000000002"]?.outcome).toBe("drafted");
    expect(ledger["a1000000-0000-4000-8000-000000000003"]?.outcome).toBe("skipped:short");
    expect(ledger["b2000000-0000-4000-8000-000000000001"]).toBeUndefined();

    // Sessions this run marked waiting are off the list again.
    expect(await coreTools.shared.readyForExtraction(host.ports)).toEqual([]);

    const state = readProjectDream(host.store, new Date(), () => true);
    expect(state.active).toBe(false);
    expect(state.run).toMatchObject({ project: "elmwood-garden", total: 3, done: 3, provider: "claude-cli", pid: 4242 });
    expect(state.run?.finishedAt).not.toBeNull();

    // Nothing left: a second run reads none.
    expect(await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", runClaude })).toMatchObject({ ran: true, total: 0 });
    expect(runs).toHaveLength(2);
  });

  it("records failed:incomplete, with claude's own words, when claude exits 0 and the session was not extracted, and reads it again next time", async () => {
    const { host, projectsDir } = await world();
    const said =
      "I queued 0 drafts. The page from memory_draft_context was too large (162,954 characters) and was saved to a file instead of being returned.";
    const runs: string[][] = [];
    const unread: ClaudeRunner = async (_claude, args) => {
      runs.push(args);
      return { code: 0, output: said };
    };
    const result = await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", runClaude: unread, alive: () => true });
    expect(result).toMatchObject({ ran: true, total: 3, queued: 0, failed: 2 });
    if (!result.ran) throw new Error("did not run");
    expect(result.outcomes.map((outcome) => outcome.outcome)).toEqual(["failed:incomplete", "failed:incomplete", "skipped:short"]);
    expect(result.lastFailure).toBe(said);
    expect(readDreamLedger(host.store)["a1000000-0000-4000-8000-000000000001"]).toMatchObject({ outcome: "failed:incomplete", via: "project" });
    // The run put the waiting list back as it was.
    expect(await coreTools.shared.readyForExtraction(host.ports)).toEqual([]);

    // Not settled: the next dream reads both again.
    expect((await pendingProjectSessions(host, "elmwood-garden", projectsDir)).map((session) => session.sessionId)).toEqual([
      "a1000000-0000-4000-8000-000000000001",
      "a1000000-0000-4000-8000-000000000002",
    ]);
  });

  it("reads again every session an older version recorded as ran, whether or not it was extracted", async () => {
    const { host, projectsDir } = await world();
    recordDream(host.store, "a1000000-0000-4000-8000-000000000001", "ran", new Date(), { via: "project" });
    recordDream(host.store, "a1000000-0000-4000-8000-000000000002", "ran", new Date(), { via: "auto" });
    expect((await pendingProjectSessions(host, "elmwood-garden", projectsDir)).map((session) => session.sessionId)).toEqual([
      "a1000000-0000-4000-8000-000000000001",
      "a1000000-0000-4000-8000-000000000002",
      "a1000000-0000-4000-8000-000000000003",
    ]);
    const { runClaude, runs } = stubClaude(host);
    expect(await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", runClaude })).toMatchObject({ ran: true, total: 3 });
    expect(runs).toHaveLength(2);
    expect(readDreamLedger(host.store)["a1000000-0000-4000-8000-000000000002"]?.outcome).toBe("nothing");
  });

  it("gives claude room for a page from an MCP tool", async () => {
    const { host, projectsDir } = await world();
    const { runClaude, runs } = stubClaude(host);
    await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", runClaude, env: {} });
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((run) => run.env["MAX_MCP_OUTPUT_TOKENS"] === "40000")).toBe(true);
  });

  it("reads a session again when its last dream failed, and leaves one that settled", async () => {
    const { host, projectsDir } = await world();
    recordDream(host.store, "a1000000-0000-4000-8000-000000000001", "failed:exit_1");
    recordDream(host.store, "a1000000-0000-4000-8000-000000000002", "drafted");
    const { runClaude, runs } = stubClaude(host);
    const result = await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", runClaude });
    expect(result).toMatchObject({ ran: true, total: 2 });
    expect(runs).toHaveLength(1);
  });

  it("refuses while another run is going, when the provider cannot run, and for a project that is not there", async () => {
    const { host, projectsDir } = await world();
    host.store.writeValue(PROJECT_DREAM_KEY, {
      project: "maple-street",
      pid: 999_999,
      provider: "claude-cli",
      total: 4,
      done: 1,
      queued: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
    });
    const { runClaude, runs } = stubClaude(host);
    expect(await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", runClaude, alive: () => true })).toEqual({
      ran: false,
      reason: "A dream is already running for maple-street. One runs at a time.",
    });
    expect(await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: null, runClaude, alive: () => false })).toMatchObject({
      ran: false,
      reason: expect.stringContaining("claude command was not found"),
    });
    expect(await runProjectDream(host, "nobody", { projectsDir, claudePath: "/stub/claude", runClaude })).toEqual({ ran: false, reason: "No project nobody." });
    expect(runs).toEqual([]);
  });
});

describe("the project dream with Ollama, against a fake local server", () => {
  it("drafts through the same gates, dated from the session, not from today", async () => {
    const answer = JSON.stringify({
      candidates: [
        {
          kind: "preference",
          title: "Lint before committing",
          body: "Run the linter before committing anything in the planner repository.",
          shelf: null,
          // The model dates it to the day it runs: brought back to the session.
          occurredOn: new Date().toISOString().slice(0, 10),
          quote: OWNER_RULE,
        },
      ],
      questions: [],
    });
    const requests: Array<{ messages: Array<{ content: string }> }> = [];
    const server = createServer((request: IncomingMessage, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString()));
      request.on("end", () => {
        requests.push(JSON.parse(body) as { messages: Array<{ content: string }> });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ model: "fake", message: { role: "assistant", content: answer }, done: true }));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const { host, projectsDir } = await world();
    host.store.writeSetting("dream.provider", "ollama");
    host.store.writeSetting("dream.ollamaUrl", url);
    host.store.writeSetting("dream.ollamaModel", "llama3.2");

    const result = await runProjectDream(host, "seed-cli", { projectsDir });
    expect(result).toMatchObject({ ran: true, total: 1, queued: 1 });
    expect(requests[0]!.messages[1]!.content).toContain("Session date: 2026-02-01");
    expect(requests[0]!.messages[1]!.content).toContain(", 2026-02-01] ");
    const pending = host.store.listProposals("pending");
    expect(pending).toHaveLength(1);
    expect((pending[0]!.payload as { occurredOn: string }).occurredOn).toBe("2026-02-01");
    expect(readProjectDream(host.store).run).toMatchObject({ project: "seed-cli", provider: "ollama", done: 1, queued: 1 });
  });
});

describe("the project routes", () => {
  it("say how many sessions a dream would read, with which provider, and whether it can run", async () => {
    const { host, projectsDir } = await world();
    const app = createApp(host, { projectDream: { projectsDir, claudePath: "/stub/claude" } });
    expect(await (await app.request("/host/projects/elmwood-garden/dream")).json()).toMatchObject({
      project: "elmwood-garden",
      provider: "claude-cli",
      problem: null,
      sessions: 3,
      run: null,
      active: false,
    });
    expect((await app.request("/host/projects/nobody/dream")).status).toBe(404);

    // An Ollama URL that is not on this machine (written past the settings route, which refuses it).
    host.store.writeSetting("dream.provider", "ollama");
    host.store.writeSetting("dream.ollamaUrl", "http://models.example.test:11434");
    host.store.writeSetting("dream.ollamaModel", "llama3.2");
    const remote = (await (await app.request("/host/projects/elmwood-garden/dream")).json()) as { problem: string };
    expect(remote.problem).toContain("must be on this machine");
    const refused = await app.request("/host/projects/elmwood-garden/dream", { ...JSON_POST, body: "{}" });
    expect(refused.status).toBe(400);
  });

  it("start one detached run at a time, by JSON post only, and report its progress", async () => {
    const { host, projectsDir } = await world();
    const launched: string[][] = [];
    let alive = true;
    const app = createApp(host, {
      projectDream: {
        projectsDir,
        claudePath: "/stub/claude",
        alive: () => alive,
        launch: (args) => {
          launched.push(args);
          return 5151;
        },
      },
    });

    expect((await app.request("/host/projects/elmwood-garden/dream", { method: "POST" })).status).toBe(415);
    const started = await app.request("/host/projects/elmwood-garden/dream", { ...JSON_POST, body: "{}" });
    expect(started.status).toBe(202);
    expect(await started.json()).toMatchObject({ started: true, sessions: 3, active: true, run: { project: "elmwood-garden", pid: 5151, total: 3, done: 0 } });
    expect(launched).toEqual([["--project", "elmwood-garden"]]);

    const second = await app.request("/host/projects/maple-street/dream", { ...JSON_POST, body: "{}" });
    expect(second.status).toBe(409);
    expect(launched).toHaveLength(1);
    expect(await (await app.request("/host/dream/project")).json()).toMatchObject({ active: true, run: { project: "elmwood-garden" } });

    // The process ends: the slot is free again.
    alive = false;
    expect(await (await app.request("/host/dream/project")).json()).toMatchObject({ active: false });
    expect((await app.request("/host/projects/maple-street/dream", { ...JSON_POST, body: "{}" })).status).toBe(202);
  });

  it("say so when the host has no launcher", async () => {
    const { host, projectsDir } = await world();
    const app = createApp(host, { projectDream: { projectsDir, claudePath: "/stub/claude" } });
    expect((await app.request("/host/projects/elmwood-garden/dream", { ...JSON_POST, body: "{}" })).status).toBe(503);
  });

  it("delete a project by JSON post, through the registry and its audit, with its folders", async () => {
    const { host, folder } = await world();
    const app = createApp(host);
    expect((await app.request("/host/projects/maple-street/delete", { method: "POST" })).status).toBe(415);

    const answer = await app.request("/host/projects/elmwood-garden/delete", { ...JSON_POST, body: "{}" });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({
      ok: true,
      deleted: {
        slug: "elmwood-garden",
        folders: [folder],
        unlinked: 0,
        shelf: { name: "WRK/ELM", removed: true },
        tag: { name: "elmwood-garden", removed: true },
      },
    });
    expect(await host.silo.project.count({ where: { slug: "elmwood-garden" } })).toBe(0);
    expect(host.store.listLocalPaths("elmwood-garden")).toEqual([]);
    expect(host.store.listLocalPaths().map((entry) => entry.project).sort()).toEqual(["maple-street", "seed-cli"]);
    expect(auditText(host)).toContain("memory.set_projects");
    expect(auditText(host)).not.toContain(folder);

    expect((await app.request("/host/projects/elmwood-garden/delete", { ...JSON_POST, body: "{}" })).status).toBe(404);
  });
});

/** What a signed out claude says, as the owner's run wrote it. Invented wording in the same shape. */
const SIGNED_OUT_ANSWER =
  "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs";

const signedIn = async () => true;

describe("a project dream that fails says why", () => {
  it("records the provider's own words, counts the failure, and returns it from GET /host/dream/project", async () => {
    const { host, projectsDir } = await world();
    const runClaude: ClaudeRunner = async () => ({ code: 2, output: `Error: the planner MCP server ${"x".repeat(400)} did not answer` });
    const result = await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", runClaude, claudeSignedIn: signedIn, pid: 4343 });
    expect(result).toMatchObject({ ran: true, total: 3, failed: 2 });

    const ledger = readDreamLedger(host.store);
    const entry = ledger["a1000000-0000-4000-8000-000000000001"]!;
    expect(entry).toMatchObject({ outcome: "failed:exit_2", via: "project" });
    expect(entry.reason).toMatch(/^The claude command stopped with exit code 2: Error: the planner MCP server x+/);
    expect(entry.reason!.length).toBeLessThanOrEqual(DREAM_REASON_MAX);
    expect(entry.reason!.endsWith("...")).toBe(true);

    const app = createApp(host, { projectDream: { projectsDir, claudePath: "/stub/claude", claudeSignedIn: signedIn, alive: () => false } });
    const state = (await (await app.request("/host/dream/project")).json()) as { run: Record<string, unknown>; active: boolean };
    expect(state.active).toBe(false);
    expect(state.run).toMatchObject({ project: "elmwood-garden", total: 3, done: 3, queued: 0, failed: 2, lastFailure: entry.reason, error: null });

    // Failed sessions are read again by the next dream.
    expect((await pendingProjectSessions(host, "elmwood-garden", projectsDir)).map((session) => session.sessionId)).toEqual([
      "a1000000-0000-4000-8000-000000000001",
      "a1000000-0000-4000-8000-000000000002",
    ]);
  });

  it("maps a sign-in failure at run time to the sign-in message, and stops there with the rest still to dream", async () => {
    const { host, projectsDir } = await world();
    const runs: string[][] = [];
    const runClaude: ClaudeRunner = async (_claude, args) => {
      runs.push(args);
      return { code: 1, output: SIGNED_OUT_ANSWER };
    };
    const result = await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", runClaude, claudeSignedIn: signedIn });
    expect(result).toMatchObject({ ran: true, total: 3, failed: 1, lastFailure: CLAUDE_SIGNED_OUT });
    expect(runs).toHaveLength(1);
    expect(readProjectDream(host.store, new Date(), () => false).run).toMatchObject({
      done: 1,
      total: 3,
      failed: 1,
      lastFailure: CLAUDE_SIGNED_OUT,
      error: CLAUDE_SIGNED_OUT,
    });
    expect(readDreamLedger(host.store)["a1000000-0000-4000-8000-000000000001"]).toMatchObject({ outcome: "failed:exit_1", reason: CLAUDE_SIGNED_OUT });

    // Once signed in, the same session is picked up again.
    const ok = stubClaude(host).runClaude;
    expect(await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", runClaude: ok, claudeSignedIn: signedIn })).toMatchObject({
      ran: true,
      total: 3,
      failed: 0,
    });
  });

  it("says why a claude run failed, in words", () => {
    expect(claudeFailureReason({ code: 1, output: SIGNED_OUT_ANSWER })).toBe(CLAUDE_SIGNED_OUT);
    expect(claudeFailureReason({ code: 1, output: "Invalid API key · Please run /login" })).toBe(CLAUDE_SIGNED_OUT);
    expect(claudeFailureReason({ code: 143, timedOut: true })).toBe("The claude command took longer than 15 minutes and was stopped.");
    expect(claudeFailureReason({ code: 1, error: "spawn /stub/claude ENOENT" })).toBe("The claude command stopped with exit code 1: spawn /stub/claude ENOENT");
    expect(claudeFailureReason({ code: 3 })).toBe("The claude command stopped with exit code 3 and said nothing.");
  });

  it("ends the run the host claimed, saying why, when the provider cannot run in the dream's own process", async () => {
    const { host, projectsDir } = await world();
    host.store.writeValue(PROJECT_DREAM_KEY, {
      project: "elmwood-garden",
      pid: 6161,
      provider: "claude-cli",
      total: 3,
      done: 0,
      queued: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
    });
    const result = await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", claudeSignedIn: async () => false, pid: 6161 });
    expect(result).toEqual({ ran: false, reason: CLAUDE_SIGNED_OUT });
    const run = readProjectDream(host.store, new Date(), () => false).run!;
    expect(run.error).toBe(CLAUDE_SIGNED_OUT);
    expect(run.finishedAt).not.toBeNull();
  });
});

describe("checking the claude CLI is signed in before a dream", () => {
  it("reads claude auth status's JSON", () => {
    expect(parseAuthStatus('{\n  "loggedIn": false,\n  "authMethod": "none"\n}\n')).toBe(false);
    expect(parseAuthStatus('{"loggedIn": true, "authMethod": "claude.ai"}')).toBe(true);
    expect(parseAuthStatus("Usage: claude auth [command]")).toBeNull();
  });

  it("flags a signed out claude, and passes with a token in the dream's env or when it cannot tell", async () => {
    const { host, projectsDir } = await world();
    const settings = readDreamSettings(host.store);
    const asked: Array<{ claude: string; env: NodeJS.ProcessEnv }> = [];
    const signedOut = async (claude: string, env: NodeJS.ProcessEnv) => {
      asked.push({ claude, env });
      return false;
    };
    expect(await providerProblem(host, settings, {}, { claudePath: "/stub/claude", signedIn: signedOut })).toBe(CLAUDE_SIGNED_OUT);
    expect(CLAUDE_SIGNED_OUT).toBe(
      "The claude command is not signed in, so the Claude CLI provider cannot run. Run claude auth login in a terminal, then try again.",
    );
    expect(asked).toEqual([{ claude: "/stub/claude", env: {} }]);

    expect(await providerProblem(host, settings, { CLAUDE_CODE_OAUTH_TOKEN: "invented-token" }, { claudePath: "/stub/claude", signedIn: signedOut })).toBeNull();
    expect(await providerProblem(host, settings, { ANTHROPIC_API_KEY: "invented-key" }, { claudePath: "/stub/claude", signedIn: signedOut })).toBeNull();
    expect(asked).toHaveLength(1);
    expect(await providerProblem(host, settings, {}, { claudePath: "/stub/claude", signedIn: async () => true })).toBeNull();
    expect(await providerProblem(host, settings, {}, { claudePath: "/stub/claude", signedIn: async () => null })).toBeNull();

    // The confirm dialog reads it from the preview, and a start is refused.
    const app = createApp(host, { projectDream: { projectsDir, claudePath: "/stub/claude", claudeSignedIn: async () => false, launch: () => 7171 } });
    expect(await (await app.request("/host/projects/elmwood-garden/dream")).json()).toMatchObject({ problem: CLAUDE_SIGNED_OUT, sessions: 3 });
    const refused = await app.request("/host/projects/elmwood-garden/dream", { ...JSON_POST, body: "{}" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: CLAUDE_SIGNED_OUT });
  });
});

describe("a dream run's own transcripts", () => {
  /** An invented transcript of a dream run: its first owner turn is the dream prompt. */
  function dreamTranscript(projectsDir: string, cwd: string, sessionId: string): void {
    const folder = join(projectsDir, encodeClaudeFolder(cwd));
    mkdirSync(folder, { recursive: true });
    const lines = [
      { type: "user", cwd, sessionId, message: { role: "user", content: claudeDreamPrompt("a1000000-0000-4000-8000-000000000001") }, timestamp: "2026-12-20T10:00:00.000Z" },
      {
        type: "assistant",
        cwd,
        sessionId,
        message: { role: "assistant", content: [{ type: "text", text: SIGNED_OUT_ANSWER }] },
        timestamp: "2026-12-20T10:00:01.000Z",
      },
    ];
    writeFileSync(join(folder, `${sessionId}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  }

  it("are never taken for a project's sessions: by the prompt they open with, or by a recorded run id", async () => {
    const { host, projectsDir, folder } = await world();
    dreamTranscript(projectsDir, folder, "d4000000-0000-4000-8000-000000000001");
    // One a run was started under, whatever it opens with.
    transcript(projectsDir, folder, "d4000000-0000-4000-8000-000000000002", "2026-12-21");
    recordDreamRun(host.store, "d4000000-0000-4000-8000-000000000002");

    const all = await findProjectSessions("elmwood-garden", host.store.listLocalPaths(), projectsDir);
    expect(all.map((session) => session.sessionId)).not.toContain("d4000000-0000-4000-8000-000000000001");
    expect(all.map((session) => session.sessionId)).toContain("d4000000-0000-4000-8000-000000000002");

    const pending = await pendingProjectSessions(host, "elmwood-garden", projectsDir);
    expect(pending.map((session) => session.sessionId)).toEqual([
      "a1000000-0000-4000-8000-000000000001",
      "a1000000-0000-4000-8000-000000000002",
      "a1000000-0000-4000-8000-000000000003",
    ]);
    const app = createApp(host, { projectDream: { projectsDir, claudePath: "/stub/claude", claudeSignedIn: signedIn } });
    expect(await (await app.request("/host/projects/elmwood-garden/dream")).json()).toMatchObject({ sessions: 3 });
  });
});

describe("Dream all", () => {
  const MAPLE = "c3000000-0000-4000-8000-000000000001";
  const SEED = "b2000000-0000-4000-8000-000000000001";
  const ELM = ["a1000000-0000-4000-8000-000000000001", "a1000000-0000-4000-8000-000000000002", "a1000000-0000-4000-8000-000000000003"];

  it("previews the projects with sessions not dreamed yet and the sessions across them, leaving archived projects out", async () => {
    const { host, projectsDir } = await world();
    recordDream(host.store, ELM[1]!, "drafted");
    const app = createApp(host, { projectDream: { projectsDir, claudePath: "/stub/claude", claudeSignedIn: signedIn } });
    expect(await (await app.request("/host/dream/all")).json()).toMatchObject({
      provider: "claude-cli",
      problem: null,
      projects: 3,
      sessions: 4,
      run: null,
      active: false,
    });

    await host.api.invoke("memory.set_projects", { action: "archive", slug: "seed-cli" });
    expect(await (await app.request("/host/dream/all")).json()).toMatchObject({ projects: 2, sessions: 3 });
  });

  it("says the claude command is signed out in the preview, and refuses to start", async () => {
    const { host, projectsDir } = await world();
    const launched: string[][] = [];
    const app = createApp(host, {
      projectDream: { projectsDir, claudePath: "/stub/claude", claudeSignedIn: async () => false, launch: (args) => (launched.push(args), 8181) },
    });
    expect(await (await app.request("/host/dream/all")).json()).toMatchObject({ problem: CLAUDE_SIGNED_OUT, projects: 3, sessions: 5 });
    const refused = await app.request("/host/dream/all", { ...JSON_POST, body: "{}" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: CLAUDE_SIGNED_OUT });
    expect(launched).toEqual([]);
  });

  it("starts one detached run by JSON post, in the one slot a project dream uses too", async () => {
    const { host, projectsDir } = await world();
    const launched: string[][] = [];
    let alive = true;
    const app = createApp(host, {
      projectDream: {
        projectsDir,
        claudePath: "/stub/claude",
        claudeSignedIn: signedIn,
        alive: () => alive,
        launch: (args) => {
          launched.push(args);
          return 9191;
        },
      },
    });

    // A project dream holds the slot: Dream all is refused, saying who holds it.
    expect((await app.request("/host/projects/maple-street/dream", { ...JSON_POST, body: "{}" })).status).toBe(202);
    expect((await app.request("/host/dream/all", { method: "POST" })).status).toBe(415);
    const held = await app.request("/host/dream/all", { ...JSON_POST, body: "{}" });
    expect(held.status).toBe(409);
    expect(await held.json()).toMatchObject({ error: "A dream is already running for maple-street. One runs at a time." });
    expect(launched).toEqual([["--project", "maple-street"]]);

    alive = false;
    const started = await app.request("/host/dream/all", { ...JSON_POST, body: "{}" });
    expect(started.status).toBe(202);
    alive = true;
    expect(await started.json()).toMatchObject({
      started: true,
      sessions: 5,
      projects: 3,
      run: { kind: "all", project: "maple-street", projects: 3, total: 5, done: 0, pid: 9191 },
    });
    expect(launched.at(-1)).toEqual(["--all"]);

    // Dream all holds it now: a project dream is refused.
    const second = await app.request("/host/projects/elmwood-garden/dream", { ...JSON_POST, body: "{}" });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: "Dream all is running over every project. One dream runs at a time." });
    expect((await app.request("/host/dream/all", { ...JSON_POST, body: "{}" })).status).toBe(409);
    expect(launched).toHaveLength(2);
  });

  it("walks project by project, the oldest pending session's project first, each project's sessions oldest first, and records the run", async () => {
    const { host, dir, projectsDir } = await world();
    const { runClaude, runs } = stubClaude(host);
    const lines: string[] = [];
    const seen: unknown[] = [];
    const result = await runAllDream(host, {
      projectsDir,
      claudePath: "/stub/claude",
      claudeSignedIn: signedIn,
      runClaude,
      pid: 5252,
      alive: () => true,
      onSession: (outcome, index, total, project) => {
        lines.push(`${index + 1}/${total} ${project} ${outcome.session} ${outcome.outcome}`);
        seen.push(readProjectDream(host.store, new Date(), () => true).run);
      },
    });
    expect(lines).toEqual([
      `1/5 maple-street ${MAPLE} nothing`,
      `2/5 seed-cli ${SEED} nothing`,
      `3/5 elmwood-garden ${ELM[0]} nothing`,
      `4/5 elmwood-garden ${ELM[1]} nothing`,
      `5/5 elmwood-garden ${ELM[2]} skipped:short`,
    ]);
    expect(runs).toHaveLength(4);
    expect(result).toMatchObject({ ran: true, total: 5, projects: 3, failed: 0, stopped: null });
    // While it runs, the record names the project being read.
    expect(seen[1]).toMatchObject({ kind: "all", project: "seed-cli", done: 2, total: 5, projects: 3 });

    const state = readProjectDream(host.store, new Date(), () => true);
    expect(state.active).toBe(false);
    expect(state.run).toMatchObject({
      kind: "all",
      project: "elmwood-garden",
      projects: 3,
      total: 5,
      done: 5,
      queued: 0,
      failed: 0,
      lastFailure: null,
      error: null,
      pid: 5252,
    });
    expect(state.run?.finishedAt).not.toBeNull();
    expect(readDreamLedger(host.store)[SEED]).toMatchObject({ outcome: "nothing", via: "project" });

    // Run again: only what is new or failed since is read.
    transcript(projectsDir, join(dir, "code", "maple-street"), "c3000000-0000-4000-8000-000000000002", "2026-12-01");
    const again = await runAllDream(host, { projectsDir, claudePath: "/stub/claude", claudeSignedIn: signedIn, runClaude });
    expect(again).toMatchObject({ ran: true, total: 1, projects: 1 });
    expect(again.ran && again.outcomes.map((outcome) => outcome.session)).toEqual(["c3000000-0000-4000-8000-000000000002"]);
    expect(runs).toHaveLength(5);
  });

  it("stops the whole run on a sign-in failure, and says why", async () => {
    const { host, projectsDir } = await world();
    const runs: string[][] = [];
    const runClaude: ClaudeRunner = async (_claude, args) => {
      runs.push(args);
      return { code: 1, output: SIGNED_OUT_ANSWER };
    };
    const result = await runAllDream(host, { projectsDir, claudePath: "/stub/claude", claudeSignedIn: signedIn, runClaude });
    expect(result).toMatchObject({ ran: true, total: 5, failed: 1, lastFailure: CLAUDE_SIGNED_OUT, stopped: CLAUDE_SIGNED_OUT });
    expect(runs).toHaveLength(1);
    expect(readProjectDream(host.store, new Date(), () => false).run).toMatchObject({
      kind: "all",
      project: "maple-street",
      done: 1,
      total: 5,
      failed: 1,
      lastFailure: CLAUDE_SIGNED_OUT,
      error: CLAUDE_SIGNED_OUT,
    });
  });

  it("ends the run the host claimed when the provider cannot run, and refuses while a project dream holds the slot", async () => {
    const { host, projectsDir } = await world();
    host.store.writeValue(PROJECT_DREAM_KEY, {
      kind: "all",
      project: "maple-street",
      projects: 3,
      pid: 6262,
      provider: "claude-cli",
      total: 5,
      done: 0,
      queued: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
    });
    expect(await runAllDream(host, { projectsDir, claudePath: "/stub/claude", claudeSignedIn: async () => false, pid: 6262 })).toEqual({
      ran: false,
      reason: CLAUDE_SIGNED_OUT,
    });
    expect(readProjectDream(host.store, new Date(), () => false).run).toMatchObject({ kind: "all", error: CLAUDE_SIGNED_OUT });

    host.store.writeValue(PROJECT_DREAM_KEY, {
      project: "seed-cli",
      pid: 6363,
      provider: "claude-cli",
      total: 1,
      done: 0,
      queued: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
    });
    const { runClaude, runs } = stubClaude(host);
    expect(await runAllDream(host, { projectsDir, claudePath: "/stub/claude", claudeSignedIn: signedIn, runClaude, alive: () => true })).toEqual({
      ran: false,
      reason: "A dream is already running for seed-cli. One runs at a time.",
    });
    expect(runs).toEqual([]);
  });

  it("skips a project deleted before the run reaches it", async () => {
    const { host, projectsDir } = await world();
    const lines: string[] = [];
    // While the first project's session is read, the owner deletes the next one.
    const runClaude: ClaudeRunner = async (_claude, args) => {
      if (args[1]!.includes(MAPLE)) await host.api.invoke("memory.set_projects", { action: "delete", slug: "seed-cli", confirmedByUser: true });
      return { code: 0 };
    };
    const result = await runAllDream(host, {
      projectsDir,
      claudePath: "/stub/claude",
      claudeSignedIn: signedIn,
      runClaude,
      onSession: (_outcome, index, total, project) => lines.push(`${index + 1}/${total} ${project}`),
    });
    expect(lines).toEqual(["1/5 maple-street", "2/4 elmwood-garden", "3/4 elmwood-garden", "4/4 elmwood-garden"]);
    expect(result).toMatchObject({ ran: true, total: 4, projects: 2 });
    expect(readProjectDream(host.store, new Date(), () => false).run).toMatchObject({ total: 4, projects: 2, done: 4 });
  });

  it("holds back a delete of the project it is reading, and lets the others go", async () => {
    const { host } = await world();
    host.store.writeValue(PROJECT_DREAM_KEY, {
      kind: "all",
      project: "elmwood-garden",
      projects: 3,
      pid: 7272,
      provider: "claude-cli",
      total: 5,
      done: 2,
      queued: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
    });
    const app = createApp(host, { projectDream: { alive: () => true } });
    const refused = await app.request("/host/projects/elmwood-garden/delete", { ...JSON_POST, body: "{}" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      ok: false,
      error: { code: "conflict", message: "Dream all is reading this project's sessions now. Delete it once Dream all has moved on or ended." },
    });
    expect(await host.silo.project.count({ where: { slug: "elmwood-garden" } })).toBe(1);
    expect((await app.request("/host/projects/maple-street/delete", { ...JSON_POST, body: "{}" })).status).toBe(200);
  });
});

/** What claude -p --output-format json prints: one object with the answer and the cost. */
function jsonAnswer(result: string, cost: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "result", subtype: "success", is_error: false, result, total_cost_usd: cost, session_id: "x", ...extra });
}

describe("what a dream costs", () => {
  it("runs claude with --output-format json", () => {
    const args = claudeDreamArgs("a1000000-0000-4000-8000-000000000001", "run-1");
    expect(args.slice(args.indexOf("--output-format"), args.indexOf("--output-format") + 2)).toEqual(["--output-format", "json"]);
  });

  it("reads the answer and total_cost_usd from the JSON, and leaves text it cannot parse alone", () => {
    expect(parseClaudeJson(jsonAnswer("Queued 2 drafts.", 0.42))).toEqual({ result: "Queued 2 drafts.", costUsd: 0.42 });
    expect(parseClaudeJson("Queued 2 drafts.")).toBeNull();
    expect(parseClaudeJson('{"result": "cut sh')).toBeNull();
    expect(parseClaudeJson(JSON.stringify({ result: "No cost said." }))).toEqual({ result: "No cost said.", costUsd: null });

    const stdout = jsonAnswer("I stopped: the page was saved to a file I cannot read.", 0.31);
    const { view, costUsd } = claudeAnswerView({ code: 0, stdout, output: `${stdout}\nwarning on stderr` });
    expect(costUsd).toBe(0.31);
    expect(view.stdout).toBe("I stopped: the page was saved to a file I cannot read.");
    expect(view.output).toBe("I stopped: the page was saved to a file I cannot read.\nwarning on stderr");
  });

  it("keeps the readable reason rules on the JSON answer: a sign-in failure is said as one", async () => {
    const { host, projectsDir } = await world();
    const runClaude: ClaudeRunner = async () => {
      const stdout = jsonAnswer("Invalid API key. Please run /login", 0, { is_error: true });
      return { code: 1, stdout, output: stdout };
    };
    const result = await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", runClaude, alive: () => true });
    expect(result).toMatchObject({ ran: true, lastFailure: CLAUDE_SIGNED_OUT });
  });

  it("adds each session's cost to the run record and to its ledger entry", async () => {
    const { host, projectsDir } = await world();
    const costs: Record<string, number> = {
      "a1000000-0000-4000-8000-000000000001": 0.5,
      "a1000000-0000-4000-8000-000000000002": 1.25,
    };
    const runClaude: ClaudeRunner = async (_claude, args) => {
      const session = promptSession(args);
      host.store.propose({ tool: "memory.remember", payload: { invented: true }, summary: "Invented draft" });
      await coreTools.shared.clearReadyForExtraction(host.ports, session);
      const stdout = jsonAnswer("Queued 1 draft.", costs[session] ?? 0);
      return { code: 0, stdout, output: stdout };
    };
    const result = await runProjectDream(host, "elmwood-garden", { projectsDir, claudePath: "/stub/claude", runClaude, alive: () => true });
    expect(result).toMatchObject({ ran: true, queued: 2, costUsd: 1.75 });
    expect(readProjectDream(host.store).run).toMatchObject({ done: 3, queued: 2, costUsd: 1.75 });
    const ledger = readDreamLedger(host.store);
    expect(ledger["a1000000-0000-4000-8000-000000000001"]).toMatchObject({ outcome: "drafted", costUsd: 0.5 });
    expect(ledger["a1000000-0000-4000-8000-000000000002"]).toMatchObject({ outcome: "drafted", costUsd: 1.25 });
    // The short session never reached claude, so it cost nothing and says nothing.
    expect(ledger["a1000000-0000-4000-8000-000000000003"]?.costUsd).toBeUndefined();
    expect(averageSessionCost(ledger)).toEqual({ perSessionUsd: 0.875, basedOn: 2 });
  });

  it("averages past costs for the estimate, with a starting value before any", () => {
    expect(averageSessionCost({})).toEqual({ perSessionUsd: DEFAULT_SESSION_COST_USD, basedOn: 0 });
    expect(DEFAULT_SESSION_COST_USD).toBe(0.65);
    expect(
      averageSessionCost({
        a: { at: "2026-01-01T00:00:00.000Z", outcome: "drafted", costUsd: 1 },
        b: { at: "2026-01-02T00:00:00.000Z", outcome: "nothing", costUsd: 2 },
        c: { at: "2026-01-03T00:00:00.000Z", outcome: "skipped:short" },
      }),
    ).toEqual({ perSessionUsd: 1.5, basedOn: 2 });
  });

  it("shows the estimate before a dream and before Dream all: sessions times the average, local for Ollama", async () => {
    const { host, projectsDir } = await world();
    const app = createApp(host, { projectDream: { projectsDir, claudePath: "/stub/claude" } });
    expect(await (await app.request("/host/projects/elmwood-garden/dream")).json()).toMatchObject({
      sessions: 3,
      estimate: { local: false, perSessionUsd: 0.65, basedOn: 0, totalUsd: expect.closeTo(1.95, 6) },
    });
    recordDream(host.store, "older-session", "drafted", new Date(), { via: "project", costUsd: 2 });
    const all = (await (await app.request("/host/dream/all")).json()) as { sessions: number; estimate: Record<string, unknown> };
    expect(all.estimate).toMatchObject({ local: false, perSessionUsd: 2, basedOn: 1, totalUsd: all.sessions * 2 });

    host.store.writeSetting("dream.provider", "ollama");
    expect(await (await app.request("/host/projects/elmwood-garden/dream")).json()).toMatchObject({
      estimate: { local: true, perSessionUsd: 0, totalUsd: 0 },
    });
  });
});
