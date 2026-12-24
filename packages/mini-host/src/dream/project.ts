import { open, readdir, stat } from "node:fs/promises";
import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { tools as coreTools } from "@reverie/core";

import type { MiniHost } from "../host.js";
import { loopbackUrl } from "../models/endpoint.js";
import type { HostStore } from "../ports/host-store.js";
import { claudeConfigDir, findClaude } from "../updates.js";
import { processAlive } from "../host-lock.js";
import {
  CLAUDE_DREAM_TIMEOUT_MS,
  DREAM_LEDGER_KEY,
  dreamClaimed,
  readDreamLedger,
  recordDream,
  type DreamDeps,
  type DreamLedger,
  type DreamOutcome,
} from "./run.js";
import { readDreamSettings, type DreamSettings } from "./settings.js";

/**
 * The project dream: the owner, from the Projects screen, asks Reverie to
 * draft memories from a project's past Claude Code sessions. A manual action,
 * so it runs whether auto dream is on or off, with the provider picked in
 * Settings, and every draft still waits in review.
 *
 * Sessions are found on this machine, in Claude Code's own folder
 * (~/.claude/projects, or CLAUDE_CONFIG_DIR/projects): every transcript whose
 * `cwd` is one of the project's folders or inside one, and that no other
 * registered folder holds more closely. Claude Code names each folder there
 * after the path it worked in, every character other than a letter or a
 * digit written as "-", so only the folders whose name starts with a
 * project folder's are opened. Transcripts are read here and never copied.
 *
 * Sessions already in the dream ledger (run.ts, `dream.attempted`) with an
 * outcome that settled them are left out; one that failed, or that auto dream
 * skipped for want of a project or a folder, is read again. Oldest first.
 *
 * One run at a time, across every project. The run's progress is the host.db
 * value `dream.project`: which project, how many sessions, how many done,
 * how many drafts went to review, and the pid of the process doing it. The
 * host starts that process detached (`reverie dream --project <slug>`, with
 * REVERIE_DREAMING=1, the hook's mechanism), and the UI reads the value.
 */

/** The host.db value that holds the project dream under way, or the last one. */
export const PROJECT_DREAM_KEY = "dream.project";

/** How long a run the host claimed may wait for its process to say its pid. Starting value. */
export const PROJECT_DREAM_START_GRACE_MS = 60_000;

/** How much of a transcript is read for its folder and first time. */
const HEAD_BYTES = 256 * 1024;

/** A session id as Claude Code names its transcript file. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/**
 * Ledger outcomes that settle a session: it was drafted from, or the filter
 * found nothing worth keeping. Anything else (failed, a bad answer, a skip
 * for want of a project or a folder, a claim that never finished) is tried
 * again by the next project dream.
 */
const SETTLED = new Set(["ran", "drafted", "nothing", "skipped:short", "skipped:no_signal"]);

export interface ProjectSession {
  sessionId: string;
  /** The transcript, absolute. */
  path: string;
  /** The folder the session worked in, from its transcript. */
  cwd: string;
  /** The first time the transcript carries, else the file's time. */
  startedAt: string;
}

export interface ProjectDreamRun {
  project: string;
  /** The process doing it, once known. */
  pid: number | null;
  provider: DreamSettings["provider"];
  total: number;
  /** Sessions finished, whatever became of them. */
  done: number;
  /** Drafts that went to review during the run. */
  queued: number;
  startedAt: string;
  finishedAt: string | null;
  /** Why it stopped short, in words, when it did. */
  error: string | null;
}

/** The run as the UI reads it: the stored value, and whether it is still going. */
export interface ProjectDreamState {
  run: ProjectDreamRun | null;
  active: boolean;
}

/** Claude Code's projects folder. */
export function claudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(claudeConfigDir(env), "projects");
}

/** How Claude Code names the folder it keeps a working folder's transcripts in. */
export function encodeClaudeFolder(folder: string): string {
  return folder.replace(/[^a-zA-Z0-9]/g, "-");
}

/** The folder a transcript worked in and the first time it carries, from its first lines. */
export async function transcriptHead(path: string): Promise<{ cwd: string | null; startedAt: string | null }> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    let cwd: string | null = null;
    let startedAt: string | null = null;
    for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
      if (cwd !== null && startedAt !== null) break;
      if (!line.includes('"cwd"') && !line.includes('"timestamp"')) continue;
      try {
        const parsed = JSON.parse(line) as { cwd?: unknown; timestamp?: unknown };
        if (cwd === null && typeof parsed.cwd === "string" && isAbsolute(parsed.cwd)) cwd = parsed.cwd;
        if (startedAt === null && typeof parsed.timestamp === "string" && !Number.isNaN(Date.parse(parsed.timestamp))) {
          startedAt = new Date(parsed.timestamp).toISOString();
        }
      } catch {
        // A cut or broken line: the next one may do.
      }
    }
    return { cwd, startedAt };
  } finally {
    await handle.close();
  }
}

/** True when the ledger says this session needs no other dream. */
export function settledInLedger(ledger: DreamLedger, sessionId: string): boolean {
  const entry = ledger[sessionId];
  return entry !== undefined && SETTLED.has(entry.outcome);
}

/**
 * Every Claude Code session of one project on this machine, oldest first,
 * settled ones included. `localPaths` is every registered folder, so a
 * session in a folder another project holds more closely is left to it.
 */
export async function findProjectSessions(
  slug: string,
  localPaths: ReadonlyArray<{ project: string; path: string }>,
  projectsDir: string,
): Promise<ProjectSession[]> {
  const folders = localPaths
    .filter((entry) => entry.project === slug)
    .map((entry) => coreTools.shared.normaliseFolder(entry.path))
    .filter((folder): folder is string => folder !== null);
  if (folders.length === 0) return [];
  const prefixes = folders.map(encodeClaudeFolder);

  let dirs: string[];
  try {
    dirs = (await readdir(projectsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && prefixes.some((prefix) => entry.name.startsWith(prefix)))
      .map((entry) => join(projectsDir, entry.name));
  } catch {
    return [];
  }

  const found: ProjectSession[] = [];
  for (const dir of dirs) {
    let files: string[];
    try {
      files = (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const name of files) {
      const sessionId = name.slice(0, -".jsonl".length);
      if (!SESSION_ID.test(sessionId)) continue;
      const path = join(dir, name);
      try {
        const head = await transcriptHead(path);
        if (head.cwd === null) continue;
        const holder = coreTools.shared.longestPathMatch(localPaths, head.cwd);
        if (holder?.project !== slug) continue;
        const startedAt = head.startedAt ?? (await stat(path)).mtime.toISOString();
        found.push({ sessionId, path, cwd: coreTools.shared.normaliseFolder(head.cwd) ?? head.cwd, startedAt });
      } catch {
        // A transcript that cannot be read is not one of the project's sessions for now.
      }
    }
  }
  found.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.sessionId.localeCompare(b.sessionId));
  return found;
}

/** The project's sessions not yet dreamed, oldest first. */
export async function pendingProjectSessions(
  host: MiniHost,
  slug: string,
  projectsDir: string,
): Promise<ProjectSession[]> {
  const ledger = readDreamLedger(host.store);
  const sessions = await findProjectSessions(slug, host.store.listLocalPaths(), projectsDir);
  return sessions.filter((session) => !settledInLedger(ledger, session.sessionId));
}

/**
 * Why the configured provider cannot run, in words, or null when it can.
 * Checked before a run starts and again by the run itself.
 */
export function providerProblem(host: MiniHost, settings: DreamSettings, env: NodeJS.ProcessEnv, claudePath?: string | null): string | null {
  if (host.config().incognito) return "Incognito is on, so no session is read. Turn it off in Settings first.";
  if (settings.provider === "claude-cli") {
    const claude = claudePath === undefined ? findClaude(env) : claudePath;
    return claude ? null : "The claude command was not found on this machine, so the Claude CLI provider cannot run.";
  }
  try {
    loopbackUrl(settings.ollamaUrl);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (!settings.ollamaModel) return "No Ollama model is named. Name one you have pulled in Settings first.";
  return null;
}

function runOf(value: unknown): ProjectDreamRun | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const run = value as Partial<ProjectDreamRun>;
  if (typeof run.project !== "string" || typeof run.startedAt !== "string") return null;
  return {
    project: run.project,
    pid: typeof run.pid === "number" && Number.isInteger(run.pid) && run.pid > 0 ? run.pid : null,
    provider: run.provider === "ollama" ? "ollama" : "claude-cli",
    total: typeof run.total === "number" ? run.total : 0,
    done: typeof run.done === "number" ? run.done : 0,
    queued: typeof run.queued === "number" ? run.queued : 0,
    startedAt: run.startedAt,
    finishedAt: typeof run.finishedAt === "string" ? run.finishedAt : null,
    error: typeof run.error === "string" ? run.error : null,
  };
}

/** True while a run is going: not finished, and its process alive (or just claimed and not started yet). */
export function runActive(run: ProjectDreamRun | null, now: Date = new Date(), alive: (pid: number) => boolean = processAlive): boolean {
  if (run === null || run.finishedAt !== null) return false;
  if (run.pid !== null) return alive(run.pid);
  return now.getTime() - Date.parse(run.startedAt) < PROJECT_DREAM_START_GRACE_MS;
}

export function readProjectDream(store: HostStore, now: Date = new Date(), alive?: (pid: number) => boolean): ProjectDreamState {
  const run = runOf(store.readValue(PROJECT_DREAM_KEY));
  return { run, active: runActive(run, now, alive) };
}

function patchRun(store: HostStore, patch: Partial<ProjectDreamRun>): void {
  store.updateValues([PROJECT_DREAM_KEY], (current) => {
    const run = runOf(current[PROJECT_DREAM_KEY]);
    return run ? { [PROJECT_DREAM_KEY]: { ...run, ...patch } } : {};
  });
}

/**
 * Takes the one run slot for a project, or says who holds it. `pid` is the
 * process that will do the work, when it is known.
 */
export function claimProjectDream(
  store: HostStore,
  run: Omit<ProjectDreamRun, "done" | "queued" | "finishedAt" | "error">,
  options: { now?: Date; alive?: (pid: number) => boolean; self?: number } = {},
): { claimed: true } | { claimed: false; holder: ProjectDreamRun } {
  const now = options.now ?? new Date();
  let holder: ProjectDreamRun | null = null;
  store.updateValues([PROJECT_DREAM_KEY], (current) => {
    const existing = runOf(current[PROJECT_DREAM_KEY]);
    // A run the host claimed for this very process is this process's to take over.
    const ours = existing !== null && options.self !== undefined && existing.pid === options.self && existing.project === run.project;
    if (!ours && runActive(existing, now, options.alive)) {
      holder = existing;
      return {};
    }
    return { [PROJECT_DREAM_KEY]: { ...run, done: 0, queued: 0, finishedAt: null, error: null } };
  });
  return holder ? { claimed: false, holder } : { claimed: true };
}

/** Sets the pid of the process the host started for the run it claimed. */
export function setProjectDreamPid(store: HostStore, project: string, pid: number | null, error: string | null = null): void {
  store.updateValues([PROJECT_DREAM_KEY], (current) => {
    const run = runOf(current[PROJECT_DREAM_KEY]);
    if (!run || run.project !== project || run.finishedAt !== null) return {};
    return {
      [PROJECT_DREAM_KEY]:
        pid === null
          ? { ...run, finishedAt: new Date().toISOString(), error: error ?? "The dream process could not be started." }
          : { ...run, pid },
    };
  });
}

/** Claims one session in the ledger for the project dream: unless it is settled or another run holds it now. */
export function claimForProject(store: HostStore, sessionId: string, now: Date = new Date()): boolean {
  let claimed = false;
  store.updateValues([DREAM_LEDGER_KEY], (current) => {
    const ledger = (current[DREAM_LEDGER_KEY] ?? {}) as DreamLedger;
    const entry = ledger[sessionId];
    if (entry && SETTLED.has(entry.outcome)) return {};
    if (entry?.outcome === "started" && now.getTime() - Date.parse(entry.at) < CLAUDE_DREAM_TIMEOUT_MS + 5 * 60_000) return {};
    claimed = true;
    return { [DREAM_LEDGER_KEY]: { ...ledger, [sessionId]: { at: now.toISOString(), outcome: "started" } } };
  });
  return claimed;
}

function folderFor(session: ProjectSession, folders: string[]): string | null {
  const candidates = [session.cwd, ...folders];
  for (const folder of candidates) {
    try {
      if (statSync(folder).isDirectory()) return folder;
    } catch {
      // Gone from this machine: the next one may do.
    }
  }
  return null;
}

export interface ProjectDreamDeps extends DreamDeps {
  /** Claude Code's projects folder. Defaults to claudeProjectsDir(env). */
  projectsDir?: string;
  /** For a test: whether a pid is alive. */
  alive?: (pid: number) => boolean;
  /** This process's pid. Defaults to process.pid. */
  pid?: number;
  /** Called after each session, for the CLI's lines. */
  onSession?: (outcome: DreamOutcome, index: number, total: number) => void;
}

export type ProjectDreamResult =
  | { ran: true; total: number; outcomes: DreamOutcome[]; queued: number }
  | { ran: false; reason: string };

/**
 * The project dream itself, in the process the host started (or run by hand
 * from a terminal). Walks the project's sessions not yet dreamed, oldest
 * first, one at a time: each is marked waiting for extraction with its
 * transcript, passed through the filter and the provider like an auto dream,
 * and recorded in the ledger. A session this run marked and that is still
 * waiting afterwards (skipped, or failed) is taken off the waiting list
 * again, so the list holds what it held before.
 */
export async function runProjectDream(host: MiniHost, slug: string, deps: ProjectDreamDeps = {}): Promise<ProjectDreamResult> {
  const env = deps.env ?? process.env;
  const now = () => deps.now?.() ?? new Date();
  const self = deps.pid ?? process.pid;
  const project = await host.silo.project.findUnique({ where: { slug }, select: { slug: true } });
  if (!project) return { ran: false, reason: `No project ${slug}.` };

  const settings = readDreamSettings(host.store);
  const problem = providerProblem(host, settings, env, deps.claudePath);
  if (problem !== null) return { ran: false, reason: problem };

  const claim = claimProjectDream(
    host.store,
    { project: slug, pid: self, provider: settings.provider, total: 0, startedAt: now().toISOString() },
    { now: now(), self, ...(deps.alive ? { alive: deps.alive } : {}) },
  );
  if (!claim.claimed) {
    return { ran: false, reason: `A dream is already running for ${claim.holder.project}. One runs at a time.` };
  }

  const outcomes: DreamOutcome[] = [];
  let queued = 0;
  let total = 0;
  try {
    const sessions = await pendingProjectSessions(host, slug, deps.projectsDir ?? claudeProjectsDir(env));
    total = sessions.length;
    patchRun(host.store, { total });
    const folders = host.store.listLocalPaths(slug).map((entry) => entry.path);

    for (const [index, session] of sessions.entries()) {
      const outcome = await dreamProjectSession(host, session, folders, settings, deps);
      outcomes.push(outcome);
      queued += outcome.queued ?? 0;
      patchRun(host.store, { done: index + 1, queued });
      deps.onSession?.(outcome, index, total);
    }
    patchRun(host.store, { finishedAt: now().toISOString() });
  } catch (error) {
    patchRun(host.store, { finishedAt: now().toISOString(), error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  return { ran: true, total, outcomes, queued };
}

async function dreamProjectSession(
  host: MiniHost,
  session: ProjectSession,
  folders: string[],
  settings: DreamSettings,
  deps: ProjectDreamDeps,
): Promise<DreamOutcome> {
  const id = session.sessionId;
  const at = () => deps.now?.() ?? new Date();
  const folder = folderFor(session, folders);
  if (folder === null) return { session: id, outcome: "skipped:no_folder" };
  if (!claimForProject(host.store, id, at())) return { session: id, outcome: "skipped:claimed" };

  const ready = await coreTools.shared.readyForExtraction(host.ports);
  const marked = !ready.includes(id);
  await coreTools.shared.endSession(host.ports, id, session.path, { count: false });

  const pendingBefore = host.store.listProposals("pending").length;
  let outcome: DreamOutcome;
  try {
    outcome = await dreamClaimed(host, id, folder, settings, deps);
  } catch {
    outcome = { session: id, outcome: "failed:error" };
  }
  // The claude CLI does not say how many it queued: the review queue does.
  if (outcome.queued === undefined) {
    outcome = { ...outcome, queued: Math.max(0, host.store.listProposals("pending").length - pendingBefore) };
  }
  if (marked) await coreTools.shared.clearReadyForExtraction(host.ports, id);
  recordDream(host.store, id, outcome.outcome, at());
  return outcome;
}
