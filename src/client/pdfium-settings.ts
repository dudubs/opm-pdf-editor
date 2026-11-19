// App preferences (desktop): a dialog opened from the toolbar's gear button / Ctrl+,. A category list on the
// left (Saving / Viewing / App) picks which settings show on the right; on tablets it is a row of tabs.
//
// Autosave options:
//   autosave  master switch
//   onPage    save when moving from page to page (edits made since the last autosave)
//   onClose   save when the window closes / another file replaces the open one
//   target    where autosave writes: the OS temp folder, a `<name>.pdf.bak` beside the file, or the file itself
//   recovery  what to do at open / launch when a crash left a newer autosave copy behind
//   openFit   zoom a file opens at: fit-width, fit-page, the last fit mode used, or the zoom last left
//   linkFit   tablet mode: the view an internal (page to page) link jump lands in: the linked page fitted whole and
//             centred (default), fitted to the width from its top, or normal (keep the current zoom)
//   pageAutoFit tablet mode: in fit-page, when scrolling stops on another page, that page is fitted too (default on)
//   mouseGestures  the finger gestures also work with the mouse: Ctrl+double-click toggles fit, Ctrl+press-and-hold stamps text
//   penCrosshair  show the "+" cursor while a pen hovers over the page with a drawing tool active (default off)
//   priceTap        a finger tap (tablet mode) or mouse click on an "x12" amount in the page text opens a small Hebrew price form (default on; can be turned off)
//   pasteAt   where Ctrl+V puts copied annotations: at the mouse, at their original position, or centred in the view
//   openIn    desktop: what opening another PDF from Explorer does while the app runs: replace the file in the current window
//             ("single", default) or open it in a new window ("multi"; the first four windows split the screen, see tiling.rs)
//   autoUpdate  desktop: check for a new version at launch and when a PDF is opened; a green toolbar button offers it (default on)
//   raiseTogether  desktop: focusing one of the split windows brings the others to the front too (default on)
// Plus two desktop sections: "Default PDF app" and "App update" (from the LAN build server; its only setting is autoUpdate).
// Stored as one JSON object in localStorage (`opmSettings`); the drawing-style prefs have their own key
// (see pdfium-prefs.ts).

import {
  checkForUpdate,
  installUpdate,
  learnUpdateSupport,
  onUpdateState,
  restartIntoUpdate,
  updateState,
  updateSupported,
  type UpdateInfo,
} from "./pdfium-update";

const KEY = "opmSettings";

export type AutosaveTarget = "temp" | "sidecar" | "direct";
export type RecoveryMode = "auto" | "ask" | "off";
export type OpenFit = "width" | "page" | "lastFit" | "lastDoc";
export type LinkFit = "page" | "width" | "normal";
export type PasteAt = "mouse" | "same" | "view";
export type OpenIn = "single" | "multi";

interface Settings {
  autosave: boolean;
  onPage: boolean;
  onClose: boolean;
  target: AutosaveTarget;
  recovery: RecoveryMode;
  openFit: OpenFit;
  /** Tablet mode: zoom after following a page-to-page link (normal = leave the zoom as it is). */
  linkFit: LinkFit;
  /** Tablet mode: in fit-page, a scroll that stops on another page fits that page. */
  pageAutoFit: boolean;
  /** Ctrl+double-click / Ctrl+press-and-hold with the mouse do what double-tap / long press do with a finger. */
  mouseGestures: boolean;
  /** Pen hovering over the page shows the drawing tool's "+" cursor; off hides it (default). */
  penCrosshair: boolean;
  /** A finger tap (tablet mode) or mouse click on an "x12" amount opens the price form (price_per_amount); default on. */
  priceTap: boolean;
  /** Where pasted annotations land (Ctrl+V): under the mouse, at the position they were copied from, or in the middle of the view. */
  pasteAt: PasteAt;
  /** A PDF opened from Explorer while the app runs: shown in the current window, or in a new one. */
  openIn: OpenIn;
  /** Split windows come to the front together (also restoring minimised ones). */
  raiseTogether: boolean;
  /** Desktop: look for a new version at launch and whenever a PDF is opened; a green Update button shows when there is one. */
  autoUpdate: boolean;
  /** Last fullscreen state of the desktop window; restored at launch (no dialog control). */
  fullscreen: boolean;
  /** The app that opened .pdf files before this one took over (no dialog control; see "Default PDF app"). */
  previousPdfApp: { name: string; exe: string } | null;
}

const TARGETS: AutosaveTarget[] = ["temp", "sidecar", "direct"];
const RECOVERIES: RecoveryMode[] = ["auto", "ask", "off"];
const OPEN_FITS: OpenFit[] = ["width", "page", "lastFit", "lastDoc"];
const LINK_FITS: LinkFit[] = ["page", "width", "normal"];
const PASTE_ATS: PasteAt[] = ["mouse", "same", "view"];
const OPEN_INS: OpenIn[] = ["single", "multi"];

const defaults = (): Settings => ({ autosave: true, onPage: true, onClose: true, target: "direct", recovery: "auto", openFit: "page", linkFit: "page", pageAutoFit: true, mouseGestures: false, penCrosshair: false, priceTap: true, pasteAt: "mouse", openIn: "single", raiseTogether: true, autoUpdate: true, fullscreen: false, previousPdfApp: null });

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
        linkFit: LINK_FITS.includes(p.linkFit) ? p.linkFit : d.linkFit,
        pageAutoFit: typeof p.pageAutoFit === "boolean" ? p.pageAutoFit : d.pageAutoFit,
        mouseGestures: typeof p.mouseGestures === "boolean" ? p.mouseGestures : d.mouseGestures,
        penCrosshair: typeof p.penCrosshair === "boolean" ? p.penCrosshair : d.penCrosshair,
        // Was "pricePerAmount" (default off) before it became default on: old saved values are ignored.
        priceTap: typeof p.priceTap === "boolean" ? p.priceTap : d.priceTap,
        pasteAt: PASTE_ATS.includes(p.pasteAt) ? p.pasteAt : d.pasteAt,
        openIn: OPEN_INS.includes(p.openIn) ? p.openIn : d.openIn,
        raiseTogether: typeof p.raiseTogether === "boolean" ? p.raiseTogether : d.raiseTogether,
        autoUpdate: typeof p.autoUpdate === "boolean" ? p.autoUpdate : d.autoUpdate,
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
// Every window of the app shares this storage; pick up what another window changed.
window.addEventListener("storage", (e) => {
  if (e.key === KEY) settings = load();
});

export const isAutosaveEnabled = () => settings.autosave;
export const autosaveOnPage = () => settings.autosave && settings.onPage;
export const autosaveOnClose = () => settings.autosave && settings.onClose;
export const autosaveTarget = () => settings.target;
/** Crash recovery needs an autosave copy to exist, so it is off with autosave (and moot for direct writes). */
export const recoveryMode = (): RecoveryMode => (settings.autosave ? settings.recovery : "off");

/** Which zoom a document opens at (see the header comment). */
export const openFitMode = (): OpenFit => settings.openFit;

/** How a page-to-page link jump is shown in tablet mode (see the header comment). */
export const linkFitMode = (): LinkFit => settings.linkFit;

/** Whether fit-page follows the scroll onto a new page (tablet mode; see the header comment). */
export const pageAutoFitEnabled = () => settings.pageAutoFit;

/** Whether the mouse gets the finger gestures (Ctrl+double-click = fit, Ctrl+press-and-hold = text stamp). */
export const mouseGesturesEnabled = () => settings.mouseGestures;

/** Whether the pen shows the "+" (crosshair) cursor while hovering with a drawing tool. */
export const penCrosshairEnabled = () => settings.penCrosshair;

/** Whether a finger tap (tablet mode) or mouse click on an "x12" amount opens the price form. */
export const pricePerAmountEnabled = () => settings.priceTap;

/** Where pasted annotations are placed (see the header comment). */
export const pasteAtMode = (): PasteAt => settings.pasteAt;

/** Whether the app looks for updates by itself (and shows the green Update button when it finds one). */
export const autoUpdateEnabled = () => settings.autoUpdate;

export const isFullscreenSaved = () => settings.fullscreen;
export const setFullscreenSaved = (fullscreen: boolean) => update({ fullscreen });

function update(patch: Partial<Settings>) {
  settings = { ...load(), ...patch }; // re-read first: another window may have saved since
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

/** Shows the chosen option's explanation (its `data-hint`) under each dropdown. */
function syncHints(dialog: HTMLDialogElement) {
  dialog.querySelectorAll<HTMLSelectElement>("select").forEach((select) => {
    const hint = select.parentElement?.querySelector<HTMLElement>(".hint");
    if (hint) hint.textContent = select.selectedOptions[0]?.dataset.hint ?? "";
  });
}

// ---- Categories ----
// The dialog shows one category at a time (Saving / Viewing / App). "App" holds the two desktop-only sections
// and is hidden while neither is available (browser build).

type Tab = "saving" | "viewing" | "app";
let currentTab: Tab = "saving";

const tabButtons = (dialog: HTMLDialogElement) => [...dialog.querySelectorAll<HTMLButtonElement>("#settingsNav [data-tab]")];

function selectTab(dialog: HTMLDialogElement, tab: Tab) {
  const buttons = tabButtons(dialog);
  const wanted = buttons.find((b) => b.dataset.tab === tab && !b.hidden);
  currentTab = (wanted ? tab : "saving") as Tab;
  for (const b of buttons) {
    const selected = b.dataset.tab === currentTab;
    b.setAttribute("aria-selected", String(selected));
    b.tabIndex = selected ? 0 : -1;
    const pane = dialog.querySelector<HTMLElement>(`#settingsPane-${b.dataset.tab}`);
    if (pane) pane.hidden = !selected;
  }
}

/** Shows the "App" category only when one of its sections is available. */
function syncAppTab(dialog: HTMLDialogElement) {
  const tab = dialog.querySelector<HTMLElement>("#settingsTab-app");
  if (!tab) return;
  tab.hidden = ["#settingsWindows", "#settingsDefaultApp", "#settingsUpdate"].every((id) => dialog.querySelector(id)?.hasAttribute("hidden"));
  selectTab(dialog, currentTab);
}

/** Phones, tablets and narrow windows: the category list becomes a row of tabs. */
function layoutDialog(dialog: HTMLDialogElement) {
  const compact = document.documentElement.classList.contains("tablet") || window.matchMedia("(max-width: 560px)").matches;
  dialog.classList.toggle("compact", compact);
  dialog.querySelector("#settingsNav")?.setAttribute("aria-orientation", compact ? "horizontal" : "vertical");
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
  syncAppTab(dialog);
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

// ---- App update (Windows desktop) ----
// The state and the work live in pdfium-update.ts (the toolbar's green Update button uses them too). This section
// shows them, checks when the dialog opens, and holds the "check automatically" switch.

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;

function renderUpdate(dialog: HTMLDialogElement) {
  const group = dialog.querySelector<HTMLElement>("#settingsUpdate");
  if (!group) return;
  group.hidden = !updateSupported();
  syncAppTab(dialog);
  if (!updateSupported()) return;
  const status = group.querySelector<HTMLElement>("#settingsUpdateStatus")!;
  const button = group.querySelector<HTMLButtonElement>("#settingsUpdateButton")!;
  const hint = group.querySelector<HTMLElement>("#settingsUpdateHint")!;
  const s = updateState();
  const built = (info: UpdateInfo) => new Date(info.built).toLocaleString();
  hint.textContent = "";
  button.disabled = false;
  switch (s.kind) {
    case "idle":
    case "checking":
      status.textContent = "Checking for a new version…";
      button.textContent = "Check again";
      button.disabled = true;
      break;
    case "upToDate":
      status.textContent = `You have the latest version (server build: ${built(s.info)}).`;
      button.textContent = "Check again";
      break;
    case "available":
      status.textContent = `A new version is available (built ${built(s.info)}, ${mb(s.info.size)}).`;
      button.textContent = "Update now";
      hint.textContent = "The app restarts when the update is installed. Unsaved edits are saved first and your open files come back.";
      break;
    case "downloading": {
      const pct = s.total ? Math.floor((s.done / s.total) * 100) : 0;
      status.textContent = `Downloading… ${mb(s.done)} of ${mb(s.total)} (${pct}%)`;
      button.textContent = "Updating…";
      button.disabled = true;
      break;
    }
    case "installed":
      status.textContent = "The update is installed. It starts the next time you open the app.";
      button.textContent = "Restart now";
      break;
    case "error":
      status.textContent = s.message;
      button.textContent = "Try again";
      break;
  }
}

function onUpdateButton() {
  switch (updateState().kind) {
    case "available":
      return void installUpdate();
    case "installed":
      return void restartIntoUpdate();
    default:
      return void checkForUpdate();
  }
}

/** Learns (once) whether this build can update itself, then checks (a download in progress is left alone). */
async function startUpdateCheck() {
  await learnUpdateSupport();
  if (defaultAppDialog?.open) renderUpdate(defaultAppDialog);
  await checkForUpdate();
}

/** Tells the Rust shell the window preferences (own window per file, raise split windows together). */
async function sendWindowPrefs() {
  try {
    await call("set_window_prefs", { multi: settings.openIn === "multi", raiseTogether: settings.raiseTogether });
  } catch (err) {
    console.error(err);
  }
}

const select = (dialog: HTMLDialogElement, id: string) => dialog.querySelector<HTMLSelectElement>(`#${id}`)!;

/** Shows the preferences dialog. */
export function openSettings() {
  const dialog = dialogEl();
  if (!dialog || dialog.open) return;
  dialog.querySelector<HTMLInputElement>("#settingsAutosave")!.checked = settings.autosave;
  dialog.querySelector<HTMLInputElement>("#settingsOnPage")!.checked = settings.onPage;
  dialog.querySelector<HTMLInputElement>("#settingsOnClose")!.checked = settings.onClose;
  select(dialog, "settingsTarget").value = settings.target;
  select(dialog, "settingsRecovery").value = settings.recovery;
  select(dialog, "settingsOpenFit").value = settings.openFit;
  select(dialog, "settingsLinkFit").value = settings.linkFit;
  dialog.querySelector<HTMLInputElement>("#settingsPageAutoFit")!.checked = settings.pageAutoFit;
  dialog.querySelector<HTMLInputElement>("#settingsMouseGestures")!.checked = settings.mouseGestures;
  dialog.querySelector<HTMLInputElement>("#settingsPenCrosshair")!.checked = settings.penCrosshair;
  dialog.querySelector<HTMLInputElement>("#settingsPricePerAmount")!.checked = settings.priceTap;
  select(dialog, "settingsPasteAt").value = settings.pasteAt;
  select(dialog, "settingsOpenIn").value = settings.openIn;
  dialog.querySelector<HTMLInputElement>("#settingsRaiseTogether")!.checked = settings.raiseTogether;
  dialog.querySelector<HTMLInputElement>("#settingsAutoUpdate")!.checked = settings.autoUpdate;
  syncDisabled(dialog);
  syncHints(dialog);
  layoutDialog(dialog);
  syncAppTab(dialog); // also shows the category chosen last time
  awaiting = null;
  dialog.showModal();
  void refreshDefaultApp();
  void startUpdateCheck();
}

/** Wires the static dialog markup in pdfium.html. */
export function initSettings(hooks?: { onAutoUpdateChange?: () => void; onPricePerAmountChange?: () => void }) {
  const dialog = dialogEl();
  if (!dialog) return;
  const on = (selector: string, fn: (el: HTMLInputElement) => void) =>
    dialog.querySelectorAll<HTMLInputElement>(selector).forEach((el) => el.addEventListener("change", () => fn(el)));
  on("#settingsAutosave", (el) => update({ autosave: el.checked }));
  on("#settingsOnPage", (el) => update({ onPage: el.checked }));
  on("#settingsOnClose", (el) => update({ onClose: el.checked }));
  on("#settingsPageAutoFit", (el) => update({ pageAutoFit: el.checked }));
  on("#settingsMouseGestures", (el) => update({ mouseGestures: el.checked }));
  on("#settingsPenCrosshair", (el) => update({ penCrosshair: el.checked }));
  on("#settingsPricePerAmount", (el) => {
    update({ priceTap: el.checked });
    hooks?.onPricePerAmountChange?.();
  });
  on("#settingsAutoUpdate", (el) => {
    update({ autoUpdate: el.checked });
    hooks?.onAutoUpdateChange?.();
  });
  on("#settingsRaiseTogether", (el) => {
    update({ raiseTogether: el.checked });
    void sendWindowPrefs();
  });
  const onSelect = (id: string, fn: (value: string) => void) =>
    select(dialog, id).addEventListener("change", (e) => fn((e.target as HTMLSelectElement).value));
  onSelect("settingsTarget", (value) => update({ target: value as AutosaveTarget }));
  onSelect("settingsRecovery", (value) => update({ recovery: value as RecoveryMode }));
  onSelect("settingsOpenFit", (value) => update({ openFit: value as OpenFit }));
  onSelect("settingsLinkFit", (value) => update({ linkFit: value as LinkFit }));
  onSelect("settingsPasteAt", (value) => update({ pasteAt: value as PasteAt }));
  onSelect("settingsOpenIn", (value) => {
    update({ openIn: value as OpenIn });
    void sendWindowPrefs();
  });
  // Desktop only: the Rust shell decides whether a second launch opens a window, so it has to be told (also at startup).
  if ("__TAURI_INTERNALS__" in window) {
    dialog.querySelector<HTMLElement>("#settingsWindows")?.removeAttribute("hidden");
    syncAppTab(dialog);
    void sendWindowPrefs();
  }
  dialog.addEventListener("change", () => {
    syncDisabled(dialog);
    syncHints(dialog);
  });
  const nav = dialog.querySelector<HTMLElement>("#settingsNav")!;
  nav.addEventListener("click", (e) => {
    const tab = (e.target as HTMLElement).closest<HTMLElement>("[data-tab]")?.dataset.tab as Tab | undefined;
    if (tab) selectTab(dialog, tab);
  });
  // Arrow keys / Home / End move between the categories, as on any tab list.
  nav.addEventListener("keydown", (e) => {
    const shown = tabButtons(dialog).filter((b) => !b.hidden);
    const i = shown.findIndex((b) => b.dataset.tab === currentTab);
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    const next = e.key === "Home" ? shown[0] : e.key === "End" ? shown[shown.length - 1] : step ? shown[(i + step + shown.length) % shown.length] : undefined;
    if (!next) return;
    e.preventDefault();
    selectTab(dialog, next.dataset.tab as Tab);
    next.focus();
  });
  defaultAppDialog = dialog;
  onUpdateState(() => dialog.open && renderUpdate(dialog));
  dialog.querySelector("#settingsDefaultAppButton")?.addEventListener("click", () => void switchDefaultApp());
  dialog.querySelector("#settingsUpdateButton")?.addEventListener("click", onUpdateButton);
  // Coming back from the Windows settings page: see what the user chose.
  window.addEventListener("focus", () => dialog.open && void refreshDefaultApp());
  dialog.addEventListener("close", () => (awaiting = null));
  dialog.querySelector("#settingsClose")!.addEventListener("click", () => dialog.close());
  // Click on the backdrop closes it too.
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close();
  });
}
