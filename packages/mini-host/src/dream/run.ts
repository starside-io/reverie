import { spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { tools as coreTools, type SessionInfo } from "@reverie/core";
import { checkTranscriptPath, readTranscriptPage } from "@reverie/connector-transcripts";

import type { MiniHost } from "../host.js";
import type { HostStore } from "../ports/host-store.js";
import { gitRemoteOf } from "../session.js";
import { findClaude } from "../updates.js";
import { assessSession, type FilterTurn } from "./filter.js";
import { dreamWithOllama } from "./ollama.js";
import { DREAM_ALLOWED_TOOLS, claudeDreamPrompt } from "./prompt.js";
import { readDreamSettings, type DreamSettings } from "./settings.js";

/**
 * Auto dream, the part that runs in the background, in its own process
 * (`reverie dream --auto`), started detached by a hook so the hook returns at
 * once. Two ways in:
 *
 *   session   one session that just ended (the SessionEnd hook), in the
 *             folder it worked in
 *   pending   the idle fallback (the SessionStart hook, on startup): sessions
 *             already marked ready for extraction and never auto dreamed,
 *             in registered projects, a few at most per start
 *
 * For each session: the setting must still be on, the session must still be
 * waiting for extraction, it must resolve to a registered project, and the
 * cheap filter (filter.ts) must pass on its transcript, read here, locally.
 * Only then does a provider run.
 *
 * A ledger in host.db (the `value` row `dream.attempted`) records each
 * session claimed, so no session is dreamed twice, by two hooks at once or on
 * a later start. It holds ids, times and outcomes, never transcript text.
 *
 * The loop guard: every process this starts carries REVERIE_DREAMING=1, and
 * every hook that sees it skips auto dream, so a headless claude run ending
 * never starts another dream.
 */

/** Set on every process an auto dream starts. Hooks that see it never dream. */
export const DREAMING_ENV = "REVERIE_DREAMING";

/** The host.db value that records which sessions auto dream has claimed. */
export const DREAM_LEDGER_KEY = "dream.attempted";

/**
 * The most ledger entries kept; the oldest drop first. Starting value. Room
 * for every past session a project dream reads, so none is read twice.
 */
export const DREAM_LEDGER_MAX = 5000;

/** The most sessions the idle fallback dreams per start. Starting value. */
export const DREAM_PENDING_MAX = 3;

/** The most waiting sessions the idle fallback looks at per start. Starting value. */
export const DREAM_PENDING_SCAN = 20;

/** The most transcript turns the filter reads. Starting value. */
export const DREAM_FILTER_MAX_TURNS = 2000;

/** How long a headless claude run may take before it is stopped. Starting value. */
export const CLAUDE_DREAM_TIMEOUT_MS = 15 * 60_000;

/** How much of a transcript is read to find the folder it worked in. */
const CWD_SCAN_BYTES = 256 * 1024;

export function isDreaming(env: NodeJS.ProcessEnv): boolean {
  const value = env[DREAMING_ENV]?.trim();
  return value !== undefined && value.length > 0 && value !== "0";
}

export interface LedgerEntry {
  at: string;
  outcome: string;
}

export type DreamLedger = Record<string, LedgerEntry>;

function ledgerOf(value: unknown): DreamLedger {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: DreamLedger = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const item = entry as Partial<LedgerEntry> | null;
    if (item && typeof item.at === "string" && typeof item.outcome === "string") out[key] = { at: item.at, outcome: item.outcome };
  }
  return out;
}

function capped(ledger: DreamLedger): DreamLedger {
  const entries = Object.entries(ledger);
  if (entries.length <= DREAM_LEDGER_MAX) return ledger;
  entries.sort((a, b) => a[1].at.localeCompare(b[1].at));
  return Object.fromEntries(entries.slice(entries.length - DREAM_LEDGER_MAX));
}

export function readDreamLedger(store: HostStore): DreamLedger {
  return ledgerOf(store.readValue(DREAM_LEDGER_KEY));
}

/** Claims a session for auto dream. False when it was claimed before, by this process or another. */
export function claimDream(store: HostStore, sessionId: string, now: Date = new Date()): boolean {
  let claimed = false;
  store.updateValues([DREAM_LEDGER_KEY], (current) => {
    const ledger = ledgerOf(current[DREAM_LEDGER_KEY]);
    if (ledger[sessionId]) return {};
    claimed = true;
    return { [DREAM_LEDGER_KEY]: capped({ ...ledger, [sessionId]: { at: now.toISOString(), outcome: "started" } }) };
  });
  return claimed;
}

/** Records how a claimed session ended. */
export function recordDream(store: HostStore, sessionId: string, outcome: string, now: Date = new Date()): void {
  store.updateValues([DREAM_LEDGER_KEY], (current) => {
    const ledger = ledgerOf(current[DREAM_LEDGER_KEY]);
    return { [DREAM_LEDGER_KEY]: capped({ ...ledger, [sessionId]: { at: now.toISOString(), outcome } }) };
  });
}

/** The owner and assistant turns of a transcript, read locally, up to the cap. Nothing leaves the machine. */
export async function readTranscriptTurns(path: string, maxTurns: number = DREAM_FILTER_MAX_TURNS): Promise<FilterTurn[]> {
  const turns: FilterTurn[] = [];
  let offset: number | null = 0;
  while (offset !== null && turns.length < maxTurns) {
    const page = await readTranscriptPage(path, { offset, maxTurns: Math.min(1000, maxTurns - turns.length), maxChars: 200_000 });
    for (const turn of page.turns) turns.push({ role: turn.role, text: turn.text });
    if (page.turns.length === 0) break;
    offset = page.next;
  }
  return turns;
}

/** The folder a Claude Code transcript worked in, from the `cwd` its lines carry, or null. */
export async function transcriptFolder(path: string): Promise<string | null> {
  let file: string;
  try {
    file = await checkTranscriptPath(path);
  } catch {
    return null;
  }
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(CWD_SCAN_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, CWD_SCAN_BYTES, 0);
    for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
      if (!line.includes('"cwd"')) continue;
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
        if (typeof cwd === "string" && isAbsolute(cwd)) return cwd;
      } catch {
        // A cut or broken line: the next one may do.
      }
    }
    return null;
  } finally {
    await handle.close();
  }
}

export type ClaudeRunner = (
  claudePath: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ code: number }>;

/** Runs claude with no terminal, its output dropped, stopped after the timeout. */
export const runClaude: ClaudeRunner = (claudePath, args, options) =>
  new Promise((resolve) => {
    const child = spawn(claudePath, args, { cwd: options.cwd, env: options.env, stdio: "ignore" });
    const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs);
    timer.unref();
    child.once("error", () => {
      clearTimeout(timer);
      resolve({ code: 1 });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1 });
    });
  });

/** The argv for one headless dream of one session. */
export function claudeDreamArgs(sessionId: string): string[] {
  return ["-p", claudeDreamPrompt(sessionId), "--allowedTools", DREAM_ALLOWED_TOOLS.join(",")];
}

export interface DreamDeps {
  env?: NodeJS.ProcessEnv;
  /** For a test: where claude is, or null for none. Defaults to findClaude. */
  claudePath?: string | null;
  runClaude?: ClaudeRunner;
  /** For a test: Ollama's fetch. */
  fetch?: typeof fetch;
  ollamaTimeoutMs?: number;
  now?: () => Date;
}

export interface DreamOutcome {
  session: string;
  /** started, drafted, nothing, empty, invalid, failed:<why>, skipped:<why>. */
  outcome: string;
  queued?: number;
}

function folderExists(folder: string | null): folder is string {
  if (folder === null) return false;
  try {
    return statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/** The SessionInfo the drafting tools are invoked with: the session's own id and folder. */
function sessionInfo(sessionId: string, folder: string): SessionInfo {
  return { id: sessionId, folder, gitRemote: gitRemoteOf(folder), agent: null };
}

async function inRegisteredProject(host: MiniHost, info: SessionInfo): Promise<boolean> {
  const resolution = await coreTools.shared.resolveProjectFor(host.silo, info, host.ports.settings.localPaths);
  return resolution.project !== null;
}

/** The filter, on what the session left: its live notes and its transcript, read here. */
async function filterSession(host: MiniHost, sessionId: string, now: Date): Promise<string | null> {
  const pointer = await coreTools.shared.transcriptPointer(host.ports, sessionId);
  const notes = await host.silo.sessionNote.count({ where: { sessionId, expiresAt: { gt: now } } });
  let turns: FilterTurn[] = [];
  if (pointer !== null && existsSync(pointer)) {
    try {
      turns = await readTranscriptTurns(pointer);
    } catch {
      turns = [];
    }
  }
  const verdict = assessSession({ turns, notes, incognito: host.config().incognito });
  return verdict.dream ? null : verdict.reason;
}

/** One claimed session, through the filter and the provider. The project dream (project.ts) runs it too. */
export async function dreamClaimed(
  host: MiniHost,
  sessionId: string,
  folder: string,
  settings: DreamSettings,
  deps: DreamDeps,
): Promise<DreamOutcome> {
  const now = deps.now?.() ?? new Date();
  const skip = await filterSession(host, sessionId, now);
  if (skip !== null) return { session: sessionId, outcome: `skipped:${skip}` };

  const env = { ...(deps.env ?? process.env), [DREAMING_ENV]: "1" };
  if (settings.provider === "claude-cli") {
    const claude = deps.claudePath === undefined ? findClaude(env) : deps.claudePath;
    if (!claude) return { session: sessionId, outcome: "failed:no_claude" };
    const result = await (deps.runClaude ?? runClaude)(claude, claudeDreamArgs(sessionId), {
      cwd: folder,
      env,
      timeoutMs: CLAUDE_DREAM_TIMEOUT_MS,
    });
    return { session: sessionId, outcome: result.code === 0 ? "ran" : `failed:exit_${result.code}` };
  }

  if (!settings.ollamaModel) return { session: sessionId, outcome: "failed:no_model" };
  const result = await dreamWithOllama(host, {
    url: settings.ollamaUrl,
    model: settings.ollamaModel,
    sessionId,
    session: sessionInfo(sessionId, folder),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.ollamaTimeoutMs ? { timeoutMs: deps.ollamaTimeoutMs } : {}),
  });
  return {
    session: sessionId,
    outcome: result.outcome === "failed" ? "failed:provider" : result.outcome,
    queued: result.queued,
  };
}

/**
 * Checks one session and dreams it when everything holds. Never throws: the
 * outcome says what happened, and is recorded in the ledger when the session
 * was claimed.
 */
async function dreamOne(
  host: MiniHost,
  sessionId: string,
  folder: string | null,
  settings: DreamSettings,
  deps: DreamDeps,
): Promise<DreamOutcome> {
  if (host.config().incognito) return { session: sessionId, outcome: "skipped:incognito" };
  const ready = await coreTools.shared.readyForExtraction(host.ports);
  if (!ready.includes(sessionId)) return { session: sessionId, outcome: "skipped:not_ready" };
  if (!folderExists(folder)) return { session: sessionId, outcome: "skipped:no_folder" };
  if (!(await inRegisteredProject(host, sessionInfo(sessionId, folder)))) {
    return { session: sessionId, outcome: "skipped:no_project" };
  }
  const now = deps.now?.() ?? new Date();
  if (!claimDream(host.store, sessionId, now)) return { session: sessionId, outcome: "skipped:claimed" };

  let outcome: DreamOutcome;
  try {
    outcome = await dreamClaimed(host, sessionId, folder, settings, deps);
  } catch {
    outcome = { session: sessionId, outcome: "failed:error" };
  }
  recordDream(host.store, sessionId, outcome.outcome, deps.now?.() ?? new Date());
  return outcome;
}

export type AutoDreamRequest = { mode: "session"; sessionId: string; folder: string | null } | { mode: "pending" };

/**
 * The background run. Reads the setting again first: a dream started just
 * before the owner turned auto dream off does nothing.
 */
export async function runAutoDream(host: MiniHost, request: AutoDreamRequest, deps: DreamDeps = {}): Promise<DreamOutcome[]> {
  const settings = readDreamSettings(host.store);
  if (!settings.auto) return [];

  if (request.mode === "session") {
    return [await dreamOne(host, request.sessionId, request.folder, settings, deps)];
  }

  const ledger = readDreamLedger(host.store);
  // Newest first: the session that ended last is the one most worth having.
  const waiting = (await coreTools.shared.readyForExtraction(host.ports)).filter((id) => !ledger[id]).reverse();
  const pointers = await coreTools.shared.transcriptPointers(host.ports);
  const outcomes: DreamOutcome[] = [];
  let dreamed = 0;
  for (const sessionId of waiting.slice(0, DREAM_PENDING_SCAN)) {
    if (dreamed >= DREAM_PENDING_MAX) break;
    const pointer = pointers[sessionId];
    const folder = pointer ? await transcriptFolder(pointer).catch(() => null) : null;
    const outcome = await dreamOne(host, sessionId, folder, settings, deps);
    outcomes.push(outcome);
    if (!outcome.outcome.startsWith("skipped:")) dreamed += 1;
    else if (outcome.outcome === "skipped:no_project" || outcome.outcome === "skipped:no_folder") {
      // Not looked at again on the next start: the owner dreams it by hand.
      recordDream(host.store, sessionId, outcome.outcome, deps.now?.() ?? new Date());
    }
  }
  return outcomes;
}
