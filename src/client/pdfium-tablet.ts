// Tablet mode for the PDFium (EmbedPDF) editor:
//   pen    draws ink; barrel button / eraser end erases the strokes it touches while held
//   finger scrolls (one finger; when the scroll stops on another page while in fit-page, that page is fitted - preference pageAutoFit), a tap on a PDF link follows it, pinch-zooms (EmbedPDF's own gesture), double-tap toggles fit-page /
//          fit-width, a long press starts a text stamp: lift without moving for text centred on that point at the
//          default font size, or keep the finger down and drag to draw the box the text will fill
//   mouse  never draws; it only interacts with existing annotations. With the "Finger gestures with the mouse"
//          preference on it also gets Ctrl+double-click = toggle fit and Ctrl+press-and-hold = text stamp (see onMouse)
//
// Text stamps (Hebrew-safe: text is rendered to an image, the source text stays in /Contents) are also
// reachable outside tablet mode: the "Text" button (or EmbedPDF's own Text tool) arms a one-shot
// placement click, and double-clicking an existing text stamp edits it. A stamp always fills its box (font
// size fitted to it); the dialog previews that live on the page and can move / resize the box.
//
// Ctrl+C / Ctrl+X / Ctrl+V copy, cut and paste the selected annotations (text stamps, ink, shapes, highlights,
// image stamps, ...), also several at once and onto another page or document. Where the paste lands is the
// "pasteAt" preference. The clipboard lives in memory (EmbedPDF has none), not on the system clipboard.
//
// EmbedPDF sets `touch-action: none` on its pages while the ink tool is active, so finger scrolling
// is done here. Pointer events are filtered in the capture phase on the viewer's host element, before
// they reach the plugin's listeners inside the shadow DOM.

import { linkFitMode, mouseGesturesEnabled, pageAutoFitEnabled, pasteAtMode, penCrosshairEnabled, pricePerAmountEnabled } from "./pdfium-settings";
import {
  amountsIfReady,
  ARROW_KEY,
  clearAmounts,
  loadAmounts,
  priceDataOf,
  PRICE_KEY,
  priceText,
  promptPrice,
  textBoxesIfReady,
  type Amount,
  type AmountRect,
  type PriceData,
} from "./pricePerAmount";
import { KIND_X_AMOUNT, loadOpm, writeResults } from "./opmProtocol";
import { shortcutKey } from "./shortcut-key";
import {
  DEFAULT_TEXT_STYLE,
  loadTextStyle,
  normalizeTextStyle,
  parseTextDir,
  promptTextEx,
  renderTextToCanvas,
  sameTextStyle,
  textStyleCustom,
  textStyleOf,
  withTextFit,
  type TextStyle,
} from "./textStamp";

/* eslint-disable @typescript-eslint/no-explicit-any */

const TABLET_KEY = "tabletMode";
const BARREL_BUTTONS = 2 | 32; // barrel button, pen eraser end
const INK = 15; // PdfAnnotationSubtype.INK
const STAMP = 13; // PdfAnnotationSubtype.STAMP
const LINK = 2; // PdfAnnotationSubtype.LINK
const LINE = 4; // PdfAnnotationSubtype.LINE
const ERASER_MODE = "opm-eraser";
const ERASER_RADIUS_PX = 14; // on screen, so it feels the same at any zoom

const TAP_MAX_MS = 350; // finger down -> up
const TAP_MAX_MOVE = 20; // px
const DOUBLE_TAP_MAX_GAP_MS = 500; // first tap up -> second tap down
const DOUBLE_TAP_MAX_DIST = 60; // px
const LONG_PRESS_MS = 500; // finger held still this long -> text stamp
const AREA_START_MOVE_PX = 10; // after the hold, moving this far starts the text box rectangle
const AREA_MIN_PX = 40; // a drawn box smaller than this (on screen, both ways) counts as no box
const LINK_SLOP_PX = 14; // a finger tap this close (on screen) to a link still follows it
const MIN_BOX = 12; // page units, smallest box when resizing
const EMPTY_TEXT_BOX = { width: 60, height: 28 }; // page units, preview box before anything is typed

interface PageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * price_per_amount debug trace: shows why a tap did or did not open the form. Browser console ("[price]")
 * when the setting is on; on the web build always also posted to the server's debug log
 * (`/api/debug-log` -> DATA_DIR/debug-events.log) so it can be read on the dev machine. WIP, remove later.
 */
const plogSession = Math.random().toString(36).slice(2, 7);
let plogQueue: string[] = [];
const plog = (...args: unknown[]) => {
  const msg = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  if (pricePerAmountEnabled()) console.log("[price]", msg);
  if ("__TAURI_INTERNALS__" in window) return;
  plogQueue.push(JSON.stringify({ price: plogSession, at: new Date().toISOString().slice(11, 23), msg }));
  if (plogQueue.length === 1) {
    setTimeout(() => {
      const body = plogQueue.join("\n");
      plogQueue = [];
      fetch("/api/debug-log", { method: "POST", headers: { "Content-Type": "text/plain" }, body, keepalive: true }).catch(
        () => {},
      );
    }, 300);
  }
};
plog(
  `page loaded: setting=${pricePerAmountEnabled()} coarsePointer=${matchMedia("(pointer: coarse)").matches} ` +
    `touchPoints=${navigator.maxTouchPoints} ua=${navigator.userAgent}`,
);

function loadTabletMode(): boolean {
  try {
    const saved = localStorage.getItem(TABLET_KEY);
    if (saved !== null) return saved === "1";
  } catch {}
  return matchMedia("(pointer: coarse)").matches;
}

interface Caps {
  ann: any;
  zoom: any;
  im: any;
  docs: any;
  scroll: any;
  rotate?: any;
  viewport?: any;
}

export interface TabletController {
  /** Call after every EmbedPDF.init(). */
  attach(viewer: any): void;
  isTablet(): boolean;
  toggleTablet(): void;
  isTextArmed(): boolean;
  toggleText(): void;
  /** price_per_amount: (re)reads the amounts of the open document's pages; call after the preference is switched. */
  warmPrices(): void;
  /** OPM protocol: writes the prices of the document's stamps into its OPM key; call right before the file is saved. */
  opmResultsBeforeSave(): Promise<void>;
}

export function initTablet({
  target,
  onChange,
}: {
  target: HTMLElement;
  /** Called whenever tablet mode or the armed state of the Text tool changes (toolbar refresh). */
  onChange: () => void;
}): TabletController {
  let tablet = false;
  let viewer: any = null;
  let caps: Caps | null = null;
  const erasable = new Set<string>(); // docIds that already have eraser handlers

  // ---------- plumbing ----------
  const shadow = () => (viewer?.shadowRoot as ShadowRoot | null) ?? null;
  const docId = (): string | null => caps?.docs.getActiveDocumentId?.() ?? null;
  const annScope = () => {
    const id = docId();
    return caps && id ? caps.ann.forDocument(id) : null;
  };
  const activeToolId = (): string | null => annScope()?.getActiveTool?.()?.id ?? null;

  /** The document area (not the toolbar / sidebars) and its scroll container. */
  function content(): HTMLElement | null {
    return shadow()?.querySelector<HTMLElement>("#document-content") ?? null;
  }
  function scroller(): HTMLElement | null {
    const root = content();
    if (!root) return null;
    for (const el of root.querySelectorAll<HTMLElement>("*")) {
      const oy = getComputedStyle(el).overflowY;
      if ((oy === "auto" || oy === "scroll") && el.firstElementChild) return el;
    }
    return null;
  }
  const inContent = (e: Event) => {
    const c = content();
    return !!c && e.composedPath().includes(c);
  };

  /** Pen / eraser routing only while ink is the active tool (or the eraser mode is). */
  const inkRouting = () => tablet && (erasing || activeToolId() === "ink");

  // ---------- tool management ----------
  function applyTool() {
    const a = annScope();
    if (!a) return;
    if (tablet) {
      if (a.getActiveTool?.()?.id !== "ink") {
        a.setActiveTool("ink");
      }
    } else if (a.getActiveTool?.()?.id === "ink") {
      a.setActiveTool(null);
    }
  }

  /**
   * Existing ink is rendered as SVG paths, and text / image stamps as a wrapper div + image, that grab the
   * press (to select it) before the ink tool sees it, so a stroke starting on old ink or on a stamp would
   * not draw. While a pen is in range (hover precedes touch) the SVG paths and the stamps are made
   * transparent to pointer events; the first mouse movement turns that off again.
   * Outside tablet mode every pointer draws while an ink tool is active, so there the stamps (only) are
   * transparent for as long as the tool is: a press on a stamp then inks instead of selecting / moving it
   * (switch to the pointer tool to select it).
   */
  const PEN_CLASS = "opm-pen";
  const DRAW_CLASS = "opm-draw";
  const NO_CROSS_CLASS = "opm-no-cross";
  const STAMP_SEL = "#document-content [data-no-interaction] img, #document-content [data-no-interaction] div:has(> img)";
  function ensurePassStyle() {
    const root = shadow();
    if (!root || root.getElementById("opm-pen-style")) return;
    const style = document.createElement("style");
    style.id = "opm-pen-style";
    const stamps = (cls: string) =>
      STAMP_SEL.split(", ")
        .map((s) => `:host(.${cls}) ${s}`)
        .join(", ");
    style.textContent =
      `:host(.${PEN_CLASS}) #document-content svg * { pointer-events: none !important; }\n` +
      `:host(.${NO_CROSS_CLASS}) #document-content, :host(.${NO_CROSS_CLASS}) #document-content * { cursor: default !important; }\n` +
      `${stamps(PEN_CLASS)}, ${stamps(DRAW_CLASS)} { pointer-events: none !important; }`;
    root.append(style);
  }
  function setPenPassThrough(on: boolean) {
    if (!viewer) return;
    if (on) ensurePassStyle();
    viewer.classList.toggle(PEN_CLASS, on);
  }
  /** While a pen is over the page, the drawing tools' "+" cursor is replaced by the normal one (unless the preference is on). */
  function setPenCursor(penOver: boolean) {
    if (!viewer) return;
    const hide = penOver && !penCrosshairEnabled();
    if (hide) ensurePassStyle();
    viewer.classList.toggle(NO_CROSS_CLASS, hide);
  }
  const isInkTool = (id: string | null) => id === "ink" || id === "inkHighlighter";
  /** Non-tablet: while an ink tool is active, stamps let the press through to it. */
  function syncDrawPassThrough(toolId: string | null = activeToolId()) {
    if (!viewer) return;
    const on = !tablet && isInkTool(toolId);
    if (on) ensurePassStyle();
    viewer.classList.toggle(DRAW_CLASS, on);
    // A stamp left selected would keep its move handle (and so the press) above the ink tool.
    if (on) {
      const a = annScope();
      if (a?.getSelectedAnnotation?.()) a.deselectAnnotation();
    }
  }

  /** Pen touches never select (no selection box / resize handles); mouse clicks still do. */
  let lastDownType = "";
  function clearSelection() {
    if (!tablet || lastDownType !== "pen") return;
    const a = annScope();
    if (a?.getSelectedAnnotation?.()) a.deselectAnnotation();
  }

  function setTablet(on: boolean, persist = true) {
    tablet = on;
    document.documentElement.classList.toggle("tablet", on);
    if (persist) {
      try {
        localStorage.setItem(TABLET_KEY, on ? "1" : "0");
      } catch {}
    }
    applyTool();
    if (!on) setPenPassThrough(false);
    syncDrawPassThrough();
    onChange();
  }

  // ---------- coordinates ----------
  /** Client point -> { pageIndex, x, y } in page points (origin top-left), or null between pages. */
  function pointToPage(cx: number, cy: number) {
    if (!caps) return null;
    const id = docId();
    const sc = scroller();
    const wrap = sc?.firstElementChild as HTMLElement | null;
    if (!id || !wrap) return null;
    const zoom: number = caps.zoom.forDocument(id).getState().currentZoomLevel;
    const items: any[] = caps.scroll.forDocument(id).getLayout().virtualItems;
    const wr = wrap.getBoundingClientRect();
    const relY = (cy - wr.top) / zoom;
    const item = items.find((i) => relY >= i.offset && relY < i.offset + i.height);
    const layout = item?.pageLayouts?.[0];
    if (!item || !layout) return null;
    const x = (cx - wr.left - (wr.width - item.width * zoom) / 2) / zoom;
    const y = relY - item.offset;
    if (x < 0 || x > item.width) return null;
    return { pageIndex: layout.pageIndex as number, x, y, zoom };
  }

  /** Where a page sits on screen: client px of its top-left corner, its size in page units, and the zoom. */
  function pageFrame(pageIndex: number) {
    if (!caps) return null;
    const id = docId();
    const wrap = scroller()?.firstElementChild as HTMLElement | null;
    if (!id || !wrap) return null;
    const zoom: number = caps.zoom.forDocument(id).getState().currentZoomLevel;
    const items: any[] = caps.scroll.forDocument(id).getLayout().virtualItems;
    const item = items.find((i) => i.pageLayouts?.[0]?.pageIndex === pageIndex);
    if (!item) return null;
    const wr = wrap.getBoundingClientRect();
    return {
      zoom,
      left: wr.left + (wr.width - item.width * zoom) / 2,
      top: wr.top + item.offset * zoom,
      width: item.width as number,
      height: item.height as number,
    };
  }

  /** A client point as a point on the given page, clamped to the page. */
  function clampToPage(pageIndex: number, cx: number, cy: number) {
    const f = pageFrame(pageIndex);
    if (!f) return null;
    return {
      x: Math.max(0, Math.min(f.width, (cx - f.left) / f.zoom)),
      y: Math.max(0, Math.min(f.height, (cy - f.top) / f.zoom)),
      zoom: f.zoom,
    };
  }

  function pageRectToClient(pageIndex: number, r: PageRect) {
    const f = pageFrame(pageIndex);
    if (!f) return null;
    return {
      left: f.left + r.x * f.zoom,
      top: f.top + r.y * f.zoom,
      width: r.width * f.zoom,
      height: r.height * f.zoom,
    };
  }

  // ---------- page rotation ----------
  // Everything on screen (pointToPage, pageFrame, the text box preview) is in displayed page units. EmbedPDF
  // keeps annotations in the page's own unrotated space, so on a rotated page a displayed point has to be
  // mapped, and a stamp has to be turned back (annotation.rotation) to stay upright on screen.

  /** Quarter turns (clockwise) the page is shown rotated by: its own /Rotate plus the viewer's rotation. */
  function pageRotation(pageIndex: number): 0 | 1 | 2 | 3 {
    const id = docId();
    if (!caps || !id) return 0;
    let r = 0;
    try {
      r += caps.docs.getActiveDocument?.()?.pages?.[pageIndex]?.rotation ?? 0;
      r += caps.rotate?.forDocument(id).getRotation() ?? 0;
    } catch {}
    return (((r % 4) + 4) % 4) as 0 | 1 | 2 | 3;
  }

  /** Displayed page size -> the page's own (unrotated) size. */
  function unrotatedSize(pageIndex: number, f: { width: number; height: number }) {
    return pageRotation(pageIndex) % 2 ? { w: f.height, h: f.width } : { w: f.width, h: f.height };
  }

  /** A displayed page point as a point in the annotation space of the page. */
  function toAnnotationSpace(pageIndex: number, p: { x: number; y: number }) {
    const f = pageFrame(pageIndex);
    const r = pageRotation(pageIndex);
    if (!f || !r) return { x: p.x, y: p.y };
    const { w, h } = unrotatedSize(pageIndex, f);
    if (r === 1) return { x: p.y, y: h - p.x };
    if (r === 2) return { x: w - p.x, y: h - p.y };
    return { x: w - p.y, y: p.x };
  }

  /** A point in the annotation space of the page as a displayed page point (inverse of toAnnotationSpace). */
  function fromAnnotationSpace(pageIndex: number, p: { x: number; y: number }) {
    const f = pageFrame(pageIndex);
    const r = pageRotation(pageIndex);
    if (!f || !r) return { x: p.x, y: p.y };
    const { w, h } = unrotatedSize(pageIndex, f);
    if (r === 1) return { x: h - p.y, y: p.x };
    if (r === 2) return { x: w - p.x, y: h - p.y };
    return { x: p.y, y: w - p.x };
  }

  /** Where an annotation's rect appears on the displayed page. */
  function displayedRect(pageIndex: number, rect: any): PageRect {
    const a = fromAnnotationSpace(pageIndex, rect.origin);
    const b = fromAnnotationSpace(pageIndex, { x: rect.origin.x + rect.size.width, y: rect.origin.y + rect.size.height });
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
  }

  /**
   * The rect and picture for a stamp that shows as the displayed box `box` with its text upright on screen. EmbedPDF
   * keeps stamps in the page's own space, so on a rotated page the stamp's rect is the box turned into that space and
   * the picture is turned the opposite way, which the page rotation then undoes. (EmbedPDF's own `rotation` field is
   * not used: its pictures go blank for quarter turns once the stamp is redrawn or saved.)
   */
  function uprightStamp(pageIndex: number, box: PageRect, canvas: HTMLCanvasElement) {
    const r = pageRotation(pageIndex);
    const c = toAnnotationSpace(pageIndex, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    const w = r % 2 ? box.height : box.width;
    const h = r % 2 ? box.width : box.height;
    const rect = { origin: { x: c.x - w / 2, y: c.y - h / 2 }, size: { width: w, height: h } };
    if (!r) return { rect, imageData: canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height) };
    const turned = document.createElement("canvas");
    turned.width = r % 2 ? canvas.height : canvas.width;
    turned.height = r % 2 ? canvas.width : canvas.height;
    const ctx = turned.getContext("2d")!;
    ctx.translate(turned.width / 2, turned.height / 2);
    ctx.rotate((-r * Math.PI) / 2);
    ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    return { rect, imageData: ctx.getImageData(0, 0, turned.width, turned.height) };
  }

  // ---------- eraser ----------
  let erasing = false;
  const ring = document.createElement("div");
  ring.style.cssText =
    `position:fixed;left:0;top:0;width:${ERASER_RADIUS_PX * 2}px;height:${ERASER_RADIUS_PX * 2}px;` +
    "box-sizing:border-box;border:1.5px solid #111;border-radius:50%;pointer-events:none;z-index:1000;" +
    "box-shadow:0 0 0 1px #fff;display:none";
  document.body.append(ring);
  const moveRing = (x: number, y: number) => {
    ring.style.display = "block";
    ring.style.transform = `translate(${x - ERASER_RADIUS_PX}px, ${y - ERASER_RADIUS_PX}px)`;
  };

  function distToSegment(px: number, py: number, a: any, b: any) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / len2));
    return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
  }

  /** Removes the ink strokes within the eraser radius of (x, y) on a page. */
  function eraseAt(pageIndex: number, x: number, y: number, zoom: number) {
    const a = annScope();
    if (!a) return;
    const radius = ERASER_RADIUS_PX / zoom;
    for (const tracked of a.getAnnotations({ pageIndex }) as any[]) {
      const o = tracked.object;
      if (o.type !== INK) continue;
      const reach = radius + (o.strokeWidth ?? 1) / 2;
      const strokes: any[] = o.inkList ?? [];
      const kept = strokes.filter((s) => {
        const pts: any[] = s.points;
        if (pts.length === 1) return Math.hypot(x - pts[0].x, y - pts[0].y) > reach;
        for (let i = 1; i < pts.length; i++) if (distToSegment(x, y, pts[i - 1], pts[i]) <= reach) return false;
        return true;
      });
      if (kept.length === strokes.length) continue;
      if (kept.length === 0) {
        a.deleteAnnotation(pageIndex, o.id);
        continue;
      }
      // Some strokes survive: shrink the annotation to them.
      const pts = kept.flatMap((s) => s.points as any[]);
      const pad = (o.strokeWidth ?? 1) / 2;
      const minX = Math.min(...pts.map((p) => p.x)) - pad;
      const minY = Math.min(...pts.map((p) => p.y)) - pad;
      const maxX = Math.max(...pts.map((p) => p.x)) + pad;
      const maxY = Math.max(...pts.map((p) => p.y)) + pad;
      a.updateAnnotation(pageIndex, o.id, {
        inkList: kept,
        rect: { origin: { x: minX, y: minY }, size: { width: maxX - minX, height: maxY - minY } },
      });
    }
  }

  function registerEraser() {
    if (!caps) return;
    const id = docId();
    const doc = caps.docs.getActiveDocument?.();
    if (!id || !doc || erasable.has(id)) return;
    erasable.add(id);
    const pages: number = doc.pages?.length ?? 0;
    for (let pageIndex = 0; pageIndex < pages; pageIndex++) {
      const at = (evt: any) => {
        if (!erasing) return;
        const p = pointToPage(evt.clientX, evt.clientY);
        if (p) eraseAt(p.pageIndex, p.x, p.y, p.zoom);
        moveRing(evt.clientX, evt.clientY);
      };
      caps.im.registerHandlers({
        documentId: id,
        modeId: ERASER_MODE,
        pageIndex,
        handlers: { onPointerDown: (_p: any, evt: any) => at(evt), onPointerMove: (_p: any, evt: any) => at(evt) },
      });
    }
  }

  function startErasing() {
    const id = docId();
    if (!caps || !id || erasing) return;
    erasing = true;
    caps.im.forDocument(id).activate(ERASER_MODE);
  }
  function stopErasing() {
    if (!erasing) return;
    erasing = false;
    ring.style.display = "none";
    applyTool();
  }
  for (const type of ["pointerup", "pointercancel"]) {
    window.addEventListener(type, (e) => {
      if ((e as PointerEvent).pointerType === "pen") stopErasing();
    });
  }

  // ---------- pointer routing ----------
  const touches = new Map<number, { x: number; y: number }>();
  let panBlocked = false; // a second finger joined: pinch owns the gesture until all fingers lift
  let pan: { scroller: HTMLElement; x: number; y: number; t: number; vx: number; vy: number } | null = null;
  let flingRaf = 0;

  function fling(sc: HTMLElement, vx: number, vy: number) {
    cancelAnimationFrame(flingRaf);
    let last = performance.now();
    const step = (now: number) => {
      const dt = now - last;
      last = now;
      sc.scrollLeft -= vx * dt;
      sc.scrollTop -= vy * dt;
      const decay = Math.pow(0.995, dt);
      vx *= decay;
      vy *= decay;
      if (Math.hypot(vx, vy) > 0.02) flingRaf = requestAnimationFrame(step);
      else {
        flingRaf = 0;
        scheduleSettle();
      }
    };
    flingRaf = requestAnimationFrame(step);
  }

  // Double-tap -> toggle fit; long press -> text stamp.
  let lastTap: { upT: number; x: number; y: number } | null = null;
  let touchDown: { t: number; x: number; y: number; double: boolean } | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let holdFired = false;
  let multiTouch = false;
  const cancelHold = () => {
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = null;
  };

  // After the hold fired the finger either lifts (default box at that point) or drags out the text box.
  let area: { phase: "armed" | "drawing"; pageIndex: number; cx0: number; cy0: number; p0: { x: number; y: number }; rect: PageRect | null } | null = null;
  const areaEl = document.createElement("div");
  areaEl.style.cssText =
    "position:fixed;left:0;top:0;box-sizing:border-box;pointer-events:none;z-index:1000;display:none;" +
    "border:2px dashed #2563eb;background:rgba(37,99,235,0.12)";
  document.body.append(areaEl);
  const blockTouchMove = (ev: TouchEvent) => ev.preventDefault();

  function showAreaMark(cx: number, cy: number) {
    const r = 16;
    areaEl.style.borderColor = "#2563eb";
    areaEl.style.background = "rgba(37,99,235,0.12)";
    Object.assign(areaEl.style, {
      display: "block",
      borderRadius: "50%",
      transform: `translate(${cx - r}px, ${cy - r}px)`,
      width: `${r * 2}px`,
      height: `${r * 2}px`,
    });
  }
  function showAreaRect(c: { left: number; top: number; width: number; height: number }) {
    Object.assign(areaEl.style, {
      display: "block",
      borderRadius: "4px",
      transform: `translate(${c.left}px, ${c.top}px)`,
      width: `${c.width}px`,
      height: `${c.height}px`,
    });
  }
  function cancelArea() {
    window.removeEventListener("selectstart", keepSelection, true);
    area = null;
    areaEl.style.display = "none";
    window.removeEventListener("touchmove", blockTouchMove);
  }

  /** The hold fired: wait for the finger to lift (point) or to move (box). */
  function armArea(cx: number, cy: number) {
    const p = pointToPage(cx, cy);
    if (!p) {
      void openTextStamp(cx, cy); // nothing under the finger: openTextStamp ignores it
      return;
    }
    pan = null; // finger moves now draw the box instead of scrolling
    area = { phase: "armed", pageIndex: p.pageIndex, cx0: cx, cy0: cy, p0: { x: p.x, y: p.y }, rect: null };
    // The browser must not take the drag for a native pan (it would cancel the pointer).
    window.addEventListener("touchmove", blockTouchMove, { passive: false });
    try {
      navigator.vibrate?.(20);
    } catch {}
    showAreaMark(cx, cy);
  }

  function moveArea(cx: number, cy: number) {
    if (!area) return;
    if (area.phase === "armed") {
      if (Math.hypot(cx - area.cx0, cy - area.cy0) <= AREA_START_MOVE_PX) return;
      area.phase = "drawing";
    }
    const p = clampToPage(area.pageIndex, cx, cy);
    if (!p) return;
    const rect = {
      x: Math.min(area.p0.x, p.x),
      y: Math.min(area.p0.y, p.y),
      width: Math.abs(p.x - area.p0.x),
      height: Math.abs(p.y - area.p0.y),
    };
    area.rect = rect;
    const c = pageRectToClient(area.pageIndex, rect);
    if (c) {
      showAreaRect(c);
      // A box below the minimum is only a point stamp: grey until it is big enough.
      const big = c.width >= AREA_MIN_PX && c.height >= AREA_MIN_PX;
      areaEl.style.borderColor = big ? "#2563eb" : "#9ca3af";
      areaEl.style.background = big ? "rgba(37,99,235,0.12)" : "rgba(156,163,175,0.12)";
    }
  }

  /** The finger lifted after the hold: open the dialog for the drawn box, or for a default box at the point. */
  function finishArea() {
    const a = area;
    cancelArea();
    if (!a) return;
    const zoom = pageFrame(a.pageIndex)?.zoom ?? 1;
    const r = a.rect;
    const drawn = a.phase === "drawing" && r && r.width * zoom >= AREA_MIN_PX && r.height * zoom >= AREA_MIN_PX;
    void openTextStamp(a.cx0, a.cy0, drawn ? { area: { ...r, pageIndex: a.pageIndex } } : {});
  }

  // The fit mode the document was last in, so a double-tap after a pinch-zoom can return to it.
  type FitMode = "fit-page" | "fit-width";
  const FIT_KEY = "opmLastFit";
  const isFit = (x: unknown): x is FitMode => x === "fit-page" || x === "fit-width";
  let lastFit: FitMode = (() => {
    try {
      const s = localStorage.getItem(FIT_KEY);
      if (isFit(s)) return s;
    } catch {}
    return "fit-width";
  })();
  function saveLastFit(m: FitMode) {
    try {
      localStorage.setItem(FIT_KEY, m);
    } catch {}
  }

  /**
   * Double-tap: from a fit mode, switches to the other one; after a manual (pinch) zoom, returns to the
   * last fit mode. Scrolls to the page that was double-tapped, so fit-page shows that
   * whole page top-to-bottom and fit-width shows it left-to-right (starting at its top edge).
   */
  function toggleFit(clientX: number, clientY: number) {
    const id = docId();
    if (!caps || !id) return;
    const pageIndex = pointToPage(clientX, clientY)?.pageIndex ?? caps.scroll.forDocument(id).getCurrentPage?.() - 1;
    // In a fit mode: switch to the other one. Zoomed by hand (pinch): go back to the last fit.
    // A per-page fit (fitTargetPage) is a plain number, recognised by the zoom it set.
    const now = currentFit();
    const next: FitMode = now === "fit-page" ? "fit-width" : now === "fit-width" ? "fit-page" : lastFit;
    // fit-page fits the tapped page's own height (not the tallest page of the file, which leaves a short page small).
    if (next === "fit-page") fitTargetPage("page", pageIndex);
    else zoomToPage(next, pageIndex);
  }

  /** The numeric zoom a per-page fit (fitTargetPage) last set, so the double-tap toggle knows it is still in that fit. */
  let numericFit: { zoom: number; mode: FitMode } | null = null;

  /** The fit mode the view is in right now (EmbedPDF's own, or a per-page fit recognised by its zoom), or null after a manual zoom. */
  function currentFit(): FitMode | null {
    const id = docId();
    if (!caps || !id) return null;
    const st = caps.zoom.forDocument(id).getState();
    if (isFit(st.zoomLevel)) return st.zoomLevel;
    return numericFit && Math.abs(numericFit.zoom - st.currentZoomLevel) < 0.0005 ? numericFit.mode : null;
  }

  // ---------- fit-page follows the page (tablet mode) ----------
  // Scrolling stays free (finger, fling, wheel). Once it stops, if the view is fit-page and the page in the middle of the
  // view is not the one that was fitted, that new page is fitted (its own size, centred). Scrolling within the same page
  // changes nothing.
  const SETTLE_MS = 150; // no scrolling for this long (and no finger down, no fling running) = the scroll stopped
  let fittedPage: number | null = null; // the page fit-page was last applied to / settled on; null outside fit-page
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  /** The page being looked at: the one under the middle of the view. */
  function pageInView(): number | null {
    const id = docId();
    const sc = scroller();
    if (!caps || !id || !sc) return null;
    const r = sc.getBoundingClientRect();
    const hit = pointToPage(r.left + r.width / 2, r.top + r.height / 2)?.pageIndex;
    if (typeof hit === "number") return hit;
    const cur = caps.scroll.forDocument(id).getCurrentPage?.();
    return typeof cur === "number" ? cur - 1 : null;
  }

  /** Before a scroll starts: remember which page the fit-page view shows, if not known yet. */
  function noteFittedPage() {
    if (fittedPage === null && tablet && pageAutoFitEnabled() && currentFit() === "fit-page") fittedPage = pageInView();
  }

  /** Called on every scroll and when the finger lifts: re-checks once the scroll has stopped. */
  function scheduleSettle() {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(onSettle, SETTLE_MS);
  }

  function onSettle() {
    settleTimer = null;
    if (touches.size > 0 || flingRaf) return; // still moving: the finger's lift / the fling's end checks again
    if (!tablet || !pageAutoFitEnabled() || currentFit() !== "fit-page") {
      fittedPage = null;
      return;
    }
    const page = pageInView();
    if (page === null || page < 0) return;
    if (fittedPage === null) {
      fittedPage = page;
      return;
    }
    if (page === fittedPage) return;
    plog(`scroll stopped on page ${page + 1} (fitted was ${fittedPage + 1}): fit-page`);
    fitTargetPage("page", page); // sets fittedPage
  }

  /**
   * Switches to a fit mode and shows the top-left of the given page, in one step.
   * EmbedPDF's zoom is synchronous (scale + its own scroll request), and scrollToPage computes the position
   * from the new scale; both scroll requests are applied on the next animation frame, in order, so ours
   * wins and the new zoom and the new page appear together (no visible "fit here, then jump").
   */
  function zoomToPage(next: FitMode, pageIndex: number) {
    const id = docId();
    if (!caps || !id) return;
    lastFit = next;
    saveLastFit(next);
    fittedPage = next === "fit-page" && pageIndex >= 0 ? pageIndex : null;
    caps.zoom.forDocument(id).requestZoom(next);
    if (typeof pageIndex === "number" && pageIndex >= 0) {
      caps.scroll.forDocument(id).scrollToPage({ pageNumber: pageIndex + 1, behavior: "instant", alignX: 0, alignY: 0 });
    }
  }

  /**
   * After a page-to-page link: zoom so that the *target* page fits (EmbedPDF's own fit-page / fit-width
   * size for the tallest / widest page of the file, which leaves a short page small with its neighbours
   * showing), then show it, in one step like zoomToPage. "page": the whole page, centred; "width": its
   * width, from its top edge. The zoom is a plain number, so the double-tap fit toggle still works after.
   */
  function fitTargetPage(mode: "page" | "width", pageIndex: number) {
    const id = docId();
    if (!caps || !id) return;
    const sc = caps.scroll.forDocument(id);
    const page = (sc.getSpreadPagesWithRotatedSize?.() as any[] | undefined)?.flat().find((p) => p.index === pageIndex);
    const metrics = caps.viewport?.forDocument(id).getMetrics?.();
    const gap: number = caps.viewport?.getViewportGap?.() ?? 0;
    const availW = (metrics?.clientWidth ?? 0) - 2 * gap;
    const availH = (metrics?.clientHeight ?? 0) - 2 * gap;
    if (!page || availW <= 0 || availH <= 0) {
      zoomToPage(mode === "width" ? "fit-width" : "fit-page", pageIndex); // layout not known: the file-wide fit
      return;
    }
    const { width: w, height: h } = page.rotatedSize;
    const zoom = Math.floor((mode === "width" ? availW / w : Math.min(availW / w, availH / h)) * 1000) / 1000;
    lastFit = mode === "width" ? "fit-width" : "fit-page";
    saveLastFit(lastFit);
    numericFit = { zoom, mode: lastFit };
    fittedPage = mode === "page" ? pageIndex : null;
    caps.zoom.forDocument(id).requestZoom(zoom);
    if (mode === "width") {
      sc.scrollToPage({ pageNumber: pageIndex + 1, behavior: "instant", alignX: 0, alignY: 0 });
    } else {
      // The page centre (the same point whatever the rotation) in the middle of the view.
      sc.scrollToPage({
        pageNumber: pageIndex + 1,
        behavior: "instant",
        pageCoordinates: { x: page.size.width / 2, y: page.size.height / 2 },
        alignX: 50,
        alignY: 50,
      });
    }
  }

  /**
   * A finger tap on a PDF link follows it (URL in a new tab, internal link scrolls to its destination).
   * EmbedPDF only selects link annotations on click; "Go to Link" is the same call it makes from its menu.
   */
  function openLinkAt(clientX: number, clientY: number): boolean {
    const a = annScope();
    const p = pointToPage(clientX, clientY);
    if (!a || !p) return false;
    // A fingertip is far bigger than a small text link (a part number in a table is ~8 pt high), so the
    // tap counts within LINK_SLOP_PX of the link; the nearest link wins (0 away = right on it).
    const slop = LINK_SLOP_PX / (p.zoom || 1);
    let link: any = null;
    let best = Infinity;
    for (const t of a.getAnnotations({ pageIndex: p.pageIndex }) as any[]) {
      const o = t.object;
      if (o.type !== LINK || !o.target) continue;
      const dx = Math.max(o.rect.origin.x - p.x, 0, p.x - (o.rect.origin.x + o.rect.size.width));
      const dy = Math.max(o.rect.origin.y - p.y, 0, p.y - (o.rect.origin.y + o.rect.size.height));
      const d = Math.hypot(dx, dy);
      if (d <= slop && d < best) {
        best = d;
        link = o;
      }
    }
    if (!link) return false;
    // An internal link (page to page) lands in the "Jump to a page from a link" view; a web link or the
    // "normal" setting just does EmbedPDF's own navigation (keeps the current zoom).
    const t = link.target;
    const dest = t.type === "destination" ? t.destination : t.action?.destination;
    const fit = linkFitMode();
    if (dest && typeof dest.pageIndex === "number" && fit !== "normal") {
      fitTargetPage(fit, dest.pageIndex);
    } else {
      a.navigateTarget(t);
    }
    return true;
  }

  /** Touch pointers: never draw, scroll with one finger, detect tap gestures. */
  function onTouch(e: PointerEvent) {
    e.stopPropagation();
    const type = e.type;
    if (type === "pointerdown") {
      if (e.isPrimary) {
        touches.clear();
        panBlocked = false;
        multiTouch = false;
        holdFired = false;
        cancelArea();
        cancelAnimationFrame(flingRaf);
        flingRaf = 0;
        noteFittedPage();
      }
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size > 1) {
        panBlocked = true;
        multiTouch = true;
        pan = null;
        cancelHold();
        cancelArea();
        return;
      }
      const double =
        !!lastTap &&
        e.timeStamp - lastTap.upT < DOUBLE_TAP_MAX_GAP_MS &&
        Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < DOUBLE_TAP_MAX_DIST;
      touchDown = { t: e.timeStamp, x: e.clientX, y: e.clientY, double };
      cancelHold();
      {
        const { clientX: x, clientY: y } = e;
        holdTimer = setTimeout(() => {
          holdTimer = null;
          holdFired = true;
          lastTap = null;
          armArea(x, y);
        }, LONG_PRESS_MS);
      }
      const sc = scroller();
      if (sc && activeToolId() === "ink") {
        pan = { scroller: sc, x: e.clientX, y: e.clientY, t: e.timeStamp, vx: 0, vy: 0 };
      }
    } else if (type === "pointermove") {
      if (area) {
        touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        moveArea(e.clientX, e.clientY);
        return;
      }
      if (holdTimer && touchDown && Math.hypot(e.clientX - touchDown.x, e.clientY - touchDown.y) > TAP_MAX_MOVE) {
        cancelHold();
      }
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pan && !panBlocked) {
        const dx = e.clientX - pan.x;
        const dy = e.clientY - pan.y;
        const dt = Math.max(1, e.timeStamp - pan.t);
        pan.scroller.scrollLeft -= dx;
        pan.scroller.scrollTop -= dy;
        // Smoothed velocity (px/ms) for the fling on release.
        pan.vx = pan.vx * 0.6 + (dx / dt) * 0.4;
        pan.vy = pan.vy * 0.6 + (dy / dt) * 0.4;
        pan.x = e.clientX;
        pan.y = e.clientY;
        pan.t = e.timeStamp;
      }
    } else {
      // pointerup / pointercancel
      cancelHold();
      touches.delete(e.pointerId);
      const wasPan = pan;
      pan = null;
      if (area) {
        if (type === "pointerup" && touches.size === 0) finishArea();
        else cancelArea();
      }
      if (touches.size > 0) return;
      if (wasPan && !panBlocked && type === "pointerup" && Math.hypot(wasPan.vx, wasPan.vy) > 0.15) {
        fling(wasPan.scroller, wasPan.vx, wasPan.vy);
      }
      scheduleSettle();
      if (holdFired) {
        holdFired = false;
        touchDown = null;
        multiTouch = false;
        lastTap = null;
        return;
      }
      const down = touchDown;
      const wasMulti = multiTouch;
      touchDown = null;
      multiTouch = false;
      if (type !== "pointerup" || wasMulti || !down) {
        lastTap = null;
        return;
      }
      const isTap =
        e.timeStamp - down.t < TAP_MAX_MS && Math.hypot(e.clientX - down.x, e.clientY - down.y) < TAP_MAX_MOVE;
      if (!isTap) {
        plog(
          `touch up is not a tap: ${Math.round(e.timeStamp - down.t)}ms (max ${TAP_MAX_MS}), moved ${Math.round(Math.hypot(e.clientX - down.x, e.clientY - down.y))}px (max ${TAP_MAX_MOVE})`,
        );
        lastTap = null;
      } else if (openLinkAt(e.clientX, e.clientY)) {
        plog("tap went to a PDF link annotation under the finger (links win over amounts)");
        lastTap = null;
      } else if (priceTapAt(e.clientX, e.clientY)) {
        lastTap = null;
      } else if (down.double) {
        lastTap = null;
        toggleFit(e.clientX, e.clientY);
      } else {
        lastTap = { upT: e.timeStamp, x: e.clientX, y: e.clientY };
      }
    }
  }

  // Mouse gestures (opt-in preference): the finger's double-tap and long press, for the mouse, with Ctrl held
  // (a plain double-click / hold keeps its normal meaning). Only on empty
  // page area (presses on an annotation keep selecting / moving it) and only when no tool uses the mouse for
  // strokes (the pointer / pan tool, or tablet mode where the mouse never draws).
  let mouseHold: { x: number; y: number } | null = null;
  let mouseHoldTimer: ReturnType<typeof setTimeout> | null = null;
  let mouseHoldDone = 0; // timeStamp of the release that ended a hold; the click that follows is not a double-click
  const cancelMouseHold = () => {
    if (mouseHoldTimer) clearTimeout(mouseHoldTimer);
    mouseHoldTimer = null;
    mouseHold = null;
  };
  function mouseGesturesOn(): boolean {
    if (!mouseGesturesEnabled() || erasing) return false;
    const tool = activeToolId();
    return tool === null || (tablet && tool === "ink");
  }
  const keepSelection = (ev: Event) => ev.preventDefault();

  // price_per_amount with the mouse: a plain click (no drag, no Ctrl) on an amount opens the price form, when the
  // mouse does not draw (pointer / pan tool, or tablet mode). A price stamp itself is re-edited by double-click.
  let mouseClick: { id: number; x: number; y: number; t: number } | null = null;
  function mouseClickPrice(e: PointerEvent) {
    if (e.type === "pointerdown") {
      const tool = activeToolId();
      const free = !erasing && (tool === null || tablet);
      mouseClick =
        e.button === 0 && e.isPrimary && !e.ctrlKey && !e.shiftKey && free && !isAnnotationTarget(e)
          ? { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp }
          : null;
      return;
    }
    if (!mouseClick || mouseClick.id !== e.pointerId || e.type === "pointermove") return;
    const c = mouseClick;
    mouseClick = null;
    if (e.type !== "pointerup" || area) return;
    if (e.timeStamp - c.t > 600 || Math.hypot(e.clientX - c.x, e.clientY - c.y) > 4) return;
    if (window.getSelection()?.toString()) return; // the click ended a text selection
    priceTapAt(e.clientX, e.clientY, true);
  }

  function onMouse(e: PointerEvent) {
    mouseClickPrice(e);
    if (e.type === "pointerdown") {
      cancelMouseHold();
      if (e.button !== 0 || !e.isPrimary || !e.ctrlKey || !mouseGesturesOn() || isAnnotationTarget(e)) return;
      mouseHold = { x: e.clientX, y: e.clientY };
      mouseHoldTimer = setTimeout(() => {
        const h = mouseHold;
        cancelMouseHold();
        if (!h) return;
        area = null;
        armArea(h.x, h.y);
        // Dragging out the box must not select page text underneath.
        if (area) window.addEventListener("selectstart", keepSelection, true);
      }, LONG_PRESS_MS);
      return;
    }
    if (area) {
      // The hold fired: this press now belongs to the text box, not to EmbedPDF's tool.
      e.stopPropagation();
      if (e.type === "pointermove") {
        if (e.buttons === 0) cancelArea();
        else moveArea(e.clientX, e.clientY);
      } else {
        mouseHoldDone = e.timeStamp;
        if (e.type === "pointerup") finishArea();
        else cancelArea();
      }
      return;
    }
    if (e.type === "pointermove") {
      if (mouseHold && Math.hypot(e.clientX - mouseHold.x, e.clientY - mouseHold.y) > TAP_MAX_MOVE) cancelMouseHold();
    } else {
      cancelMouseHold();
    }
  }

  // One-shot text placement: the next press on a page opens the text dialog there. The press and
  // everything that follows from the same pointer is kept away from EmbedPDF's active tool.
  let textArmed = false;
  let swallowId: number | null = null;
  function setTextArmed(on: boolean) {
    textArmed = on;
    swallowId = null;
    target.classList.toggle("text-armed", on);
    onChange();
  }
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && textArmed) setTextArmed(false);
  });

  function onPointer(e: PointerEvent) {
    if (!inContent(e)) return;
    if (e.type === "pointerdown") {
      lastDownType = e.pointerType;
      plog(
        `pointerdown type=${e.pointerType} tablet=${tablet} textArmed=${textArmed}` +
          (e.pointerType === "pen" ? " (a pen does not open the price form)" : ""),
      );
    }
    if (e.pointerType === "mouse") lastMouse = { x: e.clientX, y: e.clientY };
    if (e.pointerType === "pen") setPenPassThrough(tablet);
    else if (e.pointerType === "mouse") setPenPassThrough(false);
    if (e.pointerType === "pen") setPenCursor(true);
    else if (e.pointerType === "mouse") setPenCursor(false);
    if (textArmed && e.type === "pointerdown" && swallowId === null) swallowId = e.pointerId;
    if (swallowId === e.pointerId) {
      e.stopPropagation();
      if (e.type === "pointerup") {
        setTextArmed(false);
        void openTextStamp(e.clientX, e.clientY);
      } else if (e.type === "pointercancel") {
        swallowId = null;
      }
      return;
    }
    if (e.pointerType === "mouse") onMouse(e);
    if (!tablet) return;
    // In tablet mode the pen always inks: whatever other tool or feature was used last (highlighter, shapes,
    // select, ...), the pen coming over the page brings ink back. Hover precedes the touch, so the tool
    // switch has settled by the time the stroke starts; the pointerdown check is the safety net.
    if (e.pointerType === "pen" && !erasing && !textArmed && activeToolId() !== "ink") applyTool();
    if (e.pointerType === "touch") {
      // Fingers don't draw. Gestures work with the ink tool or with no tool at all.
      const tool = activeToolId();
      if (tool === "ink" || tool === null || erasing) onTouch(e);
      return;
    }
    if (!inkRouting()) return;
    if (e.pointerType === "mouse") {
      // Mouse selects: block strokes on empty page area, but let clicks reach existing annotations.
      if (!isAnnotationTarget(e)) e.stopPropagation();
    } else if (e.pointerType === "pen" && e.type === "pointerdown") {
      if ((e.buttons & BARREL_BUTTONS) !== 0) startErasing();
      else if (erasing) stopErasing();
    }
  }

  /** Is the event over an annotation (selection box / handles) rather than empty page? */
  function isAnnotationTarget(e: Event): boolean {
    const t = e.composedPath()[0] as HTMLElement | undefined;
    return !!t?.closest?.("[data-annotation-id], [data-epdf-annotation], .annotation-container, [data-no-interaction]");
  }

  for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
    target.addEventListener(type, (e) => onPointer(e as PointerEvent), { capture: true });
  }
  // Double-click an existing text stamp to edit it (mouse; touch uses a long press). On empty page it toggles
  // fit with Ctrl held, when the mouse gestures preference is on.
  target.addEventListener(
    "dblclick",
    (e) => {
      if (!inContent(e)) return;
      const a = annScope();
      const p = pointToPage(e.clientX, e.clientY);
      const hit = a && p ? stampAt(a, p) : null;
      if (a && p && hit && priceDataOf(hit)) {
        void editPrice(p.pageIndex, priceDataOf(hit)!.amount, hit);
      } else if (a && p && hit) {
        void openTextStamp(e.clientX, e.clientY, { onlyExisting: true });
      } else if (e.ctrlKey && mouseGesturesOn() && !isAnnotationTarget(e) && e.timeStamp - mouseHoldDone > 700) {
        toggleFit(e.clientX, e.clientY);
      }
    },
    { capture: true },
  );
  // The style panel only has something to show for an active tool or a selection; with neither (pointer /
  // pan mode) it says "Select an annotation to see styles". In tablet mode the pen is the default tool, so
  // opening the panel then brings ink back and the panel shows the pen's styles.
  target.addEventListener(
    "click",
    (e) => {
      if (!tablet || erasing) return;
      const btn = e.composedPath().find((n) => n instanceof HTMLElement && n.tagName === "BUTTON") as
        | HTMLElement
        | undefined;
      if (btn?.getAttribute("aria-label") !== "Annotation Style") return;
      const a = annScope();
      if (a && !a.getActiveTool?.() && !a.getSelectedAnnotation?.()) applyTool();
    },
    { capture: true },
  );
  // No browser context menu in tablet mode, nor for any touch long-press (one or two fingers). Registered on
  // window in the capture phase so EmbedPDF's own handlers (which may stop propagation inside #viewer) and
  // events that land outside #viewer (toolbar, gaps between pages) can't let the menu through.
  window.addEventListener(
    "contextmenu",
    (e) => {
      const touch = (e as PointerEvent).pointerType === "touch" || lastDownType === "touch";
      if (tablet || touch) e.preventDefault();
    },
    { capture: true },
  );

  // ---------- text stamps ----------
  // A real Stamp annotation whose /Contents holds the source text, so the same gesture on it
  // reopens the dialog prefilled and replaces it. The text is rendered to fill the stamp's rectangle.

  /**
   * The box a text stamp is being placed in, drawn on the page while the dialog is open. Two modes:
   *  - auto: the box is the text at the default font size, centred on a fixed point (a plain long press)
   *  - fixed: the box is an area the user defined; the text is fitted to fill it (drawn / moved / resized)
   * "Move / resize" in the dialog switches to fixed, starting from the current box.
   */
  function createBoxPreview(pageIndex: number, start: { box: PageRect } | { center: { x: number; y: number } }) {
    let fixed = "box" in start;
    let box: PageRect = "box" in start ? { ...start.box } : { x: 0, y: 0, ...EMPTY_TEXT_BOX };
    const center = "center" in start ? start.center : { x: 0, y: 0 };
    let text = "";
    let style: TextStyle = DEFAULT_TEXT_STYLE;
    let drawTimer: ReturnType<typeof setTimeout> | null = null;
    let raf = 0;
    const el = document.createElement("div");
    el.style.cssText =
      "position:fixed;left:0;top:0;box-sizing:border-box;z-index:1000;pointer-events:none;touch-action:none;" +
      "border:1.5px dashed #2563eb;background:rgba(255,255,255,0.35)";
    const canvas = document.createElement("canvas");
    canvas.style.cssText = "width:100%;height:100%;display:block;pointer-events:none";
    el.append(canvas);
    document.body.append(el);

    /** A w x h box centred on the point, kept inside the page. */
    const centered = (w: number, h: number): PageRect => {
      const f = pageFrame(pageIndex);
      const pw = f?.width ?? Infinity;
      const ph = f?.height ?? Infinity;
      return {
        x: Math.max(0, Math.min(pw - w, center.x - w / 2)),
        y: Math.max(0, Math.min(ph - h, center.y - h / 2)),
        width: w,
        height: h,
      };
    };
    /** The box the text takes at the default font size. */
    const naturalBox = (stored: string): PageRect => {
      if (!stored.trim()) return centered(EMPTY_TEXT_BOX.width, EMPTY_TEXT_BOX.height);
      const r = renderTextToCanvas(stored, undefined, style);
      return centered(r.width, r.height);
    };
    if (!fixed) box = naturalBox("");

    const place = () => {
      const c = pageRectToClient(pageIndex, box);
      el.style.display = c ? "block" : "none";
      if (!c) return;
      el.style.transform = `translate(${c.left}px, ${c.top}px)`;
      el.style.width = `${c.width}px`;
      el.style.height = `${c.height}px`;
    };
    const loop = () => {
      place(); // follows scrolling and zooming
      raf = requestAnimationFrame(loop);
    };
    loop();

    const draw = () => {
      drawTimer = null;
      if (!fixed) box = naturalBox(text);
      const ctx = canvas.getContext("2d")!;
      if (!text.trim()) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        return;
      }
      const r = renderTextToCanvas(text, fixed ? box : undefined, style);
      canvas.width = r.canvas.width;
      canvas.height = r.canvas.height;
      canvas.getContext("2d")!.drawImage(r.canvas, 0, 0);
    };
    const redraw = () => {
      if (drawTimer) clearTimeout(drawTimer);
      drawTimer = setTimeout(draw, 80);
    };

    const extras: HTMLElement[] = [];
    let editing: ((ok: boolean) => void) | null = null;

    /** Drag the box / its corners until Done (true) or Cancel (false). The box becomes a fixed area. */
    function edit(): Promise<boolean> {
      return new Promise((resolve) => {
        const frame = pageFrame(pageIndex);
        if (!frame) return resolve(false);
        if (!fixed) {
          box = naturalBox(text);
          fixed = true;
        }
        el.style.pointerEvents = "auto";
        el.style.cursor = "move";
        const corners = { nw: [0, 0], ne: [1, 0], sw: [0, 1], se: [1, 1] } as const;
        for (const [name, [fx, fy]] of Object.entries(corners)) {
          const h = document.createElement("div");
          h.dataset.corner = name;
          h.style.cssText =
            `position:absolute;width:30px;height:30px;left:${fx * 100}%;top:${fy * 100}%;margin:-15px 0 0 -15px;` +
            "border-radius:50%;background:#2563eb;border:3px solid #fff;box-sizing:border-box;touch-action:none;" +
            `cursor:${name === "nw" || name === "se" ? "nwse-resize" : "nesw-resize"}`;
          el.append(h);
          extras.push(h);
        }
        const pills = document.createElement("div");
        pills.style.cssText =
          "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:1001;display:flex;gap:10px";
        const pill = (label: string, primary: boolean, ok: boolean) => {
          const b = document.createElement("button");
          b.type = "button";
          b.textContent = label;
          b.style.cssText =
            "min-height:44px;padding:0 20px;font:inherit;border-radius:22px;border:1px solid #8886;" +
            (primary ? "background:#2563eb;color:#fff" : "background:#fff;color:#111");
          b.addEventListener("click", () => finish(ok));
          pills.append(b);
        };
        pill("Cancel", false, false);
        pill("Done", true, true);
        document.body.append(pills);
        extras.push(pills);

        let drag: { mode: string; cx: number; cy: number; box: PageRect } | null = null;
        const onDown = (e: PointerEvent) => {
          e.preventDefault();
          const corner = (e.target as HTMLElement).dataset?.corner;
          drag = { mode: corner ?? "move", cx: e.clientX, cy: e.clientY, box: { ...box } };
          el.setPointerCapture(e.pointerId);
        };
        const onMove = (e: PointerEvent) => {
          const f = pageFrame(pageIndex);
          if (!drag || !f) return;
          const dx = (e.clientX - drag.cx) / f.zoom;
          const dy = (e.clientY - drag.cy) / f.zoom;
          const o = drag.box;
          const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
          if (drag.mode === "move") {
            box = {
              ...o,
              x: clamp(o.x + dx, 0, Math.max(0, f.width - o.width)),
              y: clamp(o.y + dy, 0, Math.max(0, f.height - o.height)),
            };
          } else {
            let l = o.x;
            let t = o.y;
            let r = o.x + o.width;
            let b = o.y + o.height;
            if (drag.mode.includes("w")) l = clamp(l + dx, 0, r - MIN_BOX);
            else r = clamp(r + dx, l + MIN_BOX, f.width);
            if (drag.mode.includes("n")) t = clamp(t + dy, 0, b - MIN_BOX);
            else b = clamp(b + dy, t + MIN_BOX, f.height);
            box = { x: l, y: t, width: r - l, height: b - t };
          }
          place();
          redraw();
        };
        const onUp = () => (drag = null);
        const onKey = (e: KeyboardEvent) => {
          if (e.key === "Escape") finish(false);
          else if (e.key === "Enter") finish(true);
        };
        const finish = (ok: boolean) => {
          editing = null;
          el.removeEventListener("pointerdown", onDown);
          el.removeEventListener("pointermove", onMove);
          el.removeEventListener("pointerup", onUp);
          el.removeEventListener("pointercancel", onUp);
          window.removeEventListener("keydown", onKey, true);
          el.style.pointerEvents = "none";
          el.style.cursor = "";
          for (const x of extras.splice(0)) x.remove();
          resolve(ok);
        };
        editing = finish;
        el.addEventListener("pointerdown", onDown);
        el.addEventListener("pointermove", onMove);
        el.addEventListener("pointerup", onUp);
        el.addEventListener("pointercancel", onUp);
        window.addEventListener("keydown", onKey, true);
      });
    }

    return {
      isFixed: () => fixed,
      /** The box the stamp will get for this text (auto: the text's own size around the point). */
      getBox: (stored: string) => (fixed ? box : naturalBox(stored)),
      clientRect: () => {
        const c = pageRectToClient(pageIndex, box);
        return new DOMRect(c?.left ?? 0, c?.top ?? 0, c?.width ?? 0, c?.height ?? 0);
      },
      setText(s: string, st: TextStyle = style) {
        text = s;
        style = st;
        redraw();
      },
      edit,
      destroy() {
        editing?.(false);
        cancelAnimationFrame(raf);
        if (drawTimer) clearTimeout(drawTimer);
        for (const x of extras.splice(0)) x.remove();
        el.remove();
      },
    };
  }

  /** The text stamp (a Stamp with source text in /Contents) under a page point, if any. */
  function stampAt(a: any, p: { pageIndex: number; x: number; y: number }): any {
    return (a.getAnnotations({ pageIndex: p.pageIndex }) as any[])
      .map((t) => t.object)
      .find(
        (o) => {
          if (o.type !== STAMP || !o.contents) return false;
          const r = displayedRect(p.pageIndex, o.rect);
          return p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;
        },
      );
  }

  async function openTextStamp(
    clientX: number,
    clientY: number,
    { onlyExisting = false, area }: { onlyExisting?: boolean; area?: PageRect & { pageIndex: number } } = {},
  ) {
    const a = annScope();
    const p = pointToPage(clientX, clientY);
    if (!a || !p) return;

    const existing = stampAt(a, p);
    if (onlyExisting && !existing) return;
    const initial: string = existing?.contents ?? "";
    // An existing stamp keeps its own look; a new one starts with the style used last (remembered across launches).
    const initialStyle: TextStyle = existing ? textStyleOf(existing) : loadTextStyle();
    const existingRect: PageRect | null = existing ? displayedRect(p.pageIndex, existing.rect) : null;
    // A drawn area, or an existing stamp that was fitted to one, is a fixed box; anything else is text at the
    // default font size, centred on the pressed point (or on the old stamp's centre).
    const startBox: PageRect | null = area
      ? { x: area.x, y: area.y, width: area.width, height: area.height }
      : existingRect && parseTextDir(initial).fit
        ? existingRect
        : null;
    const center = existingRect
      ? { x: existingRect.x + existingRect.width / 2, y: existingRect.y + existingRect.height / 2 }
      : { x: p.x, y: p.y };

    // Dialog <-> box editor loop: "Move / resize" hides the dialog, Done brings it back with the draft.
    const preview = createBoxPreview(p.pageIndex, startBox ? { box: startBox } : { center });
    let text: string | null = null;
    let style = initialStyle;
    let box: PageRect;
    let fixed: boolean;
    try {
      let draft = initial;
      for (;;) {
        preview.setText(draft, style);
        const r = await promptTextEx(draft, {
          onInput: preview.setText,
          anchor: preview.clientRect(),
          style,
          fixed: preview.isFixed(),
        });
        draft = r.draft;
        style = r.style;
        if (r.move) {
          if (!(await preview.edit())) return;
          continue;
        }
        text = r.result;
        break;
      }
      fixed = preview.isFixed();
      box = text === null ? { x: 0, y: 0, width: 0, height: 0 } : preview.getBox(text);
    } finally {
      preview.destroy();
    }
    if (text === null) return;
    const strip = (stored: string) => withTextFit(stored, false);
    const unchanged =
      strip(text) === strip(initial) &&
      sameTextStyle(style, initialStyle) &&
      fixed === !!startBox &&
      (!fixed ||
        (startBox !== null &&
          box.x === startBox.x &&
          box.y === startBox.y &&
          box.width === startBox.width &&
          box.height === startBox.height));
    if (unchanged) return;

    const stored = withTextFit(text, fixed);
    const { canvas } = renderTextToCanvas(stored, fixed ? box : undefined, style);
    const { rect, imageData } = uprightStamp(p.pageIndex, box, canvas);
    if (existing) a.deleteAnnotation(p.pageIndex, existing.id);
    a.createAnnotation(
      p.pageIndex,
      {
        type: STAMP,
        id: `opm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`, // randomUUID needs https
        pageIndex: p.pageIndex,
        rect,
        contents: stored,
        custom: textStyleCustom(style), // colour / size, kept in the PDF with the text
      },
      { imageData },
    );
    applyTool();
  }


  // ---------- price per amount ----------
  // A finger tap on an amount in the page text ("x12") opens the price form. The price is a text stamp placed on the
  // same line as the amount, on the side away from the nearer page edge, with a small arrow from the stamp to the amount. Both carry marks in their `custom` data
  // (PRICE_KEY on the stamp: mode, price and the amount it belongs to; ARROW_KEY on the arrow: the stamp's id), so
  // tapping the amount again, or the stamp, re-edits the price; a re-edit redraws both, keeping the stamp where it is.
  let engine: any = null;
  const PRICE_COLOR = "#dc2626";
  const PRICE_TAP_SLOP_PX = 12; // on screen: a finger is fatter than a word
  const PRICE_CLICK_SLOP_PX = 3; // the mouse is precise
  const ARROW_WIDTH = 1.5; // page units
  const TIP_GAP = 3; // the arrow stops this far from the amount's text
  const newAnnotationId = () => `opm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`; // randomUUID needs https

  /** Reads the amounts of every page of the open document, one page after the other, in the background. */
  function warmPrices() {
    const id = docId();
    const doc = caps?.docs.getActiveDocument?.();
    if (!pricePerAmountEnabled() || !engine || !id || !doc?.pages) {
      plog(`not reading amounts: setting=${pricePerAmountEnabled()} engine=${!!engine} docId=${id} pages=${!!doc?.pages}`);
      return;
    }
    plog(`reading the amounts of ${doc.pages.length} pages of ${id}`);
    const v = viewer;
    void (async () => {
      for (let i = 0; i < doc.pages.length && viewer === v && pricePerAmountEnabled(); i++) {
        try {
          const found = await loadAmounts(engine, doc, id, i);
          if (found.length) plog(`page ${i + 1}: ${found.length} amounts:`, found.map((m) => m.text).join(" "));
        } catch (err) {
          plog(`page ${i + 1}: could not read the text`, err); // that page just has no tappable amounts
        }
      }
      plog(`read the amounts of ${doc.pages.length} pages`);
    })();
  }

  const amountBox = (pageIndex: number, r: AmountRect): PageRect =>
    displayedRect(pageIndex, { origin: { x: r.x, y: r.y }, size: { width: r.width, height: r.height } });

  const sameAmount = (a: { text: string; rect: AmountRect }, b: { text: string; rect: AmountRect }) =>
    a.text === b.text && Math.abs(a.rect.x - b.rect.x) < 2 && Math.abs(a.rect.y - b.rect.y) < 2;

  /**
   * Finger tap at a client point: on a price stamp or an amount it opens the form and returns true. A mouse click
   * (`mouse`) works in and out of tablet mode, only on amounts (a click on a stamp selects it; double-click edits).
   */
  function priceTapAt(clientX: number, clientY: number, mouse = false): boolean {
    if ((!tablet && !mouse) || !pricePerAmountEnabled()) {
      plog(`tap ignored: tablet=${tablet} setting=${pricePerAmountEnabled()}`);
      return false;
    }
    const a = annScope();
    const id = docId();
    const p = pointToPage(clientX, clientY);
    if (!a || !id || !p) {
      plog(`tap ignored: annotations=${!!a} docId=${id} pointOnPage=${!!p}`);
      return false;
    }
    const slop = (mouse ? PRICE_CLICK_SLOP_PX : PRICE_TAP_SLOP_PX) / p.zoom;
    const hit = (r: PageRect) =>
      p.x >= r.x - slop && p.x <= r.x + r.width + slop && p.y >= r.y - slop && p.y <= r.y + r.height + slop;
    const objs: any[] = (a.getAnnotations({ pageIndex: p.pageIndex }) as any[]).map((t) => t.object);
    const priced = (o: any) => o.type === STAMP && priceDataOf(o);
    const stamp = mouse ? null : objs.find((o) => priced(o) && hit(displayedRect(p.pageIndex, o.rect)));
    if (stamp) {
      plog(`tap on price stamp ${stamp.id}`);
      void editPrice(p.pageIndex, priceDataOf(stamp)!.amount, stamp);
      return true;
    }
    const amounts = amountsIfReady(id, p.pageIndex);
    plog(
      `tap at page ${p.pageIndex + 1} (${p.x.toFixed(1)}, ${p.y.toFixed(1)}) zoom ${p.zoom.toFixed(2)} rotation ${pageRotation(p.pageIndex)}: ` +
        (amounts ? `${amounts.length} amounts known on this page` : "amounts of this page not read yet"),
    );
    if (!amounts) {
      // Not read yet: read it now so the next tap works.
      const doc = caps?.docs.getActiveDocument?.();
      if (engine && doc) loadAmounts(engine, doc, id, p.pageIndex).catch(() => {});
      return false;
    }
    let best: Amount | null = null;
    let bestDist = Infinity;
    for (const m of amounts) {
      const r = amountBox(p.pageIndex, m.rect);
      if (!hit(r)) continue;
      const d = Math.hypot(p.x - (r.x + r.width / 2), p.y - (r.y + r.height / 2));
      if (d < bestDist) {
        best = m;
        bestDist = d;
      }
    }
    if (!best) {
      const near = amounts
        .map((m) => {
          const r = amountBox(p.pageIndex, m.rect);
          return { t: m.text, d: Math.round(Math.hypot(p.x - (r.x + r.width / 2), p.y - (r.y + r.height / 2))), r };
        })
        .sort((x, y) => x.d - y.d)
        .slice(0, 3);
      plog("no amount under the finger; nearest (page units away):", JSON.stringify(near));
      return false;
    }
    const found = best;
    plog(`tap hit amount ${found.text}`);
    const existing = objs.find((o) => {
      const d = o.type === STAMP ? priceDataOf(o) : null;
      if (!d) return false;
      return found.areaId ? d.areaId === found.areaId : !d.areaId && sameAmount(d.amount, found);
    });
    void editPrice(p.pageIndex, found, existing, found.fontSize);
    return true;
  }

  /**
   * OPM protocol: the price of every x-amount area is the price stamp that answers it (none: no result), so the
   * results are rebuilt from the stamps right before saving; undo, deleting a stamp by hand and re-edits stay in step.
   */
  async function opmResultsBeforeSave() {
    const id = docId();
    const doc = caps?.docs.getActiveDocument?.();
    const a = annScope();
    if (!engine || !id || !doc?.pages || !a) return;
    const opm = await loadOpm(engine, doc, id);
    if (!opm) return;
    const results = new Map<string, any | null>();
    for (const area of opm.areas) if (area.kind === KIND_X_AMOUNT) results.set(area.id, null);
    if (!results.size) return;
    for (let i = 0; i < doc.pages.length; i++) {
      for (const t of a.getAnnotations({ pageIndex: i }) as any[]) {
        const d = t.object?.type === STAMP ? priceDataOf(t.object) : null;
        if (d?.areaId && results.has(d.areaId)) results.set(d.areaId, { mode: d.mode, price: d.price });
      }
    }
    await writeResults(engine, doc, id, results);
  }

  /** The arrows that belong to a price stamp. */
  const arrowsOf = (objs: any[], stamp: any): any[] => {
    const arrowId = priceDataOf(stamp)?.arrowId;
    return objs.filter((o) => o.type === LINE && (o.id === arrowId || o.custom?.[ARROW_KEY] === stamp.id));
  };

  /** Arrow from the stamp to the amount (displayed page points), or null when they overlap too much for one. */
  function arrowEnds(s: PageRect, m: PageRect) {
    const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
    const mcx = m.x + m.width / 2;
    const scy = s.y + s.height / 2;
    let start: { x: number; y: number };
    let end: { x: number; y: number };
    if (s.y + s.height <= m.y) {
      start = { x: clamp(mcx, s.x, s.x + s.width), y: s.y + s.height };
      end = { x: clamp(start.x, m.x, m.x + m.width), y: m.y - TIP_GAP };
    } else if (s.y >= m.y + m.height) {
      start = { x: clamp(mcx, s.x, s.x + s.width), y: s.y };
      end = { x: clamp(start.x, m.x, m.x + m.width), y: m.y + m.height + TIP_GAP };
    } else if (s.x + s.width / 2 < mcx) {
      start = { x: s.x + s.width, y: scy };
      end = { x: m.x - TIP_GAP, y: clamp(scy, m.y, m.y + m.height) };
    } else {
      start = { x: s.x, y: scy };
      end = { x: m.x + m.width + TIP_GAP, y: clamp(scy, m.y, m.y + m.height) };
    }
    // PDFium writes the arrowhead's rotation matrix in %g form: an exactly vertical or horizontal arrow gives numbers
    // like -4.37e-08, which are not valid PDF syntax, so the head vanishes once the file is saved and reopened.
    // A slight slant (half a point) keeps every matrix entry either 0 or well above 1e-4.
    if (Math.abs(end.x - start.x) < 0.5) start.x = end.x - 0.5;
    if (Math.abs(end.y - start.y) < 0.5) start.y = end.y - 0.5;
    return Math.hypot(end.x - start.x, end.y - start.y) >= 3 ? { start, end } : null;
  }

  const PRICE_MARGIN = 2; // white kept around a price stamp

  /** What a price stamp should not cover: the words of the page and its annotations (displayed page points). */
  function priceObstacles(pageIndex: number, objs: any[]): PageRect[] {
    const id = docId();
    const out: PageRect[] = [];
    for (const w of (id && textBoxesIfReady(id, pageIndex)) || []) out.push(amountBox(pageIndex, w));
    for (const o of objs) if (o.rect && o.type !== LINK) out.push(displayedRect(pageIndex, o.rect));
    return out;
  }

  /** How much of `obstacles` the box covers (area, page points squared). */
  function coveredArea(b: PageRect, obstacles: PageRect[]) {
    const M = PRICE_MARGIN;
    let area = 0;
    for (const o of obstacles) {
      const w = Math.min(b.x + b.width + M, o.x + o.width) - Math.max(b.x - M, o.x);
      const h = Math.min(b.y + b.height + M, o.y + o.height) - Math.max(b.y - M, o.y);
      if (w > 0 && h > 0) area += w * h;
    }
    return area;
  }

  /**
   * Where a new price stamp of `width` x `height` goes (displayed page points), so that it covers no word of the page
   * text and no other annotation. Looked for on the amount's own line first (the free gap nearest to the amount, on
   * the side away from the nearer page edge when both are as near), then on the strips just above and below the
   * amount, then a line further up or down. Nothing free anywhere near: beside the amount, as before.
   */
  function placePrice(
    pageIndex: number,
    mBox: PageRect,
    width: number,
    height: number,
    size: number,
    frame: { width: number; height: number } | null,
    objs: any[],
  ): PageRect {
    const obstacles = priceObstacles(pageIndex, objs);
    const M = PRICE_MARGIN;
    const pageW = frame?.width ?? Infinity;
    const pageH = frame?.height ?? Infinity;

    const gap = Math.max(12, size * 1.2); // room for the arrow
    const cx = mBox.x + mBox.width / 2;
    const cy = mBox.y + mBox.height / 2;
    const pref: 1 | -1 = frame && cx > frame.width / 2 ? -1 : 1;
    // Where the stamp would ideally start on each side of the amount.
    const wantRight = mBox.x + mBox.width + gap;
    const wantLeft = mBox.x - gap - width;

    /** The free place on the strip at `y` nearest to the amount, with how far it is from the ideal spot. */
    const onStrip = (y: number, beside: boolean): { box: PageRect; dist: number } | null => {
      if (y < 0 || y + height > pageH) return null;
      // Occupied stretches of the strip, merged, left to right.
      const busy = obstacles
        .filter((o) => o.y < y + height + M && o.y + o.height > y - M)
        .map((o) => [o.x - M, o.x + o.width + M] as [number, number])
        .sort((p, q) => p[0] - q[0]);
      const free: [number, number][] = [];
      let at = 0;
      for (const [x0, x1] of busy) {
        if (x0 > at) free.push([at, x0]);
        at = Math.max(at, x1);
      }
      free.push([at, pageW]);
      let best: { box: PageRect; dist: number } | null = null;
      for (const [f0, f1] of free) {
        if (f1 - f0 < width) continue;
        // On the amount's own line the stamp keeps to one side of it; above or below it may sit right over it.
        const wants = beside ? [wantRight, wantLeft] : [cx - width / 2, wantRight, wantLeft];
        for (const want of wants) {
          let x = Math.min(f1 - width, Math.max(f0, want));
          if (beside && x < mBox.x + mBox.width && x + width > mBox.x) continue; // would sit on the amount
          x = Math.max(0, x);
          const sideBias = (x + width / 2 - cx) * pref < 0 ? 0.5 : 0; // the preferred side wins a tie
          const dist = Math.abs(x - want) + sideBias;
          if (!best || dist < best.dist) best = { box: { x, y, width, height }, dist };
        }
      }
      return best;
    };

    const vgap = Math.max(10, size * 0.9); // room for an arrow
    const strips: { y: number; beside: boolean; penalty: number }[] = [
      { y: cy - height / 2, beside: true, penalty: 0 },
      { y: mBox.y - vgap - height, beside: false, penalty: height },
      { y: mBox.y + mBox.height + vgap, beside: false, penalty: height },
      { y: mBox.y - vgap - height * 2.2, beside: false, penalty: height * 4 },
      { y: mBox.y + mBox.height + vgap + height * 1.2, beside: false, penalty: height * 4 },
    ];
    let best: { box: PageRect; dist: number } | null = null;
    for (const st of strips) {
      const f = onStrip(st.y, st.beside);
      if (f && (!best || f.dist + st.penalty < best.dist)) best = { box: f.box, dist: f.dist + st.penalty };
    }
    if (best) return best.box;
    plog("no free place for the price: it goes beside the amount");
    const box: PageRect = { x: pref > 0 ? wantRight : wantLeft, y: cy - height / 2, width, height };
    if (frame) {
      box.x = Math.max(0, Math.min(frame.width - width, box.x));
      box.y = Math.max(0, Math.min(frame.height - height, box.y));
    }
    return box;
  }

  /** Opens the price form for an amount and applies the answer (new price, change, or delete). */
  async function editPrice(
    pageIndex: number,
    amount: { text: string; rect: AmountRect; areaId?: string },
    existing?: any,
    fontSize?: number,
  ) {
    const a = annScope();
    if (!a) return;
    const old: PriceData | null = existing ? priceDataOf(existing) : null;
    const r = await promptPrice({ amount: amount.text, mode: old?.mode, price: old?.price, canDelete: !!existing });
    if (!r) return;
    // The page may have changed while the form was open: look at the stamp again.
    const objs: any[] = (a.getAnnotations({ pageIndex }) as any[]).map((t) => t.object);
    const current = existing ? objs.find((o) => o.id === existing.id) : null;
    const gone = existing && !current;
    if (current) for (const arrow of arrowsOf(objs, current)) a.deleteAnnotation(pageIndex, arrow.id);
    if (r === "delete") {
      if (current) a.deleteAnnotation(pageIndex, current.id);
      return;
    }
    if (current && old && old.mode === r.mode && old.price === r.price) {
      // Nothing changed: put the arrow back (it was removed above) and leave the stamp alone.
      const box = displayedRect(pageIndex, current.rect);
      const ends = arrowEnds(box, amountBox(pageIndex, amount.rect));
      if (ends) createPriceArrow(a, pageIndex, current.id, ends, old);
      return;
    }
    if (gone) return;

    const style = normalizeTextStyle(
      current ? textStyleOf(current) : { color: PRICE_COLOR, size: fontSize ?? 12 }, // the amount's own size
    );
    const stored = priceText(r.mode, r.price);
    const { canvas, width, height } = renderTextToCanvas(stored, undefined, style);
    const mBox = amountBox(pageIndex, amount.rect);
    const frame = pageFrame(pageIndex);
    let box: PageRect;
    if (current) {
      // Stays where it is, but grows or shrinks (a new price, or "ליחידה" <-> "לכל הכמות") away from the amount: the
      // edge facing the amount keeps its place, so the stamp never creeps over the amount or loses its arrow.
      const was = displayedRect(pageIndex, current.rect);
      let x = was.x + was.width / 2 - width / 2;
      if (was.x >= mBox.x + mBox.width) x = was.x; // right of the amount
      else if (was.x + was.width <= mBox.x) x = was.x + was.width - width; // left of it
      let y = was.y + was.height / 2 - height / 2;
      if (was.y >= mBox.y + mBox.height) y = was.y; // below
      else if (was.y + was.height <= mBox.y) y = was.y + was.height - height; // above
      box = { x, y, width, height };
      if (frame) {
        box.x = Math.max(0, Math.min(frame.width - width, box.x));
        box.y = Math.max(0, Math.min(frame.height - height, box.y));
      }
      // Grown over words it did not cover before, or onto the amount: find it a free place instead.
      const others = objs.filter((o) => o.id !== current.id);
      const obstacles = priceObstacles(pageIndex, others);
      const onAmount = coveredArea(box, [mBox]) > 0;
      if (onAmount || coveredArea(box, obstacles) > coveredArea(was, obstacles) + 1)
        box = placePrice(pageIndex, mBox, width, height, style.size, frame, others);
    } else {
      box = placePrice(pageIndex, mBox, width, height, style.size, frame, objs);
    }
    const { rect, imageData } = uprightStamp(pageIndex, box, canvas);
    if (current) a.deleteAnnotation(pageIndex, current.id);
    const stampId = newAnnotationId();
    const arrowId = newAnnotationId();
    const areaId = amount.areaId ?? old?.areaId;
    const data: PriceData = {
      mode: r.mode,
      price: r.price,
      amount: { text: amount.text, rect: amount.rect },
      arrowId,
      ...(areaId ? { areaId } : {}),
    };
    a.createAnnotation(
      pageIndex,
      {
        type: STAMP,
        id: stampId,
        pageIndex,
        rect,
        contents: stored,
        custom: { [PRICE_KEY]: data, ...textStyleCustom(style) }, // createAnnotation keeps `custom` as given
      },
      { imageData },
    );
    const ends = arrowEnds(box, mBox);
    if (ends) createPriceArrow(a, pageIndex, stampId, ends, data);
    applyTool();
  }

  /** The arrow of a price stamp: from `ends.start` (stamp) to `ends.end` (amount), in displayed page points. */
  function createPriceArrow(
    a: any,
    pageIndex: number,
    stampId: string,
    ends: { start: { x: number; y: number }; end: { x: number; y: number } },
    data: PriceData,
  ) {
    const start = toAnnotationSpace(pageIndex, ends.start);
    const end = toAnnotationSpace(pageIndex, ends.end);
    const pad = ARROW_WIDTH + 6; // stroke and arrowhead
    const x0 = Math.min(start.x, end.x) - pad;
    const y0 = Math.min(start.y, end.y) - pad;
    // The stamp remembers its arrow by id; keep that in step when the arrow is redrawn.
    const arrowId = data.arrowId || newAnnotationId();
    a.createAnnotation(pageIndex, {
      type: LINE,
      id: arrowId,
      pageIndex,
      rect: {
        origin: { x: x0, y: y0 },
        size: { width: Math.abs(start.x - end.x) + pad * 2, height: Math.abs(start.y - end.y) + pad * 2 },
      },
      linePoints: { start, end },
      lineEndings: { start: 0, end: 4 }, // none, open arrow
      strokeColor: PRICE_COLOR,
      strokeWidth: ARROW_WIDTH,
      strokeStyle: 1, // solid
      strokeDashArray: [],
      color: "transparent",
      opacity: 1,
      intent: "LineArrow",
      flags: ["print"],
      created: new Date(),
      custom: { [ARROW_KEY]: stampId },
    });
  }

  // ---------- copy / cut / paste ----------
  // Annotations are copied as plain data. Text stamps are redrawn from their source text on every paste;
  // image stamps carry the appearance EmbedPDF exports for them (a PDF form XObject).
  const NOT_COPIED = new Set([LINK, 16 /* popup */, 20 /* form widget */]);
  const PASTE_NUDGE = 14; // page units, per repeated paste over the original
  interface ClipItem {
    annotation: any;
    /** Exported appearance of a non-text stamp. */
    image?: { data: ArrayBuffer; mimeType?: string };
  }
  let clip: ClipItem[] = [];
  let pasteCount = 0;
  let lastMouse: { x: number; y: number } | null = null;

  const selectedObjects = (a: any): any[] =>
    ((a.getSelectedAnnotations?.() ?? []) as any[]).map((t) => t.object).filter((o) => o && !NOT_COPIED.has(o.type));

  /** A copy of an annotation moved by (dx, dy) page units, every coordinate it carries included. */
  function shifted(o: any, dx: number, dy: number): any {
    const c = structuredClone(o);
    const pt = (p: any) => {
      if (p) {
        p.x += dx;
        p.y += dy;
      }
    };
    const rect = (r: any) => r && pt(r.origin);
    rect(c.rect);
    c.inkList?.forEach((l: any) => l.points?.forEach(pt));
    c.vertices?.forEach(pt);
    if (c.linePoints) {
      pt(c.linePoints.start);
      pt(c.linePoints.end);
    }
    c.segmentRects?.forEach(rect);
    c.calloutLine?.forEach(pt);
    return c;
  }

  const isTextStamp = (o: any) => o.type === STAMP && !!o.contents;

  /** Copies the selection; false when nothing copyable is selected. */
  function copySelection(): boolean {
    const a = annScope();
    const sel = a ? selectedObjects(a) : [];
    if (!a || !sel.length) return false;
    const items: ClipItem[] = sel.map((o) => ({ annotation: structuredClone(o) }));
    clip = items;
    pasteCount = 0;
    // Non-text stamps (images) need their appearance exported; it arrives a moment later.
    const pages = new Set(sel.filter((o) => o.type === STAMP && !isTextStamp(o)).map((o) => o.pageIndex as number));
    for (const pageIndex of pages) {
      void a
        .exportAnnotations({ pageIndex })
        .toPromise()
        .then((out: any[]) => {
          for (const it of out) {
            const item = items.find((i) => i.annotation.id === it.annotation.id);
            if (item && it.ctx?.data) item.image = { data: it.ctx.data, mimeType: it.ctx.mimeType };
          }
        })
        .catch(() => {});
    }
    return true;
  }

  function cutSelection(): boolean {
    const a = annScope();
    if (!copySelection() || !a) return false;
    a.deleteAnnotations(clip.map((i) => ({ pageIndex: i.annotation.pageIndex, id: i.annotation.id })));
    return true;
  }

  /** The page (and point on it) in the middle of what is on screen. */
  function viewCentre() {
    const r = scroller()?.getBoundingClientRect();
    if (!r) return null;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    // The exact centre can fall in the gap between two pages; look a little around it.
    for (const d of [0, 24, -24, 60, -60, 120, -120, 240, -240]) {
      const p = pointToPage(cx, cy + d);
      if (p) return p;
    }
    return null;
  }

  /** The mouse point on a page, when the pointer is over the document area. */
  function mouseOnPage() {
    const r = scroller()?.getBoundingClientRect();
    if (!r || !lastMouse) return null;
    const { x, y } = lastMouse;
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
    return pointToPage(x, y);
  }

  function pasteClip(): boolean {
    const a = annScope();
    if (!a || !clip.length) return false;
    const mode = pasteAtMode();
    const spot = mode === "view" ? viewCentre() : (mouseOnPage() ?? viewCentre());
    if (!spot) return false;
    const pageIndex = spot.pageIndex;

    // The group's bounding box (page units), so several annotations keep their places relative to each other.
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const { annotation: o } of clip) {
      x0 = Math.min(x0, o.rect.origin.x);
      y0 = Math.min(y0, o.rect.origin.y);
      x1 = Math.max(x1, o.rect.origin.x + o.rect.size.width);
      y1 = Math.max(y1, o.rect.origin.y + o.rect.size.height);
    }
    let dx = 0;
    let dy = 0;
    if (mode === "same") {
      // Onto the page the originals still sit on, shift each repeat so the paste does not hide them.
      const onOriginal = clip.some(
        (i) => i.annotation.pageIndex === pageIndex && a.getAnnotationById?.(i.annotation.id),
      );
      if (onOriginal) dx = dy = PASTE_NUDGE * ++pasteCount;
    } else {
      const at = toAnnotationSpace(pageIndex, spot); // annotations live in the page's own (unrotated) space
      dx = at.x - (x0 + x1) / 2;
      dy = at.y - (y0 + y1) / 2;
    }
    // Keep the group on the page when it fits.
    const frame = pageFrame(pageIndex);
    if (frame) {
      const { w, h } = unrotatedSize(pageIndex, frame);
      if (x1 - x0 <= w) dx = Math.min(Math.max(dx, -x0), w - x1);
      if (y1 - y0 <= h) dy = Math.min(Math.max(dy, -y0), h - y1);
    }

    const ids: string[] = [];
    for (const item of clip) {
      const o = item.annotation;
      let ctx: any;
      let textCanvas: HTMLCanvasElement | null = null;
      // A text stamp's size as displayed (its picture is redrawn for the page it lands on).
      const stampSize = isTextStamp(o) ? displayedRect(o.pageIndex, o.rect) : null;
      if (o.type === STAMP) {
        if (isTextStamp(o)) {
          const fit = parseTextDir(o.contents).fit;
          const box = { x: 0, y: 0, width: stampSize!.width, height: stampSize!.height };
          textCanvas = renderTextToCanvas(o.contents, fit ? box : undefined, textStyleOf(o)).canvas;
        } else if (item.image) {
          ctx = { data: item.image.data.slice(0), mimeType: item.image.mimeType }; // a copy: EmbedPDF may transfer it
        } else {
          continue; // appearance not exported (yet): nothing to draw
        }
      }
      const copy = shifted(o, dx, dy);
      copy.id = `opm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      copy.pageIndex = pageIndex;
      if (stampSize && textCanvas) {
        // Re-seat the text stamp on the target page so it is upright there whatever the page rotation.
        const c = fromAnnotationSpace(pageIndex, {
          x: copy.rect.origin.x + copy.rect.size.width / 2,
          y: copy.rect.origin.y + copy.rect.size.height / 2,
        });
        const up = uprightStamp(
          pageIndex,
          { x: c.x - stampSize.width / 2, y: c.y - stampSize.height / 2, width: stampSize.width, height: stampSize.height },
          textCanvas,
        );
        copy.rect = up.rect;
        ctx = { imageData: up.imageData };
      }
      a.createAnnotation(pageIndex, copy, ctx);
      ids.push(copy.id);
    }
    if (!ids.length) return false;
    try {
      a.setSelection(ids);
    } catch {}
    return true;
  }

  // Text boxes (dialogs, the page-number field) and open dialogs keep their own copy / paste.
  window.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.repeat) return;
    const key = shortcutKey(e); // also on a Hebrew layout
    if (key !== "c" && key !== "x" && key !== "v") return;
    if (document.querySelector("dialog[open]")) return;
    const t = e.composedPath()[0] as HTMLElement | undefined;
    if (t?.closest?.("input, textarea, select, [contenteditable]")) return;
    if (key !== "v" && getSelection()?.toString()) return; // selected page text: let EmbedPDF / the browser copy it
    const done = key === "c" ? copySelection() : key === "x" ? cutSelection() : pasteClip();
    if (done) e.preventDefault();
  }, true); // capture: EmbedPDF stops the key before it bubbles to the window

  // ---------- wiring ----------
  async function attach(v: any) {
    viewer = v;
    caps = null;
    erasable.clear();
    if (!v) return;
    const reg = await v.registry;
    if (viewer !== v) return;
    try {
      engine = reg.getEngine();
    } catch {
      engine = null;
    }
    const p = (id: string) => reg.getPlugin(id)?.provides?.();
    const c: Caps = {
      ann: p("annotation"),
      zoom: p("zoom"),
      im: p("interaction-manager"),
      docs: p("document-manager"),
      scroll: p("scroll"),
      rotate: p("rotate"),
      viewport: p("viewport"),
    };
    caps = c;
    fittedPage = null;
    // Scroll events do not bubble, but a capturing listener on the shadow root sees the document's scroller.
    v.shadowRoot?.addEventListener("scroll", () => tablet && scheduleSettle(), { capture: true, passive: true });
    // Remember the last fit mode (EmbedPDF's own startup reports are ignored while the viewer settles).
    const fitIgnoreUntil = performance.now() + 2000;
    c.zoom.onZoomChange?.((e: { level: unknown }) => {
      if (performance.now() < fitIgnoreUntil || !isFit(e.level)) return;
      lastFit = e.level;
      saveLastFit(e.level);
    });
    // Pen touches never leave an annotation selected.
    c.ann.onStateChange?.(() => clearSelection());
    // A finished stroke stays unselected, so the next pen stroke never grabs the previous one.
    const ink = c.ann.getTool?.("ink");
    if (ink?.behavior) ink.behavior.selectAfterCreate = false;
    // EmbedPDF's own Text tool would create a FreeText annotation (no Hebrew shaping / RTL): turn it into
    // our text-stamp placement instead.
    c.ann.onActiveToolChange?.((e: any) => {
      const tool = e && "tool" in e ? e.tool : e;
      syncDrawPassThrough(tool?.id ?? null);
      if (tool?.id !== "freeText") return;
      queueMicrotask(() => {
        c.ann.setActiveTool(null);
        applyTool();
        setTextArmed(true);
      });
    });
    c.im.registerMode({ id: ERASER_MODE, scope: "page", exclusive: true, cursor: "cell" });
    // EmbedPDF's pan plugin re-activates its default (pan) mode while a document opens, which would
    // drop our ink tool; re-assert it for a short settle window. Later changes are the user's.
    let settleUntil = 0;
    c.im.onModeChange?.((e: any) => {
      if (tablet && !erasing && e.activeMode === "panMode" && performance.now() < settleUntil) applyTool();
    });
    const onDoc = () => {
      warmPrices();
      settleUntil = performance.now() + 4000;
      try {
        registerEraser();
        applyTool();
      } catch {
        // "Active document changed" can fire before the annotation plugin has created its state for the
        // new document; the document-opened event / the polling below call this again once it exists.
      }
    };
    c.docs.onDocumentOpened?.(() => {
      clearAmounts();
      onDoc();
    });
    c.docs.onActiveDocumentChanged?.(onDoc);
    // The document may already be open, or finish loading after the events above.
    for (let i = 0; i < 60 && viewer === v; i++) {
      if (docId() && c.docs.getActiveDocument?.()) {
        onDoc();
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  setTablet(loadTabletMode(), false);
  return {
    attach: (v) => void attach(v),
    isTablet: () => tablet,
    toggleTablet: () => setTablet(!tablet),
    isTextArmed: () => textArmed,
    toggleText: () => setTextArmed(!textArmed),
    warmPrices: () => (pricePerAmountEnabled() ? warmPrices() : clearAmounts()),
    opmResultsBeforeSave,
  };
}
