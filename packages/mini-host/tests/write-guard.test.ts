import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { startMiniHost } from "../src/host.js";
import { knownMigrations, newerMigrations } from "../src/write-guard.js";

/**
 * A silo a newer build has migrated, under an older host still running. The
 * newer build is played by another process adding a row to
 * _prisma_migrations, as a newer host does when it starts. It has to be
 * another process: opening the file with a second SQLite library in this one
 * would drop the running host's locks.
 */

const NEWER = "29991231000000_from_a_newer_build";
const REMEMBER = { kind: "fact", shelf: "LIF/HOM", body: "Keeps the spare key under the blue pot." };

/** Runs one statement on the silo from a separate process, as a newer build would. */
function fromAnotherProcess(dbPath: string, sql: string, ...params: string[]): void {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const [dbPath, sql, ...params] = JSON.parse(process.argv[1]);
    const db = new DatabaseSync(dbPath);
    db.prepare(sql).run(...params);
    db.close();
  `;
  const run = spawnSync(process.execPath, ["-e", script, JSON.stringify([dbPath, sql, ...params])], {
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`The other process failed: ${run.stderr}`);
}

function recordMigration(dbPath: string, name: string): void {
  fromAnotherProcess(
    dbPath,
    `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "started_at", "applied_steps_count")
     VALUES (?, 'x', CURRENT_TIMESTAMP, ?, CURRENT_TIMESTAMP, 1)`,
    `test-${name}`,
    name,
  );
}

function dropMigration(dbPath: string, name: string): void {
  fromAnotherProcess(dbPath, `DELETE FROM "_prisma_migrations" WHERE "migration_name" = ?`, name);
}

function throwawayPaths(): { dbPath: string; hostDbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "reverie-guard-"));
  return { dbPath: join(dir, "reverie.db"), hostDbPath: join(dir, "host.db") };
}

describe("a silo a newer build has migrated", () => {
  it("knows every migration this build ships", async () => {
    const paths = throwawayPaths();
    const host = await startMiniHost(paths);
    try {
      expect(knownMigrations().size).toBeGreaterThan(0);
      expect(await newerMigrations(host.silo, knownMigrations())).toEqual([]);
    } finally {
      await host.close();
    }
  });

  it("refuses writes once a newer build migrates under a running host, and reads still answer", async () => {
    const paths = throwawayPaths();
    const host = await startMiniHost(paths);
    try {
      await host.api.invoke("memory.remember", { kind: "fact", shelf: "LIF/HOM", body: "Prefers oat milk in coffee." });
      const memories = await host.silo.memory.count();

      recordMigration(paths.dbPath, NEWER);
      await expect(host.api.invoke("memory.remember", REMEMBER)).rejects.toMatchObject({
        code: "refused",
        message: expect.stringContaining(NEWER),
      });
      await expect(host.publish("host.session.ended", { sessionId: "session-one" })).rejects.toMatchObject({
        code: "refused",
      });
      expect(await host.silo.memory.count()).toBe(memories);
      await expect(host.api.invoke("memory.stats", {})).resolves.toBeTruthy();

      // The check is made on every write: once the files are back, writes go through.
      dropMigration(paths.dbPath, NEWER);
      await expect(host.api.invoke("memory.remember", REMEMBER)).resolves.toBeTruthy();
    } finally {
      await host.close();
    }
  });

  it("starts read only on a silo that is already ahead", async () => {
    const paths = throwawayPaths();
    const first = await startMiniHost(paths);
    await first.close();
    recordMigration(paths.dbPath, NEWER);

    const older = await startMiniHost(paths);
    try {
      await expect(older.api.invoke("memory.remember", REMEMBER)).rejects.toMatchObject({
        code: "refused",
      });
    } finally {
      await older.close();
    }
  });
});
