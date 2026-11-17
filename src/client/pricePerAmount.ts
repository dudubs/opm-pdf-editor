// price_per_amount: a finger tap on an amount written in the page text ("x12") opens a small Hebrew form to give the
// price for it, per detail or for the whole amount. The price becomes a text stamp next to the amount, joined to it
// by a small arrow (the stamp / arrow are made in pdfium-tablet.ts). This module has the pure parts: finding the
// amounts in a page, the price text, and the form.

/* eslint-disable @typescript-eslint/no-explicit-any */

import { withTextDir } from "./textStamp";

/** An amount written as "x" or "X" and digits. */
const AMOUNT_RE = /x\d+/gi;

export type PriceMode = "unit" | "all";

export const PRICE_MODE_LABEL: Record<PriceMode, string> = { unit: "ליחידה", all: "לכל הכמות" };
export const CURRENCY = "₪";

/** Where an amount sits on its page: the page's own (unrotated) space in points, origin top-left. */
export interface AmountRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Amount {
  /** e.g. "x12" */
  text: string;
  rect: AmountRect;
  /** Font size of the text it is written in, in points. */
  fontSize: number;
}

/** What a price stamp remembers (stored in its `custom` data, so it survives save and reload). */
export interface PriceData {
  mode: PriceMode;
  price: number;
  amount: { text: string; rect: AmountRect };
  /** Id of the arrow annotation that points from the stamp to the amount. */
  arrowId: string;
}

/** Key of PriceData inside a stamp's `custom`; the arrow carries the stamp's id under ARROW_KEY. */
export const PRICE_KEY = "opmPrice";
export const ARROW_KEY = "opmPriceArrow";

/** "12.5", not "12.50" or "12.500000001"; at most two decimals. */
export function formatNumber(price: number): string {
  return String(Math.round(price * 100) / 100);
}

/** The stored text of a price stamp: "₪12.5 ליחידה" (right-to-left, so the amount reads first from the right). */
export function priceText(mode: PriceMode, price: number): string {
  return withTextDir(`${CURRENCY}${formatNumber(price)} ${PRICE_MODE_LABEL[mode]}`, "rtl");
}

/** A valid PriceData from anything stored on an annotation, or null. */
export function priceDataOf(annotation: { custom?: any }): PriceData | null {
  const d = annotation?.custom?.[PRICE_KEY];
  if (!d || typeof d !== "object") return null;
  const r = d.amount?.rect;
  if (
    (d.mode !== "unit" && d.mode !== "all") ||
    typeof d.price !== "number" ||
    !Number.isFinite(d.price) ||
    typeof d.amount?.text !== "string" ||
    !r ||
    ![r.x, r.y, r.width, r.height].every((n: unknown) => typeof n === "number" && Number.isFinite(n))
  ) {
    return null;
  }
  return {
    mode: d.mode,
    price: d.price,
    amount: { text: d.amount.text, rect: { x: r.x, y: r.y, width: r.width, height: r.height } },
    arrowId: typeof d.arrowId === "string" ? d.arrowId : "",
  };
}

// ---------- finding the amounts ----------

const cache = new Map<string, Promise<Amount[]>>();

/** Forgets the amounts found so far (another document opened, or the feature was switched off). */
export function clearAmounts() {
  cache.clear();
  ready.clear();
}

const ready = new Map<string, Amount[]>();
/** The amounts of a page if they are already known (undefined: not loaded yet or still loading). */
export function amountsIfReady(docId: string, pageIndex: number): Amount[] | undefined {
  return ready.get(`${docId}:${pageIndex}`);
}

/**
 * Finds every "x<digits>" in the text of one page, with the box it covers. Cached per document and page.
 * `engine` is EmbedPDF's PdfEngine; its rects are in the page's own space like annotation rects are.
 */
export function loadAmounts(engine: any, doc: any, docId: string, pageIndex: number): Promise<Amount[]> {
  const key = `${docId}:${pageIndex}`;
  let p = cache.get(key);
  if (!p) {
    p = findAmounts(engine, doc, pageIndex).then(
      (found) => {
        ready.set(key, found);
        return found;
      },
      (err) => {
        cache.delete(key); // try again next time
        throw err;
      },
    );
    cache.set(key, p);
  }
  return p;
}

async function findAmounts(engine: any, doc: any, pageIndex: number): Promise<Amount[]> {
  const page = doc?.pages?.[pageIndex];
  if (!page) return [];
  const [runsRes, geoRes] = await Promise.all([
    engine.getPageTextRuns(doc, page).toPromise(),
    engine.getPageGeometry(doc, page).toPromise(),
  ]);
  // Box of every character of the page, by its index in the page text.
  const glyphAt = new Map<number, { x: number; y: number; width: number; height: number }>();
  for (const run of geoRes?.runs ?? []) {
    (run.glyphs ?? []).forEach((g: any, i: number) => {
      if (g.width > 0) {
        glyphAt.set(run.charStart + i, {
          x: g.tightX ?? g.x,
          y: g.tightY ?? g.y,
          width: g.tightWidth ?? g.width,
          height: g.tightHeight ?? g.height,
        });
      }
    });
  }
  const out: Amount[] = [];
  for (const run of runsRes?.runs ?? []) {
    const text: string = run.text ?? "";
    AMOUNT_RE.lastIndex = 0;
    for (let m = AMOUNT_RE.exec(text); m; m = AMOUNT_RE.exec(text)) {
      let rect: AmountRect | null = null;
      for (let i = 0; i < m[0].length; i++) {
        const g = glyphAt.get(run.charIndex + m.index + i);
        if (!g) continue;
        rect = rect ? union(rect, g) : { ...g };
      }
      // No character boxes (or the run is exactly the amount): the run's own box is the best there is.
      if (!rect || (m.index === 0 && m[0].length === text.length)) {
        rect = { x: run.rect.x, y: run.rect.y, width: run.rect.width, height: run.rect.height };
      }
      out.push({ text: m[0], rect, fontSize: run.fontSize || rect.height });
    }
  }
  return out;
}

function union(a: AmountRect, b: AmountRect): AmountRect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

// ---------- the form ----------

export interface PriceFormInit {
  /** The amount being priced, e.g. "x12". */
  amount: string;
  mode?: PriceMode;
  price?: number;
  /** Editing an existing price: shows the delete button. */
  canDelete?: boolean;
}

export type PriceFormResult = { mode: PriceMode; price: number } | "delete" | null;

let openForm: HTMLDialogElement | null = null;

/** Opens the small price form (Hebrew, right-to-left). Resolves with the choice, "delete", or null when cancelled. */
export function promptPrice(init: PriceFormInit): Promise<PriceFormResult> {
  openForm?.close();
  const dialog = document.createElement("dialog");
  dialog.id = "priceDialog";
  dialog.dir = "rtl";
  dialog.lang = "he";
  dialog.innerHTML = `
    <form method="dialog">
      <h3></h3>
      <label class="row">מחיר
        <select data-act="mode">
          <option value="unit">${PRICE_MODE_LABEL.unit}</option>
          <option value="all">${PRICE_MODE_LABEL.all}</option>
        </select>
      </label>
      <label class="row">סכום
        <span class="money">${CURRENCY}<input type="number" data-act="price" min="0" step="any" inputmode="decimal" /></span>
      </label>
      <div class="buttons">
        ${init.canDelete ? '<button type="button" class="danger" data-act="delete">מחק</button>' : ""}
        <span class="spacer"></span>
        <button type="button" data-act="cancel">ביטול</button>
        <button type="submit" class="primary" data-act="ok">אישור</button>
      </div>
    </form>`;
  const title = dialog.querySelector("h3")!;
  title.textContent = "כמות ";
  const amountEl = document.createElement("bdi"); // keeps "x12" intact inside the right-to-left title
  amountEl.textContent = init.amount;
  title.append(amountEl);
  const modeSel = dialog.querySelector<HTMLSelectElement>('[data-act="mode"]')!;
  const priceInput = dialog.querySelector<HTMLInputElement>('[data-act="price"]')!;
  modeSel.value = init.mode ?? "unit";
  if (init.price !== undefined) priceInput.value = formatNumber(init.price);
  document.body.append(dialog);
  openForm = dialog;

  return new Promise((resolve) => {
    let result: PriceFormResult = null;
    dialog.querySelector('[data-act="cancel"]')!.addEventListener("click", () => dialog.close());
    dialog.querySelector('[data-act="delete"]')?.addEventListener("click", () => {
      result = "delete";
      dialog.close();
    });
    const form = dialog.querySelector("form")!;
    form.addEventListener("submit", (e) => {
      const price = priceInput.valueAsNumber;
      if (!Number.isFinite(price) || price < 0) {
        e.preventDefault(); // stay open, ask again
        priceInput.focus();
        priceInput.setAttribute("aria-invalid", "true");
        return;
      }
      result = { mode: modeSel.value === "all" ? "all" : "unit", price };
    });
    // A press that started on the backdrop (outside the form) closes it; the click synthesized from the finger that
    // opened the form (pressed on the page before the form existed) must not.
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (e) => {
      pressedOutside = e.target === dialog;
    });
    dialog.addEventListener("click", (e) => {
      const pressed = pressedOutside;
      pressedOutside = false;
      if (!pressed || e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (openForm === dialog) openForm = null;
      resolve(result);
    });
    dialog.showModal();
    priceInput.focus();
    priceInput.select();
  });
}
