import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Rail } from "@/app/components/nav";
import { resetUpdatesForTest, UpdatesCard } from "@/app/components/updates";
import { reloadPage, resetVersionForTest } from "@/app/components/version";
import { Settings } from "@/app/screens/settings";

/**
 * The version line in the rail and on Settings, and the restart behind it,
 * against a faked host. Nothing here reaches a real host or restarts
 * anything. Versions are invented.
 */

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const BEHIND = { running: "0.0.7", onDisk: "0.0.8", plugin: "0.0.8", behind: true, restartLoadsNewer: true };

function fakeHost(options: { version?: Record<string, unknown>; supported?: boolean; install?: Record<string, unknown> } = {}) {
  const calls: Array<{ url: string; method: string }> = [];
  let pid = 100;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (url === "/host/version") {
        return json({
          ...BEHIND,
          ...options.version,
          restart: { supported: options.supported ?? true, how: "Quit Reverie with Cmd+Q and open it again." },
        });
      }
      if (url === "/host/restart" && method === "POST") {
        pid = 200;
        return json({ ok: true, restarting: true, pid: 100 }, 202);
      }
      if (url === "/health") return json({ ok: true, pid });
      if (url === "/host/updates") {
        return json({
          enabled: true,
          installed: { pluginId: "reverie@reverie", marketplace: "reverie", version: "0.0.7", scope: "user", installPath: "/x" },
          latest: { version: "0.0.8", tag: "v0.0.8", url: "https://github.com/starside-io/reverie/releases/tag/v0.0.8", publishedAt: null },
          updateAvailable: true,
          checkedAt: null,
          error: null,
          command: null,
        });
      }
      if (url === "/host/updates/install") {
        pid = 300;
        return json({ ok: true, message: "Updated.", output: "", command: null, ...options.install });
      }
      if (url === "/rpc") return json({ ok: true, tool: "memory.review", result: { state: "pending", proposals: [], groups: [] } });
      return json({ error: `No fake for ${url}` }, 404);
    }),
  );
  return calls;
}

beforeEach(() => {
  resetVersionForTest();
  resetUpdatesForTest();
});

describe("the version line", () => {
  it("says nothing when the host is current", async () => {
    const calls = fakeHost({ version: { behind: false, restartLoadsNewer: false, onDisk: "0.0.7", plugin: "0.0.7" } });
    render(<Rail current={{ name: "library", section: null, shelf: null }} />);
    await waitFor(() => expect(calls.some((call) => call.url === "/host/version")).toBe(true));
    expect(screen.queryByText(/This window runs Reverie/)).toBeNull();
  });

  it("shows one line in the rail, and restarts the host, then reloads once a new one answers", async () => {
    const calls = fakeHost();
    const reload = vi.spyOn(reloadPage, "run").mockImplementation(() => undefined);
    render(<Rail current={{ name: "library", section: null, shelf: null }} />);
    await screen.findByText("This window runs Reverie 0.0.7, and 0.0.8 is installed.");

    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    await screen.findByText("Restarting Reverie to load the new version.");
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(calls.filter((call) => call.url === "/host/restart" && call.method === "POST")).toHaveLength(1);
    reload.mockRestore();
  });

  it("says what to do by hand when the shell cannot restart the host", async () => {
    fakeHost({ supported: false });
    render(<Settings />);
    await screen.findByText("This window runs Reverie 0.0.7, and 0.0.8 is installed.");
    expect(screen.getByText("Quit Reverie with Cmd+Q and open it again.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
  });

  it("offers no restart when it would load the same version again", async () => {
    fakeHost({ version: { onDisk: "0.0.7", plugin: "0.0.9", restartLoadsNewer: false } });
    render(<Settings />);
    await screen.findByText("This window runs Reverie 0.0.7, and 0.0.9 is installed.");
    expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
  });
});

describe("the update install", () => {
  it("waits for the host to restart on its own after the update, then reloads", async () => {
    fakeHost({ install: { restarting: true } });
    const reload = vi.spyOn(reloadPage, "run").mockImplementation(() => undefined);
    render(<UpdatesCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Install 0.0.8" }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1), { timeout: 3000 });
    reload.mockRestore();
  });
});
