import { randomUUID } from "node:crypto";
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
import { DREAM_ALLOWED_TOOLS, claudeDreamPrompt, isDreamPrompt } from "./prompt.js";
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
 * never starts another dream. Past that, a dream run's own session is never
 * taken for one to dream: claude runs with --no-session-persistence, so it
 * leaves no transcript, under a session id recorded first (`dream.runs`),
 * and a transcript whose first owner turn is the dream prompt is skipped
 * wherever sessions are found (isDreamTranscript).
 *
 * A session that fails says why: the ledger entry carries a reason in words
 * (the provider's own message, trimmed, when there is one), and `via` says
 * whether auto dream or a project dream recorded it.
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

/** The host.db value that holds the session ids dream runs were started under. */
export const DREAM_RUNS_KEY = "dream.runs";

/** The most dream run ids kept; the oldest drop first. Starting value. */
export const DREAM_RUNS_MAX = 1000;

/** The longest failure reason kept, in characters. Starting value. */
export const DREAM_REASON_MAX = 300;

/** How much of a claude run's output is kept to say why it failed. */
const CLAUDE_OUTPUT_KEEP = 8 * 1024;

/** What the owner is told when the claude command is not signed in, before a run or after one failed for it. */
export const CLAUDE_SIGNED_OUT =
  "The claude command is not signed in, so the Claude CLI provider cannot run. Run claude auth login in a terminal, then try again.";

/** Words a claude run says when its sign-in is missing, expired or refused. */
const CLAUDE_AUTH_FAILURE =
  /failed to authenticate|not (?:signed|logged) in|claude auth login|claude setup-token|invalid api key|oauth token (?:has )?expired|authentication_error|please run \/login/i;

export function isDreaming(env: NodeJS.ProcessEnv): boolean {
  const value = env[DREAMING_ENV]?.trim();
  return value !== undefined && value.length > 0 && value !== "0";
}

export interface LedgerEntry {
  at: string;
  outcome: string;
  /** Why it failed, in words, when it did. Never transcript text the owner typed. */
  reason?: string;
  /** Who recorded it: auto dream, or a project dream the owner started. */
  via?: "auto" | "project";
}

export type DreamLedger = Record<string, LedgerEntry>;

function ledgerOf(value: unknown): DreamLedger {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: DreamLedger = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const item = entry as Partial<LedgerEntry> | null;
    if (item && typeof item.at === "string" && typeof item.outcome === "string") {
      out[key] = {
        at: item.at,
        outcome: item.outcome,
        ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
        ...(item.via === "auto" || item.via === "project" ? { via: item.via } : {}),
      };
    }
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

/** Records how a claimed session ended, and why when it failed. */
export function recordDream(
  store: HostStore,
  sessionId: string,
  outcome: string,
  now: Date = new Date(),
  extra: { reason?: string | null; via?: LedgerEntry["via"] } = {},
): void {
  const entry: LedgerEntry = {
    at: now.toISOString(),
    outcome,
    ...(extra.reason ? { reason: extra.reason } : {}),
    ...(extra.via ? { via: extra.via } : {}),
  };
  store.updateValues([DREAM_LEDGER_KEY], (current) => {
    const ledger = ledgerOf(current[DREAM_LEDGER_KEY]);
    return { [DREAM_LEDGER_KEY]: capped({ ...ledger, [sessionId]: entry }) };
  });
}

/** True for an outcome that is a failure: failed:<why>, or an answer that was empty or not a draft. */
export function isDreamFailure(outcome: string): boolean {
  return outcome.startsWith("failed:") || outcome === "empty" || outcome === "invalid";
}

/** The most recent auto dream that failed, with its reason, or null. */
export function lastAutoDreamFailure(ledger: DreamLedger): { session: string; at: string; outcome: string; reason: string } | null {
  let last: { session: string; at: string; outcome: string; reason: string } | null = null;
  for (const [session, entry] of Object.entries(ledger)) {
    if (entry.via !== "auto" || !entry.reason || !isDreamFailure(entry.outcome)) continue;
    if (last === null || entry.at > last.at) last = { session, at: entry.at, outcome: entry.outcome, reason: entry.reason };
  }
  return last;
}

/** A reason as it is kept: one line, trimmed to DREAM_REASON_MAX. */
export function trimReason(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= DREAM_REASON_MAX ? line : `${line.slice(0, DREAM_REASON_MAX - 3).trimEnd()}...`;
}

/** Records the session id a dream run is started under, so it is never taken for a session to dream. */
export function recordDreamRun(store: HostStore, sessionId: string, now: Date = new Date()): void {
  store.updateValues([DREAM_RUNS_KEY], (current) => {
    const runs = dreamRunsOf(current[DREAM_RUNS_KEY]).filter((entry) => entry.id !== sessionId);
    runs.push({ id: sessionId, at: now.toISOString() });
    return { [DREAM_RUNS_KEY]: runs.slice(Math.max(0, runs.length - DREAM_RUNS_MAX)) };
  });
}

function dreamRunsOf(value: unknown): Array<{ id: string; at: string }> {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is { id: string; at: string } =>
      typeof entry === "object" && entry !== null && typeof (entry as { id?: unknown }).id === "string" && typeof (entry as { at?: unknown }).at === "string",
  );
}

/** The session ids dream runs were started under. */
export function dreamRunIds(store: HostStore): Set<string> {
  return new Set(dreamRunsOf(store.readValue(DREAM_RUNS_KEY)).map((entry) => entry.id));
}

/**
 * The text of a transcript line when it is an owner turn: a user line that is
 * not meta, its content a string or text parts. Null for anything else.
 */
export function ownerTurnText(line: unknown): string | null {
  if (typeof line !== "object" || line === null) return null;
  const entry = line as { type?: unknown; isMeta?: unknown; message?: { role?: unknown; content?: unknown } };
  if (entry.type !== "user" || entry.isMeta === true) return null;
  const content = entry.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
  return text.length > 0 ? text : null;
}

/** True when a transcript is a dream run's own: its first owner turn is the dream prompt. */
export async function isDreamTranscript(path: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return false;
  }
  try {
    const buffer = Buffer.alloc(CWD_SCAN_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, CWD_SCAN_BYTES, 0);
    for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
      if (!line.includes('"user"')) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const text = ownerTurnText(parsed);
      if (text !== null) return isDreamPrompt(text);
    }
    return false;
  } finally {
    await handle.close();
  }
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

export interface ClaudeRunResult {
  code: number;
  /** The tail of what it wrote (stdout, then stderr), to say why it failed. */
  output?: string;
  /** True when it was stopped for taking too long. */
  timedOut?: boolean;
  /** The spawn's own error, when claude could not be started. */
  error?: string;
}

export type ClaudeRunner = (
  claudePath: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<ClaudeRunResult>;

/**
 * Runs claude with no terminal, stopped after the timeout. Only the tail of
 * its output is kept, in memory, to say why a run failed; it is never stored
 * whole.
 */
export const runClaude: ClaudeRunner = (claudePath, args, options) =>
  new Promise((resolve) => {
    const child = spawn(claudePath, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const keep = (kept: string, chunk: Buffer) => (kept + chunk.toString("utf8")).slice(-CLAUDE_OUTPUT_KEEP);
    child.stdout?.on("data", (chunk: Buffer) => (stdout = keep(stdout, chunk)));
    child.stderr?.on("data", (chunk: Buffer) => (stderr = keep(stderr, chunk)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, options.timeoutMs);
    timer.unref();
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 1, error: error.message });
    });
    // On exit, not close: a process claude started may hold the pipes open
    // after it is gone. A moment for what is buffered, then the pipes go.
    child.once("exit", (code) => {
      clearTimeout(timer);
      setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        const output = [stdout.trim(), stderr.trim()].filter((part) => part.length > 0).join("\n");
        resolve({ code: code ?? 1, ...(output ? { output } : {}), ...(timedOut ? { timedOut } : {}) });
      }, 100);
    });
  });

/**
 * The argv for one headless dream of one session: no transcript kept
 * (--no-session-persistence, which works with -p only), and, when given, the
 * session id the run is started under, recorded first so it is known.
 */
export function claudeDreamArgs(sessionId: string, runSessionId?: string): string[] {
  return [
    "-p",
    claudeDreamPrompt(sessionId),
    "--allowedTools",
    DREAM_ALLOWED_TOOLS.join(","),
    "--no-session-persistence",
    ...(runSessionId ? ["--session-id", runSessionId] : []),
  ];
}

/** Why a claude run failed, in words: the sign-in message for a sign-in failure, else its own words, trimmed. */
export function claudeFailureReason(result: ClaudeRunResult, timeoutMs: number = CLAUDE_DREAM_TIMEOUT_MS): string {
  const said = [result.output, result.error].filter((part): part is string => typeof part === "string" && part.trim().length > 0).join(" ");
  if (CLAUDE_AUTH_FAILURE.test(said)) return CLAUDE_SIGNED_OUT;
  if (result.timedOut) return `The claude command took longer than ${Math.round(timeoutMs / 60_000)} minutes and was stopped.`;
  return trimReason(said ? `The claude command stopped with exit code ${result.code}: ${said}` : `The claude command stopped with exit code ${result.code} and said nothing.`);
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
  /** Why it failed, in words, when it did. */
  reason?: string;
}

/** The reason for an outcome that failed without saying why itself. */
export function outcomeReason(outcome: string): string | null {
  switch (outcome) {
    case "empty":
      return "The model gave an empty answer.";
    case "invalid":
      return "The model's answer was not the draft asked for.";
    case "failed:no_claude":
      return "The claude command was not found on this machine.";
    case "failed:no_model":
      return "No Ollama model is named. Name one you have pulled in Settings.";
    default:
      return isDreamFailure(outcome) ? "The dream failed and did not say why." : null;
  }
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
    if (!claude) return { session: sessionId, outcome: "failed:no_claude", reason: outcomeReason("failed:no_claude")! };
    const runId = randomUUID();
    recordDreamRun(host.store, runId, now);
    const result = await (deps.runClaude ?? runClaude)(claude, claudeDreamArgs(sessionId, runId), {
      cwd: folder,
      env,
      timeoutMs: CLAUDE_DREAM_TIMEOUT_MS,
    });
    if (result.code === 0) return { session: sessionId, outcome: "ran" };
    return { session: sessionId, outcome: result.timedOut ? "failed:timeout" : `failed:exit_${result.code}`, reason: claudeFailureReason(result) };
  }

  if (!settings.ollamaModel) return { session: sessionId, outcome: "failed:no_model", reason: outcomeReason("failed:no_model")! };
  const result = await dreamWithOllama(host, {
    url: settings.ollamaUrl,
    model: settings.ollamaModel,
    sessionId,
    session: sessionInfo(sessionId, folder),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.ollamaTimeoutMs ? { timeoutMs: deps.ollamaTimeoutMs } : {}),
  });
  const outcome = result.outcome === "failed" ? "failed:provider" : result.outcome;
  const reason = result.reason ? trimReason(result.reason) : outcomeReason(outcome);
  return { session: sessionId, outcome, queued: result.queued, ...(reason ? { reason } : {}) };
}

/** The reason of an error thrown while dreaming, trimmed. */
export function errorReason(error: unknown): string {
  return trimReason(error instanceof Error ? error.message : String(error));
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
  if (await isDreamRun(host, sessionId)) {
    // A dream run's own session, marked by a hook that did not see the loop
    // guard: never one to dream, and no longer waiting.
    await coreTools.shared.clearReadyForExtraction(host.ports, sessionId);
    return { session: sessionId, outcome: "skipped:dream_run" };
  }
  if (!folderExists(folder)) return { session: sessionId, outcome: "skipped:no_folder" };
  if (!(await inRegisteredProject(host, sessionInfo(sessionId, folder)))) {
    return { session: sessionId, outcome: "skipped:no_project" };
  }
  const now = deps.now?.() ?? new Date();
  if (!claimDream(host.store, sessionId, now)) return { session: sessionId, outcome: "skipped:claimed" };

  let outcome: DreamOutcome;
  try {
    outcome = await dreamClaimed(host, sessionId, folder, settings, deps);
  } catch (error) {
    outcome = { session: sessionId, outcome: "failed:error", reason: errorReason(error) };
  }
  recordDream(host.store, sessionId, outcome.outcome, deps.now?.() ?? new Date(), { reason: outcome.reason ?? null, via: "auto" });
  return outcome;
}

/** True when a session is a dream run's own: its id was recorded, or its transcript opens with the dream prompt. */
async function isDreamRun(host: MiniHost, sessionId: string): Promise<boolean> {
  if (dreamRunIds(host.store).has(sessionId)) return true;
  const pointer = await coreTools.shared.transcriptPointer(host.ports, sessionId);
  return pointer !== null && (await isDreamTranscript(pointer));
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
    else if (outcome.outcome === "skipped:no_project" || outcome.outcome === "skipped:no_folder" || outcome.outcome === "skipped:dream_run") {
      // Not looked at again on the next start: the owner dreams it by hand.
      recordDream(host.store, sessionId, outcome.outcome, deps.now?.() ?? new Date(), { via: "auto" });
    }
  }
  return outcomes;
}
