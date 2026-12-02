import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
// The desktop (Tauri) build has its own folder so a running dev watcher (which rebuilds dist/public)
// and a product build never wipe each other.
const desktop = process.argv.includes("--desktop");
// OUT_DIR: build somewhere else (e.g. a branch build served by a second test server, leaving dist/public alone).
const out = process.env.OUT_DIR ?? join(root, "dist", desktop ? "desktop" : "public");

// `--client`: dev rebuild of only the app code (no wipe, no EmbedPDF/font copy, no minify).
const clientOnly = process.argv.includes("--client");
// `--desktop`: the Tauri product build (dist/desktop): no dev live-reload marker.

if (!clientOnly) await rm(out, { recursive: true, force: true });
await mkdir(join(out, "assets"), { recursive: true });

// 1. Bundle the TypeScript browser client.
const result = await Bun.build({
  entrypoints: [join(root, "src", "client", "pdfium.ts")],
  external: ["/embedpdf/embedpdf.js"],
  outdir: join(out, "assets"),
  target: "browser",
  format: "esm",
  minify: !clientOnly,
  sourcemap: "linked",
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  if (!clientOnly) process.exit(1);
  throw new Error("client build failed");
}

// 2. Static HTML.
await cp(join(root, "src", "client", "pdfium.html"), join(out, "pdfium.html"));
await cp(join(root, "src", "client", "speech-test.html"), join(out, "speech-test.html"));

// Dev live reload: the server watches this file and tells open pages to reload.
if (!desktop) await Bun.write(join(out, ".build-id"), `${Date.now()}\n`);

if (clientOnly) {
  console.log("Client rebuilt");
  process.exit(0);
}

// 3. EmbedPDF (PDFium WASM) snippet viewer for /pdfium.html — skip its demo PDFs and sample page.
await cp(join(root, "node_modules", "@embedpdf", "snippet", "dist"), join(out, "embedpdf"), {
  recursive: true,
  filter: (src) => !/\.(pdf|html)$/.test(src) && !src.endsWith(".map"),
});

// 3b. Teach EmbedPDF's font mapper the installed system fonts (`fontFallback.systemFonts`, see
// src/client/pdfium-config.ts): PDFium asks for a font by name, and stock EmbedPDF ignores the name and
// hands over a fallback by charset. The worker's source is a single-quoted string inside this file, so the
// injected code uses no single quotes, backslashes or newlines.
await patchFile(join(out, "embedpdf"), /^worker-engine-.*\.js$/, [
  [
    "const result = this.findBestFontMatch(charset, weight, italic);",
    "const result = this.systemFontMatch(face, weight, italic) ?? this.findBestFontMatch(charset, weight, italic);",
  ],
  [
    "findBestFontMatch(charset, requestedWeight, requestedItalic) {",
    // PDFium renames any "...Narrow" / "...Condensed" face it cannot place to its own substitute
    // (LiberationSansNarrow in WASM, RobotoCondensed on Android), so the original name is gone by now. Such
    // PDFs come from Windows, where PDFium asks for ArialNarrow instead: use that when it is installed.
    "systemFontMatch(face, weight, italic) { " +
      "const sys = this.fontConfig.systemFonts; if (!sys || !face) return null; " +
      "const has = (k) => Object.prototype.hasOwnProperty.call(sys.index, k); " +
      "let n = face.replace(/^[A-Z]{6}[+]/, \"\").toLowerCase().replace(/[^a-z0-9]/g, \"\"); " +
      "if ((n === \"liberationsansnarrow\" || n === \"robotocondensed\") && has(\"arialnarrow\")) n = \"arialnarrow\"; " +
      "const style = (weight >= 600 ? \"bold\" : \"\") + (italic ? \"italic\" : \"\"); " +
      // An Arial variant that is not installed (Arial Unicode MS comes with old Office only): Windows
      // substitutes plain Arial, whose Latin glyphs sit at the same numbers.
      "const names = n.startsWith(\"arial\") && n !== \"arial\" ? [n, \"arial\"] : [n]; " +
      "for (const key of names.flatMap((m) => style ? [m + style, m] : [m, m + \"regular\"])) { " +
      "if (has(key)) return { url: sys.base + sys.index[key], matchedWeight: weight, matchedItalic: italic }; } " +
      "return null; } " +
      "findBestFontMatch(charset, requestedWeight, requestedItalic) {",
  ],
]);

// 4. Fallback fonts for PDFium, served locally (EmbedPDF defaults to the jsDelivr CDN, which fails
// offline and is blocked by the desktop CSP). Hebrew + Arabic + the Latin-script family (Cyrillic,
// Greek, Vietnamese). CJK packs are 30-40 MB each and are deliberately not bundled.
const fontsDir = join(root, "node_modules", "@embedpdf");
const latinStyles = ["Regular", "Bold", "Italic", "BoldItalic"];
await cp(join(fontsDir, "fonts-hebrew", "fonts"), join(out, "embedpdf", "fonts", "hebrew"), { recursive: true });
await cp(join(fontsDir, "fonts-arabic", "fonts"), join(out, "embedpdf", "fonts", "arabic"), { recursive: true });
await cp(join(fontsDir, "fonts-latin", "fonts"), join(out, "embedpdf", "fonts", "latin"), {
  recursive: true,
  filter: (src) => !src.endsWith(".ttf") || latinStyles.some((s) => src.endsWith(`NotoSans-${s}.ttf`)),
});

console.log(`Build complete${desktop ? " (desktop)" : ""} ->`, out);

/** Applies exact, each-once string replacements to the one file in `dir` matching `name`; fails the build otherwise. */
async function patchFile(dir: string, name: RegExp, edits: [string, string][]) {
  const files = (await readdir(dir)).filter((f) => name.test(f));
  const file = files[0];
  if (files.length !== 1 || !file) throw new Error(`patch: expected one ${name} in ${dir}, found ${files.length}`);
  const path = join(dir, file);
  let text = await readFile(path, "utf8");
  for (const [from, to] of edits) {
    const count = text.split(from).length - 1;
    if (count !== 1) throw new Error(`patch: ${file} has ${count} copies of ${JSON.stringify(from)}`);
    text = text.replace(from, () => to);
  }
  await writeFile(path, text);
}
