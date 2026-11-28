// price_per_amount: a finger tap on an amount written in the page text ("x12") opens a small Hebrew form to give the
// price for it, per detail or for the whole amount. The price becomes a text stamp next to the amount, joined to it
// by a small arrow (the stamp / arrow are made in pdfium-tablet.ts). This module has the pure parts: finding the
// amounts in a page, the price text, and the form.

/* eslint-disable @typescript-eslint/no-explicit-any */

import { KIND_X_AMOUNT, clearOpm, loadOpm, toPageRect, usesXAmount } from "./opmProtocol";
import { withTextDir } from "./textStamp";

/**
 * An amount: "x" or "X" and digits ("x12"), or digits then "x" ("12X"): some PDFs store the characters
 * of a right-to-left line in reverse, so "X80" on screen is "80X" in the page text. "M8X4" gives "X4".
 */
const AMOUNT_RE = /x\d+|\d+x(?!\d)/gi;

/** The amount as shown to the user, always letter first: "80X" -> "X80". */
const amountLabel = (s: string) => (/^\d/.test(s) ? s.slice(-1) + s.slice(0, -1) : s);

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
  /** Id of the OPM protocol area this amount comes from (absent for amounts found in the page text). */
  areaId?: string;
}

/** What a price stamp remembers (stored in its `custom` data, so it survives save and reload). */
export interface PriceData {
  mode: PriceMode;
  price: number;
  amount: { text: string; rect: AmountRect };
  /** Id of the arrow annotation that points from the stamp to the amount. */
  arrowId: string;
  /** Id of the OPM protocol area the price answers; the editor writes it back into the file's OPM key. */
  areaId?: string;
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
    ...(typeof d.areaId === "string" && d.areaId ? { areaId: d.areaId } : {}),
  };
}

// ---------- finding the amounts ----------

const cache = new Map<string, Promise<Amount[]>>();

/** Forgets the amounts found so far (another document opened, or the feature was switched off). */
export function clearAmounts() {
  cache.clear();
  ready.clear();
  textBoxes.clear();
  clearOpm();
}

const textBoxes = new Map<string, AmountRect[]>();
/**
 * Boxes of the words written on a page (page's own space), known once its amounts are read: a new price stamp is
 * put where it covers none of them.
 */
export function textBoxesIfReady(docId: string, pageIndex: number): AmountRect[] | undefined {
  return textBoxes.get(`${docId}:${pageIndex}`);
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
    p = findAmounts(engine, doc, docId, pageIndex).then(
      ({ amounts, words }) => {
        textBoxes.set(key, words);
        ready.set(key, amounts);
        return amounts;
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

async function findAmounts(
  engine: any,
  doc: any,
  docId: string,
  pageIndex: number,
): Promise<{ amounts: Amount[]; words: AmountRect[] }> {
  const page = doc?.pages?.[pageIndex];
  if (!page) return { amounts: [], words: [] };
  // A file whose OPM key has x-amount areas says itself where its amounts are: no text search for it.
  const opm = await loadOpm(engine, doc, docId);
  const areas = usesXAmount(opm) ? opm!.areas.filter((a) => a.kind === KIND_X_AMOUNT && a.page === pageIndex) : null;
  const [runsRes, geoRes] = await Promise.all([
    engine.getPageTextRuns(doc, page).toPromise(),
    engine.getPageGeometry(doc, page).toPromise(),
  ]);
  // Box of every character of the page, by its index in the page text.
  const glyphAt = new Map<number, { x: number; y: number; width: number; height: number }>();
  // Words of the page: neighbouring characters of a run on the same line, joined into one box.
  const words: AmountRect[] = [];
  for (const run of geoRes?.runs ?? []) {
    let word: AmountRect | null = null;
    (run.glyphs ?? []).forEach((g: any, i: number) => {
      if (g.width > 0) {
        const box = {
          x: g.tightX ?? g.x,
          y: g.tightY ?? g.y,
          width: g.tightWidth ?? g.width,
          height: g.tightHeight ?? g.height,
        };
        glyphAt.set(run.charStart + i, box);
        if (!(box.width > 0 && box.height > 0)) return; // a space: ends nothing by itself, the gap does
        const near =
          word &&
          box.y < word.y + word.height &&
          box.y + box.height > word.y &&
          box.x < word.x + word.width + Math.max(word.height, box.height) * 0.6 &&
          box.x + box.width > word.x - Math.max(word.height, box.height) * 0.6;
        if (word && near) word = union(word, box);
        else {
          if (word) words.push(word);
          word = { ...box };
        }
      }
    });
    if (word) words.push(word);
  }
  const out: Amount[] = [];
  for (const a of areas ?? []) {
    const rect = toPageRect(a.rect, page.size.height);
    const amount = a.data?.amount;
    const text = typeof a.data?.text === "string" && a.data.text ? a.data.text : `x${isFinite(amount) ? amount : ""}`;
    out.push({ text, rect, fontSize: Math.round((rect.height / 1.15) * 10) / 10, areaId: a.id });
  }
  for (const run of areas ? [] : (runsRes?.runs ?? [])) {
    const text: string = run.text ?? "";
    AMOUNT_RE.lastIndex = 0;
    for (let m = AMOUNT_RE.exec(text); m; m = AMOUNT_RE.exec(text)) {
      let rect: AmountRect | null = null;
      let inked = true; // rect is the ink of the characters (cap height ~0.72 em); else the run's line box (~1.15 em)
      for (let i = 0; i < m[0].length; i++) {
        const g = glyphAt.get(run.charIndex + m.index + i);
        if (!g) continue;
        rect = rect ? union(rect, g) : { ...g };
      }
      // No character boxes (or the run is exactly the amount): the run's own box is the best there is.
      if (!rect || (m.index === 0 && m[0].length === text.length)) {
        inked = false;
        const r = run.rect; // { origin: {x, y}, size: {width, height} }
        rect = { x: r.origin.x, y: r.origin.y, width: r.size.width, height: r.size.height };
      }
      // The size the text really shows at: the run's own fontSize is before the text matrix (a PDF may draw 30 "pt" text
      // scaled down to 14), so it is read off the boxes instead.
      const fontSize = Math.round((rect.height / (inked ? 0.72 : 1.15)) * 10) / 10 || run.fontSize;
      out.push({ text: amountLabel(m[0]), rect, fontSize });
    }
  }
  // No character boxes at all (rare): the runs' own boxes stand for the words.
  if (!words.length)
    for (const run of runsRes?.runs ?? []) {
      const r = run.rect;
      if (r) words.push({ x: r.origin.x, y: r.origin.y, width: r.size.width, height: r.size.height });
    }
  return { amounts: out, words };
}

function union(a: AmountRect, b: AmountRect): AmountRect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

// ---------- the form ----------

const OPERATORS = "+−×÷";

/**
 * The value of a sum typed on the form's calculator ("12.5×3+2" = 39.5): × and ÷ before + and −, a dangling
 * operator at the end ignored. NaN for an empty or impossible one (division by zero).
 */
export function calculate(expr: string): number {
  const tokens = expr.replace(/[+−×÷]+$/, "").match(/\d+\.?\d*|\.\d+|[+−×÷]/g);
  if (!tokens || tokens.join("") !== expr.replace(/[+−×÷]+$/, "")) return NaN;
  let i = 0;
  const num = (): number => (/^[\d.]/.test(tokens[i] ?? "") ? Number(tokens[i++]) : NaN);
  const term = (): number => {
    let v = num();
    while (tokens[i] === "×" || tokens[i] === "÷") v = tokens[i++] === "×" ? v * num() : v / num();
    return v;
  };
  let v = term();
  while (tokens[i] === "+" || tokens[i] === "−") v = tokens[i++] === "+" ? v + term() : v - term();
  return i === tokens.length && Number.isFinite(v) ? v : NaN;
}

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
        <span class="money">${CURRENCY}<input type="text" data-act="price" readonly inputmode="none" placeholder="0" autocomplete="off" /><button type="button" data-act="clear" aria-label="נקה">נקה</button></span>
      </label>
      <div class="calc-result" dir="ltr" data-act="result"></div>
      <div class="keypad" dir="ltr">
        ${["7", "8", "9", "÷", "4", "5", "6", "×", "1", "2", "3", "−", ".", "0", "⌫", "+"]
          .map((k) => `<button type="button" data-key="${k}"${"÷×−+".includes(k) ? ' class="op"' : ""}>${k}</button>`)
          .join("")}
        <button type="button" class="eq" data-key="=">=</button>
      </div>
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
  // The price is worked out on the form's own small calculator: the input is read-only (and says inputmode "none")
  // so the tablet's on-screen keyboard never opens over the page. It shows the sum typed so far ("12.5×3+2").
  const resultEl = dialog.querySelector<HTMLElement>('[data-act="result"]')!;
  const showResult = () => {
    const v = priceInput.value;
    const r = /[+−×÷]/.test(v.replace(/^−/, "")) ? calculate(v) : NaN;
    resultEl.textContent = Number.isFinite(r) ? `= ${formatNumber(r)}` : "";
  };
  const press = (key: string) => {
    priceInput.removeAttribute("aria-invalid");
    let v = priceInput.value;
    const last = v.slice(-1);
    const num = v.slice(Math.max(...[...OPERATORS].map((o) => v.lastIndexOf(o))) + 1); // the number being typed
    if (key === "⌫") v = v.slice(0, -1);
    else if (key === "clear") v = "";
    else if (key === "=") {
      const r = calculate(v);
      if (!Number.isFinite(r)) return;
      v = formatNumber(r);
    } else if (OPERATORS.includes(key)) {
      if (!v) return;
      v = OPERATORS.includes(last) ? v.slice(0, -1) + key : v + key;
    } else if (key === ".") {
      if (num.includes(".")) return;
      v += num ? "." : "0.";
    } else if (/^\d$/.test(key)) {
      const dot = num.indexOf(".");
      if (dot >= 0 && num.length - dot > 2) return; // two decimals at most
      if (num.length >= 9) return;
      v = num === "0" ? v.slice(0, -1) + key : v + key;
    } else return;
    priceInput.value = v;
    showResult();
  };
  showResult();
  document.body.append(dialog);
  openForm = dialog;

  return new Promise((resolve) => {
    let result: PriceFormResult = null;
    dialog.querySelector('[data-act="cancel"]')!.addEventListener("click", () => dialog.close());
    dialog.querySelector('[data-act="delete"]')?.addEventListener("click", () => {
      result = "delete";
      dialog.close();
    });
    dialog.querySelector('[data-act="clear"]')!.addEventListener("click", () => press("clear"));
    for (const b of dialog.querySelectorAll<HTMLButtonElement>("[data-key]")) {
      b.addEventListener("click", () => press(b.dataset.key!));
    }
    // A real keyboard (desktop) types into the same field.
    dialog.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).tagName === "SELECT") return;
      if (/^[0-9.]$/.test(e.key)) press(e.key);
      else if (e.key === "Backspace") press("⌫");
      else if (e.key === "Delete") press("clear");
      else if (e.key === ",") press(".");
      else if (e.key === "+") press("+");
      else if (e.key === "-") press("−");
      else if (e.key === "*") press("×");
      else if (e.key === "/") press("÷");
      else if (e.key === "=") press("=");
      else return;
      e.preventDefault();
    });
    const form = dialog.querySelector("form")!;
    form.addEventListener("submit", (e) => {
      const price = Math.round(calculate(priceInput.value) * 100) / 100;
      if (!Number.isFinite(price) || price < 0) {
        e.preventDefault(); // stay open, ask again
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
    (dialog.querySelector('[data-act="ok"]') as HTMLElement).focus(); // not the input: no on-screen keyboard
  });
}
