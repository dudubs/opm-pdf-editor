// The editor's one and only toolbar: EmbedPDF's own main toolbar, extended with this app's buttons
// (Open / Save / Save As, Text, Tablet, page navigation) and offered in two sizes the user picks:
//
//   minimal   (default) one flat bar with the basic tools: pen, highlighter, text, delete, undo / redo,
//             zoom, pages. No mode tabs, no secondary toolbar.
//   extended  EmbedPDF's full bar (view / annotate / shapes / insert / form / redact modes, search,
//             comments), plus the app buttons.
//
// How it hooks in (EmbedPDF 2.15): commands are registered at runtime, the two bars are merged into the
// UI schema before the document opens (so the per-document UI state is built from them), and the bar to
// show is switched with `setActiveToolbar`. A command's `active` / `disabled` are re-evaluated whenever
// the EmbedPDF store changes, so changes to app state (unsaved edits, tablet mode, ...) poke the store
// with a no-op (`refresh`).

import type { TabletController } from "./pdfium-tablet";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type Level = "minimal" | "extended";

const LEVEL_KEY = "editorLevel";
const MINIMAL_BAR = "opm-minimal-toolbar";
const EXTENDED_BAR = "main-toolbar"; // EmbedPDF's own, extended in place

export function loadLevel(): Level {
  try {
    return localStorage.getItem(LEVEL_KEY) === "extended" ? "extended" : "minimal";
  } catch {
    return "minimal";
  }
}

function saveLevel(level: Level) {
  try {
    localStorage.setItem(LEVEL_KEY, level);
  } catch {}
}

/** Custom icons (merged into EmbedPDF's `icons` config). */
const FLOPPY = [
  { d: "M6 4h10l4 4v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z", stroke: "primary" as const },
  { d: "M8 4v4h7V4", stroke: "primary" as const },
];
const saveIcon = (...extra: { d: string; stroke?: "primary"; fill?: "primary" }[]) => ({
  viewBox: "0 0 24 24",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  paths: [...FLOPPY, ...extra],
});

/** Save button states: the shape differs as well as the colour, so it never relies on colour alone. */
export const toolbarIcons = {
  /** Everything is in the file: floppy with a check. */
  opmSaved: saveIcon({ d: "M9.5 15l2 2l3.5-4", stroke: "primary" }),
  /** Unsaved, but safe in the autosave copy: floppy with a hollow dot. */
  opmAutosaved: saveIcon({ d: "M12 15m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0", stroke: "primary" }),
  /** Unsaved, nothing written anywhere yet: floppy with a solid dot. */
  opmUnsaved: saveIcon({ d: "M12 15m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0", stroke: "primary", fill: "primary" }),
  opmTablet: {
    // A tablet with a pen stroke across it.
    viewBox: "0 0 24 24",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    paths: [
      { d: "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z", stroke: "primary" as const },
      { d: "M8 15l6-6 2 2-6 6H8z", stroke: "primary" as const },
    ],
  },
  opmSettings: {
    // Three sliders.
    viewBox: "0 0 24 24",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    paths: [
      { d: "M4 6h4M14 6h6M4 12h10M20 12h0M4 18h2M12 18h8", stroke: "primary" as const },
      { d: "M11 6m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0", stroke: "primary" as const },
      { d: "M17 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0", stroke: "primary" as const },
      { d: "M9 18m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0", stroke: "primary" as const },
    ],
  },
  /** Corners pointing outwards; the button shows as active while fullscreen. */
  opmFullscreen: {
    viewBox: "0 0 24 24",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    paths: [{ d: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5", stroke: "primary" as const }],
  },
  /** A plain X; shown only while fullscreen, where the window has no title-bar close button. */
  opmClose: {
    viewBox: "0 0 24 24",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    paths: [{ d: "M6 6l12 12M18 6L6 18", stroke: "primary" as const }],
  },
  /** Arrow into a tray; the web (dev) page's link to the desktop app's .exe. */
  opmDownload: {
    viewBox: "0 0 24 24",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    paths: [{ d: "M12 4v11M7 11l5 5 5-5M5 20h14", stroke: "primary" as const }],
  },
  /** Circular arrow: a new version of the app is ready (the button is green). */
  opmUpdate: {
    viewBox: "0 0 24 24",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    paths: [
      { d: "M20 12a8 8 0 1 1-2.3-5.6", stroke: "primary" as const },
      { d: "M20 4v4.5h-4.5", stroke: "primary" as const },
      { d: "M12 16V9M9 11.5l3-3 3 3", stroke: "primary" as const },
    ],
  },
  opmMoreTools: {
    viewBox: "0 0 24 24",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    paths: [{ d: "M12 5v14M5 12h14", stroke: "primary" as const }],
  },
  opmFewerTools: {
    viewBox: "0 0 24 24",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    paths: [{ d: "M5 12h14", stroke: "primary" as const }],
  },
};

export interface ToolbarHost {
  tablet: TabletController;
  /** Native desktop app (Save As exists) as opposed to the dev browser build. */
  desktop: boolean;
  open(): void;
  save(): void;
  saveAs(): void;
  /** Opens the preferences dialog (desktop only). */
  settings(): void;
  /** Toggles the window's fullscreen state (desktop only); `isFullscreen` is what the button reflects. */
  toggleFullscreen(): void;
  isFullscreen(): boolean;
  /** Closes the window the way its own close button would (autosave / unsaved prompt first); desktop only. */
  closeWindow(): void;
  /** Downloads the desktop app (.exe) from the dev server; web page only. */
  downloadApp(): void;
  /** A new version of the desktop app was found (and automatic updates are on): the green Update button shows. */
  updateReady(): boolean;
  /** The Update button: offers to install the new version and restart. */
  update(): void;
  /** App state the buttons reflect. */
  canSave(): boolean;
  /**
   * `unchanged`: nothing edited since opening · `saved`: edits written to the file · `autosaved`: unsaved, but
   * copied to the autosave file · `unsaved`: edits exist only in memory.
   */
  saveState(): "unchanged" | "saved" | "autosaved" | "unsaved";
  canSaveAs(): boolean;
  busy(): boolean;
  /** Name of the open file ("" when none); shown at the right end of the minimal bar while fullscreen. */
  fileName(): string;
}

export interface Toolbar {
  /** Re-evaluates the buttons' active / disabled state after app state changed. */
  refresh(): void;
  /** Wires the bars into a freshly created viewer. Resolves once documents can be opened. */
  setup(viewer: any): Promise<{ registry: any }>;
}

const btn = (id: string, commandId: string, variant: "icon" | "text" | "icon-text" = "icon") => ({
  type: "command-button" as const,
  id,
  commandId,
  variant,
});
const divider = (id: string) => ({ type: "divider" as const, id, orientation: "vertical" as const });
const spacer = (id: string) => ({ type: "spacer" as const, id, flex: true });
const group = (id: string, items: any[], alignment: "start" | "center" | "end" = "start") => ({
  type: "group" as const,
  id,
  alignment,
  gap: 2,
  items,
});

/**
 * A copy of the stock responsive rules with items moved between a breakpoint's `hide` / `show` lists.
 * (An item listed in both is shown, so it has to be removed from the other list.)
 */
function tweakBreakpoint(responsive: any, breakpoint: string, change: { hide?: string[]; show?: string[] }) {
  const bp = responsive?.breakpoints?.[breakpoint];
  if (!bp) return responsive;
  const hide = change.hide ?? [];
  const show = change.show ?? [];
  return {
    ...responsive,
    breakpoints: {
      ...responsive.breakpoints,
      [breakpoint]: {
        ...bp,
        hide: [...(bp.hide ?? []).filter((id: string) => !show.includes(id)), ...hide],
        show: [...(bp.show ?? []).filter((id: string) => !hide.includes(id)), ...show],
      },
    },
  };
}

const NARROW_HIDDEN = ["opm-m-zoom", "opm-m-pan", "opm-m-highlight", "opm-m-sidebar", "opm-m-filename"];

/** A long file name keeps its start and its ".pdf" end (the bar has no ellipsis for a button's text). */
function shortName(name: string, max = 48): string {
  if (name.length <= max) return name;
  const tail = 12;
  return `${name.slice(0, max - tail - 1)}…${name.slice(-tail)}`;
}

/** The Save button per state: its text, icon and colour (undefined = the toolbar's normal colour). */
const SAVE_LOOK = {
  unchanged: { label: "Unchanged", icon: "deviceFloppy", color: undefined },
  saved: { label: "Saved", icon: "opmSaved", color: "#16a34a" },
  autosaved: { label: "Unsaved", icon: "opmAutosaved", color: "#d97706" },
  unsaved: { label: "Unsaved", icon: "opmUnsaved", color: "#dc2626" },
} as const;

export function createToolbar(host: ToolbarHost): Toolbar {
  let registry: any = null;
  let level: Level = loadLevel();

  const commands = () => registry?.getPlugin("commands")?.provides?.();
  const ui = () => registry?.getPlugin("ui")?.provides?.();
  const docs = () => registry?.getPlugin("document-manager")?.provides?.();
  const activeDoc = (): string | null => docs()?.getActiveDocumentId?.() ?? null;

  function refresh() {
    const c = commands();
    if (!c) return;
    if (SAVE_LOOK[host.saveState()].label !== saveLabel) registerSave();
    if (host.fileName() !== fileNameShown) registerFileName();
    // A command's state is re-resolved on every store update; this dispatches an unchanged value.
    c.setDisabledCategories([...c.getDisabledCategories()]);
  }

  function showBar(next: Level) {
    level = next;
    saveLevel(next);
    const id = activeDoc();
    const scope = id ? ui()?.forDocument(id) : null;
    if (!scope) return;
    scope.setActiveToolbar("top", "main", next === "extended" ? EXTENDED_BAR : MINIMAL_BAR);
    // The minimal bar has no modes, so a secondary (per-mode) toolbar must not linger below it.
    if (next === "minimal") scope.closeToolbarSlot("top", "secondary");
  }

  /** The Save button's text is its state; a command's label is static, so it is re-registered when that changes. */
  let saveLabel = "";
  function registerSave() {
    const look = SAVE_LOOK[host.saveState()];
    saveLabel = look.label;
    commands().registerCommand({
      id: "opm:save",
      label: look.label,
      description:
        "Save (Ctrl+S). Unchanged: nothing edited · Saved: written to the file · " +
        "Unsaved (amber): edits kept only in the autosave copy · Unsaved (red): edits not written anywhere",
      icon: () => SAVE_LOOK[host.saveState()].icon,
      iconProps: () => ({ primaryColor: SAVE_LOOK[host.saveState()].color }),
      action: () => host.save(),
      disabled: () => !host.canSave(),
    });
  }

  /** The open file's name; a command's label is static, so it is re-registered when the name changes. */
  let fileNameShown = "";
  function registerFileName() {
    const name = host.fileName();
    fileNameShown = name;
    commands().registerCommand({
      id: "opm:filename",
      label: shortName(name) || "–",
      description: name,
      action: () => {},
      // Fullscreen hides the title bar, which is where the name normally shows.
      visible: () => host.isFullscreen() && !!host.fileName(),
    });
  }

  function registerCommands() {
    const c = commands();
    const cmd = (command: any) => c.registerCommand(command);

    cmd({ id: "opm:open", label: "Open", icon: "fileImport", action: () => host.open(), disabled: () => host.busy() });
    registerSave();
    cmd({
      id: "opm:save-as",
      label: "Save As…",
      icon: "copy",
      action: () => host.saveAs(),
      disabled: () => !host.canSaveAs(),
      visible: () => host.desktop,
    });
    cmd({
      id: "opm:settings",
      label: "Preferences",
      icon: "opmSettings",
      description: "Preferences (Ctrl+,)",
      action: () => host.settings(),
      visible: () => host.desktop,
    });
    cmd({
      id: "opm:fullscreen",
      label: "Fullscreen",
      icon: "opmFullscreen",
      description: "Fullscreen (F11); remembered for next time",
      action: () => host.toggleFullscreen(),
      active: () => host.isFullscreen(),
      visible: () => host.desktop,
    });
    cmd({
      id: "opm:download-app",
      label: "Download app",
      icon: "opmDownload",
      description: "Download the Windows app (.exe); this web page is the development version",
      action: () => host.downloadApp(),
      visible: () => !host.desktop,
    });
    cmd({
      id: "opm:update",
      label: "Update",
      icon: "opmUpdate",
      iconProps: () => ({ primaryColor: "#16a34a" }),
      description: "A new version of the app is available. Click to update: the app restarts and your open files come back.",
      action: () => host.update(),
      visible: () => host.desktop && host.updateReady(),
    });
    cmd({
      id: "opm:close",
      label: "Close",
      icon: "opmClose",
      description: "Close the app (autosaves or asks about unsaved changes first)",
      action: () => host.closeWindow(),
      // Fullscreen hides the title bar, so this is the only on-screen way out besides leaving fullscreen.
      visible: () => host.desktop && host.isFullscreen(),
    });
    cmd({
      id: "opm:text",
      label: "Text",
      icon: "freeText",
      description: "Add text: click where it should go. Hebrew / RTL safe. Double-click a text stamp to edit it.",
      action: () => host.tablet.toggleText(),
      active: () => host.tablet.isTextArmed(),
    });
    cmd({
      id: "opm:tablet",
      label: "Tablet",
      icon: "opmTablet",
      description:
        "Tablet mode: pen draws (barrel button erases), finger scrolls / pinch-zooms / double-tap toggles fit, " +
        "long press adds text (drag after the press to draw its box), mouse never draws",
      action: () => host.tablet.toggleTablet(),
      active: () => host.tablet.isTablet(),
    });
    cmd({ id: "opm:more-tools", label: "More tools", icon: "opmMoreTools", action: () => showBar("extended") });
    cmd({ id: "opm:fewer-tools", label: "Basic tools", icon: "opmFewerTools", action: () => showBar("minimal") });
    // The current page, e.g. "3 / 12" (a command's label is static, so it is re-registered on page change).
    cmd({ id: "opm:page", label: "–", action: () => {} });
    registerFileName();
  }

  function trackPage() {
    const scroll = registry.getPlugin("scroll")?.provides?.();
    const c = commands();
    let shown = "";
    const show = (page: number, total: number) => {
      const label = total > 0 ? `${page}/${total}` : "–";
      if (label === shown) return;
      shown = label;
      c.registerCommand({ id: "opm:page", label, description: "Current page", action: () => {} });
      refresh();
    };
    const update = () => {
      const id = activeDoc();
      const s = id ? scroll?.forDocument(id) : null;
      if (s) show(s.getCurrentPage?.() ?? 0, s.getTotalPages?.() ?? 0);
    };
    scroll?.onPageChange?.((e: { pageNumber: number; totalPages: number }) => show(e.pageNumber, e.totalPages));
    // The first page is shown before any scroll happens, and the total is known only after layout.
    scroll?.onLayoutChange?.(update);
    docs()?.onDocumentOpened?.(update);
  }

  function mergeBars() {
    const u = ui();
    const base = u.getSchema().toolbars[EXTENDED_BAR];

    // Extended: the stock bar, plus the app buttons. Items are inserted next to related stock ones.
    const extendedItems = base.items.map((item: any) => {
      if (item.id === "left-group") {
        const [menu, div1, ...rest] = item.items;
        return {
          ...item,
          items: [
            menu,
            div1,
            btn("opm-open", "opm:open"),
            btn("opm-save", "opm:save", "icon-text"),
            btn("opm-save-as", "opm:save-as"),
            btn("opm-tablet", "opm:tablet"),
            btn("opm-settings", "opm:settings"),
            btn("opm-fullscreen", "opm:fullscreen"),
            btn("opm-fewer", "opm:fewer-tools"),
            divider("opm-div-file"),
            ...rest,
          ],
        };
      }
      if (item.id === "center-group") {
        return {
          ...item,
          items: [
            btn("opm-prev-page", "scroll:previous-page"),
            btn("opm-page", "opm:page", "text"),
            btn("opm-next-page", "scroll:next-page"),
            divider("opm-div-pages"),
            ...item.items,
          ],
        };
      }
      if (item.id === "right-group") {
        return {
          ...item,
          items: [
            btn("opm-update", "opm:update", "icon-text"),
            btn("opm-text", "opm:text"),
            ...item.items,
            btn("opm-download-app", "opm:download-app"),
            btn("opm-close", "opm:close"),
          ],
        };
      }
      return item;
    });

    const minimalItems = [
      group("opm-m-file", [
        btn("opm-open", "opm:open", "icon-text"),
        btn("opm-save", "opm:save", "icon-text"),
        btn("opm-save-as", "opm:save-as"),
      ]),
      divider("opm-m-d1"),
      group("opm-m-view", [
        btn("opm-m-sidebar", "panel:toggle-sidebar"),
        btn("opm-prev-page", "scroll:previous-page"),
        btn("opm-page", "opm:page", "text"),
        btn("opm-next-page", "scroll:next-page"),
        { type: "custom" as const, id: "opm-m-zoom", componentId: "zoom-toolbar", categories: ["zoom"] },
      ]),
      divider("opm-m-d2"),
      group("opm-m-tools", [
        btn("opm-m-pointer", "pointer:toggle"),
        btn("opm-m-pan", "pan:toggle"),
        btn("opm-m-ink", "annotation:add-ink"),
        btn("opm-m-highlighter", "annotation:add-ink-highlighter"),
        btn("opm-m-highlight", "annotation:add-highlight"),
        btn("opm-text", "opm:text"),
        btn("opm-m-delete", "annotation:delete-selected"),
        // Colour / width / opacity of the active tool (or the selection); these choices are remembered.
        btn("opm-m-style", "annotation:toggle-annotation-style"),
      ]),
      divider("opm-m-d3"),
      group("opm-m-history", [btn("opm-m-undo", "history:undo"), btn("opm-m-redo", "history:redo")]),
      spacer("opm-m-spacer"),
      group(
        "opm-m-right",
        [
          btn("opm-m-filename", "opm:filename", "text"),
          btn("opm-update", "opm:update", "icon-text"),
          btn("opm-fullscreen", "opm:fullscreen"),
          btn("opm-settings", "opm:settings"),
          btn("opm-tablet", "opm:tablet"),
          btn("opm-more", "opm:more-tools", "icon-text"),
          btn("opm-download-app", "opm:download-app", "icon-text"),
          btn("opm-close", "opm:close"),
        ],
        "end",
      ),
    ];

    // The bar shown first is the (last) `permanent` one, so there is no flash of the other one.
    const minimalFirst = level === "minimal";
    u.mergeSchema({
      toolbars: {
        [EXTENDED_BAR]: {
          ...base,
          items: extendedItems,
          permanent: !minimalFirst,
          // 768-1024px: the stock bar is full, so trade the zoom box and pan for a compact zoom menu.
          responsive: tweakBreakpoint(base.responsive, "md", {
            hide: ["zoom-toolbar", "pan-button"],
            show: ["zoom-menu-button"],
          }),
        },
        [MINIMAL_BAR]: {
          id: MINIMAL_BAR,
          position: { placement: "top", slot: "main", order: 1 },
          permanent: minimalFirst,
          // Tablet widths: drop the least needed tools (pinch zoom / double-tap fit replace the zoom box).
          responsive: {
            // A rule that only hides leaves the item hidden everywhere, so the wide band lists them to show.
            breakpoints: {
              narrow: { maxWidth: 900, hide: NARROW_HIDDEN },
              wide: { minWidth: 901, show: NARROW_HIDDEN },
            },
          },
          items: minimalItems,
        },
      },
    });
    // The stylesheet derived from the schema's responsive rules is cached; drop it.
    const plugin = registry.getPlugin("ui");
    plugin?.invalidateStylesheet?.();
    plugin?.stylesheetInvalidated$?.emit?.();
  }

  async function setup(viewer: any) {
    registry = await viewer.registry;
    // Opening a document before every plugin has initialised fails ("Annotation state not found").
    await registry.pluginsReady();
    registerCommands();
    trackPage();
    mergeBars();
    // The bar has a page indicator now: drop the floating one (it fades out and overlaps the page).
    docs()?.onDocumentOpened?.(() => {
      const id = activeDoc();
      if (id) ui()?.forDocument(id)?.disableOverlay?.("page-controls");
    });
    return { registry };
  }

  return { refresh, setup };
}
