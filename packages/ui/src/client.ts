/**
 * The only thing in this package that talks to the host.
 *
 * Every read and every write goes through POST /rpc, which is the same
 * registry an assistant reaches over MCP: no privileged path for the UI, no
 * second way into the database, and nothing here builds SQL. Lifted from
 * Fellowship's client.ts.
 *
 * One call leaves /rpc: the owner's decision on a proposal goes to
 * POST /host/review/:id/:decision, the route the mini-host keeps for its UI,
 * as Fellowship's does. That route runs memory.decide through the same
 * registry with confirmedByUser set, because the owner clicking Confirm is
 * the yes the flag stands for. A decision with parts (an occasion or a note
 * riding inside a proposal, decided one by one) goes over /rpc to
 * memory.decide instead, since the host route takes no parts.
 *
 * The other calls that leave /rpc are the host's own, not the module's: the
 * opt-in plugin update check (/host/updates), the opt-in auto dream
 * settings (/host/dream) and the desktop app (/host/app), behind the
 * Settings screen and the rail line, and the Projects screen's delete and
 * dream (/host/projects) and Dream all (/host/dream/all). Lifted from
 * Fellowship's client.ts. Their writes are JSON posts, as /rpc is. Delete runs memory.set_projects through the
 * same registry, with confirmedByUser set by the owner's click.
 */

export type ToolErrorCode =
  | "unknown_tool"
  | "invalid_input"
  | "not_found"
  | "refused"
  | "conflict"
  | "unavailable"
  | "not_implemented"
  | "failed"
  | "unreachable";

export class RpcError extends Error {
  readonly code: ToolErrorCode;
  readonly detail: unknown;
  readonly tool: string;

  constructor(tool: string, code: ToolErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = "RpcError";
    this.tool = tool;
    this.code = code;
    this.detail = detail;
  }

  /** True when the caller can fix the input and try again. */
  get isInput(): boolean {
    return this.code === "invalid_input";
  }

  /** The field messages behind an invalid_input, when the host sent them. */
  get issues(): Array<{ path: string; message: string }> {
    const detail = this.detail as { issues?: Array<{ path?: unknown[]; message?: string }> };
    return (detail?.issues ?? []).map((issue) => ({
      path: (issue.path ?? []).join("."),
      message: issue.message ?? "Invalid",
    }));
  }
}

interface RpcSuccess<T> {
  ok: true;
  tool: string;
  result: T;
}

interface RpcFailure {
  ok: false;
  tool: string;
  error: { code: ToolErrorCode; message: string; detail?: unknown };
}

/** Where the host is. Same origin in the build, proxied in development. */
export const BASE = "";

export async function rpc<T>(tool: string, input: unknown = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool, input }),
    });
  } catch (error) {
    throw new RpcError(
      tool,
      "unreachable",
      `Could not reach the host. Is it running? (${error instanceof Error ? error.message : String(error)})`,
    );
  }

  let body: RpcSuccess<T> | RpcFailure;
  try {
    body = (await response.json()) as RpcSuccess<T> | RpcFailure;
  } catch {
    throw new RpcError(tool, "failed", `The host answered ${response.status} with no JSON.`);
  }

  if (!body.ok) {
    throw new RpcError(tool, body.error.code, body.error.message, body.error.detail);
  }
  return body.result;
}

export interface DecisionAnswer {
  ok: boolean;
  /** The refusal, when the write the proposal names did not happen. The proposal stays pending. */
  message?: string;
  /** The call number the confirmed write committed, when it committed a memory. */
  committed?: string | null;
}

export const host = {
  /**
   * The owner's yes or no to one whole proposal. Confirming runs the tool the
   * proposal names; a refusal leaves the proposal pending and says why.
   */
  async decide(id: string, decision: "confirm" | "reject"): Promise<DecisionAnswer> {
    let response: Response;
    try {
      response = await fetch(`${BASE}/host/review/${encodeURIComponent(id)}/${decision}`, { method: "POST" });
    } catch (error) {
      return {
        ok: false,
        message: `Could not reach the host. Is it running? (${error instanceof Error ? error.message : String(error)})`,
      };
    }
    const body = (await response.json().catch(() => null)) as {
      ok?: boolean;
      committed?: { call: string } | null;
      error?: { message?: string } | string;
    } | null;

    if (response.ok && body?.ok) return { ok: true, committed: body.committed?.call ?? null };

    const error = body?.error;
    return {
      ok: false,
      message: typeof error === "string" ? error : (error?.message ?? `The host answered ${response.status}`),
    };
  },
};

/** The plugin update check. Mirrors UpdateStatus in mini-host's updates.ts. */
export interface UpdateStatus {
  enabled: boolean;
  installed: {
    pluginId: string;
    marketplace: string;
    version: string;
    scope: string;
    installPath: string | null;
  } | null;
  latest: { version: string; tag: string; url: string; publishedAt: string | null } | null;
  updateAvailable: boolean;
  checkedAt: string | null;
  error: string | null;
  command: string | null;
}

export interface DesktopAppStatus {
  supported: boolean;
  path: string;
  /** The installed app's version, null when it is not installed. */
  version: string | null;
  /** The version an install would fetch: the host's own. */
  available: string;
}

export interface InstallResult {
  ok: boolean;
  message: string;
  output: string;
  command: string | null;
}

export interface AppInstallResult {
  ok: boolean;
  message: string;
  version: string | null;
}

type HostPath = `/host/${string}`;

async function hostGet<T>(path: HostPath): Promise<T> {
  const response = await fetch(`${BASE}${path}`);
  if (!response.ok) throw new Error(`The host answered ${response.status}`);
  return (await response.json()) as T;
}

/** A JSON post; the answer is read whatever the status, since a failure says what to do instead. */
async function hostPost<T>(path: HostPath, body: unknown): Promise<{ status: number; body: T | null }> {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as T | null };
}

export const updates = {
  /** Never reaches the network while the check is off, and at most once a day while it is on. */
  status: () => hostGet<UpdateStatus>("/host/updates"),

  /** Asks GitHub now, past the day long cache. */
  async check(): Promise<UpdateStatus> {
    const answer = await hostPost<UpdateStatus>("/host/updates/check", {});
    if (!answer.body || answer.status !== 200) throw new Error(`The host answered ${answer.status}`);
    return answer.body;
  },

  async setEnabled(enabled: boolean): Promise<UpdateStatus> {
    const answer = await hostPost<UpdateStatus>("/host/updates/settings", { enabled });
    if (!answer.body || answer.status !== 200) throw new Error(`The host answered ${answer.status}`);
    return answer.body;
  },

  /** Runs claude plugin update on the host. The answer says what happened either way. */
  async install(): Promise<InstallResult> {
    const answer = await hostPost<InstallResult>("/host/updates/install", {});
    return answer.body ?? { ok: false, message: `The host answered ${answer.status}`, output: "", command: null };
  },

  app: () => hostGet<DesktopAppStatus>("/host/app"),

  /** Downloads the desktop app from the release; the answer says what happened either way. */
  async installApp(): Promise<AppInstallResult> {
    const answer = await hostPost<AppInstallResult>("/host/app/install", {});
    return answer.body ?? { ok: false, message: `The host answered ${answer.status}`, version: null };
  },
};

/** Auto dream. Mirrors DreamSettings in mini-host's dream/settings.ts. */
export type DreamProvider = "claude-cli" | "ollama";

export interface DreamSettings {
  auto: boolean;
  provider: DreamProvider;
  ollamaUrl: string;
  ollamaModel: string | null;
}

/** The most recent auto dream that failed, as the host's ledger records it. */
export interface AutoDreamFailure {
  session: string;
  at: string;
  outcome: string;
  reason: string;
}

export const dream = {
  /** The settings, and the most recent auto dream failure, if any. */
  settings: () => hostGet<DreamSettings & { lastAutoFailure?: AutoDreamFailure | null }>("/host/dream"),

  /** Saves part of the settings. The host's refusal comes back as the error's message. */
  async save(patch: Partial<DreamSettings>): Promise<DreamSettings> {
    const answer = await hostPost<DreamSettings & { error?: string }>("/host/dream/settings", patch);
    if (!answer.body || answer.status !== 200) {
      throw new Error(answer.body?.error ?? `The host answered ${answer.status}`);
    }
    return answer.body;
  },
};

/** What became of a deleted project's shelf or tag. Mirrors HomeOutcome in core's projects.ts. */
export interface HomeOutcome {
  name: string;
  removed: boolean;
  kept: string | null;
}

/** Mirrors ProjectDeleted in core's set-projects.ts. */
export interface ProjectDeleted {
  slug: string;
  name: string;
  folders: string[] | null;
  unlinked: number;
  unlinkedCalls: string[];
  shelf: HomeOutcome | null;
  tag: HomeOutcome | null;
}

/** A project dream under way, or the last one. Mirrors ProjectDreamRun in mini-host's dream/project.ts. */
export interface ProjectDreamRun {
  /** "all" for Dream all. Older hosts leave it out: a project dream. */
  kind?: "project" | "all";
  /** The project dreamed, or for Dream all the one being read (the last one, once it ends). */
  project: string;
  /** How many projects the run covers. Older hosts leave it out. */
  projects?: number;
  pid: number | null;
  provider: DreamProvider;
  total: number;
  done: number;
  queued: number;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** Sessions that failed. Older hosts leave it out. */
  failed?: number;
  /** Why the last of those failed, in words. */
  lastFailure?: string | null;
}

export interface ProjectDreamState {
  run: ProjectDreamRun | null;
  active: boolean;
}

/** What a project dream would do, before the owner says yes. */
export interface ProjectDreamPreview extends ProjectDreamState {
  project: string;
  provider: DreamProvider;
  ollamaModel: string | null;
  /** Why the provider cannot run, or null. */
  problem: string | null;
  /** Sessions not dreamed yet, that a run would read. */
  sessions: number;
}

/** What Dream all would do, before the owner says yes. */
export interface AllDreamPreview extends ProjectDreamState {
  provider: DreamProvider;
  ollamaModel: string | null;
  /** Why the provider cannot run, or null. */
  problem: string | null;
  /** Projects with sessions not dreamed yet. */
  projects: number;
  /** Sessions not dreamed yet, across those projects. */
  sessions: number;
}

function hostError(body: unknown, status: number): string {
  const error = (body as { error?: unknown } | null)?.error;
  if (typeof error === "string") return error;
  const message = (error as { message?: unknown } | undefined)?.message;
  return typeof message === "string" ? message : `The host answered ${status}`;
}

export const projects = {
  /** Deletes one project. The answer says what went and what stayed. */
  async remove(slug: string): Promise<ProjectDeleted> {
    const answer = await hostPost<{ ok?: boolean; deleted?: ProjectDeleted }>(`/host/projects/${encodeURIComponent(slug)}/delete`, {});
    if (answer.status !== 200 || !answer.body?.deleted) throw new Error(hostError(answer.body, answer.status));
    return answer.body.deleted;
  },

  dreamPreview: (slug: string) => hostGet<ProjectDreamPreview>(`/host/projects/${encodeURIComponent(slug)}/dream`),

  /** Starts a project dream in the background. The host's refusal comes back as the error's message. */
  async dream(slug: string): Promise<ProjectDreamState & { started: boolean; sessions: number }> {
    const answer = await hostPost<ProjectDreamState & { started: boolean; sessions: number }>(
      `/host/projects/${encodeURIComponent(slug)}/dream`,
      {},
    );
    if (!answer.body || (answer.status !== 200 && answer.status !== 202)) throw new Error(hostError(answer.body, answer.status));
    return answer.body;
  },

  dreamState: () => hostGet<ProjectDreamState>("/host/dream/project"),

  dreamAllPreview: () => hostGet<AllDreamPreview>("/host/dream/all"),

  /** Starts Dream all in the background. The host's refusal comes back as the error's message. */
  async dreamAll(): Promise<ProjectDreamState & { started: boolean; sessions: number; projects: number }> {
    const answer = await hostPost<ProjectDreamState & { started: boolean; sessions: number; projects: number }>("/host/dream/all", {});
    if (!answer.body || (answer.status !== 200 && answer.status !== 202)) throw new Error(hostError(answer.body, answer.status));
    return answer.body;
  },
};
