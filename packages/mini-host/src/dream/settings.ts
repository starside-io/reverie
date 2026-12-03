import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { DEFAULT_ENDPOINTS, loopbackUrl } from "../models/endpoint.js";
import type { HostStore } from "../ports/host-store.js";

/**
 * The auto dream settings, in host.db beside `updates.check`. Off by default.
 *
 * When on, a finished Claude Code session in a registered project is drafted
 * from in the background, by the provider the owner picked: the claude CLI
 * (which reads the transcript through the bundled MCP server and so sends it
 * to Anthropic's API, as any Claude Code session does) or an Ollama server on
 * this machine. Every draft still waits in review. This is the third case in
 * which the host reaches the network, and the owner turns it on.
 */

export const DREAM_AUTO_SETTING = "dream.auto";
export const DREAM_PROVIDER_SETTING = "dream.provider";
export const DREAM_OLLAMA_URL_SETTING = "dream.ollamaUrl";
export const DREAM_OLLAMA_MODEL_SETTING = "dream.ollamaModel";

export const DREAM_PROVIDERS = ["claude-cli", "ollama"] as const;
export type DreamProvider = (typeof DREAM_PROVIDERS)[number];

export const DEFAULT_OLLAMA_URL = DEFAULT_ENDPOINTS.ollama;

/** The longest Ollama model name kept. Starting value. */
const MODEL_NAME_MAX = 200;

export interface DreamSettings {
  auto: boolean;
  provider: DreamProvider;
  ollamaUrl: string;
  /** Null until the owner names one. Auto dream with Ollama does nothing without it. */
  ollamaModel: string | null;
}

export const DEFAULT_DREAM_SETTINGS: DreamSettings = {
  auto: false,
  provider: "claude-cli",
  ollamaUrl: DEFAULT_OLLAMA_URL,
  ollamaModel: null,
};

function isProvider(value: unknown): value is DreamProvider {
  return typeof value === "string" && (DREAM_PROVIDERS as readonly string[]).includes(value);
}

/** Settings from raw stored values. Anything of the wrong shape reads as its default. */
export function dreamSettingsFrom(read: (key: string) => unknown): DreamSettings {
  const auto = read(DREAM_AUTO_SETTING);
  const provider = read(DREAM_PROVIDER_SETTING);
  const url = read(DREAM_OLLAMA_URL_SETTING);
  const model = read(DREAM_OLLAMA_MODEL_SETTING);
  return {
    auto: auto === true,
    provider: isProvider(provider) ? provider : DEFAULT_DREAM_SETTINGS.provider,
    ollamaUrl: typeof url === "string" && url.trim().length > 0 ? url.trim() : DEFAULT_OLLAMA_URL,
    ollamaModel: typeof model === "string" && model.trim().length > 0 ? model.trim() : null,
  };
}

export function readDreamSettings(store: HostStore): DreamSettings {
  return dreamSettingsFrom((key) => store.readSetting(key));
}

/**
 * The same, straight from host.db, read only, for a hook that runs beside a
 * live host. A host.db that is not there yet reads as the defaults, and is
 * not created.
 */
export function readDreamSettingsFile(hostDbPath: string): DreamSettings {
  if (!existsSync(hostDbPath)) return { ...DEFAULT_DREAM_SETTINGS };
  try {
    const db = new DatabaseSync(hostDbPath, { readOnly: true });
    try {
      const statement = db.prepare(`SELECT "value" FROM "setting" WHERE "key" = ?`);
      return dreamSettingsFrom((key) => {
        const row = statement.get(key) as { value?: string } | undefined;
        if (row?.value === undefined) return undefined;
        try {
          return JSON.parse(row.value) as unknown;
        } catch {
          return undefined;
        }
      });
    } finally {
      db.close();
    }
  } catch {
    return { ...DEFAULT_DREAM_SETTINGS };
  }
}

export type DreamSettingsPatch = Partial<DreamSettings>;

/**
 * A change from the Settings screen, checked: every field optional, each of
 * the right type, the Ollama URL on this machine. A string is the reason it
 * was refused.
 */
export function parseDreamPatch(body: unknown): DreamSettingsPatch | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return "Expected a JSON object with any of auto, provider, ollamaUrl and ollamaModel.";
  }
  const raw = body as Record<string, unknown>;
  const known = new Set(["auto", "provider", "ollamaUrl", "ollamaModel"]);
  const unknown = Object.keys(raw).filter((key) => !known.has(key));
  if (unknown.length > 0) return `Unknown setting: ${unknown.join(", ")}.`;

  const patch: DreamSettingsPatch = {};
  if ("auto" in raw) {
    if (typeof raw["auto"] !== "boolean") return "auto is true or false.";
    patch.auto = raw["auto"];
  }
  if ("provider" in raw) {
    if (!isProvider(raw["provider"])) return `provider is one of ${DREAM_PROVIDERS.join(" or ")}.`;
    patch.provider = raw["provider"];
  }
  if ("ollamaUrl" in raw) {
    const url = raw["ollamaUrl"];
    if (typeof url !== "string" || url.trim().length === 0) return "ollamaUrl is a URL.";
    try {
      loopbackUrl(url.trim());
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    patch.ollamaUrl = url.trim();
  }
  if ("ollamaModel" in raw) {
    const model = raw["ollamaModel"];
    if (model === null || (typeof model === "string" && model.trim().length === 0)) {
      patch.ollamaModel = null;
    } else if (typeof model !== "string" || model.trim().length > MODEL_NAME_MAX || /\s/.test(model.trim())) {
      return `ollamaModel is a model name such as llama3.2, at most ${MODEL_NAME_MAX} characters, with no spaces.`;
    } else {
      patch.ollamaModel = model.trim();
    }
  }
  return patch;
}

export function writeDreamSettings(store: HostStore, patch: DreamSettingsPatch): DreamSettings {
  if (patch.auto !== undefined) store.writeSetting(DREAM_AUTO_SETTING, patch.auto);
  if (patch.provider !== undefined) store.writeSetting(DREAM_PROVIDER_SETTING, patch.provider);
  if (patch.ollamaUrl !== undefined) store.writeSetting(DREAM_OLLAMA_URL_SETTING, patch.ollamaUrl);
  if (patch.ollamaModel !== undefined) store.writeSetting(DREAM_OLLAMA_MODEL_SETTING, patch.ollamaModel);
  return readDreamSettings(store);
}
