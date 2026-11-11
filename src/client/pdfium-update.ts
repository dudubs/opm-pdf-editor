// App updates (Windows desktop): the state shared by the "App update" section of Preferences and the green
// Update button of the toolbar. The work is done by the Rust commands (update_*); this only drives them.
//
//   check    asks the build server on the LAN whether it has a different exe than the running one. Done when the
//            app starts and whenever a PDF is opened (unless the user turned automatic checks off), and by the
//            "Check again" button.
//   install  downloads and swaps the exe in (update-progress events), then restarts.
//   restart  the shell asks every window to save (`update-prepare`, answered in pdfium.ts), then relaunches and
//            the new process reopens the files in the same windows (see `restart_into_update` in main.rs).

export interface UpdateInfo {
  available: boolean;
  built: string;
  size: number;
  server: string;
}

export type UpdateState =
  | { kind: "idle" } // not checked yet
  | { kind: "checking" }
  | { kind: "upToDate"; info: UpdateInfo }
  | { kind: "available"; info: UpdateInfo }
  | { kind: "downloading"; done: number; total: number }
  | { kind: "installed" } // new exe is in place but the restart was declined (unsaved edits)
  | { kind: "error"; message: string };

let state: UpdateState = { kind: "idle" };
let token = 0;
let supported: boolean | null = null;
const listeners = new Set<() => void>();

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(command, args);
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const updateState = () => state;
/** Whether this build can update itself (desktop, release, Windows); false until learned by `learnUpdateSupport`. */
export const updateSupported = () => supported === true;
/** A newer exe is waiting: found by a check, or already installed and only the restart is pending. */
export const updateReady = () => state.kind === "available" || state.kind === "installed";
/** The update is being downloaded / installed right now. */
export const updateBusy = () => state.kind === "downloading";

/** Runs `fn` whenever the state changes; returns the way to stop. */
export function onUpdateState(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function setState(next: UpdateState) {
  state = next;
  for (const fn of [...listeners]) fn();
}

/** Learns (once) whether updates work in this build. */
export async function learnUpdateSupport(): Promise<boolean> {
  if (supported === null) {
    supported = "__TAURI_INTERNALS__" in window ? await call<boolean>("update_supported").catch(() => false) : false;
    for (const fn of [...listeners]) fn();
  }
  return supported;
}

/**
 * Asks the server whether a new version exists. `quiet` (the automatic checks): a server that cannot be reached
 * is no news, so the state goes back to what it was instead of showing an error. A download or a pending restart
 * is left alone either way.
 */
export async function checkForUpdate({ quiet = false } = {}) {
  if (!(await learnUpdateSupport())) return;
  if (state.kind === "downloading" || state.kind === "installed" || state.kind === "checking") return;
  const before = state;
  const mine = ++token;
  setState({ kind: "checking" });
  try {
    const info = await call<UpdateInfo>("update_check");
    if (mine === token) setState({ kind: info.available ? "available" : "upToDate", info });
  } catch (err) {
    if (mine !== token) return;
    setState(quiet ? before : { kind: "error", message: errorMessage(err) });
  }
}

/** Starts the new exe (after every window dealt with unsaved edits). A declined restart keeps the update installed. */
export async function restartIntoUpdate() {
  try {
    if (!(await call<boolean>("update_restart"))) setState({ kind: "installed" });
    // else: this process is quitting
  } catch (err) {
    setState({ kind: "error", message: errorMessage(err) });
  }
}

/** Downloads and installs the published exe, then restarts into it. */
export async function installUpdate() {
  ++token; // drop a check that is still running
  setState({ kind: "downloading", done: 0, total: state.kind === "available" ? state.info.size : 0 });
  let unlisten = () => {};
  try {
    const { listen } = await import("@tauri-apps/api/event");
    unlisten = await listen<{ done: number; total: number }>("update-progress", ({ payload }) =>
      setState({ kind: "downloading", done: payload.done, total: payload.total }),
    );
    await call("update_install");
  } catch (err) {
    setState({ kind: "error", message: errorMessage(err) });
    return;
  } finally {
    unlisten();
  }
  await restartIntoUpdate();
}
