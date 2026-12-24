import { useEffect, useSyncExternalStore } from "react";

import { version, type VersionStatus } from "@/client";
import { Button } from "@/ui/button";

/**
 * One plain line, in the rail and on Settings, when the host this window
 * talks to runs an older version than the one installed. When a restart
 * would load the newer one and the desktop shell can bring the host back, a
 * Restart button: the host answers, closes, exits, and the shell starts it
 * again on the same port; this page waits for a new host to answer and
 * reloads. When it cannot, the line says what to do by hand instead.
 *
 * Both places read one shared state, so a restart started from either shows
 * in both. Plain text and a button: no chip, no dot.
 */

/** How often the page asks whether the new host answers. */
export const RESTART_POLL_MS = 500;

/** How long the page waits for the new host before it gives up and says so. */
export const RESTART_WAIT_MS = 60_000;

interface VersionState {
  status: VersionStatus | null;
  restarting: boolean;
  error: string | null;
}

let state: VersionState = { status: null, restarting: false, error: null };
let loaded = false;
const listeners = new Set<() => void>();

function set(patch: Partial<VersionState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function load() {
  try {
    set({ status: await version.status() });
  } catch {
    // A host that does not answer has nothing to say about its version.
  }
}

/** Where the page goes once the new host answers. A seam for tests. */
export const reloadPage = { run: () => window.location.reload() };

/**
 * Waits for a host other than `before` to answer, then reloads the page so
 * it runs against the new code. Says so when none comes back in time.
 */
export async function awaitNewHost(before: number | null, how: string | null = null): Promise<void> {
  set({ restarting: true, error: null });
  const deadline = Date.now() + RESTART_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, RESTART_POLL_MS));
    const now = await version.pid();
    if (now !== null && now !== before) {
      reloadPage.run();
      return;
    }
  }
  set({
    restarting: false,
    error: `The host did not come back. ${how ?? "Quit Reverie with Cmd+Q and open it again."}`,
  });
}

export async function restartHost(): Promise<void> {
  if (state.restarting) return;
  const before = await version.pid();
  set({ restarting: true, error: null });
  const answer = await version.restart().catch((error: unknown) => ({ ok: false, message: String(error) }));
  if (!answer.ok) {
    set({ restarting: false, error: answer.message ?? "The host did not restart." });
    return;
  }
  await awaitNewHost(before, state.status?.restart.how ?? null);
}

function useVersion(): VersionState {
  const current = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    if (loaded) return;
    loaded = true;
    void load();
  }, []);
  return current;
}

/** For a test: forget what was loaded, so the next render asks the host again. */
export function resetVersionForTest(): void {
  state = { status: null, restarting: false, error: null };
  loaded = false;
}

/** The newest version installed, of the files a restart loads and the plugin. */
function installedOf(status: VersionStatus): string {
  return status.restartLoadsNewer && status.onDisk ? status.onDisk : (status.plugin ?? status.onDisk ?? "?");
}

/** The line, or nothing when the host is current. */
export function VersionLine({ className, compact = false }: { className?: string; compact?: boolean }) {
  const { status, restarting, error } = useVersion();
  if (!status?.behind && !restarting && !error) return null;

  const size = compact ? "text-xs" : "text-sm";
  const canRestart = Boolean(status?.restartLoadsNewer && status.restart.supported);
  const line = restarting
    ? "Restarting Reverie to load the new version."
    : status
      ? `This window runs Reverie ${status.running}, and ${installedOf(status)} is installed.`
      : null;

  return (
    <div className={className} role="status">
      {line ? <p className={size}>{line}</p> : null}
      {!restarting && status?.behind ? (
        canRestart ? (
          <Button size="xs" variant="outline" className="mt-1.5" onClick={() => void restartHost()}>
            Restart
          </Button>
        ) : status.restartLoadsNewer ? (
          <p className={`text-muted-foreground mt-1 ${size}`}>{status.restart.how}</p>
        ) : (
          <p className={`text-muted-foreground mt-1 ${size}`}>
            A restart would load {status.running} again: the files this host starts from are not updated yet.
          </p>
        )
      ) : null}
      {error ? <p className={`text-negative mt-1 ${size}`}>{error}</p> : null}
    </div>
  );
}
