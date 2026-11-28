import { cp, mkdir, rm } from "node:fs/promises";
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
