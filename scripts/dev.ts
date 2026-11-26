/**
 * Dev mode: full build once, then
 *  - the server restarts on src/server.ts changes (bun --watch),
 *  - the browser client is rebuilt whenever src/client/ changes and open pages reload by themselves
 *    (live reload; a page with unsaved edits shows a "New build" button instead).
 * Port 3000 (the one port for the web version, which is for development only; the product is the desktop app).
 * `bun run dev:up` starts this in the background (log: dist/dev.log) unless it is already running.
 */
import { watch } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const bun = process.execPath;

const run = (args: string[]) => Bun.spawn([bun, ...args], { cwd: root, env: process.env, stdout: "inherit", stderr: "inherit" });

const first = run(["run", "scripts/build.ts"]);
if ((await first.exited) !== 0) process.exit(1);

process.env.PORT ??= "3000";
process.env.DEV_RELOAD = "1";
const server = run(["--watch", "run", "src/server.ts"]);

let timer: ReturnType<typeof setTimeout> | undefined;
let building = false;
let again = false;
async function rebuild() {
  if (building) return void (again = true);
  building = true;
  do {
    again = false;
    await run(["run", "scripts/build.ts", "--client"]).exited;
  } while (again);
  building = false;
}
watch(join(root, "src", "client"), { recursive: true }, () => {
  clearTimeout(timer);
  timer = setTimeout(() => void rebuild(), 100);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.kill();
    process.exit(0);
  });
}
await server.exited;
