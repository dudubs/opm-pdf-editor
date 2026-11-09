// App preferences (desktop): a small dialog opened from the toolbar's gear button / Ctrl+,.
//
// Autosave options:
//   autosave  master switch
//   onPage    save when moving from page to page (edits made since the last autosave)
//   onClose   save when the window closes / another file replaces the open one
//   target    where autosave writes: the OS temp folder, a `<name>.pdf.bak` beside the file, or the file itself
//   recovery  what to do at open / launch when a crash left a newer autosave copy behind
// Stored as one JSON object in localStorage (`opmSettings`); the drawing-style prefs have their own key
// (see pdfium-prefs.ts).

const KEY = "opmSettings";

export type AutosaveTarget = "temp" | "sidecar" | "direct";
export type RecoveryMode = "auto" | "ask" | "off";

interface Settings {
  autosave: boolean;
  onPage: boolean;
  onClose: boolean;
  target: AutosaveTarget;
  recovery: RecoveryMode;
  /** Last fullscreen state of the desktop window; restored at launch (no dialog control). */
  fullscreen: boolean;
}

const TARGETS: AutosaveTarget[] = ["temp", "sidecar", "direct"];
const RECOVERIES: RecoveryMode[] = ["auto", "ask", "off"];

const defaults = (): Settings => ({ autosave: true, onPage: true, onClose: true, target: "temp", recovery: "auto", fullscreen: false });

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
        fullscreen: typeof p.fullscreen === "boolean" ? p.fullscreen : d.fullscreen,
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
  syncDisabled(dialog);
  dialog.showModal();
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
  dialog.addEventListener("change", () => syncDisabled(dialog));
  dialog.querySelector("#settingsClose")!.addEventListener("click", () => dialog.close());
  // Click on the backdrop closes it too.
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close();
  });
}
