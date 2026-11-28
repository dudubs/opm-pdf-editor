// OPM PDF protocol v1: a JSON text in the document Info key "OPM" that tells the editor which areas of the pages
// are features (kind "x-amount-price", ...). See docs/opm-protocol.md. This module has the pure parts (parse,
// rect conversion, merging results back) and a small cache around EmbedPDF's metadata calls.

/* eslint-disable @typescript-eslint/no-explicit-any */

export const OPM_KEY = "OPM";
export const OPM_VERSION = 1;
export const KIND_X_AMOUNT = "x-amount-price";

export interface OpmArea {
  id: string;
  kind: string;
  /** 0-based page index. */
  page: number;
  /** [x1, y1, x2, y2] in PDF points, origin bottom-left, the page's own (unrotated) space. */
  rect: [number, number, number, number];
  data: any;
  /** Written by the editor; absent when nothing was entered. */
  result?: any;
}

export interface OpmDoc {
  v: number;
  /** Valid areas only (malformed ones are skipped here, but kept in `raw` so a write-back never loses them). */
  areas: OpmArea[];
  /** The parsed JSON as the producer wrote it. */
  raw: any;
}

const isNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** The protocol of a document from the text of its OPM key, or null (missing, not JSON, or a version we don't know). */
export function parseOpm(json: string | null | undefined): OpmDoc | null {
  if (!json) return null;
  let raw: any;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || !isNum(raw.v) || raw.v < 1 || raw.v > OPM_VERSION) return null;
  const areas: OpmArea[] = [];
  const seen = new Set<string>();
  for (const a of Array.isArray(raw.areas) ? raw.areas : []) {
    if (!a || typeof a !== "object") continue;
    const { id, kind, page, rect } = a;
    if (typeof id !== "string" || !id || seen.has(id) || typeof kind !== "string" || !kind) continue;
    if (!Number.isInteger(page) || page < 0) continue;
    if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(isNum)) continue;
    seen.add(id);
    const [x1, y1, x2, y2] = rect as number[];
    areas.push({
      id,
      kind,
      page,
      rect: [Math.min(x1!, x2!), Math.min(y1!, y2!), Math.max(x1!, x2!), Math.max(y1!, y2!)],
      data: a.data && typeof a.data === "object" ? a.data : {},
      result: a.result,
    });
  }
  return { v: raw.v, areas, raw };
}

/** Bottom-left [x1,y1,x2,y2] to the editor's page space: top-left origin, x / y / width / height. */
export function toPageRect(rect: OpmArea["rect"], pageHeight: number) {
  return { x: rect[0], y: pageHeight - rect[3], width: rect[2] - rect[0], height: rect[3] - rect[1] };
}

/** True when the file uses x-amount, so the old "x12" text search should stay off for it. */
export const usesXAmount = (doc: OpmDoc | null): boolean => !!doc?.areas.some((a) => a.kind === KIND_X_AMOUNT);

/**
 * The JSON text to store after the editor's results: `results` maps area id to its result (null = remove it).
 * Everything else the producer wrote (unknown kinds, fields, "apps") is kept as it was. Returns null when nothing changed.
 */
export function mergeResults(doc: OpmDoc, results: Map<string, any | null>): string | null {
  const raw = structuredClone(doc.raw);
  let changed = false;
  for (const a of Array.isArray(raw.areas) ? raw.areas : []) {
    if (!a || typeof a.id !== "string" || !results.has(a.id)) continue;
    const next = results.get(a.id);
    if (next == null) {
      if ("result" in a) {
        delete a.result;
        changed = true;
      }
    } else if (JSON.stringify(a.result) !== JSON.stringify(next)) {
      a.result = next;
      changed = true;
    }
  }
  return changed ? JSON.stringify(raw) : null;
}

// ---------- engine glue ----------

const cache = new Map<string, Promise<OpmDoc | null>>();

/** Forgets what was read (another document opened). */
export function clearOpm() {
  cache.clear();
}

/** The protocol of an open document (cached per document id); null when the file doesn't use it. */
export function loadOpm(engine: any, doc: any, docId: string): Promise<OpmDoc | null> {
  let p = cache.get(docId);
  if (!p) {
    p = Promise.resolve(engine.getMetadata(doc).toPromise()).then(
      (meta: any) => parseOpm(meta?.custom?.[OPM_KEY]),
      () => {
        cache.delete(docId); // try again next time
        return null;
      },
    );
    cache.set(docId, p);
  }
  return p;
}

/** Writes the editor's results into the document's OPM key (EmbedPDF then saves it with the file). */
export async function writeResults(engine: any, doc: any, docId: string, results: Map<string, any | null>) {
  const opm = await loadOpm(engine, doc, docId);
  if (!opm) return;
  const json = mergeResults(opm, results);
  if (json === null) return;
  await engine.setMetadata(doc, { custom: { [OPM_KEY]: json } }).toPromise();
  cache.set(docId, Promise.resolve(parseOpm(json)));
}
