// The PDF editor: EmbedPDF (PDFium) with its stock UI, plus tablet mode + Hebrew-safe text stamps
// (pdfium-tablet.ts) and file handling.
//
// Product (Tauri desktop): files are opened from disk by path (native dialog, drag-and-drop, recent
// files, "open with" / command line via the Rust shell) and Save writes back to the same path; Save As
// picks a new one. The PDF is handed to EmbedPDF as bytes, so nothing here talks to a server.
// Dev (plain browser + the Bun server): Open… / drop uploads a local PDF into the server data dir; `?file=<name>` loads from / saves to it.
// @ts-ignore - resolved at runtime from /embedpdf/embedpdf.js
import EmbedPDF from "/embedpdf/embedpdf.js";

import { systemFontsReady, viewerConfig } from "./pdfium-config";
import { initTablet } from "./pdfium-tablet";
import { createToolbar, toolbarIcons } from "./pdfium-toolbar";
import { attachPrefs } from "./pdfium-prefs";
import {
  autoUpdateEnabled,
  autosaveOnClose,
  autosaveOnPage,
  autosaveTarget,
  initSettings,
  isFullscreenSaved,
  openSettings,
  recoveryMode,
  setFullscreenSaved,
} from "./pdfium-settings";
import { checkForUpdate, installUpdate, onUpdateState, restartIntoUpdate, updateBusy, updateReady, updateState } from "./pdfium-update";
import { shortcutKey } from "./shortcut-key";
import { storage } from "./storage";

/* eslint-disable @typescript-eslint/no-explicit-any */

const desktop = storage.kind === "desktop" ? storage : null;
const web = storage.kind === "web" ? storage : null;

const target = document.getElementById("viewer")!;
const openButton = document.getElementById("open") as HTMLButtonElement;
const recentSelect = document.getElementById("recents") as HTMLSelectElement;
const fileInput = document.getElementById("fileInput") as HTMLInputElement;
const statusEl = document.getElementById("status")!;

// The toolbar is EmbedPDF's own (pdfium-toolbar.ts); `toolbar` is assigned below, after the tablet controller
// it needs, so the tablet's first change notification (at init) must tolerate it being unset.
let toolbar: ReturnType<typeof createToolbar> | undefined;
const tablet = initTablet({ target, onChange: () => toolbar?.refresh() });

let viewer: any;
/** Absolute path (desktop) or server file name (dev). Null while nothing is open. */
let currentId: string | null = null;
let dirty = false;
let busy = false;
/** Edits made since the last autosave (desktop). Separate from `dirty`: autosaving to temp / a sidecar leaves the file itself unsaved. */
let needsAutosave = false;
/** The file has been written since it was opened (and not edited since): the Save button says "Saved" rather than "Unchanged". */
let savedSinceOpen = false;
/** Bumped on every edit, so an autosave that was running while the user kept drawing doesn't mark those edits as saved. */
let editVersion = 0;
let autosaving = false;
let autosaveTimer: ReturnType<typeof setTimeout> | undefined;

// ---------- chrome: status, title, buttons ----------

function setStatus(text: string, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

function flashStatus(text: string, ms = 2000) {
  setStatus(text);
  setTimeout(() => statusEl.textContent === text && setStatus(""), ms);
}

function refreshChrome() {
  const name = currentId ? storage.nameOf(currentId) : "";
  const title = `${dirty ? "• " : ""}${name ? `${name} — ` : ""}PDF Editor`;
  document.title = title;
  toolbar?.refresh();
  if (desktop) {
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().setTitle(title));
  }
}

function setDirty(value: boolean) {
  dirty = value;
  refreshChrome();
}

/** Waits (briefly) for a running open / save to finish. */
async function waitIdle(timeoutMs = 10000) {
  const until = Date.now() + timeoutMs;
  while (busy && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
}

/**
 * Called before unsaved edits would be lost (closing the window, opening another file). Desktop with
 * autosave-on-close: writes them to the open file and carries on silently; if that fails (or it is off)
 * the user is asked whether to discard them (which also deletes the autosave copy). Resolves true when it
 * is fine to go on.
 */
async function confirmDiscard(): Promise<boolean> {
  if (!dirty) return true;
  let message = "Discard unsaved changes?";
  if (desktop) {
    if (autosaveOnClose()) {
      await waitIdle();
      if (!dirty || (await save())) return true;
      message = "Could not save the changes automatically. Discard them?";
    }
    const { ask } = await import("@tauri-apps/plugin-dialog");
    const discard = await ask(message, { title: "PDF Editor", kind: "warning" });
    if (discard && currentId) await desktop.clearRecovery(currentId).catch(() => {});
    return discard;
  }
  return confirm("Discard unsaved changes?");
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

// ---------- recent files ----------

async function refreshRecents() {
  if (!desktop) return;
  const files = await desktop.list();
  recentSelect.hidden = files.length === 0;
  recentSelect.replaceChildren(
    new Option(files.length ? "Recent files…" : "No recent files", ""),
    ...files.map((f) => Object.assign(new Option(f.name, f.id), { title: f.id })),
  );
  recentSelect.disabled = files.length === 0;
}

// ---------- the EmbedPDF viewer ----------

/** Tracks edits (annotation create / update / delete, incl. undo + eraser) for the Save button. */
async function watchChanges(v: any) {
  const reg = await v.registry;
  if (viewer !== v) return;
  const ann = reg.getPlugin("annotation")?.provides?.();
  ann?.onAnnotationEvent?.((e: any) => {
    if (viewer !== v || e.type === "loaded") return;
    editVersion++;
    needsAutosave = true;
    savedSinceOpen = false;
    setDirty(true);
  });
  // Moving from page to page is the autosave moment: whatever was edited on the page being left is written out.
  const scroll = reg.getPlugin("scroll")?.provides?.();
  scroll?.onPageChange?.(() => {
    if (viewer === v && needsAutosave && autosaveOnPage()) scheduleAutosave();
  });
}

// ---------- autosave ----------

function scheduleAutosave(delay = 500) {
  if (!desktop) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => void autosaveNow(), delay);
}

/**
 * Writes the current state to the autosave target (temp folder / sidecar / the file). Quiet and non-blocking:
 * it never takes the `busy` lock, so the UI stays usable; a failure is shown but loses nothing.
 */
async function autosaveNow() {
  if (!desktop || !viewer || !currentId || !needsAutosave || !dirty) return;
  if (busy || autosaving) return scheduleAutosave(1000); // an open / save is running; try again shortly
  const v = viewer;
  const id = currentId;
  const version = editVersion;
  const target = autosaveTarget();
  autosaving = true;
  try {
    const where = await desktop.autosave(id, await exportBytes(), target);
    if (viewer !== v) return; // another file was opened meanwhile; its own state is what matters now
    if (editVersion === version) {
      needsAutosave = false;
      if (where === "direct") {
        dirty = false;
        savedSinceOpen = true;
      }
      refreshChrome(); // the Save button's colour follows
    } else {
      scheduleAutosave(); // edited again while saving
    }
    flashStatus(where === target ? "Autosaved" : "Autosaved to the temp folder (folder not writable)");
  } catch (err) {
    console.error(err);
    if (viewer === v) setStatus(`Autosave failed: ${errorText(err)}`, true);
  } finally {
    autosaving = false;
  }
}

async function mount(id: string, bytes: Uint8Array) {
  target.replaceChildren();
  currentId = id;
  dirty = false;
  needsAutosave = false;
  savedSinceOpen = false;
  clearTimeout(autosaveTimer);
  setStatus("");
  // No initial document: the toolbar (commands + schema) must be in place before one opens.
  const v = EmbedPDF.init({ type: "container", target, ...viewerConfig(), icons: toolbarIcons });
  viewer = v;
  tablet.attach(v);
  void watchChanges(v);
  refreshChrome();
  if (!desktop) history.replaceState(null, "", `?file=${encodeURIComponent(id)}`);
  const { registry } = await toolbar!.setup(v);
  if (viewer !== v) return;
  attachPrefs(registry, { isTablet: () => tablet.isTablet() });
  // EmbedPDF may transfer the buffer to its worker, so give it its own copy. Load errors (e.g. a
  // password prompt) are EmbedPDF's own UI to show, so the task is not awaited.
  registry.getPlugin("document-manager").provides().openDocumentBuffer({
    buffer: bytes.slice().buffer,
    name: storage.nameOf(id),
  });
}

function isPdf(bytes: Uint8Array) {
  return new TextDecoder().decode(bytes.subarray(0, 1024)).includes("%PDF-");
}

async function readBytes(id: string): Promise<Uint8Array> {
  const source = await storage.source(id);
  if ("data" in source) return source.data;
  const res = await fetch(source.url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Desktop: a crash can leave an autosave copy newer than the file. Depending on the preference it is used
 * silently, after asking, or ignored. Null means "open the file as it is".
 */
async function recoveredBytes(id: string): Promise<Uint8Array | null> {
  const mode = recoveryMode();
  if (!desktop || mode === "off") return null;
  try {
    if (!(await desktop.recoveryKind(id))) return null;
    if (mode === "ask") {
      const { ask } = await import("@tauri-apps/plugin-dialog");
      const restore = await ask(`Unsaved edits to ${desktop.nameOf(id)} were found from a previous session. Restore them?`, {
        title: "PDF Editor",
        kind: "info",
      });
      if (!restore) {
        await desktop.clearRecovery(id);
        return null;
      }
    }
    const bytes = await desktop.recoveryRead(id);
    return isPdf(bytes) ? bytes : null;
  } catch (err) {
    console.error(err);
    return null;
  }
}

/** Opens a file (replacing the current one after the unsaved-changes prompt). */
async function openFile(id: string, { confirmed = false } = {}) {
  if (busy || (!confirmed && !(await confirmDiscard()))) return;
  busy = true;
  refreshChrome();
  setStatus(`Opening ${storage.nameOf(id)}…`);
  try {
    let bytes = await readBytes(id);
    if (!isPdf(bytes)) throw new Error("Not a valid PDF");
    desktop?.remember(id);
    autoCheckForUpdate();
    const recovered = await recoveredBytes(id);
    if (recovered) bytes = recovered;
    await systemFontsReady;
    await mount(id, bytes);
    setStatus("");
    if (recovered) {
      // The copy on disk is already the autosave, so nothing is pending; but the file itself is not saved.
      setDirty(true);
      flashStatus("Recovered unsaved edits from the last session. Save to keep them.", 10000);
    }
  } catch (err) {
    console.error(err);
    setStatus(`Could not open ${storage.nameOf(id)}: ${errorText(err)}`, true);
  } finally {
    busy = false;
    refreshChrome();
    void refreshRecents();
  }
}

async function pickAndOpen() {
  if (busy) return;
  if (web) {
    fileInput.click();
    return;
  }
  const entry = await desktop?.pick();
  if (entry) await openFile(entry.id);
}

/** Browser: uploads a local PDF into the server library (never overwriting), then opens it. */
async function uploadAndOpen(file: File) {
  if (!web || busy || !(await confirmDiscard())) return;
  busy = true;
  refreshChrome();
  setStatus(`Uploading ${file.name}…`);
  let id: string;
  try {
    id = (await web.add(file)).id;
  } catch (err) {
    setStatus(`Could not open ${file.name}: ${errorText(err)}`, true);
    busy = false;
    refreshChrome();
    return;
  }
  busy = false;
  await openFile(id, { confirmed: true });
}

// ---------- save ----------

/** Writes pending annotation changes into the document and serialises it. */
async function exportBytes(): Promise<Uint8Array> {
  const reg = await viewer.registry;
  const docId: string | undefined = reg.getPlugin("document-manager")?.provides?.().getActiveDocumentId?.();
  const ann = reg.getPlugin("annotation")?.provides?.();
  const exporter = reg.getPlugin("export")?.provides?.();
  if (!docId || !exporter) throw new Error("Document is not ready");
  await ann?.forDocument(docId).commit().toPromise();
  await tablet.opmResultsBeforeSave().catch((err) => console.warn("OPM results not written:", err));
  const buffer: ArrayBuffer = await exporter.forDocument(docId).saveAsCopy().toPromise();
  return new Uint8Array(buffer);
}

/** Runs a save action with the busy/error handling shared by Save and Save As. Resolves true if it was saved. */
async function withSaving(action: (bytes: Uint8Array) => Promise<boolean>): Promise<boolean> {
  if (busy || !viewer || !currentId) return false;
  busy = true;
  refreshChrome();
  setStatus("Saving…");
  try {
    const saved = await action(await exportBytes());
    if (saved) {
      dirty = false;
      needsAutosave = false;
      savedSinceOpen = true;
      flashStatus("Saved");
    } else {
      setStatus("");
    }
    return saved;
  } catch (err) {
    setStatus(`Save failed: ${errorText(err)}`, true);
    return false;
  } finally {
    busy = false;
    refreshChrome();
    void refreshRecents();
  }
}

async function save(): Promise<boolean> {
  if (!dirty || !currentId) return false;
  const id = currentId;
  return withSaving(async (bytes) => {
    await storage.write(id, bytes);
    await desktop?.clearRecovery(id).catch(() => {}); // the file now has everything; the autosave copy is stale
    return true;
  });
}

async function saveAs() {
  if (!desktop || !currentId) return;
  const suggested = desktop.nameOf(currentId);
  await withSaving(async (bytes) => {
    const entry = await desktop.saveAs(suggested, bytes);
    if (!entry) return false;
    if (entry.id !== currentId) await desktop.clearRecovery(currentId!).catch(() => {}); // old file keeps its saved state
    await desktop.clearRecovery(entry.id).catch(() => {});
    currentId = entry.id;
    return true;
  });
}

// ---------- wiring ----------

openButton.addEventListener("click", () => void pickAndOpen());
fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (file) void uploadAndOpen(file);
});
recentSelect.addEventListener("change", () => {
  const id = recentSelect.value;
  recentSelect.value = "";
  if (id) void openFile(id);
});
/** Window fullscreen state (desktop). Changing it is remembered for the next launch; the toolbar is left as it is. */
let fullscreen = false;

async function setFullscreen(on: boolean) {
  if (!desktop) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().setFullscreen(on);
  fullscreen = on;
  setFullscreenSaved(on);
  toolbar?.refresh();
  emptyBar.update();
}

/** Goes through the window's close-request handler (autosave / unsaved prompt), same as the title-bar button. */
async function closeWindow() {
  if (!desktop) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().close();
}

const toggleFullscreen = () =>
  setFullscreen(!fullscreen).catch((err) => setStatus(`Fullscreen failed: ${errorText(err)}`, true));

/** Web (dev) page only: saves the desktop app's .exe published by the server. */
function downloadApp() {
  const a = document.createElement("a");
  a.href = "/download/opm-pdf-editor.exe";
  a.download = "opm-pdf-editor.exe";
  a.click();
}

// ---------- app updates ----------
// A check runs when the app starts and whenever a file is opened (pdfium-update.ts); when it finds a new version
// the toolbar gets a green Update button (and so does the empty-screen bar). Nothing is installed before it is pressed.

/** The green Update button shows: desktop, automatic updates on, a new version found. */
function updateOffered() {
  return !!desktop && autoUpdateEnabled() && updateReady();
}

function autoCheckForUpdate() {
  if (desktop && autoUpdateEnabled()) void checkForUpdate({ quiet: true });
}

async function offerUpdate() {
  if (updateBusy()) return;
  const { ask } = await import("@tauri-apps/plugin-dialog");
  const yes = await ask("Update to the new version now? The app restarts and your open files come back.", {
    title: "PDF Editor",
    kind: "info",
    okLabel: "Update",
    cancelLabel: "Later",
  });
  if (!yes) return;
  if (updateState().kind === "installed") await restartIntoUpdate();
  else await installUpdate();
}

let previousUpdateKind = "";
onUpdateState(() => {
  const s = updateState();
  if (s.kind === "downloading") {
    const pct = s.total ? Math.floor((s.done / s.total) * 100) : 0;
    setStatus(s.total && s.done >= s.total ? "Restarting to finish the update…" : `Downloading the update… ${pct}%`);
  } else if (previousUpdateKind === "downloading") {
    // Only an update that was started here ends up in these states from a download.
    setStatus(s.kind === "error" ? `Update failed: ${s.message}` : "", s.kind === "error");
  }
  previousUpdateKind = s.kind;
  toolbar?.refresh();
  emptyBar.update();
});

// The bar of the "No PDF open" screen (EmbedPDF's toolbar only exists once a file is mounted).
const emptyBar = {
  updateButton: document.getElementById("barUpdate") as HTMLButtonElement | null,
  fullscreen: document.getElementById("barFullscreen") as HTMLButtonElement | null,
  close: document.getElementById("barClose") as HTMLButtonElement | null,
  update() {
    if (this.updateButton) this.updateButton.hidden = !updateOffered();
    this.fullscreen?.classList.toggle("active", fullscreen);
    if (this.close) this.close.hidden = !fullscreen; // only fullscreen lacks a title-bar close button
  },
};
function initEmptyBar() {
  document.getElementById("barOpen")?.addEventListener("click", () => void pickAndOpen());
  if (!desktop) {
    const b = document.getElementById("barDownload");
    b?.removeAttribute("hidden");
    b?.addEventListener("click", downloadApp);
    return;
  }
  const icon = (key: keyof typeof toolbarIcons) =>
    `<svg viewBox="0 0 24 24" aria-hidden="true">${toolbarIcons[key].paths.map((p) => `<path d="${p.d}"/>`).join("")}</svg>`;
  const wire = (id: string, key: keyof typeof toolbarIcons, run: () => void) => {
    const b = document.getElementById(id) as HTMLButtonElement | null;
    if (!b) return;
    b.innerHTML = icon(key);
    b.hidden = false;
    b.addEventListener("click", run);
  };
  wire("barFullscreen", "opmFullscreen", () => void toggleFullscreen());
  wire("barSettings", "opmSettings", () => openSettings());
  wire("barClose", "opmClose", () => void closeWindow());
  if (emptyBar.updateButton) {
    emptyBar.updateButton.innerHTML = `${icon("opmUpdate")}<span>Update</span>`;
    emptyBar.updateButton.addEventListener("click", () => void offerUpdate());
  }
  emptyBar.update();
}
initEmptyBar();
// The web page is a dev tool: point at the real app.
if (!desktop) document.getElementById("devNote")?.removeAttribute("hidden");

toolbar = createToolbar({
  tablet,
  desktop: !!desktop,
  open: () => void pickAndOpen(),
  save: () => void save(),
  saveAs: () => void saveAs(),
  settings: () => openSettings(),
  toggleFullscreen: () => void toggleFullscreen(),
  isFullscreen: () => fullscreen,
  closeWindow: () => void closeWindow(),
  downloadApp,
  updateReady: updateOffered,
  update: () => void offerUpdate(),
  canSave: () => !!currentId && dirty && !busy,
  saveState: () =>
    !dirty ? (savedSinceOpen ? "saved" : "unchanged") : desktop && !needsAutosave ? "autosaved" : "unsaved",
  canSaveAs: () => !!currentId && !busy,
  busy: () => busy,
  fileName: () => (currentId ? storage.nameOf(currentId) : ""),
});

window.addEventListener("keydown", (e) => {
  if (e.key === "F11" && desktop && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    if (!e.repeat) void toggleFullscreen();
    return;
  }
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const key = shortcutKey(e); // also on a Hebrew layout
  if (key === "s") {
    e.preventDefault();
    void (e.shiftKey ? saveAs() : save());
  } else if (key === "o") {
    e.preventDefault();
    void pickAndOpen();
  } else if (key === "," && desktop) {
    e.preventDefault();
    openSettings();
  }
});
initSettings({
  // The switch in Preferences: the button comes and goes at once; turning it on checks right away.
  onAutoUpdateChange: () => {
    toolbar?.refresh();
    emptyBar.update();
    autoCheckForUpdate();
  },
  // price_per_amount: turning it on reads the amounts of the open pages at once.
  onPricePerAmountChange: () => tablet.warmPrices(),
});
window.addEventListener("beforeunload", (e) => {
  if (dirty) e.preventDefault();
});
// Keep the browser from navigating to a dropped file when the drop is not a handled .pdf.
for (const type of ["dragover", "drop"]) window.addEventListener(type, (e) => e.preventDefault());
// Browser: dropping a .pdf anywhere opens it (desktop gets dropped paths from Tauri instead).
window.addEventListener("drop", (e) => {
  const file = [...(e.dataTransfer?.files ?? [])].find((f) => f.name.toLowerCase().endsWith(".pdf"));
  if (file) void uploadAndOpen(file);
});

async function startDesktop(d: NonNullable<typeof desktop>) {
  d.onDrop((path) => void openFile(path));

  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  const { getCurrentWindow } = await import("@tauri-apps/api/window");

  // The window's close button (beforeunload does not fire for it): autosave when enabled, otherwise the
  // unsaved-changes prompt. The close is held while saving, then the window is destroyed explicitly.
  const win = getCurrentWindow();
  // The shell un-fullscreens a window when the screen gets split and restores it afterwards; follow it (not saved).
  await listen<boolean>("window-fullscreen", ({ payload }) => {
    fullscreen = payload;
    toolbar?.refresh();
    emptyBar.update();
  });
  // Restore the fullscreen state the user left the app in. The saved flag is not rewritten here (it already says so).
  // Extra windows (opened for a file from Explorer) are not part of that: they join the split.
  if (win.label === "main" && isFullscreenSaved()) {
    try {
      await win.setFullscreen(true);
      fullscreen = true;
      toolbar?.refresh();
      emptyBar.update();
    } catch (err) {
      console.error(err); // not worth blocking startup (recovery, launch paths) over
    }
  }
  let closing = false;
  await win.onCloseRequested(async (event) => {
    event.preventDefault();
    if (closing) return;
    closing = true;
    try {
      if (await confirmDiscard()) {
        dirty = false; // nothing left to protect; skip any further prompt
        await win.destroy();
        return;
      }
    } catch (err) {
      console.error(err);
    }
    closing = false;
  });
  // An update restart (started from any window) quits the process without the windows' close requests, so each
  // window deals with its unsaved edits here exactly as closing would (autosave, else ask), then says which file
  // it shows: the new process reopens those files, one window each.
  await listen("update-prepare", async () => {
    let ok = false;
    try {
      ok = await confirmDiscard();
      if (ok) dirty = false; // nothing left to protect
    } catch (err) {
      console.error(err);
    }
    await invoke("update_prepared", { ok, path: currentId });
  });
  autoCheckForUpdate();
  // "Open with" / double-click on a second file while the app runs (the Rust shell is single-instance).
  await listen<string[]>("open-paths", ({ payload }) => {
    const path = payload[0];
    if (path) void openFile(path);
  });
  // Files passed on the command line when the app was launched (listener first, so none are missed).
  const launched = await invoke<string[]>("take_launch_paths");
  await refreshRecents();
  if (launched[0]) {
    await openFile(launched[0]);
  } else if (recoveryMode() !== "off") {
    // Relaunch after a crash: reopen the (most recent) file that still has unsaved autosaved edits.
    for (const file of await d.list()) {
      if (await d.recoveryKind(file.id).catch(() => null)) {
        await openFile(file.id);
        break;
      }
    }
  }
}

if (desktop) {
  void startDesktop(desktop).catch((err) => setStatus(`Startup failed: ${errorText(err)}`, true));
} else {
  const name = new URLSearchParams(location.search).get("file");
  if (name) void openFile(name);
}
refreshChrome();
