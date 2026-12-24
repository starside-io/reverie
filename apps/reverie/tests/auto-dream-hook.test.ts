import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { tools as coreTools } from "@reverie/core";
import { recordDreamRun, startMiniHost, type MiniHost } from "@reverie/mini-host";

import { runHook, type DreamLauncher, type HookIo } from "../src/hook.js";

/**
 * Auto dream from the hooks: SessionEnd starts a dream only when the owner
 * turned it on and the session's folder is in a registered project;
 * SessionStart starts the idle fallback on startup only, and says nothing
 * more than it did; a run an auto dream started (REVERIE_DREAMING) starts
 * nothing. The launcher is a stub: no process starts, no model runs. Every
 * name and place is invented.
 */

const SESSION = "7d3e1f2a-4b5c-4d6e-8f9a-0b1c2d3e4f5a";

interface Captured extends HookIo {
  stdout: string;
  dir: string;
  project: string;
  launches: Array<{ args: string[]; cwd: string }>;
}

function throwaway(extraEnv: NodeJS.ProcessEnv = {}): Captured {
  const dir = mkdtempSync(join(tmpdir(), "reverie-autodream-"));
  const project = join(dir, "elmwood-garden");
  mkdirSync(project);
  const launches: Captured["launches"] = [];
  const launchDream: DreamLauncher = (args, options) => {
    launches.push({ args, cwd: options.cwd });
  };
  const io: Captured = {
    dir,
    project,
    stdout: "",
    launches,
    launchDream,
    env: {
      ...process.env,
      REVERIE_DB_PATH: join(dir, "reverie.db"),
      REVERIE_HOST_DB_PATH: join(dir, "host.db"),
      ...extraEnv,
    },
    cwd: project,
    out: (text) => {
      io.stdout += text;
    },
  };
  delete io.env["REVERIE_DREAMING"];
  Object.assign(io.env, extraEnv);
  return io;
}

async function withHost<T>(io: Captured, run: (host: MiniHost) => Promise<T>): Promise<T> {
  const host = await startMiniHost({ env: io.env });
  try {
    return await run(host);
  } finally {
    await host.close();
  }
}

async function setUp(io: Captured, options: { auto: boolean; registered?: boolean }): Promise<void> {
  await withHost(io, async (host) => {
    if (options.registered !== false) {
      await host.api.invoke("memory.set_projects", { action: "create", slug: "elmwood-garden", name: "Elmwood Garden", folders: [io.project] });
    }
    if (options.auto) host.store.writeSetting("dream.auto", true);
  });
}

function input(event: string, io: Captured, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: SESSION,
    transcript_path: join(io.dir, "transcripts", `${SESSION}.jsonl`),
    cwd: io.project,
    hook_event_name: event,
    ...extra,
  });
}

async function ready(io: Captured): Promise<string[]> {
  return withHost(io, (host) => coreTools.shared.readyForExtraction(host.ports));
}

describe("SessionEnd and auto dream", () => {
  it("starts no dream while auto dream is off, and still marks the session", async () => {
    const io = throwaway();
    await setUp(io, { auto: false });
    expect(await runHook("session-end", input("SessionEnd", io), io)).toBe(0);
    expect(io.launches).toEqual([]);
    expect(await ready(io)).toEqual([SESSION]);
  });

  it("starts one dream for that session, in its folder, when on and in a registered project", async () => {
    const io = throwaway();
    await setUp(io, { auto: true });
    expect(await runHook("session-end", input("SessionEnd", io), io)).toBe(0);
    expect(io.stdout).toBe("");
    expect(io.launches).toEqual([{ args: ["--auto", "--session", SESSION, "--folder", io.project], cwd: io.project }]);
    expect(await ready(io)).toEqual([SESSION]);
  });

  it("starts no dream for a session outside every registered project", async () => {
    const io = throwaway();
    await setUp(io, { auto: true, registered: false });
    await runHook("session-end", input("SessionEnd", io), io);
    expect(io.launches).toEqual([]);
    expect(await ready(io)).toEqual([SESSION]);
  });

  it("starts nothing and marks nothing for a run an auto dream started", async () => {
    const io = throwaway({ REVERIE_DREAMING: "1" });
    await setUp(io, { auto: true });
    expect(await runHook("session-end", input("SessionEnd", io), io)).toBe(0);
    expect(io.launches).toEqual([]);
    expect(await ready(io)).toEqual([]);
  });

  it("marks nothing for a session a dream run was started under, even with the loop guard lost", async () => {
    const io = throwaway();
    await setUp(io, { auto: true });
    await withHost(io, async (host) => recordDreamRun(host.store, SESSION));
    expect(await runHook("session-end", input("SessionEnd", io), io)).toBe(0);
    expect(io.launches).toEqual([]);
    expect(await ready(io)).toEqual([]);
  });

  it("exits 0 and says nothing when the launcher fails", async () => {
    const io = throwaway();
    await setUp(io, { auto: true });
    io.launchDream = () => {
      throw new Error("spawn failed");
    };
    expect(await runHook("session-end", input("SessionEnd", io), io)).toBe(0);
    expect(io.stdout).toBe("");
  });
});

describe("SessionStart and the idle fallback", () => {
  async function withWaiting(io: Captured, auto: boolean): Promise<void> {
    await setUp(io, { auto });
    await withHost(io, async (host) => {
      await host.publish("host.session.ended", { sessionId: "1a2b3c4d-0000-4000-8000-000000000001" });
    });
  }

  it("starts the pending run on startup when on, and says exactly what it says when off", async () => {
    const off = throwaway();
    await withWaiting(off, false);
    await runHook("session-start", input("SessionStart", off, { source: "startup" }), off);
    expect(off.launches).toEqual([]);

    const on = throwaway();
    await withWaiting(on, true);
    await runHook("session-start", input("SessionStart", on, { source: "startup" }), on);
    expect(on.launches).toEqual([{ args: ["--auto", "--pending"], cwd: on.project }]);
    expect(on.stdout.replaceAll(on.project, "").replaceAll(on.dir, "")).toBe(off.stdout.replaceAll(off.project, "").replaceAll(off.dir, ""));
    expect(on.stdout).toContain("1 finished session waits for extraction (/reverie:dream).");
  });

  it("starts nothing on resume, with nothing waiting, or in a run an auto dream started", async () => {
    const resumed = throwaway();
    await withWaiting(resumed, true);
    await runHook("session-start", input("SessionStart", resumed, { source: "resume" }), resumed);
    expect(resumed.launches).toEqual([]);

    const idle = throwaway();
    await setUp(idle, { auto: true });
    await runHook("session-start", input("SessionStart", idle, { source: "startup" }), idle);
    expect(idle.launches).toEqual([]);

    const dreaming = throwaway({ REVERIE_DREAMING: "1" });
    await withWaiting(dreaming, true);
    await runHook("session-start", input("SessionStart", dreaming, { source: "startup" }), dreaming);
    expect(dreaming.launches).toEqual([]);
  });
});
