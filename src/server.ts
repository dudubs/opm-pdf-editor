import { appendFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, extname, join, normalize, resolve, sep } from "node:path";

const PORT = Number(process.env.PORT ?? 3000);
const DATA_DIR = resolve(process.env.DATA_DIR ?? "./data");
const PUBLIC_DIR = resolve(process.env.PUBLIC_DIR ?? "./dist/public");
/** Installable builds (the Windows .exe), served under /download/. Filled by `bun run tauri:build:win`. */
const DOWNLOAD_DIR = resolve(process.env.DOWNLOAD_DIR ?? "./downloads");
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB ?? 200) * 1024 * 1024;
/** UPDATES_ONLY=1: the LAN update server on malamute. Serves only /health, /api/app-version and /download (the exe). */
const UPDATES_ONLY = process.env.UPDATES_ONLY === "1";

if (!UPDATES_ONLY) await mkdir(DATA_DIR, { recursive: true });

const json = (data: unknown, status = 200) => Response.json(data, { status });

// ---------- dev live reload (DEV_RELOAD=1, set by `bun run dev`) ----------
// scripts/build.ts writes PUBLIC_DIR/.build-id after every successful build; open pages listen on
// /__dev/events and reload when it changes (or ask first when the page has unsaved edits).
const DEV_RELOAD = process.env.DEV_RELOAD === "1";
const BUILD_ID_FILE = join(PUBLIC_DIR, ".build-id");
const readBuildId = async () => (await Bun.file(BUILD_ID_FILE).text().catch(() => "")).trim();
const devClients = new Set<ReadableStreamDefaultController<string>>();
let buildId = DEV_RELOAD ? await readBuildId() : "";
if (DEV_RELOAD) {
  setInterval(async () => {
    const id = await readBuildId();
    if (!id || id === buildId) return;
    buildId = id;
    for (const c of devClients) {
      try {
        c.enqueue(`data: ${id}\n\n`);
      } catch {
        devClients.delete(c);
      }
    }
  }, 300);
  // Keep the event streams under Bun's idle timeout (10 s).
  setInterval(() => {
    for (const c of devClients) {
      try {
        c.enqueue(": ping\n\n");
      } catch {
        devClients.delete(c);
      }
    }
  }, 5000);
}
function devEvents(req: Request): Response {
  let ctrl!: ReadableStreamDefaultController<string>;
  const stream = new ReadableStream<string>({
    start(c) {
      ctrl = c;
      devClients.add(c);
      c.enqueue(`retry: 500\ndata: ${buildId}\n\n`);
    },
    cancel() {
      devClients.delete(ctrl);
    },
  });
  req.signal.addEventListener("abort", () => devClients.delete(ctrl));
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}
// The first build id a page sees is its own; a different one later (new event, or after the server
// restarted) means a newer client build. The title starts with "• " while there are unsaved edits.
const DEV_RELOAD_SCRIPT = `<script>(() => {
  let mine = null, banner = null;
  const es = new EventSource("/__dev/events");
  es.onmessage = (e) => {
    if (!e.data) return;
    if (mine === null) return void (mine = e.data);
    if (e.data === mine) return;
    if (!document.title.startsWith("\u2022 ")) return location.reload();
    if (banner) return;
    banner = document.createElement("button");
    banner.textContent = "New build \u2014 click to reload (unsaved edits will be lost)";
    banner.style.cssText = "position:fixed;left:50%;bottom:12px;transform:translateX(-50%);z-index:2147483647;padding:8px 14px;border:0;border-radius:6px;background:#b45309;color:#fff;font:14px system-ui;cursor:pointer;box-shadow:0 2px 8px #0005";
    banner.onclick = () => location.reload();
    document.body.append(banner);
  };
})();</script>`;
const error = (status: number, message: string) => json({ error: message }, status);

/** Validate a user-supplied file name: a plain `*.pdf` basename, no path parts. */
function safeName(raw: string): string | null {
  let name: string;
  try {
    name = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (name !== basename(name) || name.startsWith(".") || name.includes("\0")) return null;
  if (extname(name).toLowerCase() !== ".pdf") return null;
  return name;
}

const pdfPath = (name: string) => join(DATA_DIR, name);

async function exists(path: string) {
  return stat(path).then(() => true, () => false);
}

/** Pick a free name ("a.pdf" -> "a (1).pdf") so uploads never overwrite. */
async function uniqueName(name: string): Promise<string> {
  if (!(await exists(pdfPath(name)))) return name;
  const ext = extname(name);
  const base = name.slice(0, -ext.length);
  for (let i = 1; ; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!(await exists(pdfPath(candidate)))) return candidate;
  }
}

async function isPdf(blob: Blob) {
  const head = new TextDecoder().decode(await blob.slice(0, 1024).arrayBuffer());
  return head.includes("%PDF-");
}

/** Write atomically so a crash mid-save can't corrupt the existing PDF. */
async function writeAtomic(path: string, data: Blob | ArrayBuffer) {
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  await Bun.write(tmp, data);
  await rename(tmp, path);
}

async function listFiles() {
  const entries = await readdir(DATA_DIR);
  const files = await Promise.all(
    entries
      .filter((n) => safeName(encodeURIComponent(n)) !== null)
      .map(async (name) => {
        const s = await stat(pdfPath(name));
        return { name, size: s.size, modified: s.mtime.toISOString() };
      }),
  );
  return files.sort((a, b) => b.modified.localeCompare(a.modified));
}

/** Client debug events (POST /api/debug-log, e.g. the price-per-amount trace in pdfium-tablet.ts); appended to a size-capped local log. */
const DEBUG_LOG = resolve(process.env.DEBUG_LOG ?? join(DATA_DIR, "debug-events.log"));
const DEBUG_LOG_MAX_BYTES = 5 * 1024 * 1024;

async function handleDebugLog(req: Request): Promise<Response> {
  if (req.method !== "POST") return error(405, "Method not allowed");
  const text = await req.text();
  if (text.length > 256 * 1024) return error(413, "Too large");
  const size = await stat(DEBUG_LOG).then((s) => s.size, () => 0);
  if (size > DEBUG_LOG_MAX_BYTES) await rm(DEBUG_LOG, { force: true });
  await appendFile(DEBUG_LOG, text + "\n");
  return json({ ok: true });
}

/** The published Windows app. The desktop app's updater compares its own SHA-256 with this one. */
const APP_EXE = "opm-pdf-editor.exe";
let appVersionCache: { key: string; sha256: string } | null = null;

/** GET /api/app-version -> { sha256, size, built } of the published exe (hash cached until the file changes). */
async function handleAppVersion(req: Request): Promise<Response> {
  if (req.method !== "GET") return error(405, "Method not allowed");
  const path = join(DOWNLOAD_DIR, APP_EXE);
  const s = await stat(path).catch(() => null);
  if (!s?.isFile()) return error(404, "No build has been published yet");
  const key = `${s.size}:${s.mtimeMs}`;
  if (appVersionCache?.key !== key) {
    const hasher = new Bun.CryptoHasher("sha256");
    const reader = Bun.file(path).stream().getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) hasher.update(r.value);
    appVersionCache = { key, sha256: hasher.digest("hex") };
  }
  return Response.json(
    { sha256: appVersionCache.sha256, size: s.size, built: s.mtime.toISOString() },
    { headers: { "Cache-Control": "no-store" } },
  );
}

async function handleApi(req: Request, url: URL): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", "files", name?]
  if (parts[1] === "debug-log") return handleDebugLog(req);
  if (parts[1] === "app-version") return handleAppVersion(req);
  if (parts[1] !== "files") return error(404, "Not found");
  const rawName = parts[2];

  if (!rawName) {
    if (req.method === "GET") return json(await listFiles());
    if (req.method === "POST") {
      let form: FormData;
      try {
        form = await req.formData();
      } catch {
        return error(400, "Expected multipart/form-data");
      }
      const file = form.get("file");
      if (!(file instanceof File)) return error(400, "Missing 'file' field");
      const name = safeName(encodeURIComponent(basename(file.name)));
      if (!name) return error(400, "File must be a .pdf with a plain name");
      if (!(await isPdf(file))) return error(400, "Not a valid PDF");
      const finalName = await uniqueName(name);
      await writeAtomic(pdfPath(finalName), file);
      return json({ name: finalName }, 201);
    }
    return error(405, "Method not allowed");
  }

  const name = safeName(rawName);
  if (!name) return error(400, "Invalid file name");
  const path = pdfPath(name);

  switch (req.method) {
    case "GET":
    case "HEAD": {
      if (!(await exists(path))) return error(404, "File not found");
      return new Response(Bun.file(path), {
        headers: { "Content-Type": "application/pdf", "Cache-Control": "no-store" },
      });
    }
    case "PUT": {
      if (!(await exists(path))) return error(404, "File not found");
      const body = await req.blob();
      if (!(await isPdf(body))) return error(400, "Not a valid PDF");
      await writeAtomic(path, body);
      return json({ name, size: body.size });
    }
    case "DELETE": {
      if (!(await exists(path))) return error(404, "File not found");
      await rm(path);
      return json({ ok: true });
    }
    default:
      return error(405, "Method not allowed");
  }
}

/** /download -> a small page listing the builds; /download/<name> -> the file as an attachment. */
async function handleDownload(pathname: string): Promise<Response> {
  const raw = pathname.slice("/download".length).replace(/^\//, "");
  if (!raw) {
    const names = await readdir(DOWNLOAD_DIR).catch(() => [] as string[]);
    const rows = (
      await Promise.all(
        names
          .filter((n) => !n.startsWith("."))
          .map(async (n) => {
            const s = await stat(join(DOWNLOAD_DIR, n)).catch(() => null);
            if (!s?.isFile()) return "";
            const mb = (s.size / 1048576).toFixed(1);
            const href = encodeURIComponent(n);
            const label = n.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
            return `<li><a href="/download/${href}">${label}</a> — ${mb} MB, built ${s.mtime.toISOString().slice(0, 16).replace("T", " ")} UTC</li>`;
          }),
      )
    ).filter(Boolean);
    const body = rows.length ? `<ul>${rows.join("")}</ul>` : "<p>No build has been published yet.</p>";
    return new Response(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Download OPM PDF Editor</title><body style="font:16px system-ui;max-width:640px;margin:40px auto;padding:0 16px"><h1>OPM PDF Editor</h1>${body}`,
      { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } },
    );
  }
  let name: string;
  try {
    name = decodeURIComponent(raw);
  } catch {
    return error(400, "Bad path");
  }
  if (name !== basename(name) || name.startsWith(".") || name.includes("\0")) return error(400, "Invalid file name");
  const file = Bun.file(join(DOWNLOAD_DIR, name));
  if (!(await file.exists())) return error(404, "Not found");
  return new Response(file, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${name.replace(/[^\w. -]/g, "_")}"`,
      "Cache-Control": "no-cache",
    },
  });
}

async function serveStatic(pathname: string): Promise<Response> {
  let rel: string;
  try {
    rel = normalize(decodeURIComponent(pathname));
  } catch {
    return error(400, "Bad path");
  }
  // The PDFium editor is the app.
  if (rel === sep || rel === "/") return new Response(null, { status: 302, headers: { Location: "/pdfium.html" } });
  const full = resolve(join(PUBLIC_DIR, rel));
  if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + sep)) return error(403, "Forbidden");
  const file = Bun.file(full);
  if (!(await file.exists())) return error(404, "Not found");
  if (DEV_RELOAD && full.endsWith(".html")) {
    const html = (await file.text()).replace("</body>", `${DEV_RELOAD_SCRIPT}</body>`);
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
  }
  // Revalidate on every load so a rebuilt bundle is never served stale from the browser cache.
  return new Response(file, { headers: { "Cache-Control": "no-cache" } });
}

const server = Bun.serve({
  hostname: process.env.HOST ?? "0.0.0.0",
  port: PORT,
  maxRequestBodySize: MAX_UPLOAD_BYTES,
  async fetch(req) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/health") return json({ ok: true, dev: DEV_RELOAD, updatesOnly: UPDATES_ONLY, root: process.cwd(), port: PORT });
      if (UPDATES_ONLY && url.pathname === "/api/app-version") return await handleAppVersion(req);
      if (UPDATES_ONLY && req.method !== "GET" && req.method !== "HEAD") return error(405, "Method not allowed");
      if (UPDATES_ONLY && !(url.pathname === "/download" || url.pathname.startsWith("/download/"))) return error(404, "Not found");
      if (DEV_RELOAD && url.pathname === "/__dev/events") return devEvents(req);
      if (url.pathname.startsWith("/api/")) return await handleApi(req, url);
      if (req.method !== "GET" && req.method !== "HEAD") return error(405, "Method not allowed");
      if (url.pathname === "/download" || url.pathname.startsWith("/download/")) return await handleDownload(url.pathname);
      return await serveStatic(url.pathname);
    } catch (err) {
      console.error(err);
      return error(500, "Internal server error");
    }
  },
});

console.log(
  UPDATES_ONLY
    ? `Update server listening on http://${server.hostname}:${server.port}  (downloads: ${DOWNLOAD_DIR})`
    : `PDF editor listening on http://${server.hostname}:${server.port}  (data: ${DATA_DIR})`,
);
