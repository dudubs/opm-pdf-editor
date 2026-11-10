// App preferences (desktop): a small dialog opened from the toolbar's gear button / Ctrl+,.
//
// Autosave options:
//   autosave  master switch
//   onPage    save when moving from page to page (edits made since the last autosave)
//   onClose   save when the window closes / another file replaces the open one
//   target    where autosave writes: the OS temp folder, a `<name>.pdf.bak` beside the file, or the file itself
//   recovery  what to do at open / launch when a crash left a newer autosave copy behind
//   openFit   zoom a file opens at: fit-width, fit-page, the last fit mode used, or the zoom last left (default)
// Stored as one JSON object in localStorage (`opmSettings`); the drawing-style prefs have their own key
// (see pdfium-prefs.ts).

const KEY = "opmSettings";

export type AutosaveTarget = "temp" | "sidecar" | "direct";
export type RecoveryMode = "auto" | "ask" | "off";
export type OpenFit = "width" | "page" | "lastFit" | "lastDoc";

interface Settings {
  autosave: boolean;
  onPage: boolean;
  onClose: boolean;
  target: AutosaveTarget;
  recovery: RecoveryMode;
  openFit: OpenFit;
  /** Last fullscreen state of the desktop window; restored at launch (no dialog control). */
  fullscreen: boolean;
  /** The app that opened .pdf files before this one took over (no dialog control; see "Default PDF app"). */
  previousPdfApp: { name: string; exe: string } | null;
}

const TARGETS: AutosaveTarget[] = ["temp", "sidecar", "direct"];
const RECOVERIES: RecoveryMode[] = ["auto", "ask", "off"];
const OPEN_FITS: OpenFit[] = ["width", "page", "lastFit", "lastDoc"];

const defaults = (): Settings => ({ autosave: true, onPage: true, onClose: true, target: "direct", recovery: "auto", openFit: "lastDoc", fullscreen: false, previousPdfApp: null });

/** Unknown / missing / wrongly typed keys fall back to the defaults (so old `{autosave}` data still loads). */
function load(): Settings {
  const d = defaults();
  try {
    const p = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (p && typeof p === "object") {
      return {
        autosave: typeof p.autosave === "boolean" ? p.autosave : d.autosave,
        onPage: typeof p.onPage === "boolean" ? p.onPage : d.onPage,
        onClose: typeof p.onClose === "boolean" ? p.onClose : d.onClose,
        target: TARGETS.includes(p.target) ? p.target : d.target,
        recovery: RECOVERIES.includes(p.recovery) ? p.recovery : d.recovery,
        openFit: OPEN_FITS.includes(p.openFit) ? p.openFit : d.openFit,
        fullscreen: typeof p.fullscreen === "boolean" ? p.fullscreen : d.fullscreen,
        previousPdfApp:
          typeof p.previousPdfApp?.name === "string" && typeof p.previousPdfApp?.exe === "string"
            ? { name: p.previousPdfApp.name, exe: p.previousPdfApp.exe }
            : d.previousPdfApp,
      };
    }
  } catch {}
  return d;
}

let settings = load();

export const isAutosaveEnabled = () => settings.autosave;
export const autosaveOnPage = () => settings.autosave && settings.onPage;
export const autosaveOnClose = () => settings.autosave && settings.onClose;
export const autosaveTarget = () => settings.target;
/** Crash recovery needs an autosave copy to exist, so it is off with autosave (and moot for direct writes). */
export const recoveryMode = (): RecoveryMode => (settings.autosave ? settings.recovery : "off");

/** Which zoom a document opens at (see the header comment). */
export const openFitMode = (): OpenFit => settings.openFit;

export const isFullscreenSaved = () => settings.fullscreen;
export const setFullscreenSaved = (fullscreen: boolean) => update({ fullscreen });

function update(patch: Partial<Settings>) {
  settings = { ...settings, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {}
}

const dialogEl = () => document.getElementById("settingsDialog") as HTMLDialogElement | null;

/** Greys out the sub-options while autosave is off, and the recovery group in direct mode. */
function syncDisabled(dialog: HTMLDialogElement) {
  const sub = dialog.querySelector<HTMLElement>("#settingsAutosaveOptions");
  if (sub) sub.toggleAttribute("disabled", !settings.autosave);
  const recovery = dialog.querySelector<HTMLElement>("#settingsRecoveryOptions");
  if (recovery) recovery.toggleAttribute("disabled", !settings.autosave || settings.target === "direct");
}

// ---- Default PDF app (Windows desktop) ----
// Windows does not let an app change the default silently, so the button opens Windows' "Default apps"
// page and the user picks there. Before every switch the current handler is read again: when it is not
// this app it becomes the "previous app" to switch back to, so it is always the one really in use.

interface PdfApp {
  name: string;
  exe: string;
  isSelf: boolean;
}

const OWN_NAME = "OPM PDF Editor";
/** Which handler the user was just sent to pick (cleared once the state matches or the dialog closes). */
let awaiting: "self" | "other" | null = null;
let refreshToken = 0;

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(command, args);
}

/** Re-reads who opens .pdf files and keeps `previousPdfApp` in step. `null`: unknown / not supported. */
async function readDefaultApp(): Promise<PdfApp | null> {
  let current: PdfApp | null;
  try {
    current = await call<PdfApp | null>("default_pdf_app");
  } catch {
    return null; // browser build, or the command is missing
  }
  if (current && !current.isSelf) {
    const prev = settings.previousPdfApp;
    if (!prev || prev.name !== current.name || prev.exe !== current.exe) {
      update({ previousPdfApp: { name: current.name, exe: current.exe } });
    }
  } else if (settings.previousPdfApp?.exe) {
    // Switching back to a program that has since been uninstalled would go nowhere.
    const exists = await call<boolean>("app_exe_exists", { exe: settings.previousPdfApp.exe }).catch(() => true);
    if (!exists) update({ previousPdfApp: null });
  }
  return current;
}

function renderDefaultApp(dialog: HTMLDialogElement, current: PdfApp | null, supported: boolean) {
  const group = dialog.querySelector<HTMLElement>("#settingsDefaultApp");
  if (!group) return;
  group.hidden = !supported;
  if (!supported) return;
  const status = group.querySelector<HTMLElement>("#settingsDefaultAppStatus")!;
  const button = group.querySelector<HTMLButtonElement>("#settingsDefaultAppButton")!;
  const hint = group.querySelector<HTMLElement>("#settingsDefaultAppHint")!;
  const prev = settings.previousPdfApp;
  if (awaiting && (awaiting === "self") === !!current?.isSelf) awaiting = null; // the user did it
  status.textContent = current ? `Opens .pdf files now: ${current.isSelf ? OWN_NAME : current.name}` : "No app is set to open .pdf files.";
  button.textContent = current?.isSelf ? (prev ? `Switch back to ${prev.name}` : "Choose another default app…") : `Make ${OWN_NAME} the default`;
  const target = current?.isSelf ? (prev?.name ?? "another app") : OWN_NAME;
  hint.textContent = awaiting ? `In the Windows page that opened, set ${target} as the default for .pdf.` : "";
}

let defaultAppDialog: HTMLDialogElement | null = null;

/** Re-reads the handler and redraws; late answers from an older call are dropped. */
async function refreshDefaultApp() {
  const dialog = defaultAppDialog;
  if (!dialog) return;
  const token = ++refreshToken;
  const supported = await call<boolean>("default_apps_supported").catch(() => false);
  const current = supported ? await readDefaultApp() : null;
  if (token !== refreshToken || !dialog.open) return;
  renderDefaultApp(dialog, current, supported);
}

async function switchDefaultApp() {
  const dialog = defaultAppDialog;
  if (!dialog) return;
  // Check what is set right now, not what the dialog showed when it opened.
  const current = await readDefaultApp();
  awaiting = current?.isSelf ? "other" : "self";
  renderDefaultApp(dialog, current, true);
  try {
    // Open on the page of the app to pick (best effort for the previous app: its name may not match Windows' list).
    await call("open_default_apps_settings", { app: current?.isSelf ? settings.previousPdfApp?.name : OWN_NAME });
  } catch {
    awaiting = null;
    renderDefaultApp(dialog, current, true);
  }
}

const radio = (dialog: HTMLDialogElement, name: string, value: string) =>
  dialog.querySelector<HTMLInputElement>(`input[name="${name}"][value="${value}"]`);

/** Shows the preferences dialog. */
export function openSettings() {
  const dialog = dialogEl();
  if (!dialog || dialog.open) return;
  dialog.querySelector<HTMLInputElement>("#settingsAutosave")!.checked = settings.autosave;
  dialog.querySelector<HTMLInputElement>("#settingsOnPage")!.checked = settings.onPage;
  dialog.querySelector<HTMLInputElement>("#settingsOnClose")!.checked = settings.onClose;
  const target = radio(dialog, "autosaveTarget", settings.target);
  if (target) target.checked = true;
  const recovery = radio(dialog, "autosaveRecovery", settings.recovery);
  if (recovery) recovery.checked = true;
  const openFit = radio(dialog, "openFit", settings.openFit);
  if (openFit) openFit.checked = true;
  syncDisabled(dialog);
  awaiting = null;
  dialog.showModal();
  void refreshDefaultApp();
}

/** Wires the static dialog markup in pdfium.html. */
export function initSettings() {
  const dialog = dialogEl();
  if (!dialog) return;
  const on = (selector: string, fn: (el: HTMLInputElement) => void) =>
    dialog.querySelectorAll<HTMLInputElement>(selector).forEach((el) => el.addEventListener("change", () => fn(el)));
  on("#settingsAutosave", (el) => update({ autosave: el.checked }));
  on("#settingsOnPage", (el) => update({ onPage: el.checked }));
  on("#settingsOnClose", (el) => update({ onClose: el.checked }));
  on('input[name="autosaveTarget"]', (el) => el.checked && update({ target: el.value as AutosaveTarget }));
  on('input[name="autosaveRecovery"]', (el) => el.checked && update({ recovery: el.value as RecoveryMode }));
  on('input[name="openFit"]', (el) => el.checked && update({ openFit: el.value as OpenFit }));
  dialog.addEventListener("change", () => syncDisabled(dialog));
  defaultAppDialog = dialog;
  dialog.querySelector("#settingsDefaultAppButton")?.addEventListener("click", () => void switchDefaultApp());
  // Coming back from the Windows settings page: see what the user chose.
  window.addEventListener("focus", () => dialog.open && void refreshDefaultApp());
  dialog.addEventListener("close", () => (awaiting = null));
  dialog.querySelector("#settingsClose")!.addEventListener("click", () => dialog.close());
  // Click on the backdrop closes it too.
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close();
  });
}
