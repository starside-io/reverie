import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { createMcpServer, type McpServerOptions } from "../src/mcp.js";
import type { MiniHost } from "../src/host.js";
import { staleNotice, staleServer, versionStatus } from "../src/version.js";
import { throwawayHost } from "./harness.js";

/**
 * A running server against what is on disk. Claude Code's config folder and
 * the package files are throwaway ones.
 */

function packageAt(dir: string, version: string | null): URL {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "package.json");
  if (version !== null) writeFileSync(path, JSON.stringify({ version }));
  return pathToFileURL(path);
}

function claudeWith(version: string): { env: NodeJS.ProcessEnv; versions: string } {
  const dir = mkdtempSync(join(tmpdir(), "reverie-claude-"));
  const versions = join(dir, "plugins", "cache", "starside", "reverie");
  mkdirSync(versions, { recursive: true });
  writeFileSync(
    join(dir, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "reverie@starside": [{ scope: "user", version, installPath: join(versions, version) }],
      },
    }),
  );
  return { env: { CLAUDE_CONFIG_DIR: dir }, versions };
}

describe("staleServer", () => {
  it("is quiet when the package on disk is the one running", () => {
    const packageUrl = packageAt(mkdtempSync(join(tmpdir(), "reverie-pkg-")), "0.0.8");
    expect(staleServer({ running: "0.0.8", packageUrl, env: {} })).toBeNull();
  });

  it("notices a checkout rebuilt in place", () => {
    const packageUrl = packageAt(mkdtempSync(join(tmpdir(), "reverie-pkg-")), "0.0.9");
    expect(staleServer({ running: "0.0.8", packageUrl, env: {} })).toEqual({
      running: "0.0.8",
      installed: "0.0.9",
    });
  });

  it("notices a newer plugin when it runs from Claude Code's plugin cache", () => {
    const { env, versions } = claudeWith("0.0.8");
    const packageUrl = packageAt(join(versions, "0.0.7", "packages", "mini-host"), "0.0.7");
    expect(staleServer({ running: "0.0.7", packageUrl, env })).toEqual({
      running: "0.0.7",
      installed: "0.0.8",
    });
  });

  it("ignores the plugin record for a build outside the plugin cache", () => {
    const { env } = claudeWith("0.0.9");
    const packageUrl = packageAt(mkdtempSync(join(tmpdir(), "reverie-pkg-")), "0.0.8");
    expect(staleServer({ running: "0.0.8", packageUrl, env })).toBeNull();
  });

  it("notices when the folder it started from is gone", () => {
    const { env, versions } = claudeWith("0.0.8");
    const packageUrl = packageAt(join(versions, "0.0.7", "packages", "mini-host"), null);
    const stale = staleServer({ running: "0.0.7", packageUrl, env });
    expect(stale).toEqual({ running: "0.0.7", installed: "0.0.8" });
  });

  it("names the restart in its notice", () => {
    expect(staleNotice({ running: "0.0.7", installed: null })).toContain("have since been removed");
    expect(staleNotice({ running: "0.0.7", installed: "0.0.8" })).toContain("Cmd+Q");
  });
});

async function connect(host: MiniHost, options: McpServerOptions) {
  const server = createMcpServer(host, options);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-assistant", version: "0.0.1" });
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function texts(result: unknown): string[] {
  return ((result as { content?: Array<{ text: string }> }).content ?? []).map((entry) => entry.text);
}

describe("versionStatus", () => {
  it("is not behind when nothing newer is anywhere", () => {
    const packageUrl = packageAt(mkdtempSync(join(tmpdir(), "reverie-pkg-")), "0.0.8");
    expect(versionStatus({ running: "0.0.8", packageUrl, env: claudeWith("0.0.8").env })).toEqual({
      running: "0.0.8",
      onDisk: "0.0.8",
      plugin: "0.0.8",
      behind: false,
      restartLoadsNewer: false,
    });
  });

  it("counts the plugin record wherever the host runs from, and says a restart would not load it", () => {
    const packageUrl = packageAt(mkdtempSync(join(tmpdir(), "reverie-pkg-")), "0.0.7");
    expect(versionStatus({ running: "0.0.7", packageUrl, env: claudeWith("0.0.9").env })).toMatchObject({
      plugin: "0.0.9",
      behind: true,
      restartLoadsNewer: false,
    });
  });

  it("says a restart loads newer files on disk", () => {
    const packageUrl = packageAt(mkdtempSync(join(tmpdir(), "reverie-pkg-")), "0.0.9");
    const env = { CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), "reverie-claude-")) };
    expect(versionStatus({ running: "0.0.7", packageUrl, env })).toMatchObject({
      onDisk: "0.0.9",
      plugin: null,
      behind: true,
      restartLoadsNewer: true,
    });
  });
});

describe("the MCP server's answers", () => {
  it("say it once, on the first answer, when a newer version is on disk", async () => {
    const host = await throwawayHost();
    const { client, close } = await connect(host, { staleness: () => ({ running: "0.0.1", installed: "0.0.2" }) });
    try {
      const stats = texts(await client.callTool({ name: "memory_stats", arguments: {} }));
      expect(stats).toHaveLength(2);
      expect(stats[1]).toContain("version 0.0.1, and version 0.0.2 is installed");
      expect(stats[1]).toContain("Cmd+Q");

      const app = texts(await client.callTool({ name: "app_status", arguments: {} }));
      expect(app).toHaveLength(1);
      expect(app.join("\n")).not.toContain("0.0.2 is installed");

      const again = texts(await client.callTool({ name: "memory_stats", arguments: {} }));
      expect(again).toHaveLength(1);
    } finally {
      await close();
      await host.close();
    }
  });

  it("say it on the first answer that finds the server stale, even when earlier ones did not", async () => {
    const host = await throwawayHost();
    let stale = false;
    const { client, close } = await connect(host, { staleness: () => (stale ? { running: "0.0.1", installed: "0.0.2" } : null) });
    try {
      expect(texts(await client.callTool({ name: "memory_stats", arguments: {} }))).toHaveLength(1);
      stale = true;
      const unknown = texts(await client.callTool({ name: "memory_nothing", arguments: {} }));
      expect(unknown.at(-1)).toContain("0.0.2 is installed");
      expect(texts(await client.callTool({ name: "memory_stats", arguments: {} }))).toHaveLength(1);
    } finally {
      await close();
      await host.close();
    }
  });

  it("add nothing when the server is current, or when the check itself fails", async () => {
    const host = await throwawayHost();
    for (const staleness of [() => null, () => { throw new Error("unreadable"); }]) {
      const { client, close } = await connect(host, { staleness });
      try {
        expect(texts(await client.callTool({ name: "memory_stats", arguments: {} }))).toHaveLength(1);
      } finally {
        await close();
      }
    }
    await host.close();
  });
});
