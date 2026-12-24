import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { tools as coreTools } from "@reverie/core";

import {
  DREAMING_ENV,
  DREAM_MIN_OWNER_TURNS,
  DREAM_MIN_TURNS,
  assessSession,
  claimDream,
  CLAUDE_SIGNED_OUT,
  claudeDreamArgs,
  claudeDreamPrompt,
  dreamRunIds,
  recordDreamRun,
  isDreaming,
  parseDraftAnswer,
  readDreamLedger,
  readDreamSettingsFile,
  runAutoDream,
  transcriptFolder,
  type ClaudeRunner,
  type FilterTurn,
} from "../src/dream/index.js";
import type { MiniHost } from "../src/host.js";
import { createApp } from "../src/server.js";
import { throwawayDir, throwawayHost } from "./harness.js";

/**
 * Auto dream: the settings routes, the cheap filter, the loop guard flag,
 * and both providers. The claude CLI is never run (a stub stands in for the
 * spawn) and Ollama is a fake HTTP server on 127.0.0.1 that this test starts.
 * The transcripts and every name in them are invented.
 */

const JSON_POST = { method: "POST", headers: { "content-type": "application/json" } } as const;

const OWNER_RULE = "Always run the linter before you commit anything in this repo.";

function turns(owner: string[], assistant = "Understood."): FilterTurn[] {
  return owner.flatMap((text) => [
    { role: "user" as const, text },
    { role: "assistant" as const, text: assistant },
  ]);
}

/** An invented Claude Code transcript: JSON Lines, with cwd on each line as Claude Code writes it. */
function writeTranscript(path: string, cwd: string, ownerTurns: string[]): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const lines: unknown[] = [];
  let minute = 10;
  for (const text of ownerTurns) {
    lines.push({ type: "user", cwd, message: { role: "user", content: text }, timestamp: `2026-11-21T18:${minute}:00.000Z` });
    lines.push({
      type: "assistant",
      cwd,
      message: { role: "assistant", content: [{ type: "text", text: "Noted, I will do that." }] },
      timestamp: `2026-11-21T18:${minute}:30.000Z`,
    });
    minute += 1;
  }
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

const LONG_SESSION = [
  "Can you look at the failing test in the garden planner?",
  "That fixed it, thanks.",
  OWNER_RULE,
  "Now rename the helper to plotWidth.",
];

interface World {
  host: MiniHost;
  dir: string;
  project: string;
  sessionId: string;
}

const hosts: MiniHost[] = [];
const servers: Server[] = [];

afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()!.close();
  while (servers.length > 0) await new Promise((resolve) => servers.pop()!.close(resolve));
});

/** A library with a registered project, and one finished session in it waiting for extraction. */
async function world(options: { ownerTurns?: string[]; registered?: boolean } = {}): Promise<World> {
  const dir = throwawayDir();
  const host = await throwawayHost({ dir });
  hosts.push(host);
  const project = join(dir, "elmwood-garden");
  mkdirSync(project);
  if (options.registered !== false) {
    await host.api.invoke("memory.set_projects", { action: "create", slug: "elmwood-garden", name: "Elmwood Garden", folders: [project] });
  }
  const sessionId = "4b2e7c1d-9a8f-4e6d-b5c4-3a2b1c0d9e8f";
  const transcript = join(dir, "transcripts", `${sessionId}.jsonl`);
  writeTranscript(transcript, project, options.ownerTurns ?? LONG_SESSION);
  await host.publish("host.session.ended", { sessionId, transcriptPath: transcript });
  return { host, dir, project, sessionId };
}

function turnOn(host: MiniHost, settings: Record<string, unknown>): void {
  host.store.writeSetting("dream.auto", true);
  for (const [key, value] of Object.entries(settings)) host.store.writeSetting(`dream.${key}`, value);
}

/** A fake Ollama on 127.0.0.1: answers /api/chat with whatever content the test gives. */
async function fakeOllama(content: string): Promise<{ url: string; requests: Array<Record<string, unknown>> }> {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer((request: IncomingMessage, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      requests.push({ path: request.url, ...(JSON.parse(body) as Record<string, unknown>) });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ model: "fake", message: { role: "assistant", content }, done: true }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

describe("the auto dream settings routes", () => {
  it("start off, with Claude CLI as the provider and Ollama's default local endpoint", async () => {
    const host = await throwawayHost();
    hosts.push(host);
    const app = createApp(host);
    expect(await (await app.request("/host/dream")).json()).toEqual({
      auto: false,
      provider: "claude-cli",
      ollamaUrl: "http://127.0.0.1:11434",
      ollamaModel: null,
      lastAutoFailure: null,
    });
    expect(readDreamSettingsFile(host.hostPath).auto).toBe(false);
  });

  it("take a JSON post only, keep what they are given, and refuse a bad value or a remote endpoint", async () => {
    const host = await throwawayHost();
    hosts.push(host);
    const app = createApp(host);

    const form = await app.request("/host/dream/settings", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "auto=true",
    });
    expect(form.status).toBe(415);

    const on = await app.request("/host/dream/settings", {
      ...JSON_POST,
      body: JSON.stringify({ auto: true, provider: "ollama", ollamaModel: "llama3.2" }),
    });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ auto: true, provider: "ollama", ollamaModel: "llama3.2" });
    expect(readDreamSettingsFile(host.hostPath)).toMatchObject({ auto: true, provider: "ollama" });

    for (const body of [{ auto: "yes" }, { provider: "openai" }, { ollamaUrl: "http://models.example.test:11434" }, { colour: "red" }]) {
      const refused = await app.request("/host/dream/settings", { ...JSON_POST, body: JSON.stringify(body) });
      expect(refused.status).toBe(400);
    }
    expect(await (await app.request("/host/dream")).json()).toMatchObject({ auto: true, ollamaUrl: "http://127.0.0.1:11434" });

    const crossOrigin = await app.request("http://127.0.0.1:59999/host/dream/settings", {
      ...JSON_POST,
      headers: { ...JSON_POST.headers, origin: "https://elsewhere.example.test" },
      body: JSON.stringify({ auto: false }),
    });
    expect(crossOrigin.status).toBe(403);
  });
});

describe("the cheap filter", () => {
  it("skips incognito, short sessions and sessions with no keep-worthy signal", () => {
    expect(assessSession({ turns: turns(LONG_SESSION), incognito: true })).toEqual({ dream: false, reason: "incognito" });
    expect(assessSession({ turns: turns([OWNER_RULE]) })).toEqual({ dream: false, reason: "short" });
    expect(DREAM_MIN_OWNER_TURNS).toBe(3);
    expect(DREAM_MIN_TURNS).toBe(6);
    expect(
      assessSession({ turns: turns(["Rename the helper.", "Run the tests.", "Push the branch.", "Thanks, that is all."]) }),
    ).toEqual({ dream: false, reason: "no_signal" });
  });

  it("dreams a session where the owner set a rule, corrected, preferred, asked to remember or decided", () => {
    const filler = ["Look at the planner.", "Run the tests."];
    for (const [line, label] of [
      [OWNER_RULE, "always"],
      ["Never push straight to main.", "never"],
      ["Don't add comments to generated files.", "don't"],
      ["I prefer tabs over spaces here.", "prefer"],
      ["Remember that the staging host is the small one.", "remember"],
      ["No, that is the wrong folder.", "correction"],
      ["Let's go with the second schema.", "decision"],
    ] as const) {
      expect(assessSession({ turns: turns([...filler, line]) })).toEqual({ dream: true, reason: "signal", signal: label });
    }
  });

  it("reads only the owner's turns, and lets a session with a note through on that alone", () => {
    const quiet = turns(["Look at the planner.", "Run the tests.", "Push the branch."], "I will always double check, and never skip a step.");
    expect(assessSession({ turns: quiet })).toEqual({ dream: false, reason: "no_signal" });
    expect(assessSession({ turns: [], notes: 1 })).toEqual({ dream: true, reason: "notes", signal: null });
  });
});

describe("the loop guard", () => {
  it("is REVERIE_DREAMING, set on every run a dream starts", async () => {
    expect(DREAMING_ENV).toBe("REVERIE_DREAMING");
    expect(isDreaming({})).toBe(false);
    expect(isDreaming({ REVERIE_DREAMING: "0" })).toBe(false);
    expect(isDreaming({ REVERIE_DREAMING: "1" })).toBe(true);

    const { host, project, sessionId } = await world();
    turnOn(host, { provider: "claude-cli" });
    const runs: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
    const runClaude: ClaudeRunner = async (_claude, args, options) => {
      runs.push({ args, cwd: options.cwd, env: options.env });
      return { code: 0 };
    };
    await runAutoDream(host, { mode: "session", sessionId, folder: project }, { claudePath: "/stub/claude", runClaude, env: {} });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.env[DREAMING_ENV]).toBe("1");
  });
});

describe("the claude CLI provider", () => {
  it("runs claude -p for exactly that session, in its folder, once", async () => {
    const { host, project, sessionId } = await world();
    turnOn(host, { provider: "claude-cli" });
    const runs: Array<{ claude: string; args: string[]; cwd: string }> = [];
    const runClaude: ClaudeRunner = async (claude, args, options) => {
      runs.push({ claude, args, cwd: options.cwd });
      return { code: 0 };
    };

    const first = await runAutoDream(host, { mode: "session", sessionId, folder: project }, { claudePath: "/stub/claude", runClaude });
    expect(first).toEqual([{ session: sessionId, outcome: "ran" }]);
    // No transcript kept, under a session id recorded first.
    const runId = runs[0]!.args[runs[0]!.args.indexOf("--session-id") + 1]!;
    expect(runs).toEqual([{ claude: "/stub/claude", args: claudeDreamArgs(sessionId, runId), cwd: project }]);
    expect(runs[0]!.args).toContain("--no-session-persistence");
    expect(dreamRunIds(host.store).has(runId)).toBe(true);
    const [flag, prompt, allowed, tools] = runs[0]!.args;
    expect(flag).toBe("-p");
    expect(prompt).toContain(`"session": "${sessionId}"`);
    expect(prompt).toContain("Zero drafts is a valid and common result.");
    expect(prompt).toContain("Do not run the consolidation pass");
    expect(allowed).toBe("--allowedTools");
    expect(tools).toContain("memory_propose_draft");
    expect(readDreamLedger(host.store)[sessionId]?.outcome).toBe("ran");

    // Claimed once: a second run, from another hook, does nothing.
    const second = await runAutoDream(host, { mode: "session", sessionId, folder: project }, { claudePath: "/stub/claude", runClaude });
    expect(second).toEqual([{ session: sessionId, outcome: "skipped:claimed" }]);
    expect(runs).toHaveLength(1);
  });

  it("runs nothing while auto dream is off, outside a registered project, or when the filter says no", async () => {
    const runs: string[][] = [];
    const runClaude: ClaudeRunner = async (_claude, args) => {
      runs.push(args);
      return { code: 0 };
    };

    const off = await world();
    expect(await runAutoDream(off.host, { mode: "session", sessionId: off.sessionId, folder: off.project }, { claudePath: "/stub/claude", runClaude })).toEqual([]);

    const unregistered = await world({ registered: false });
    turnOn(unregistered.host, {});
    expect(
      await runAutoDream(unregistered.host, { mode: "session", sessionId: unregistered.sessionId, folder: unregistered.project }, { claudePath: "/stub/claude", runClaude }),
    ).toEqual([{ session: unregistered.sessionId, outcome: "skipped:no_project" }]);

    const short = await world({ ownerTurns: [OWNER_RULE] });
    turnOn(short.host, {});
    expect(
      await runAutoDream(short.host, { mode: "session", sessionId: short.sessionId, folder: short.project }, { claudePath: "/stub/claude", runClaude }),
    ).toEqual([{ session: short.sessionId, outcome: "skipped:short" }]);

    expect(runs).toEqual([]);
  });

  it("picks up waiting sessions on the idle fallback, from the folder the transcript names", async () => {
    const { host, project, sessionId, dir } = await world();
    turnOn(host, {});
    expect(await transcriptFolder(join(dir, "transcripts", `${sessionId}.jsonl`))).toBe(project);
    const cwds: string[] = [];
    const runClaude: ClaudeRunner = async (_claude, _args, options) => {
      cwds.push(options.cwd);
      return { code: 0 };
    };
    expect(await runAutoDream(host, { mode: "pending" }, { claudePath: "/stub/claude", runClaude })).toEqual([{ session: sessionId, outcome: "ran" }]);
    expect(cwds).toEqual([project]);
    // Already claimed: the next start leaves it alone.
    expect(await runAutoDream(host, { mode: "pending" }, { claudePath: "/stub/claude", runClaude })).toEqual([]);
    expect(claimDream(host.store, sessionId)).toBe(false);
  });
});

describe("the Ollama provider, against a fake local server", () => {
  const GOOD = JSON.stringify({
    candidates: [
      {
        kind: "procedure",
        title: "Lint before committing",
        body: "Run the linter before committing anything in the garden planner repository.",
        shelf: null,
        occurredOn: "2026-11-21",
        why: "The owner asked for it as a standing rule.",
        howToApply: "Run the linter before every commit in this repository.",
        scope: "project",
        quote: OWNER_RULE,
      },
    ],
    questions: [],
  });

  async function ollamaWorld(content: string) {
    const fake = await fakeOllama(content);
    const setup = await world();
    turnOn(setup.host, { provider: "ollama", ollamaUrl: fake.url, ollamaModel: "llama3.2" });
    const outcomes = await runAutoDream(setup.host, { mode: "session", sessionId: setup.sessionId, folder: setup.project });
    const ready = await coreTools.shared.readyForExtraction(setup.host.ports);
    return { ...setup, fake, outcomes, ready, pending: setup.host.store.listProposals("pending") };
  }

  it("queues what a good answer drafts, for review, through the same path as memory_propose_draft", async () => {
    const { fake, outcomes, ready, pending, sessionId } = await ollamaWorld(GOOD);
    expect(outcomes).toEqual([{ session: sessionId, outcome: "drafted", queued: 1 }]);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.state).toBe("pending");
    expect(ready).not.toContain(sessionId);

    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request["path"]).toBe("/api/chat");
    expect(request["model"]).toBe("llama3.2");
    expect(request["stream"]).toBe(false);
    expect(typeof request["format"]).toBe("object");
    const messages = request["messages"] as Array<{ role: string; content: string }>;
    expect(messages[0]!.content).toContain("Zero drafts is a valid and common result.");
    expect(messages[1]!.content).toContain(OWNER_RULE);
  });

  it("queues nothing for an empty answer, and the session keeps waiting", async () => {
    const { outcomes, ready, pending, sessionId } = await ollamaWorld("");
    expect(outcomes).toEqual([{ session: sessionId, outcome: "empty", queued: 0, reason: "The model gave an empty answer." }]);
    expect(pending).toEqual([]);
    expect(ready).toContain(sessionId);
  });

  it("queues nothing for an answer that is not the draft the schema asks for", async () => {
    for (const content of ["Sure! Here are the memories I found.", JSON.stringify({ memories: [] }), JSON.stringify({ candidates: [{ kind: "rumour" }] })]) {
      const { outcomes, ready, pending, sessionId } = await ollamaWorld(content);
      expect(outcomes).toEqual([{ session: sessionId, outcome: "invalid", queued: 0, reason: "The model's answer was not the draft asked for." }]);
      expect(pending).toEqual([]);
      expect(ready).toContain(sessionId);
    }
  });

  it("takes zero candidates as a valid answer: nothing queued, and the session stops waiting", async () => {
    const { outcomes, ready, pending, sessionId } = await ollamaWorld(JSON.stringify({ candidates: [], questions: [] }));
    expect(outcomes).toEqual([{ session: sessionId, outcome: "nothing", queued: 0 }]);
    expect(pending).toEqual([]);
    expect(ready).not.toContain(sessionId);
  });

  it("reads a fenced answer, and refuses a model URL that is not on this machine before any request", async () => {
    expect(parseDraftAnswer("```json\n{\"candidates\": []}\n```")).toEqual({ draft: { candidates: [] } });
    expect(parseDraftAnswer("   ")).toEqual({ problem: "empty" });

    const setup = await world();
    turnOn(setup.host, { provider: "ollama", ollamaUrl: "http://models.example.test:11434", ollamaModel: "llama3.2" });
    let fetched = 0;
    const outcomes = await runAutoDream(
      setup.host,
      { mode: "session", sessionId: setup.sessionId, folder: setup.project },
      { fetch: (async () => {
        fetched += 1;
        return new Response("{}");
      }) as typeof fetch },
    );
    expect(outcomes).toEqual([{ session: setup.sessionId, outcome: "failed:provider", queued: 0, reason: expect.stringContaining("models.example.test") }]);
    expect(fetched).toBe(0);
  });
});

describe("auto dream and a dream run's own sessions", () => {
  it("never dreams a waiting session that is a dream run's own, and takes it off the waiting list", async () => {
    const { host, dir, project, sessionId } = await world();
    turnOn(host, {});
    // Marked by a hook that lost the loop guard: one by the prompt it opens with, one by its recorded id.
    const byPrompt = "d4000000-0000-4000-8000-000000000001";
    const byId = "d4000000-0000-4000-8000-000000000002";
    const promptTranscript = join(dir, "transcripts", `${byPrompt}.jsonl`);
    writeTranscript(promptTranscript, project, [claudeDreamPrompt(sessionId), ...LONG_SESSION]);
    await host.publish("host.session.ended", { sessionId: byPrompt, transcriptPath: promptTranscript });
    const idTranscript = join(dir, "transcripts", `${byId}.jsonl`);
    writeTranscript(idTranscript, project, LONG_SESSION);
    await host.publish("host.session.ended", { sessionId: byId, transcriptPath: idTranscript });
    recordDreamRun(host.store, byId);

    const runs: string[][] = [];
    const runClaude: ClaudeRunner = async (_claude, args) => {
      runs.push(args);
      return { code: 0 };
    };
    const outcomes = await runAutoDream(host, { mode: "pending" }, { claudePath: "/stub/claude", runClaude });
    expect(outcomes).toEqual([
      { session: byId, outcome: "skipped:dream_run" },
      { session: byPrompt, outcome: "skipped:dream_run" },
      { session: sessionId, outcome: "ran" },
    ]);
    expect(runs).toHaveLength(1);
    expect(runs[0]![1]).toContain(sessionId);
    const ready = await coreTools.shared.readyForExtraction(host.ports);
    expect(ready).not.toContain(byPrompt);
    expect(ready).not.toContain(byId);
    expect(readDreamLedger(host.store)[byPrompt]?.outcome).toBe("skipped:dream_run");
  });
});

describe("auto dream failures", () => {
  it("record why in the ledger, and GET /host/dream shows the most recent one", async () => {
    const { host, project, sessionId } = await world();
    turnOn(host, { provider: "claude-cli" });
    const runClaude: ClaudeRunner = async () => ({ code: 1, output: "Failed to authenticate: this login reached its time limit." });
    expect(await runAutoDream(host, { mode: "session", sessionId, folder: project }, { claudePath: "/stub/claude", runClaude })).toEqual([
      { session: sessionId, outcome: "failed:exit_1", reason: CLAUDE_SIGNED_OUT },
    ]);
    const entry = readDreamLedger(host.store)[sessionId]!;
    expect(entry).toMatchObject({ outcome: "failed:exit_1", reason: CLAUDE_SIGNED_OUT, via: "auto" });

    const app = createApp(host);
    expect(await (await app.request("/host/dream")).json()).toMatchObject({
      auto: true,
      lastAutoFailure: { session: sessionId, at: entry.at, outcome: "failed:exit_1", reason: CLAUDE_SIGNED_OUT },
    });
  });
});
