import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PARENT_PID_ENV } from "../src/host-lock.js";
import {
  RESTART_EXIT_CODE,
  SUPERVISOR_ENV,
  hostRestart,
  manualRestartText,
  restartSupported,
} from "../src/restart.js";
import { createApp, serveMiniHost } from "../src/server.js";
import type { CommandRunner } from "../src/updates.js";
import type { VersionStatus } from "../src/version.js";
import { filesIn, throwawayDir, throwawayHost } from "./harness.js";

/**
 * Restarting the host to load a newer version: the version route, the
 * restart route, the restart after an update, and a real served host closing
 * and exiting with the restart code. Nothing here reaches GitHub, the claude
 * CLI or a desktop shell; the exit is a stand in.
 */

const JSON_POST = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" } as const;

const BEHIND: VersionStatus = { running: "0.0.7", onDisk: "0.0.8", plugin: "0.0.8", behind: true, restartLoadsNewer: true };

function claudeDir(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "reverie-claude-"));
  mkdirSync(join(dir, "plugins"));
  writeFileSync(
    join(dir, "plugins", "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins: { "reverie@reverie": [{ scope: "user", version: "0.0.7", installPath: "/x" }] } }),
  );
  return { CLAUDE_CONFIG_DIR: dir, REVERIE_APP_DIR: join(dir, "Applications"), PATH: "" };
}

describe("whether a host can restart", () => {
  it("only under a desktop shell that says it starts the host again", () => {
    expect(restartSupported({ [PARENT_PID_ENV]: "42", [SUPERVISOR_ENV]: "restart" })).toBe(true);
    expect(restartSupported({ [PARENT_PID_ENV]: "42" })).toBe(false);
    expect(restartSupported({ [SUPERVISOR_ENV]: "restart" })).toBe(false);
    expect(restartSupported({})).toBe(false);
  });

  it("says what to do by hand otherwise", () => {
    expect(manualRestartText({ [PARENT_PID_ENV]: "42" })).toBe("Quit Reverie with Cmd+Q and open it again.");
    expect(manualRestartText({})).toContain("reverie restart");
  });
});

describe("the version and restart routes", () => {
  it("say where the host stands and whether it can restart", async () => {
    const host = await throwawayHost();
    try {
      const app = createApp(host, { version: () => BEHIND, restart: hostRestart({ [PARENT_PID_ENV]: "42" }, () => undefined) });
      const answer = await app.request("/host/version");
      expect(await answer.json()).toEqual({
        ...BEHIND,
        restart: { supported: false, how: "Quit Reverie with Cmd+Q and open it again." },
      });
    } finally {
      await host.close();
    }
  });

  it("refuse a restart nobody would bring back, with the words for doing it by hand", async () => {
    const host = await throwawayHost();
    try {
      const request = vi.fn();
      const app = createApp(host, { version: () => BEHIND, restart: hostRestart({ [PARENT_PID_ENV]: "42" }, request) });
      const answer = await app.request("/host/restart", JSON_POST);
      expect(answer.status).toBe(409);
      expect(await answer.json()).toEqual({ ok: false, message: "Quit Reverie with Cmd+Q and open it again." });
      expect(request).not.toHaveBeenCalled();
    } finally {
      await host.close();
    }
  });

  it("answer first, then restart, and take JSON only", async () => {
    const host = await throwawayHost();
    try {
      const request = vi.fn();
      const app = createApp(host, {
        version: () => BEHIND,
        restart: hostRestart({ [PARENT_PID_ENV]: "42", [SUPERVISOR_ENV]: "restart" }, request),
        restartDelayMs: 5,
      });
      const form = await app.request("/host/restart", { method: "POST", headers: { "content-type": "text/plain" }, body: "" });
      expect(form.status).toBe(415);

      const answer = await app.request("/host/restart", JSON_POST);
      expect(answer.status).toBe(202);
      expect(await answer.json()).toMatchObject({ ok: true, restarting: true, pid: process.pid });
      expect(request).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    } finally {
      await host.close();
    }
  });

  it("restart on its own after an update put a newer version on disk", async () => {
    const host = await throwawayHost();
    try {
      const run = vi.fn(async () => ({ code: 0, output: "" })) as unknown as CommandRunner;
      const request = vi.fn();
      const app = createApp(host, {
        updates: { env: claudeDir(), run, claudePath: "/bin/claude" },
        version: () => BEHIND,
        restart: hostRestart({ [PARENT_PID_ENV]: "42", [SUPERVISOR_ENV]: "restart" }, request),
        restartDelayMs: 5,
      });
      const answer = await app.request("/host/updates/install", JSON_POST);
      expect(await answer.json()).toMatchObject({ ok: true, restarting: true });
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    } finally {
      await host.close();
    }
  });

  it("do not restart after an update when the restart would load nothing new, or cannot happen", async () => {
    const host = await throwawayHost();
    try {
      const run = vi.fn(async () => ({ code: 0, output: "" })) as unknown as CommandRunner;
      const request = vi.fn();
      const current = createApp(host, {
        updates: { env: claudeDir(), run, claudePath: "/bin/claude" },
        version: () => ({ ...BEHIND, onDisk: "0.0.7", restartLoadsNewer: false }),
        restart: hostRestart({ [PARENT_PID_ENV]: "42", [SUPERVISOR_ENV]: "restart" }, request),
        restartDelayMs: 1,
      });
      expect(await (await current.request("/host/updates/install", JSON_POST)).json()).toMatchObject({ ok: true, restarting: false });

      const unsupervised = createApp(host, {
        updates: { env: claudeDir(), run, claudePath: "/bin/claude" },
        version: () => BEHIND,
        restart: hostRestart({}, request),
        restartDelayMs: 1,
      });
      expect(await (await unsupervised.request("/host/updates/install", JSON_POST)).json()).toMatchObject({ ok: true, restarting: false });
      await new Promise((done) => setTimeout(done, 20));
      expect(request).not.toHaveBeenCalled();
    } finally {
      await host.close();
    }
  });
});

describe("a served host asked to restart", () => {
  it("closes and exits with the restart code, for its shell to start it again", async () => {
    const dir = throwawayDir();
    const exit = vi.fn();
    const running = await serveMiniHost({
      ...filesIn(dir),
      env: { ...filesIn(dir), [PARENT_PID_ENV]: String(process.pid), [SUPERVISOR_ENV]: "restart" },
      port: 0,
      lock: false,
      transcripts: false,
      exit,
    });
    const answer = await fetch(`${running.url}/host/restart`, JSON_POST);
    expect(answer.status).toBe(202);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(RESTART_EXIT_CODE), { timeout: 5000 });
    await expect(fetch(`${running.url}/health`)).rejects.toThrow();
  });
});
