import type { EventEmitter } from "node:events";

import { activate, domain, storage, type ModuleApi } from "@reverie/core";
import type {
  DeliveryResult,
  HostPorts,
  ListenedEventName,
  ModelsPort,
  ModuleConfig,
  Silo,
} from "@reverie/core";

import { openHostDb, resolveHostDbPath, type HostDb } from "./host-db.js";
import type { EmbedderSettings } from "./models/index.js";
import { HostStore, createPorts, type EmbeddingHook } from "./ports/index.js";
import { newerSchemaCheck, refuseWritesWhen } from "./write-guard.js";

/**
 * The mini-host itself: one process, two SQLite files, one module.
 *
 * It owns the silo and is its only writer. Everything the module can reach
 * goes through the ports built here, so the standalone app and a host kernel
 * differ in what is behind the ports and in nothing else. Lifted from
 * Fellowship's host.ts.
 */

export interface MiniHost {
  api: ModuleApi;
  ports: HostPorts;
  silo: Silo;
  host: HostDb;
  store: HostStore;
  /** In-process listeners: every event the module emits, after it commits. */
  emitter: EventEmitter;
  config(): ModuleConfig;
  /**
   * The re-embed hook: `resume()` finishes a re-embed a previous process
   * left half done, else fills the vectors the applied model is missing;
   * `status()` says how the vectors stand. docs/SPEC.md section 17.
   */
  embedding: EmbeddingHook;
  /**
   * Hands a listened event (docs/SPEC.md section 18) to the module, in this
   * process. It is recorded in the feed first, then delivered. There is no
   * cross-process delivery: a separately running Fellowship cannot reach
   * this, which section 12 leaves open.
   */
  publish(name: ListenedEventName, payload: Record<string, unknown>): Promise<DeliveryResult>;
  siloPath: string;
  hostPath: string;
  close(): Promise<void>;
}

export interface MiniHostOptions {
  /** The silo. Defaults to the platform path, or REVERIE_DB_PATH. */
  dbPath?: string;
  /** host.db. Defaults to beside the silo, or REVERIE_HOST_DB_PATH. */
  hostDbPath?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * An embedding model to use in place of the host's own (tests). Without
   * one the host's models port follows embedding.model: null (the default)
   * computes nothing and recall runs on FTS alone.
   */
  models?: ModelsPort;
  /** Where the host's endpoint embedders look. Defaults to REVERIE_EMBED_URL from env. */
  embedders?: EmbedderSettings;
  /** False runs without the transcripts connector. On by default. */
  transcripts?: boolean;
}

export async function startMiniHost(options: MiniHostOptions = {}): Promise<MiniHost> {
  const env = options.env ?? process.env;
  const siloPath = options.dbPath ?? storage.resolveDbPath(env);
  const hostPath = options.hostDbPath ?? resolveHostDbPath(env);

  // A file that is not there yet, or is behind, is brought up to date before
  // it is opened: an assistant driving this over stdio has no other way to run
  // a migration, and refusing to start would make "no UI at all" a lie.
  const migration = storage.migrateSilo(siloPath);
  if (migration.changed.length > 0) {
    process.stderr.write(
      `Warning: ${migration.changed.join(", ")} changed since it was applied to ${siloPath}.\n`,
    );
  }
  if (migration.unknown.length > 0) {
    process.stderr.write(
      `Warning: a newer Reverie applied ${migration.unknown.join(", ")} to ${siloPath}. This version only reads until it is updated.\n`,
    );
  }

  // openSilo asserts the pragmas and refuses a file where foreign keys are off.
  const silo = await storage.openSilo({ path: siloPath });
  let host: HostDb;
  try {
    // The starting sections and shelves, on a silo that has none yet. A
    // shelf the owner merged away is never brought back.
    await domain.shelving.seedLibrary(silo);
    host = openHostDb(hostPath);
  } catch (error) {
    await silo.$disconnect();
    throw error;
  }
  const store = new HostStore(host);

  const { ports, emitter, readConfig, embedding } = createPorts({
    silo,
    store,
    siloPath,
    embedders: { env, ...options.embedders },
    ...(options.models ? { models: options.models } : {}),
    ...(options.transcripts === false ? { transcripts: false } : {}),
  });
  // A newer Reverie can migrate these files at any time; from then on this one only reads.
  const api = refuseWritesWhen(activate(ports), [newerSchemaCheck(silo)]);

  return {
    api,
    ports,
    silo,
    host,
    store,
    emitter,
    config: readConfig,
    embedding,
    publish: async (name, payload) => {
      store.recordEvent(name, payload);
      return api.deliver(name, payload);
    },
    siloPath,
    hostPath,
    close: async () => {
      host.close();
      await silo.$disconnect();
    },
  };
}
