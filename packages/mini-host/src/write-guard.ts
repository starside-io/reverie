import { storage, tools, type ModuleApi, type Silo } from "@reverie/core";

/**
 * Keeps a host that is older than its files from writing to them.
 *
 * Two Reverie builds can run against the same files at once: the desktop
 * app, a Claude Code plugin and a Claude chat server each start their own,
 * and an update leaves every running one on the code it started with. The
 * newest one migrates the silo when it starts. An older one left running
 * would then write rows in a shape it does not know. So once the files are
 * ahead of this build, it only reads.
 *
 * Every check runs on every write, because the newer build can start at any
 * time. Each is one small query, made on the silo's own connection. Never
 * open the silo a second way in this process while that connection is up: a
 * second SQLite library closing its handle drops the first one's file locks,
 * and another process can then truncate the shared memory under it (SIGBUS).
 */

/** Says why this host must not write, or null when it may. */
export type WriteCheck = () => Promise<string | null> | string | null;

/** What every refusal ends with: how to get onto the newer build. */
export const RESTART_HINT =
  "Quit the app that started this Reverie and open it again (Cmd+Q on a Mac, since closing the window leaves it running).";

/** The migrations this build ships, by name. */
export function knownMigrations(): ReadonlySet<string> {
  return new Set(storage.readMigrations().map((migration) => migration.name));
}

/** Migrations recorded in the silo that this build does not ship: a newer build applied them. */
export async function newerMigrations(silo: Silo, known: ReadonlySet<string>): Promise<string[]> {
  const rows = await silo.$queryRawUnsafe<Array<{ migration_name: string }>>(
    `SELECT "migration_name" FROM "_prisma_migrations"`,
  );
  return rows
    .map((row) => row.migration_name)
    .filter((name) => !known.has(name))
    .sort();
}

/** The refusal for a silo a newer build has migrated, or null when this build knows every migration. */
export function newerSchemaCheck(silo: Silo, known: ReadonlySet<string> = knownMigrations()): WriteCheck {
  return async () => {
    const newer = await newerMigrations(silo, known);
    if (newer.length === 0) return null;
    return `This Reverie is older than its database: a newer Reverie applied ${newer.length === 1 ? "migration" : "migrations"} ${newer.join(", ")}, which this version does not know. Nothing was written, so this version cannot store rows in a shape it does not understand. ${RESTART_HINT}`;
  };
}

/**
 * The module, with every tool that is not a read refused while any check says
 * so. A listened event is refused too: delivering one writes to the silo.
 */
export function refuseWritesWhen(api: ModuleApi, checks: readonly WriteCheck[]): ModuleApi {
  const kinds = new Map(api.tools.map((tool) => [tool.name, tool.kind]));
  return {
    ...api,
    invoke: async (name, input, options) => {
      if (kinds.get(name) !== "read") await refuseIfAny(checks);
      return api.invoke(name, input, options);
    },
    deliver: async (event, payload, options) => {
      await refuseIfAny(checks);
      return api.deliver(event, payload, options);
    },
  };
}

async function refuseIfAny(checks: readonly WriteCheck[]): Promise<void> {
  for (const check of checks) {
    const refusal = await check();
    if (refusal !== null) throw new tools.ToolError("refused", refusal);
  }
}
