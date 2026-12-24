import { execFile } from "node:child_process";
import { open, readdir, stat } from "node:fs/promises";
import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { tools as coreTools } from "@reverie/core";

import type { MiniHost } from "../host.js";
import { loopbackUrl } from "../models/endpoint.js";
import type { HostStore } from "../ports/host-store.js";
import { claudeConfigDir, findClaude } from "../updates.js";
import { processAlive } from "../host-lock.js";
import { isDreamPrompt } from "./prompt.js";
import {
  CLAUDE_DREAM_TIMEOUT_MS,
  CLAUDE_SIGNED_OUT,
  DREAM_LEDGER_KEY,
  dreamClaimed,
  dreamRunIds,
  errorReason,
  isDreamFailure,
  isSettledOutcome,
  outcomeReason,
  ownerTurnText,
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
 * A dream run's own transcript is never one of the sessions: one whose id a
 * dream run was started under (`dream.runs`), or whose first owner turn is
 * the dream prompt, is left out.
 *
 * Sessions already in the dream ledger (run.ts, `dream.attempted`) with an
 * outcome that settled them (run.ts, SETTLED_OUTCOMES) are left out; one
 * that failed, that auto dream skipped for want of a project or a folder, or
 * that an older version marked "ran", is read again. Oldest first.
 *
 * One run at a time, across every project. The run's progress is the host.db
 * value `dream.project`: which project, how many sessions, how many done,
 * how many drafts went to review, and the pid of the process doing it. The
 * host starts that process detached (`reverie dream --project <slug>`, with
 * REVERIE_DREAMING=1, the hook's mechanism), and the UI reads the value.
 * A session that fails is counted in the run, with the last reason in words,
 * so the Projects card can say why after the run ends.
 *
 * Dream all is the same run over every registered project that is not
 * archived (`reverie dream --all`), in the same slot: the value says
 * `kind: "all"`, `project` is the project being read, and the totals are
 * across every project. It goes project by project, the project whose
 * oldest pending session is oldest first, and within a project oldest
 * session first. The ledger decides what is pending, so running it again
 * later reads only what is new or failed since. A project deleted before
 * the run reaches it is skipped.
 */

/** The host.db value that holds the project dream under way, or the last one. */
export const PROJECT_DREAM_KEY = "dream.project";

/** How long a run the host claimed may wait for its process to say its pid. Starting value. */
export const PROJECT_DREAM_START_GRACE_MS = 60_000;

/** How much of a transcript is read for its folder and first time. */
const HEAD_BYTES = 256 * 1024;

/** A session id as Claude Code names its transcript file. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export interface ProjectSession {
  sessionId: string;
  /** The transcript, absolute. */
  path: string;
  /** The folder the session worked in, from its transcript. */
  cwd: string;
  /** The first time the transcript carries, else the file's time. */
  startedAt: string;
}

/** A dream of one project, or Dream all over every project. */
export type ProjectDreamKind = "project" | "all";

export interface ProjectDreamRun {
  /** "all" for Dream all. Older values leave it out: a project dream. */
  kind: ProjectDreamKind;
  /** The project dreamed, or for Dream all the one being read (the last one, once it ends). */
  project: string;
  /** How many projects the run covers: 1 for a project dream, those with pending sessions for Dream all. */
  projects: number;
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
  /** Sessions that failed: the provider failed, or its answer was empty or not a draft. */
  failed: number;
  /** Why the last of those failed, in words. */
  lastFailure: string | null;
  /** What the sessions read so far cost, in US dollars, as the provider said. 0 for Ollama. */
  costUsd: number;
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

/**
 * The folder a transcript worked in, the first time it carries, and whether
 * it is a dream run's own (its first owner turn is the dream prompt), from
 * its first lines.
 */
export async function transcriptHead(path: string): Promise<{ cwd: string | null; startedAt: string | null; dreamRun: boolean }> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    let cwd: string | null = null;
    let startedAt: string | null = null;
    let firstTurn: string | null = null;
    for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
      if (cwd !== null && startedAt !== null && firstTurn !== null) break;
      if (!line.includes('"cwd"') && !line.includes('"timestamp"') && !line.includes('"user"')) continue;
      try {
        const parsed = JSON.parse(line) as { cwd?: unknown; timestamp?: unknown };
        if (cwd === null && typeof parsed.cwd === "string" && isAbsolute(parsed.cwd)) cwd = parsed.cwd;
        if (startedAt === null && typeof parsed.timestamp === "string" && !Number.isNaN(Date.parse(parsed.timestamp))) {
          startedAt = new Date(parsed.timestamp).toISOString();
        }
        if (firstTurn === null) firstTurn = ownerTurnText(parsed);
      } catch {
        // A cut or broken line: the next one may do.
      }
    }
    return { cwd, startedAt, dreamRun: firstTurn !== null && isDreamPrompt(firstTurn) };
  } finally {
    await handle.close();
  }
}

/** True when the ledger says this session needs no other dream. */
export function settledInLedger(ledger: DreamLedger, sessionId: string): boolean {
  const entry = ledger[sessionId];
  return entry !== undefined && isSettledOutcome(entry.outcome);
}

/**
 * Every Claude Code session of one project on this machine, oldest first,
 * settled ones included. `localPaths` is every registered folder, so a
 * session in a folder another project holds more closely is left to it. A
 * dream run's own transcript is never one: its id is in `exclude` (the ids
 * dream runs were started under), or its first owner turn is the dream
 * prompt.
 */
export async function findProjectSessions(
  slug: string,
  localPaths: ReadonlyArray<{ project: string; path: string }>,
  projectsDir: string,
  options: { exclude?: ReadonlySet<string> } = {},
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
      if (!SESSION_ID.test(sessionId) || options.exclude?.has(sessionId)) continue;
      const path = join(dir, name);
      try {
        const head = await transcriptHead(path);
        if (head.cwd === null || head.dreamRun) continue;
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
  const sessions = await findProjectSessions(slug, host.store.listLocalPaths(), projectsDir, { exclude: dreamRunIds(host.store) });
  return sessions.filter((session) => !settledInLedger(ledger, session.sessionId));
}

/**
 * Whether the claude command is signed in: true, false, or null when it
 * cannot tell (an older claude, a slow one, an answer that is not JSON).
 */
export type ClaudeSignedIn = (claudePath: string, env: NodeJS.ProcessEnv) => Promise<boolean | null>;

/** How long `claude auth status` may take. Starting value. */
export const CLAUDE_AUTH_TIMEOUT_MS = 5000;

/** How long an answer from `claude auth status` is reused. Starting value. */
export const CLAUDE_AUTH_CACHE_MS = 30_000;

/** The env vars that sign a headless claude run in without `claude auth login`. */
export const CLAUDE_TOKEN_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;

/** The answer of `claude auth status`, read: loggedIn as it says, or null when it is not that JSON. */
export function parseAuthStatus(text: string): boolean | null {
  try {
    const parsed = JSON.parse(text.trim()) as { loggedIn?: unknown } | null;
    return typeof parsed?.loggedIn === "boolean" ? parsed.loggedIn : null;
  } catch {
    return null;
  }
}

const authCache = new Map<string, { at: number; signedIn: boolean | null }>();

/** Runs `claude auth status`, with a short timeout, its answer reused for a while so a GET stays fast. */
export const claudeSignedIn: ClaudeSignedIn = (claudePath, env) => {
  const cached = authCache.get(claudePath);
  if (cached && Date.now() - cached.at < CLAUDE_AUTH_CACHE_MS) return Promise.resolve(cached.signedIn);
  return new Promise((resolve) => {
    execFile(claudePath, ["auth", "status"], { env, timeout: CLAUDE_AUTH_TIMEOUT_MS, maxBuffer: 64 * 1024 }, (_error, stdout) => {
      // A signed out claude may exit non-zero: the JSON still says.
      const signedIn = parseAuthStatus(String(stdout ?? ""));
      authCache.set(claudePath, { at: Date.now(), signedIn });
      resolve(signedIn);
    });
  });
};

/** For a test: forgets every cached `claude auth status` answer. */
export function resetClaudeAuthCache(): void {
  authCache.clear();
}

export interface ProviderCheck {
  /** For a test: where claude is, or null for none. Defaults to findClaude. */
  claudePath?: string | null;
  /** For a test: whether claude is signed in. Defaults to claudeSignedIn. */
  signedIn?: ClaudeSignedIn;
}

/**
 * Why the configured provider cannot run, in words, or null when it can.
 * Checked before a run starts and again by the run itself. For the claude
 * CLI: it must be there, and signed in, unless the env the dream runs with
 * carries a token that signs it in.
 */
export async function providerProblem(
  host: MiniHost,
  settings: DreamSettings,
  env: NodeJS.ProcessEnv,
  check: ProviderCheck = {},
): Promise<string | null> {
  if (host.config().incognito) return "Incognito is on, so no session is read. Turn it off in Settings first.";
  if (settings.provider === "claude-cli") {
    const claude = check.claudePath === undefined ? findClaude(env) : check.claudePath;
    if (!claude) return "The claude command was not found on this machine, so the Claude CLI provider cannot run.";
    if (CLAUDE_TOKEN_ENV.some((name) => (env[name]?.trim() ?? "").length > 0)) return null;
    const signedIn = await (check.signedIn ?? claudeSignedIn)(claude, env).catch(() => null);
    return signedIn === false ? CLAUDE_SIGNED_OUT : null;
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
  const kind: ProjectDreamKind = run.kind === "all" ? "all" : "project";
  return {
    kind,
    project: run.project,
    projects: typeof run.projects === "number" ? run.projects : kind === "all" ? 0 : 1,
    pid: typeof run.pid === "number" && Number.isInteger(run.pid) && run.pid > 0 ? run.pid : null,
    provider: run.provider === "ollama" ? "ollama" : "claude-cli",
    total: typeof run.total === "number" ? run.total : 0,
    done: typeof run.done === "number" ? run.done : 0,
    queued: typeof run.queued === "number" ? run.queued : 0,
    startedAt: run.startedAt,
    finishedAt: typeof run.finishedAt === "string" ? run.finishedAt : null,
    error: typeof run.error === "string" ? run.error : null,
    failed: typeof run.failed === "number" ? run.failed : 0,
    lastFailure: typeof run.lastFailure === "string" ? run.lastFailure : null,
    costUsd: typeof run.costUsd === "number" && Number.isFinite(run.costUsd) ? run.costUsd : 0,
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

/** True when the stored run is the one named: Dream all, or a dream of that project. */
function sameRun(run: ProjectDreamRun, kind: ProjectDreamKind, project: string): boolean {
  return run.kind === kind && (kind === "all" || run.project === project);
}

/** Why a new run cannot start while `holder` runs, in words. */
export function dreamHolderText(holder: ProjectDreamRun): string {
  return holder.kind === "all"
    ? "Dream all is running over every project. One dream runs at a time."
    : `A dream is already running for ${holder.project}. One runs at a time.`;
}

/**
 * Takes the one run slot, for a project or for Dream all, or says who holds
 * it. `pid` is the process that will do the work, when it is known.
 */
export function claimProjectDream(
  store: HostStore,
  run: Omit<ProjectDreamRun, "kind" | "projects" | "done" | "queued" | "finishedAt" | "error" | "failed" | "lastFailure" | "costUsd"> & {
    kind?: ProjectDreamKind;
    projects?: number;
  },
  options: { now?: Date; alive?: (pid: number) => boolean; self?: number } = {},
): { claimed: true } | { claimed: false; holder: ProjectDreamRun } {
  const now = options.now ?? new Date();
  const kind = run.kind ?? "project";
  let holder: ProjectDreamRun | null = null;
  store.updateValues([PROJECT_DREAM_KEY], (current) => {
    const existing = runOf(current[PROJECT_DREAM_KEY]);
    // A run the host claimed for this very process is this process's to take over.
    const ours = existing !== null && options.self !== undefined && existing.pid === options.self && sameRun(existing, kind, run.project);
    if (!ours && runActive(existing, now, options.alive)) {
      holder = existing;
      return {};
    }
    return {
      [PROJECT_DREAM_KEY]: {
        ...run,
        kind,
        projects: run.projects ?? 1,
        done: 0,
        queued: 0,
        finishedAt: null,
        error: null,
        failed: 0,
        lastFailure: null,
        costUsd: 0,
      },
    };
  });
  return holder ? { claimed: false, holder } : { claimed: true };
}

/** Sets the pid of the process the host started for the run it claimed. */
export function setProjectDreamPid(
  store: HostStore,
  project: string,
  pid: number | null,
  error: string | null = null,
  kind: ProjectDreamKind = "project",
): void {
  store.updateValues([PROJECT_DREAM_KEY], (current) => {
    const run = runOf(current[PROJECT_DREAM_KEY]);
    if (!run || !sameRun(run, kind, project) || run.finishedAt !== null) return {};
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
    if (entry && isSettledOutcome(entry.outcome)) return {};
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
  /** For a test: whether claude is signed in. Defaults to claudeSignedIn. */
  claudeSignedIn?: ClaudeSignedIn;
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
  | { ran: true; total: number; outcomes: DreamOutcome[]; queued: number; failed: number; lastFailure: string | null; costUsd: number }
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
  const problem = await providerProblem(host, settings, env, {
    ...(deps.claudePath === undefined ? {} : { claudePath: deps.claudePath }),
    ...(deps.claudeSignedIn ? { signedIn: deps.claudeSignedIn } : {}),
  });
  if (problem !== null) {
    // The host claimed the run for this process: it ends here, and says why.
    stopClaimedRun(host.store, "project", slug, self, problem, now());
    return { ran: false, reason: problem };
  }

  const claim = claimProjectDream(
    host.store,
    { project: slug, pid: self, provider: settings.provider, total: 0, startedAt: now().toISOString() },
    { now: now(), self, ...(deps.alive ? { alive: deps.alive } : {}) },
  );
  if (!claim.claimed) {
    return { ran: false, reason: dreamHolderText(claim.holder) };
  }

  const outcomes: DreamOutcome[] = [];
  let queued = 0;
  let costUsd = 0;
  let total = 0;
  let failed = 0;
  let lastFailure: string | null = null;
  try {
    const sessions = await pendingProjectSessions(host, slug, deps.projectsDir ?? claudeProjectsDir(env));
    total = sessions.length;
    patchRun(host.store, { total });
    const folders = host.store.listLocalPaths(slug).map((entry) => entry.path);

    let stopped: string | null = null;
    for (const [index, session] of sessions.entries()) {
      const outcome = await dreamProjectSession(host, session, folders, settings, deps);
      outcomes.push(outcome);
      queued += outcome.queued ?? 0;
      costUsd += outcome.costUsd ?? 0;
      if (isDreamFailure(outcome.outcome)) {
        failed += 1;
        lastFailure = outcome.reason ?? outcomeReason(outcome.outcome);
      }
      patchRun(host.store, { done: index + 1, queued, failed, lastFailure, costUsd });
      deps.onSession?.(outcome, index, total);
      // Signed out: every other session would fail the same way. They stay to dream once it is signed in.
      if (outcome.reason === CLAUDE_SIGNED_OUT) {
        stopped = CLAUDE_SIGNED_OUT;
        break;
      }
    }
    patchRun(host.store, { finishedAt: now().toISOString(), ...(stopped ? { error: stopped } : {}) });
  } catch (error) {
    patchRun(host.store, { finishedAt: now().toISOString(), error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  return { ran: true, total, outcomes, queued, failed, lastFailure, costUsd };
}

/** Ends the run the host claimed for this process, before any session, saying why. */
function stopClaimedRun(store: HostStore, kind: ProjectDreamKind, project: string, pid: number, error: string, at: Date): void {
  store.updateValues([PROJECT_DREAM_KEY], (current) => {
    const run = runOf(current[PROJECT_DREAM_KEY]);
    if (!run || !sameRun(run, kind, project) || (run.pid !== null && run.pid !== pid) || run.finishedAt !== null) return {};
    return { [PROJECT_DREAM_KEY]: { ...run, finishedAt: at.toISOString(), error } };
  });
}

async function dreamProjectSession(
  host: MiniHost,
  session: ProjectSession,
  folders: string[],
  settings: DreamSettings,
  deps: DreamDeps,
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
  } catch (error) {
    outcome = { session: id, outcome: "failed:error", reason: errorReason(error) };
  }
  // The claude CLI does not say how many it queued: the review queue does.
  if (outcome.queued === undefined) {
    outcome = { ...outcome, queued: Math.max(0, host.store.listProposals("pending").length - pendingBefore) };
  }
  if (marked) await coreTools.shared.clearReadyForExtraction(host.ports, id);
  recordDream(host.store, id, outcome.outcome, at(), { reason: outcome.reason ?? null, via: "project", costUsd: outcome.costUsd ?? null });
  return outcome;
}

/** One project's share of Dream all: its sessions not dreamed yet, oldest first. */
export interface AllDreamProject {
  slug: string;
  name: string;
  sessions: ProjectSession[];
}

/**
 * What Dream all would read: every registered project that is not archived
 * and has sessions not dreamed yet, the project whose oldest pending session
 * is oldest first, each project's sessions oldest first.
 */
export async function pendingAllSessions(host: MiniHost, projectsDir: string): Promise<AllDreamProject[]> {
  const projects = await host.silo.project.findMany({ where: { archived: false }, select: { slug: true, name: true }, orderBy: { slug: "asc" } });
  const ledger = readDreamLedger(host.store);
  const localPaths = host.store.listLocalPaths();
  const exclude = dreamRunIds(host.store);
  const plan: AllDreamProject[] = [];
  for (const project of projects) {
    const sessions = (await findProjectSessions(project.slug, localPaths, projectsDir, { exclude })).filter(
      (session) => !settledInLedger(ledger, session.sessionId),
    );
    if (sessions.length > 0) plan.push({ slug: project.slug, name: project.name, sessions });
  }
  plan.sort((a, b) => a.sessions[0]!.startedAt.localeCompare(b.sessions[0]!.startedAt) || a.slug.localeCompare(b.slug));
  return plan;
}

export interface AllDreamDeps extends Omit<ProjectDreamDeps, "onSession"> {
  /** Called after each session, for the CLI's lines. `index` counts across every project. */
  onSession?: (outcome: DreamOutcome, index: number, total: number, project: string) => void;
}

export type AllDreamResult =
  | {
      ran: true;
      total: number;
      projects: number;
      outcomes: DreamOutcome[];
      queued: number;
      failed: number;
      lastFailure: string | null;
      costUsd: number;
      /** Why it stopped before the end, when it did. */
      stopped: string | null;
    }
  | { ran: false; reason: string };

/**
 * Dream all, in the process the host started (or run by hand). The same
 * checks and the same per session work as a project dream, over every
 * project pendingAllSessions finds, one session at a time. A project gone
 * by the time the run reaches it is skipped, and its sessions leave the
 * total. A sign-in failure stops the whole run, as it stops a project dream.
 */
export async function runAllDream(host: MiniHost, deps: AllDreamDeps = {}): Promise<AllDreamResult> {
  const env = deps.env ?? process.env;
  const now = () => deps.now?.() ?? new Date();
  const self = deps.pid ?? process.pid;

  const settings = readDreamSettings(host.store);
  const problem = await providerProblem(host, settings, env, {
    ...(deps.claudePath === undefined ? {} : { claudePath: deps.claudePath }),
    ...(deps.claudeSignedIn ? { signedIn: deps.claudeSignedIn } : {}),
  });
  if (problem !== null) {
    stopClaimedRun(host.store, "all", "", self, problem, now());
    return { ran: false, reason: problem };
  }

  const plan = await pendingAllSessions(host, deps.projectsDir ?? claudeProjectsDir(env));
  let total = plan.reduce((sum, entry) => sum + entry.sessions.length, 0);
  let projects = plan.length;
  const claim = claimProjectDream(
    host.store,
    { kind: "all", project: plan[0]?.slug ?? "", projects, pid: self, provider: settings.provider, total, startedAt: now().toISOString() },
    { now: now(), self, ...(deps.alive ? { alive: deps.alive } : {}) },
  );
  if (!claim.claimed) return { ran: false, reason: dreamHolderText(claim.holder) };

  const outcomes: DreamOutcome[] = [];
  let queued = 0;
  let failed = 0;
  let lastFailure: string | null = null;
  let costUsd = 0;
  let done = 0;
  let stopped: string | null = null;
  try {
    for (const entry of plan) {
      const exists = await host.silo.project.findUnique({ where: { slug: entry.slug }, select: { slug: true } });
      if (!exists) {
        // Deleted since the run began: its sessions are no longer part of it.
        total -= entry.sessions.length;
        projects -= 1;
        patchRun(host.store, { total, projects });
        continue;
      }
      patchRun(host.store, { project: entry.slug });
      const folders = host.store.listLocalPaths(entry.slug).map((path) => path.path);
      for (const session of entry.sessions) {
        const outcome = await dreamProjectSession(host, session, folders, settings, deps);
        outcomes.push(outcome);
        queued += outcome.queued ?? 0;
        costUsd += outcome.costUsd ?? 0;
        if (isDreamFailure(outcome.outcome)) {
          failed += 1;
          lastFailure = outcome.reason ?? outcomeReason(outcome.outcome);
        }
        done += 1;
        patchRun(host.store, { done, queued, failed, lastFailure, costUsd });
        deps.onSession?.(outcome, done - 1, total, entry.slug);
        // Signed out: every other session would fail the same way. They stay to dream once it is signed in.
        if (outcome.reason === CLAUDE_SIGNED_OUT) {
          stopped = CLAUDE_SIGNED_OUT;
          break;
        }
      }
      if (stopped) break;
    }
    patchRun(host.store, { finishedAt: now().toISOString(), ...(stopped ? { error: stopped } : {}) });
  } catch (error) {
    patchRun(host.store, { finishedAt: now().toISOString(), error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  return { ran: true, total, projects, outcomes, queued, failed, lastFailure, costUsd, stopped };
}
