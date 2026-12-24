import { PARENT_PID_ENV } from "./host-lock.js";

/**
 * Restarting the host from the app, so it loads a newer version from disk.
 *
 * A process cannot reload its own code, so a restart is the host closing its
 * files and exiting with RESTART_EXIT_CODE, and whoever started it starting
 * it again. Only the desktop shell does that, and only a shell that says so:
 * it sets REVERIE_SUPERVISOR=restart when it starts the host, watches for
 * that exit code, and starts the host again on the same port from the app
 * bundle as it is on disk now. A host started any other way (an older shell,
 * `reverie serve` in a terminal) has nobody to bring it back, so it does not
 * offer the button and says what to do by hand instead.
 */

/** Set by a desktop shell that starts the host again when it exits with RESTART_EXIT_CODE. */
export const SUPERVISOR_ENV = "REVERIE_SUPERVISOR";

/** The value of SUPERVISOR_ENV that means the shell restarts the host. */
export const SUPERVISOR_RESTARTS = "restart";

/** EX_TEMPFAIL: the host stopped on purpose, to be started again. */
export const RESTART_EXIT_CODE = 75;

/** How long the host waits after answering before it closes, so the answer reaches the page. */
export const RESTART_DELAY_MS = 300;

export interface HostRestart {
  /** True when whoever started this host starts it again after it exits. */
  supported: boolean;
  /** What to do by hand when it is not supported, in words. */
  how: string;
  /** Closes the host and exits for the restart. Only called when supported. */
  request(): void;
}

/** The words for a host that cannot restart itself. */
export function manualRestartText(env: NodeJS.ProcessEnv = process.env): string {
  return env[PARENT_PID_ENV]
    ? "Quit Reverie with Cmd+Q and open it again."
    : "Stop reverie serve and start it again, or run reverie restart in a terminal.";
}

/** Whether the process that started this host restarts it. */
export function restartSupported(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env[PARENT_PID_ENV]) && env[SUPERVISOR_ENV]?.trim() === SUPERVISOR_RESTARTS;
}

export function hostRestart(env: NodeJS.ProcessEnv, request: () => void): HostRestart {
  return { supported: restartSupported(env), how: manualRestartText(env), request };
}

/** A host with no way back: the default for createApp, and for any host made without serveMiniHost. */
export const NO_RESTART: HostRestart = {
  supported: false,
  how: "Stop the host and start it again.",
  request: () => undefined,
};
