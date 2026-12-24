import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { tools as coreTools } from "@reverie/core";

import {
  PROJECT_DREAM_KEY,
  encodeClaudeFolder,
  findProjectSessions,
  readDreamLedger,
  readProjectDream,
  recordDream,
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

function stubClaude(): { runClaude: ClaudeRunner; runs: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }> } {
  const runs: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  return {
    runs,
    runClaude: async (_claude, args, options) => {
      runs.push({ args, cwd: options.cwd, env: options.env });
      return { code: 0 };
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

describe("the project dream, with the claude CLI stubbed", () => {
  it("walks the project's sessions oldest first, one at a time, with auto dream off, and records each", async () => {
    const { host, projectsDir, folder } = await world();
    expect(host.store.readSetting("dream.auto")).toBeUndefined();
    const { runClaude, runs } = stubClaude();
    const lines: string[] = [];

    const result = await runProjectDream(host, "elmwood-garden", {
      projectsDir,
      claudePath: "/stub/claude",
      runClaude,
      pid: 4242,
      alive: () => true,
      onSession: (outcome, index, total) => lines.push(`${index + 1}/${total} ${outcome.outcome}`),
    });

    expect(result).toMatchObject({ ran: true, total: 3 });
    expect(lines).toEqual(["1/3 ran", "2/3 ran", "3/3 skipped:short"]);
    // The filter ran first: the short session never reached claude.
    expect(runs.map((run) => run.args[1]!.match(/session, ([\w-]+),/)?.[1])).toEqual([
      "a1000000-0000-4000-8000-000000000001",
      "a1000000-0000-4000-8000-000000000002",
    ]);
    // Its own folder (src) is gone from this machine, so it runs in the project's.
    expect(runs[0]!.cwd).toBe(folder);
    expect(runs.every((run) => run.env["REVERIE_DREAMING"] === "1")).toBe(true);

    const ledger = readDreamLedger(host.store);
    expect(ledger["a1000000-0000-4000-8000-000000000001"]?.outcome).toBe("ran");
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

  it("reads a session again when its last dream failed, and leaves one that settled", async () => {
    const { host, projectsDir } = await world();
    recordDream(host.store, "a1000000-0000-4000-8000-000000000001", "failed:exit_1");
    recordDream(host.store, "a1000000-0000-4000-8000-000000000002", "drafted");
    const { runClaude, runs } = stubClaude();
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
    const { runClaude, runs } = stubClaude();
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
