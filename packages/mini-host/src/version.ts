import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { claudeConfigDir, compareVersions, readInstalledPlugin } from "./updates.js";

const PACKAGE_URL = new URL("../package.json", import.meta.url);

function readVersion(url: URL): string | null {
  try {
    const pkg = JSON.parse(readFileSync(url, "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/**
 * This build's version, from the package it ships in. Every package moves in
 * lockstep with the plugin, so it is the plugin's version too. Lifted from
 * Fellowship's version.ts.
 *
 * Read from ../package.json beside src/ or dist/, which is
 * packages/mini-host/package.json in a checkout and
 * node_modules/@reverie/mini-host/package.json in the npm package.
 */
export const REVERIE_VERSION: string = readVersion(PACKAGE_URL) ?? "0.0.0";

export interface StaleServer {
  /** The version this process loaded when it started. */
  running: string;
  /** The newer version on disk, or null when the files it started from are gone. */
  installed: string | null;
}

export interface StalenessOptions {
  env?: NodeJS.ProcessEnv;
  running?: string;
  /** This build's package.json. */
  packageUrl?: URL;
}

/**
 * Whether a newer Reverie is on disk than the one this process runs.
 *
 * A server loads its code once, when it starts. An update puts the new version
 * on disk and leaves every running server on the old one until the app that
 * started it quits for good, and closing a window is not that. Two places can
 * hold a newer version: this build's own package.json, which changes when a
 * checkout is rebuilt in place, and Claude Code's plugin record, when this
 * build is one of the copies in Claude Code's plugin cache. A package.json that
 * is no longer there means the folder this process started from was removed.
 */
export function staleServer(options: StalenessOptions = {}): StaleServer | null {
  const env = options.env ?? process.env;
  const running = options.running ?? REVERIE_VERSION;
  const packageUrl = options.packageUrl ?? PACKAGE_URL;

  const onDisk = readVersion(packageUrl);
  const plugin = insidePluginCache(packageUrl, env) ? (readInstalledPlugin(env)?.version ?? null) : null;

  if (onDisk === null) return { running, installed: plugin };
  const newer = [onDisk, plugin]
    .filter((version): version is string => version !== null && compareVersions(version, running) > 0)
    .sort((a, b) => compareVersions(b, a));
  return newer[0] ? { running, installed: newer[0] } : null;
}

function insidePluginCache(packageUrl: URL, env: NodeJS.ProcessEnv): boolean {
  try {
    const cache = resolve(claudeConfigDir(env), "plugins", "cache");
    return resolve(fileURLToPath(packageUrl)).startsWith(cache + sep);
  } catch {
    return false;
  }
}

/** What a stale server says in every answer, so the assistant can tell the owner. */
export function staleNotice(stale: StaleServer): string {
  const what =
    stale.installed === null
      ? `This Reverie server is version ${stale.running}, and the files it was started from have since been removed.`
      : `This Reverie server is version ${stale.running}, and version ${stale.installed} is installed.`;
  return `${what} Tell the user to quit the app that started it and open it again to load the new version: Cmd+Q on a Mac, since closing the window leaves the old server running.`;
}

export interface VersionStatus {
  /** The version this process loaded when it started. */
  running: string;
  /** What a restart of this host would load: its own package.json as it is on disk now. Null when it is gone. */
  onDisk: string | null;
  /** The plugin version Claude Code records, or null when the plugin is not installed. */
  plugin: string | null;
  /** True when the installed plugin, or the files this host started from, are newer than what runs. */
  behind: boolean;
  /** True when restarting this host would load a newer version than the one running. */
  restartLoadsNewer: boolean;
}

/**
 * Where this host stands against what is installed, for the app's rail line
 * and Settings. Unlike staleServer, the plugin record counts wherever this
 * build runs from: the owner updates the plugin, and a host that still runs
 * the older code should say so. A restart only helps when the files this
 * host starts from are newer, which restartLoadsNewer says.
 */
export function versionStatus(options: StalenessOptions = {}): VersionStatus {
  const env = options.env ?? process.env;
  const running = options.running ?? REVERIE_VERSION;
  const onDisk = readVersion(options.packageUrl ?? PACKAGE_URL);
  const plugin = readInstalledPlugin(env)?.version ?? null;
  const newer = (version: string | null) => version !== null && compareVersions(version, running) > 0;
  const restartLoadsNewer = newer(onDisk);
  return { running, onDisk, plugin, behind: restartLoadsNewer || newer(plugin), restartLoadsNewer };
}
