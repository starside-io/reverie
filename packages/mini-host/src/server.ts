import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";

import { surfaceFingerprint, tools as coreTools } from "@reverie/core";

import { resolveHostDbPath } from "./host-db.js";
import { startMiniHost, type MiniHost, type MiniHostOptions } from "./host.js";
import {
  acquireHostLock,
  describeThisProcess,
  hostLockPath,
  releaseHostLock,
  updateHostLock,
} from "./host-lock.js";
import { desktopAppStatus, installDesktopApp, type AppInstallSeams } from "./desktop-app.js";
import { dismissDuplicates, sweepDuplicates } from "./duplicates.js";
import { ownerGuard } from "./guard.js";
import { rpcRoutes } from "./rpc.js";
import {
  UPDATES_SETTING,
  checkForUpdates,
  installUpdate,
  type CommandRunner,
  type UpdateOptions,
} from "./updates.js";
import { REVERIE_VERSION, versionStatus, type VersionStatus } from "./version.js";
import { NO_RESTART, RESTART_DELAY_MS, RESTART_EXIT_CODE, hostRestart, type HostRestart } from "./restart.js";
import { parseDreamPatch, readDreamSettings, writeDreamSettings } from "./dream/settings.js";
import {
  claimProjectDream,
  claudeProjectsDir,
  dreamHolderText,
  pendingAllSessions,
  pendingProjectSessions,
  providerProblem,
  readProjectDream,
  setProjectDreamPid,
  type ClaudeSignedIn,
} from "./dream/project.js";
import { averageSessionCost, lastAutoDreamFailure, readDreamLedger } from "./dream/run.js";

/**
 * The HTTP surface: /rpc for the module, and /host for the things that belong
 * to the host rather than to the memory module: the review queue, the audit
 * log, the event feed, the config, the opt-in update check, the opt-in auto
 * dream settings, the Projects screen's delete, dream and Dream all, and the desktop
 * app install. Lifted from Fellowship's server.ts,
 * without the media route, the avatar preview and the drafter routes, which
 * Reverie does not have. The built UI is served from disk when there is one
 * (uiDir, or REVERIE_UI_DIR), and every other path falls back to its
 * index.html so a deep link opens the right screen. With no build, `/`
 * answers one plain line saying so.
 *
 * Every request passes the owner guard first (guard.ts): loopback names only,
 * and no write from a page on another origin.
 */

/** Fellowship's host defaults to 4319. Reverie's sits ten above it, so both can run. */
export const DEFAULT_PORT = 4329;
export const PORT_ENV = "REVERIE_PORT";

/**
 * Loopback only, and not configurable. docs/SPEC.md section 9: there is no
 * auth in a single user app, so an interface it listens on is an interface
 * your memories are readable from. Fellowship lets an env var widen this;
 * Reverie does not.
 */
export const HOSTNAME = "127.0.0.1";

export const NO_UI_TEXT =
  "Reverie is running. The UI is not built: run pnpm build, or point REVERIE_UI_DIR at a built packages/ui/dist. POST /rpc and the MCP server (reverie mcp) work either way.\n";

/** Where the built UI is, when no option says. */
export const UI_DIR_ENV = "REVERIE_UI_DIR";

/**
 * Starts `reverie dream <args>` detached, with REVERIE_DREAMING set, and
 * answers its pid. The binary owns the launcher (apps/reverie), so a host
 * made without one cannot start a project dream and says so.
 */
export type ProjectDreamLauncher = (args: string[]) => number | null | undefined;

export interface ProjectDreamOptions {
  launch?: ProjectDreamLauncher;
  /** Where claude is looked for and Claude Code's folder is read from. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Claude Code's projects folder. Defaults to claudeProjectsDir(env). */
  projectsDir?: string;
  /** For a test: where claude is, or null for none. */
  claudePath?: string | null;
  /** For a test: whether claude is signed in. Defaults to `claude auth status`, cached briefly. */
  claudeSignedIn?: ClaudeSignedIn;
  /** For a test: whether a pid is alive. */
  alive?: (pid: number) => boolean;
}

export interface AppOptions {
  /** The built UI. Omitted, or missing on disk, serves NO_UI_TEXT on `/` instead. */
  uiDir?: string;
  /** Seams for the update check and the app install, so a test reaches neither GitHub nor the claude CLI. */
  updates?: UpdateOptions & {
    run?: CommandRunner;
    claudePath?: string | null;
    app?: Omit<AppInstallSeams, "fetch">;
  };
  /** The project dream: how its process is started, and seams for a test. */
  projectDream?: ProjectDreamOptions;
  /** How this host restarts to load a newer version. Without one it cannot, and says what to do by hand. */
  restart?: HostRestart;
  /** For a test: where this host stands against what is installed. Defaults to versionStatus(). */
  version?: () => VersionStatus;
  /** For a test: how long after answering a restart begins. */
  restartDelayMs?: number;
}

const EXPECTED_JSON = "Expected a JSON request with content-type application/json.";

/** The most decisions one bulk request takes. Starting value. */
export const BULK_DECISIONS_MAX = 500;

export interface BulkDecision {
  id: string;
  decision: "confirm" | "reject";
}

export type BulkDecisionResult =
  | { id: string; decision: BulkDecision["decision"]; ok: true; committed: string | null }
  | { id: string; decision: BulkDecision["decision"]; ok: false; error: { code: string; message: string } };

/** The decisions of a bulk request, or why they cannot be read. */
export function parseBulkDecisions(value: unknown): BulkDecision[] | string {
  if (!Array.isArray(value) || value.length === 0) return "Expected { decisions: [{ id, decision: confirm | reject }] } with at least one.";
  if (value.length > BULK_DECISIONS_MAX) return `At most ${BULK_DECISIONS_MAX} decisions at once.`;
  const out: BulkDecision[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const item = entry as { id?: unknown; decision?: unknown } | null;
    if (typeof item?.id !== "string" || item.id.length === 0) return "Every decision names a proposal id.";
    if (item.decision !== "confirm" && item.decision !== "reject") return "Every decision is confirm or reject.";
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push({ id: item.id, decision: item.decision });
  }
  return out;
}

/**
 * The update and app routes take JSON only, as /rpc does in the guard: a
 * browser cannot send a cross-origin JSON post without a preflight, which this
 * host never answers. The guard has already refused a write from another
 * origin; this is the second lock on routes that run a command or download.
 */
function isJson(contentType: string | undefined): boolean {
  return (contentType ?? "").toLowerCase().startsWith("application/json");
}

export function createApp(host: MiniHost, options: AppOptions = {}): Hono {
  const app = new Hono();

  app.use("*", ownerGuard());

  // pid and fingerprint let a client tell this process apart from another
  // host, and this code apart from older code.
  app.get("/health", (context) =>
    context.json({
      ok: true,
      silo: host.siloPath,
      hostDb: host.hostPath,
      tools: host.api.describe().length,
      pid: process.pid,
      fingerprint: fingerprint(),
    }),
  );

  app.route("/rpc", rpcRoutes(host));

  const hostRoutes = new Hono();

  hostRoutes.get("/review", (context) => {
    const state = context.req.query("state") ?? "pending";
    const allowed = ["pending", "confirmed", "discarded", "all"] as const;
    const chosen = (allowed as readonly string[]).includes(state)
      ? (state as (typeof allowed)[number])
      : "pending";
    return context.json({ proposals: host.store.listProposals(chosen) });
  });

  /**
   * The owner's decision, through the same tool an assistant would call. A UI
   * clicking Confirm is the owner saying yes, which is what confirmedByUser
   * means; the tool runs the write and marks the row, or refuses and leaves it
   * pending.
   */
  hostRoutes.post("/review/:id/:decision", async (context) => {
    const decision = context.req.param("decision");
    if (decision !== "confirm" && decision !== "reject") {
      return context.json({ ok: false, error: "Expected confirm or reject" }, 400);
    }

    try {
      const result = (await host.api.invoke("memory.decide", {
        proposalId: context.req.param("id"),
        decision,
        confirmedByUser: true,
      })) as Record<string, unknown>;

      return context.json({ ok: true, ...result });
    } catch (error) {
      if (error instanceof coreTools.ToolError) {
        const status = error.code === "not_found" ? 404 : 409;
        return context.json(
          {
            ok: false,
            error: { code: error.code, message: error.message, detail: error.detail },
          },
          status,
        );
      }
      return context.json(
        {
          ok: false,
          error: {
            code: "failed",
            message: error instanceof Error ? error.message : String(error),
          },
        },
        500,
      );
    }
  });

  /**
   * Many decisions at once, from Review's bulk actions: each one through
   * memory.decide exactly as the single route runs it, one after the other.
   * A refusal does not stop the rest; every id gets its own answer.
   */
  hostRoutes.post("/review/bulk", async (context) => {
    if (!isJson(context.req.header("content-type"))) {
      return context.json({ ok: false, error: { code: "invalid_input", message: EXPECTED_JSON } }, 415);
    }
    const body = (await context.req.json().catch(() => null)) as { decisions?: unknown } | null;
    const decisions = parseBulkDecisions(body?.decisions);
    if (typeof decisions === "string") return context.json({ ok: false, error: { code: "invalid_input", message: decisions } }, 400);

    const results: BulkDecisionResult[] = [];
    for (const { id, decision } of decisions) {
      try {
        const result = (await host.api.invoke("memory.decide", { proposalId: id, decision, confirmedByUser: true })) as {
          committed?: { call?: string } | null;
        };
        results.push({ id, decision, ok: true, committed: result.committed?.call ?? null });
      } catch (error) {
        results.push({
          id,
          decision,
          ok: false,
          error: {
            code: error instanceof coreTools.ToolError ? error.code : "failed",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
    const count = (decision: BulkDecision["decision"]) => results.filter((entry) => entry.ok && entry.decision === decision).length;
    return context.json({
      ok: true,
      confirmed: count("confirm"),
      rejected: count("reject"),
      refused: results.filter((entry) => !entry.ok).length,
      results,
    });
  });

  /**
   * The Front desk's duplicate sweep (duplicates.ts): near duplicate active
   * memories in groups, optionally on one shelf or in one project. Merging a
   * group runs memory.merge once per memory folded into the one kept, as an
   * assistant would, with the owner's click as the yes; a merge that is
   * refused does not stop the rest. "Not duplicates" is kept in host.db.
   */
  hostRoutes.get("/duplicates", async (context) => {
    const shelf = context.req.query("shelf")?.trim() || undefined;
    const project = context.req.query("project")?.trim() || undefined;
    return context.json(await sweepDuplicates(host, { ...(shelf ? { shelf } : {}), ...(project ? { project } : {}) }));
  });

  hostRoutes.post("/duplicates/merge", async (context) => {
    if (!isJson(context.req.header("content-type"))) {
      return context.json({ ok: false, error: { code: "invalid_input", message: EXPECTED_JSON } }, 415);
    }
    const body = (await context.req.json().catch(() => null)) as { keep?: unknown; absorb?: unknown } | null;
    const keep = typeof body?.keep === "string" ? body.keep : null;
    const absorb = Array.isArray(body?.absorb) ? body.absorb.filter((call): call is string => typeof call === "string" && call !== keep) : [];
    if (!keep || absorb.length === 0) {
      return context.json({ ok: false, error: { code: "invalid_input", message: "Expected { keep: call, absorb: [call, ...] }." } }, 400);
    }
    const results: Array<{ call: string; ok: boolean; error?: { code: string; message: string } }> = [];
    let survivor = keep;
    for (const call of [...new Set(absorb)]) {
      try {
        const merged = (await host.api.invoke("memory.merge", { survivor, absorbed: call, confirmedByUser: true })) as {
          memory: { call: string };
        };
        survivor = merged.memory.call;
        results.push({ call, ok: true });
      } catch (error) {
        results.push({
          call,
          ok: false,
          error: {
            code: error instanceof coreTools.ToolError ? error.code : "failed",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
    return context.json({ ok: results.some((entry) => entry.ok), kept: survivor, results });
  });

  hostRoutes.post("/duplicates/dismiss", async (context) => {
    if (!isJson(context.req.header("content-type"))) {
      return context.json({ ok: false, error: { code: "invalid_input", message: EXPECTED_JSON } }, 415);
    }
    const body = (await context.req.json().catch(() => null)) as { ids?: unknown } | null;
    const ids = Array.isArray(body?.ids) ? body.ids.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
    if (new Set(ids).size < 2) {
      return context.json({ ok: false, error: { code: "invalid_input", message: "Expected { ids: [id, id, ...] }, two at least." } }, 400);
    }
    return context.json({ ok: true, pairs: dismissDuplicates(host.store, ids) });
  });

  hostRoutes.get("/audit", (context) =>
    context.json({ entries: host.store.listAudit(limitOf(context.req.query("limit"))) }),
  );

  hostRoutes.get("/events", (context) =>
    context.json({ events: host.store.listEvents(limitOf(context.req.query("limit"))) }),
  );

  hostRoutes.get("/config", (context) => context.json({ config: host.config() }));

  /**
   * A config change goes through the settings port, which re-embeds every
   * memory before a change to embedding.model counts as applied.
   */
  hostRoutes.post("/config", async (context) => {
    let patch: Record<string, unknown>;
    try {
      patch = (await context.req.json()) as Record<string, unknown>;
    } catch {
      return context.json({ error: "Expected a JSON body" }, 400);
    }

    try {
      const config = await host.ports.settings.set(patch);
      return context.json({ config });
    } catch (error) {
      return context.json(
        { error: error instanceof Error ? error.message : String(error) },
        400,
      );
    }
  });

  /**
   * The plugin update check. Off until the owner turns it on; see updates.ts
   * for what it sends and where the answer is cached. Lifted from
   * Fellowship's server.ts, with one change: a refresh that skips the cache
   * is POST /updates/check rather than GET /updates?refresh=1, so a page on
   * another origin cannot make this host call GitHub (the guard lets a
   * cross-origin GET through, since it cannot read the answer).
   */
  // How this host restarts to load a newer version; see the /version route below.
  const restart = options.restart ?? NO_RESTART;
  const version = options.version ?? (() => versionStatus());
  const restartLater = () => {
    setTimeout(() => restart.request(), options.restartDelayMs ?? RESTART_DELAY_MS);
  };

  const updates = options.updates ?? {};
  const { app: appSeams, ...updateSeams } = updates;
  const updatesEnabled = () => host.store.readSetting(UPDATES_SETTING) === true;
  const updateStatus = (force: boolean) =>
    checkForUpdates({ ...updateSeams, enabled: updatesEnabled(), hostDbPath: host.hostPath, force });

  hostRoutes.get("/updates", async (context) => context.json(await updateStatus(false)));

  hostRoutes.post("/updates/check", async (context) => {
    if (!isJson(context.req.header("content-type"))) return context.json({ error: EXPECTED_JSON }, 415);
    return context.json(await updateStatus(true));
  });

  hostRoutes.post("/updates/settings", async (context) => {
    if (!isJson(context.req.header("content-type"))) return context.json({ error: EXPECTED_JSON }, 415);
    const body = (await context.req.json().catch(() => null)) as { enabled?: unknown } | null;
    if (typeof body?.enabled !== "boolean") {
      return context.json({ error: "Expected { enabled: true | false }" }, 400);
    }
    host.store.writeSetting(UPDATES_SETTING, body.enabled);
    return context.json(await updateStatus(body.enabled));
  });

  /** Runs claude plugin update, and brings an installed Reverie.app along. */
  hostRoutes.post("/updates/install", async (context) => {
    if (!isJson(context.req.header("content-type"))) {
      return context.json({ ok: false, message: EXPECTED_JSON }, 415);
    }
    const result = await installUpdate({
      ...(updateSeams.env ? { env: updateSeams.env } : {}),
      ...(updateSeams.run ? { run: updateSeams.run } : {}),
      ...(updateSeams.claudePath === undefined ? {} : { claudePath: updateSeams.claudePath }),
      app: { ...appSeams, ...(updateSeams.fetch ? { fetch: updateSeams.fetch } : {}) },
    });
    // The new version is on disk: a host its shell brings back restarts on it at once.
    const restarting = result.ok && restart.supported && version().restartLoadsNewer;
    if (restarting) restartLater();
    return context.json({ ...result, restarting }, result.ok ? 200 : 502);
  });

  /**
   * The running version against what is installed, for the rail line and
   * Settings, and whether this host can restart itself to load it. A restart
   * answers first, then closes the host and exits for the desktop shell to
   * start it again (restart.ts). A host nobody would bring back refuses, with
   * what to do by hand.
   */

  hostRoutes.get("/version", (context) =>
    context.json({ ...version(), restart: { supported: restart.supported, how: restart.how } }),
  );

  hostRoutes.post("/restart", (context) => {
    if (!isJson(context.req.header("content-type"))) return context.json({ ok: false, message: EXPECTED_JSON }, 415);
    if (!restart.supported) return context.json({ ok: false, message: restart.how }, 409);
    restartLater();
    return context.json({ ok: true, restarting: true, pid: process.pid }, 202);
  });

  /**
   * Auto dream: off until the owner turns it on. When on, a finished session
   * in a registered project is drafted from in the background by the provider
   * picked here (see dream/run.ts). The settings live in host.db beside
   * updates.check, and are changed only by a JSON post, as the update switch
   * is.
   */
  hostRoutes.get("/dream", (context) =>
    context.json({ ...readDreamSettings(host.store), lastAutoFailure: lastAutoDreamFailure(readDreamLedger(host.store)) }),
  );

  hostRoutes.post("/dream/settings", async (context) => {
    if (!isJson(context.req.header("content-type"))) return context.json({ error: EXPECTED_JSON }, 415);
    const body = (await context.req.json().catch(() => null)) as unknown;
    const patch = parseDreamPatch(body);
    if (typeof patch === "string") return context.json({ error: patch }, 400);
    return context.json(writeDreamSettings(host.store, patch));
  });

  /**
   * The Projects screen's own writes: deleting a project, and dreaming its
   * past sessions. JSON posts only, as the update routes are. Delete runs
   * memory.set_projects through the registry, so it is validated and
   * audited like any call; the owner clicking Delete is the yes
   * confirmedByUser stands for.
   */
  const projectDream = options.projectDream ?? {};
  const dreamEnv = projectDream.env ?? process.env;
  const projectsDir = () => projectDream.projectsDir ?? claudeProjectsDir(dreamEnv);
  const dreamState = () => readProjectDream(host.store, new Date(), projectDream.alive);
  const dreamProblem = (settings: ReturnType<typeof readDreamSettings>) =>
    providerProblem(host, settings, dreamEnv, {
      ...(projectDream.claudePath === undefined ? {} : { claudePath: projectDream.claudePath }),
      ...(projectDream.claudeSignedIn ? { signedIn: projectDream.claudeSignedIn } : {}),
    });
  /**
   * What a dream of this many sessions is expected to cost: the average of
   * what past claude runs recorded, else a starting value. Ollama runs on this
   * machine and costs nothing.
   */
  const dreamEstimate = (settings: ReturnType<typeof readDreamSettings>, sessions: number) => {
    if (settings.provider === "ollama") return { local: true, perSessionUsd: 0, totalUsd: 0, basedOn: 0 };
    const average = averageSessionCost(readDreamLedger(host.store));
    return { local: false, ...average, totalUsd: average.perSessionUsd * sessions };
  };
  const projectExists = async (slug: string) =>
    (await host.silo.project.findUnique({ where: { slug }, select: { slug: true } })) !== null;

  hostRoutes.post("/projects/:slug/delete", async (context) => {
    if (!isJson(context.req.header("content-type"))) return context.json({ ok: false, error: { code: "invalid_input", message: EXPECTED_JSON } }, 415);
    const slug = context.req.param("slug");
    const state = dreamState();
    // Dream all moves from project to project: only the one it is reading now is held.
    if (state.active && state.run?.project === slug) {
      const message =
        state.run.kind === "all"
          ? "Dream all is reading this project's sessions now. Delete it once Dream all has moved on or ended."
          : "A dream is running over this project's sessions. Delete it once that is done.";
      return context.json({ ok: false, error: { code: "conflict", message } }, 409);
    }
    try {
      const result = (await host.api.invoke("memory.set_projects", { action: "delete", slug, confirmedByUser: true })) as {
        deleted: unknown;
      };
      return context.json({ ok: true, deleted: result.deleted });
    } catch (error) {
      if (error instanceof coreTools.ToolError) {
        const status = error.code === "not_found" ? 404 : error.code === "invalid_input" ? 400 : 409;
        return context.json({ ok: false, error: { code: error.code, message: error.message } }, status);
      }
      return context.json({ ok: false, error: { code: "failed", message: error instanceof Error ? error.message : String(error) } }, 500);
    }
  });

  /** The project dream under way, or the last one, for the UI to poll. */
  hostRoutes.get("/dream/project", (context) => context.json(dreamState()));

  /** What a project dream would do: the provider, whether it can run, and how many sessions it would read. */
  hostRoutes.get("/projects/:slug/dream", async (context) => {
    const slug = context.req.param("slug");
    if (!(await projectExists(slug))) return context.json({ error: `No project ${slug}.` }, 404);
    const settings = readDreamSettings(host.store);
    const sessions = await pendingProjectSessions(host, slug, projectsDir());
    return context.json({
      project: slug,
      provider: settings.provider,
      ollamaModel: settings.ollamaModel,
      problem: await dreamProblem(settings),
      sessions: sessions.length,
      estimate: dreamEstimate(settings, sessions.length),
      ...dreamState(),
    });
  });

  hostRoutes.post("/projects/:slug/dream", async (context) => {
    if (!isJson(context.req.header("content-type"))) return context.json({ error: EXPECTED_JSON }, 415);
    const slug = context.req.param("slug");
    if (!(await projectExists(slug))) return context.json({ error: `No project ${slug}.` }, 404);
    const settings = readDreamSettings(host.store);
    const problem = await dreamProblem(settings);
    if (problem !== null) return context.json({ error: problem }, 400);
    if (!projectDream.launch) {
      return context.json({ error: "This host cannot start a dream in the background. Run reverie dream --project from a terminal." }, 503);
    }
    const sessions = await pendingProjectSessions(host, slug, projectsDir());
    if (sessions.length === 0) return context.json({ started: false, sessions: 0, ...dreamState() });

    const claim = claimProjectDream(
      host.store,
      { project: slug, pid: null, provider: settings.provider, total: sessions.length, startedAt: new Date().toISOString() },
      projectDream.alive ? { alive: projectDream.alive } : {},
    );
    if (!claim.claimed) {
      return context.json({ error: dreamHolderText(claim.holder), ...dreamState() }, 409);
    }
    let pid: number | null = null;
    try {
      pid = projectDream.launch(["--project", slug]) ?? null;
    } catch {
      pid = null;
    }
    setProjectDreamPid(host.store, slug, pid);
    if (pid === null) return context.json({ error: "The dream process could not be started.", ...dreamState() }, 500);
    return context.json({ started: true, sessions: sessions.length, ...dreamState() }, 202);
  });

  /**
   * Dream all: every registered project that is not archived, in the same
   * one run slot. The preview says how many projects have sessions not
   * dreamed yet and how many sessions that is, across them.
   */
  hostRoutes.get("/dream/all", async (context) => {
    const settings = readDreamSettings(host.store);
    const plan = await pendingAllSessions(host, projectsDir());
    const sessions = plan.reduce((sum, entry) => sum + entry.sessions.length, 0);
    return context.json({
      provider: settings.provider,
      ollamaModel: settings.ollamaModel,
      problem: await dreamProblem(settings),
      projects: plan.length,
      sessions,
      estimate: dreamEstimate(settings, sessions),
      ...dreamState(),
    });
  });

  hostRoutes.post("/dream/all", async (context) => {
    if (!isJson(context.req.header("content-type"))) return context.json({ error: EXPECTED_JSON }, 415);
    const settings = readDreamSettings(host.store);
    const problem = await dreamProblem(settings);
    if (problem !== null) return context.json({ error: problem }, 400);
    if (!projectDream.launch) {
      return context.json({ error: "This host cannot start a dream in the background. Run reverie dream --all from a terminal." }, 503);
    }
    const plan = await pendingAllSessions(host, projectsDir());
    const sessions = plan.reduce((sum, entry) => sum + entry.sessions.length, 0);
    if (sessions === 0) return context.json({ started: false, sessions: 0, projects: 0, ...dreamState() });

    const claim = claimProjectDream(
      host.store,
      {
        kind: "all",
        project: plan[0]!.slug,
        projects: plan.length,
        pid: null,
        provider: settings.provider,
        total: sessions,
        startedAt: new Date().toISOString(),
      },
      projectDream.alive ? { alive: projectDream.alive } : {},
    );
    if (!claim.claimed) return context.json({ error: dreamHolderText(claim.holder), ...dreamState() }, 409);
    let pid: number | null = null;
    try {
      pid = projectDream.launch(["--all"]) ?? null;
    } catch {
      pid = null;
    }
    setProjectDreamPid(host.store, "", pid, null, "all");
    if (pid === null) return context.json({ error: "The dream process could not be started.", ...dreamState() }, 500);
    return context.json({ started: true, sessions, projects: plan.length, ...dreamState() }, 202);
  });

  /**
   * Reverie.app, installed on request: the build attached to the release
   * that matches this host's own version.
   */
  const appEnv = updateSeams.env ?? process.env;

  hostRoutes.get("/app", (context) =>
    context.json({
      ...desktopAppStatus(appEnv),
      ...(appSeams?.supported === undefined ? {} : { supported: appSeams.supported }),
      available: REVERIE_VERSION,
    }),
  );

  hostRoutes.post("/app/install", async (context) => {
    if (!isJson(context.req.header("content-type"))) {
      return context.json({ ok: false, message: EXPECTED_JSON }, 415);
    }
    const result = await installDesktopApp({
      version: REVERIE_VERSION,
      env: appEnv,
      ...(updateSeams.fetch ? { fetch: updateSeams.fetch } : {}),
      ...appSeams,
    });
    return context.json(result, result.ok ? 200 : 502);
  });

  app.route("/host", hostRoutes);

  const uiDir = options.uiDir;
  if (uiDir && existsSync(join(uiDir, "index.html"))) {
    uiRoutes(app, uiDir);
  } else {
    app.get("/", (context) => context.text(NO_UI_TEXT));
  }

  return app;
}

/**
 * The built SPA, plus a fallback so a deep link such as
 * /memory/LIF/GTH/2026-12-24/001 is served the shell rather than a 404. The
 * host owns /rpc, /host and /health, which are routed before this, so the
 * fallback only ever answers what is left. Lifted from Fellowship's
 * uiRoutes.
 */
function uiRoutes(app: Hono, dir: string): void {
  const index = join(dir, "index.html");

  // Vite fingerprints these, so they can be cached hard. Set once the file
  // is found: serveStatic's own onFound runs after its response is built,
  // too late for a header to stick.
  app.use("/assets/*", async (context, next) => {
    await next();
    if (context.res.status === 200) context.res.headers.set("cache-control", "public, max-age=31536000, immutable");
  });
  app.use("/assets/*", serveStatic({ root: dir }));
  app.use("/favicon.svg", serveStatic({ root: dir }));

  app.get("*", (context) => {
    // A script or a fetch asking for a file that is not there gets a 404,
    // not a page of HTML it cannot use.
    const accept = context.req.header("accept") ?? "";
    if (!accept.includes("text/html")) return context.body(null, 404);
    return context.html(readFileSync(index, "utf8"));
  });
}

function limitOf(raw: string | undefined): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return 100;
  return Math.min(parsed, 1000);
}

let cachedFingerprint: string | undefined;

/** Computed once: it hashes every tool schema and migration. */
export function fingerprint(): string {
  cachedFingerprint ??= surfaceFingerprint();
  return cachedFingerprint;
}

export interface ServeOptions extends MiniHostOptions {
  /**
   * Take host.lock so a second host over the same files refuses to start.
   * On by default; a test serving throwaway files may turn it off.
   */
  lock?: boolean;
  /** 0 asks the OS for a free port. */
  port?: number;
  /** The built UI. Defaults to REVERIE_UI_DIR; with neither, `/` says the UI is not built. */
  uiDir?: string;
  /** Starts a project dream's process. Without one, the Projects screen cannot dream. */
  launchDream?: ProjectDreamLauncher;
  /** How the process ends for a restart. Defaults to process.exit. A seam for tests. */
  exit?: (code: number) => void;
}

export interface RunningHost {
  host: MiniHost;
  port: number;
  url: string;
  close(): Promise<void>;
}

/** The port to listen on: the option, else REVERIE_PORT, else the default. */
export function resolvePort(env: NodeJS.ProcessEnv = process.env, given?: number): number {
  if (given !== undefined) return given;
  const configured = Number(env[PORT_ENV]);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_PORT;
}

/** Opens both files, wires the ports and listens. One process, one writer. */
export async function serveMiniHost(options: ServeOptions = {}): Promise<RunningHost> {
  const env = options.env ?? process.env;
  const lockPath = hostLockPath(options.hostDbPath ?? resolveHostDbPath(env));
  const locking = options.lock !== false;
  // Taken before the files are opened, so a refused host never touches them.
  if (locking) await acquireHostLock(lockPath, describeThisProcess(fingerprint(), env));

  let host: MiniHost;
  try {
    host = await startMiniHost(options);
  } catch (error) {
    if (locking) releaseHostLock(lockPath);
    throw error;
  }
  const uiDir = options.uiDir ?? env[UI_DIR_ENV]?.trim();
  // Filled in once the server is up: a restart closes it, then exits for the shell to start it again.
  let closeForRestart: (() => Promise<void>) | null = null;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const app = createApp(host, {
    ...(uiDir ? { uiDir } : {}),
    projectDream: { env, ...(options.launchDream ? { launch: options.launchDream } : {}) },
    restart: hostRestart(env, () => {
      const closing = closeForRestart ? closeForRestart() : Promise.resolve();
      void closing.catch(() => undefined).finally(() => exit(RESTART_EXIT_CODE));
    }),
  });
  const port = resolvePort(env, options.port);

  // The port is only known once the socket is bound, which matters when it
  // was 0 and the OS picked one.
  const { server, actual } = await new Promise<{
    server: ReturnType<typeof serve>;
    actual: number;
  }>((resolve, reject) => {
    const instance = serve({ fetch: app.fetch, port, hostname: HOSTNAME }, (info) => {
      resolve({ server: instance, actual: info.port });
    });
    instance.once("error", reject);
  }).catch(async (error: unknown) => {
    await host.close();
    if (locking) releaseHostLock(lockPath);
    throw error;
  });

  const url = `http://${HOSTNAME}:${actual}`;
  const dropLock = () => releaseHostLock(lockPath);

  // The re-embed hook's restart half (docs/SPEC.md section 17): a re-embed a
  // previous process left half done is finished here, and vectors an earlier
  // write could not compute are filled. In the background: the host answers
  // at once, on FTS alone until it is done, and says so in every recall.
  const embedding = host.embedding.resume().then(
    (report) => {
      if (report.ran !== "none" && (report.embedded > 0 || !report.complete)) {
        process.stderr.write(
          `Vectors: ${report.ran === "reembed" ? "finished the re-embed" : "filled"} with ${report.model}, ${report.embedded} written${report.complete ? "" : `, ${report.failed} still missing (${report.reason ?? "unknown reason"})`}.\n`,
        );
      }
    },
    (error: unknown) => {
      process.stderr.write(`Vectors: ${error instanceof Error ? error.message : String(error)}\n`);
    },
  );
  if (locking) {
    updateHostLock(lockPath, { port: actual, url });
    // A process that exits without close() still drops its own lock.
    process.once("exit", dropLock);
  }

  const running: RunningHost = {
    host,
    port: actual,
    url,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      // A run still going is left: it resumes from the silo next time.
      await Promise.race([embedding, new Promise((done) => setTimeout(done, 2000).unref())]);
      await host.close();
      if (locking) {
        releaseHostLock(lockPath);
        process.removeListener("exit", dropLock);
      }
    },
  };
  closeForRestart = running.close;
  return running;
}
