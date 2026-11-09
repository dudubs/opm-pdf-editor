// App preferences (desktop): a small dialog opened from the toolbar's gear button / Ctrl+,.
//
// Currently one switch: autosave. When on, unsaved edits are written back to the open file as the window
// closes (and before another file replaces it) instead of asking "Discard unsaved changes?".
// Stored as one JSON object in localStorage (`opmSettings`); the drawing-style prefs have their own key
// (see pdfium-prefs.ts).

const KEY = "opmSettings";

interface Settings {
  autosave: boolean;
}

const defaults = (): Settings => ({ autosave: true });

function load(): Settings {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (parsed && typeof parsed.autosave === "boolean") return { ...defaults(), autosave: parsed.autosave };
  } catch {}
  return defaults();
}

let settings = load();

export const isAutosaveEnabled = () => settings.autosave;

function setAutosave(value: boolean) {
  settings = { ...settings, autosave: value };
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {}
}

/** Shows the preferences dialog (created on first use). */
export function openSettings() {
  const dialog = document.getElementById("settingsDialog") as HTMLDialogElement | null;
  if (!dialog || dialog.open) return;
  const autosave = dialog.querySelector<HTMLInputElement>("#settingsAutosave")!;
  autosave.checked = settings.autosave;
  dialog.showModal();
}

/** Wires the static dialog markup in pdfium.html. */
export function initSettings() {
  const dialog = document.getElementById("settingsDialog") as HTMLDialogElement | null;
  if (!dialog) return;
  dialog.querySelector<HTMLInputElement>("#settingsAutosave")!.addEventListener("change", (e) => {
    setAutosave((e.target as HTMLInputElement).checked);
  });
  dialog.querySelector("#settingsClose")!.addEventListener("click", () => dialog.close());
  // Click on the backdrop closes it too.
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close();
  });
}
