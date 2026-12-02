// Hide the console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_fs::FsExt;

mod sysfonts;
mod tiling;

use tiling::{LaunchPaths, Windows};

/// Picks the existing `.pdf` files out of a command line (the program name must already be removed),
/// resolving relative paths against `cwd`. Each one is also added to the fs scope: files the user
/// picks in a dialog or drops on the window are scoped automatically, command-line ones are not.
fn pdf_paths(app: &AppHandle, args: impl Iterator<Item = String>, cwd: Option<&Path>) -> Vec<String> {
    args.filter(|arg| !arg.starts_with('-'))
        .map(|arg| match cwd {
            Some(dir) => dir.join(arg),
            None => PathBuf::from(arg),
        })
        .filter(|path| {
            path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("pdf")) && path.is_file()
        })
        .filter_map(|path| {
            app.fs_scope().allow_file(&path).ok()?;
            path.to_str().map(str::to_owned)
        })
        .collect()
}

/// PDF paths a window was started with (file association / "open with" / command line, or the file a
/// new window was opened for), taken by that window's page once. The first window's page also starts the
/// other windows of a session that an update restart is carrying over (see `restart_into_update`): by then
/// it has applied its fullscreen state, so the split treats it like any window that gets a neighbour.
#[tauri::command]
fn take_launch_paths(app: AppHandle, window: tauri::WebviewWindow, state: State<LaunchPaths>) -> Vec<String> {
    let paths = state.0.lock().unwrap().remove(window.label()).unwrap_or_default();
    if window.label() == "main" {
        let others = std::mem::take(&mut *app.state::<RestoredSession>().0.lock().unwrap());
        if !others.is_empty() {
            tiling::reopen(&app, others);
        }
    }
    paths
}

/// The window preferences (see `tiling.rs`): open each file in its own window, and raise the split windows
/// together. Every page sends them at startup and when they change.
#[tauri::command]
fn set_window_prefs(app: AppHandle, multi: bool, raise_together: bool) {
    tiling::set_prefs(&app, multi, raise_together);
}

// ---------- autosave / crash recovery ----------
//
// The page hands over the serialised PDF and the original file's path; where it lands depends on the
// user's "Save to" preference: the OS temp folder, a `<name>.pdf.bak` beside the original, or the original
// itself (atomically). The I/O is done here, not through the fs plugin, because dialog-picked files are
// scoped to that single file, so a sidecar or temp path would be refused from JS.

/// FNV-1a: a stable hash (unlike `DefaultHasher`) so the temp file for a path survives app updates.
fn fnv1a(text: &str) -> u64 {
    text.bytes()
        .fold(0xcbf29ce484222325, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3))
}

fn temp_dir() -> PathBuf {
    std::env::temp_dir().join("OPM PDF Editor").join("autosave")
}

fn temp_copy(original: &str) -> PathBuf {
    temp_dir().join(format!("{:016x}.pdf", fnv1a(original)))
}

fn sidecar_copy(original: &str) -> PathBuf {
    PathBuf::from(format!("{original}.bak"))
}

/// Header values are ASCII-only, so the page percent-encodes the path.
fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = text.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Writes next to `dest` first and renames over it, so a crash never leaves a half-written file.
fn write_atomic(dest: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = dest.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut tmp = dest.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, dest).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

fn clear_copies(original: &str) {
    let temp = temp_copy(original);
    let _ = std::fs::remove_file(&temp);
    let _ = std::fs::remove_file(temp.with_extension("path"));
    let _ = std::fs::remove_file(sidecar_copy(original));
}

/// The recovery copy of `original` that is newer than it (temp or sidecar, the newer of the two).
fn find_copy(original: &str) -> Option<(PathBuf, &'static str)> {
    let original_time = std::fs::metadata(original).and_then(|m| m.modified()).ok()?;
    [(temp_copy(original), "temp"), (sidecar_copy(original), "sidecar")]
        .into_iter()
        .filter_map(|(path, kind)| {
            let time = std::fs::metadata(&path).and_then(|m| m.modified()).ok()?;
            (time > original_time).then_some((time, path, kind))
        })
        .max_by_key(|(time, _, _)| *time)
        .map(|(_, path, kind)| (path, kind))
}

/// Raw-body command. Headers: `original` (percent-encoded path), `target` (`temp` | `sidecar` | `direct`).
/// Returns where the bytes actually went (`sidecar` falls back to `temp` when the folder is not writable).
#[tauri::command]
fn autosave_write(request: tauri::ipc::Request) -> Result<String, String> {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| format!("missing {name}"))
    };
    let original = percent_decode(header("original")?).ok_or("bad path")?;
    let target = header("target")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw bytes".into());
    };
    if !bytes.starts_with(b"%PDF-") {
        return Err("Not a valid PDF".into());
    }
    let to_temp = || -> Result<String, String> {
        let temp = temp_copy(&original);
        write_atomic(&temp, bytes).map_err(|e| e.to_string())?;
        // Lets a future scan map the temp file back to the document it belongs to.
        let _ = std::fs::write(temp.with_extension("path"), &original);
        Ok("temp".into())
    };
    match target {
        "direct" => {
            write_atomic(Path::new(&original), bytes).map_err(|e| e.to_string())?;
            clear_copies(&original);
            Ok("direct".into())
        }
        "sidecar" => match write_atomic(&sidecar_copy(&original), bytes) {
            Ok(()) => Ok("sidecar".into()),
            Err(_) => to_temp(),
        },
        _ => to_temp(),
    }
}

/// Which kind of recovery copy (`temp` | `sidecar`) exists for `original`, if any is newer than it.
#[tauri::command]
fn autosave_find(original: String) -> Option<&'static str> {
    find_copy(&original).map(|(_, kind)| kind)
}

#[tauri::command]
fn autosave_read(original: String) -> Result<tauri::ipc::Response, String> {
    let (path, _) = find_copy(&original).ok_or("no recovery copy")?;
    std::fs::read(path).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
}

#[tauri::command]
fn autosave_clear(original: String) {
    clear_copies(&original);
}

#[cfg(test)]
mod autosave_tests {
    use super::*;

    #[test]
    fn hash_is_stable_and_distinguishes_paths() {
        assert_eq!(fnv1a("a"), 0xaf63dc4c8601ec8c);
        assert_ne!(fnv1a("C:\\a.pdf"), fnv1a("C:\\b.pdf"));
    }

    #[test]
    fn percent_decoding() {
        assert_eq!(percent_decode("C%3A%5Cdocs%5Ca%20b%C3%A9.pdf").as_deref(), Some("C:\\docs\\a bé.pdf"));
        assert_eq!(percent_decode("%zz"), None);
        assert_eq!(percent_decode("%4"), None);
    }

    #[test]
    fn sidecar_sits_beside_the_original() {
        assert_eq!(sidecar_copy("/x/a.pdf"), PathBuf::from("/x/a.pdf.bak"));
    }

    #[test]
    fn write_find_read_clear_roundtrip() {
        let dir = std::env::temp_dir().join(format!("opm-autosave-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let original = dir.join("doc.pdf");
        std::fs::write(&original, b"%PDF-1.7 original").unwrap();
        let original = original.to_str().unwrap().to_owned();
        assert!(find_copy(&original).is_none());
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_atomic(&sidecar_copy(&original), b"%PDF-1.7 edited").unwrap();
        let (path, kind) = find_copy(&original).unwrap();
        assert_eq!(kind, "sidecar");
        assert_eq!(std::fs::read(path).unwrap(), b"%PDF-1.7 edited");
        clear_copies(&original);
        assert!(find_copy(&original).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

// ---------- default PDF app ----------
//
// Windows protects the per-user default-app choice, so the app can only read it and open Windows'
// "Default apps" page; the user makes the actual change there. The page keeps the previous handler.

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PdfApp {
    /// Friendly name, e.g. "Adobe Acrobat".
    name: String,
    /// Full path of the program (empty when Windows does not report one, e.g. for store apps).
    exe: String,
    /// The handler is this very program.
    is_self: bool,
}

/// Same file? Case-insensitive and ignoring the `\\?\` prefix `canonicalize` adds on Windows.
fn same_path(a: &str, b: &Path) -> bool {
    let norm = |p: &str| p.trim_start_matches(r"\\?\").replace('/', "\\").to_lowercase();
    let b = std::fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    let a = std::fs::canonicalize(a).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| a.to_owned());
    !a.is_empty() && norm(&a) == norm(&b.to_string_lossy())
}

/// What Windows would run for `.pdf` + "open" (`what` is an `ASSOCSTR_*` value).
#[cfg(windows)]
fn assoc_query(what: windows_sys::Win32::UI::Shell::ASSOCSTR) -> Option<String> {
    use windows_sys::Win32::UI::Shell::{AssocQueryStringW, ASSOCF_NONE};
    let ext: Vec<u16> = ".pdf\0".encode_utf16().collect();
    let verb: Vec<u16> = "open\0".encode_utf16().collect();
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    // SAFETY: both strings are NUL-terminated and `buf` is `len` UTF-16 units long.
    let hr = unsafe { AssocQueryStringW(ASSOCF_NONE, what, ext.as_ptr(), verb.as_ptr(), buf.as_mut_ptr(), &mut len) };
    if hr != 0 {
        return None;
    }
    let text = String::from_utf16_lossy(&buf[..(len as usize).saturating_sub(1).min(buf.len())]);
    (!text.is_empty()).then_some(text)
}

/// The app that currently opens `.pdf` files, or `None` when none is set (or off Windows).
#[cfg(windows)]
#[tauri::command]
fn default_pdf_app() -> Option<PdfApp> {
    use windows_sys::Win32::UI::Shell::{ASSOCSTR_EXECUTABLE, ASSOCSTR_FRIENDLYAPPNAME};
    let exe = assoc_query(ASSOCSTR_EXECUTABLE);
    let name = assoc_query(ASSOCSTR_FRIENDLYAPPNAME).or_else(|| {
        exe.as_deref()
            .and_then(|e| Path::new(e).file_stem())
            .map(|s| s.to_string_lossy().into_owned())
    })?;
    let is_self = match (&exe, std::env::current_exe()) {
        (Some(exe), Ok(me)) => same_path(exe, &me),
        _ => false,
    };
    Some(PdfApp { name, exe: exe.unwrap_or_default(), is_self })
}

#[cfg(not(windows))]
#[tauri::command]
fn default_pdf_app() -> Option<PdfApp> {
    None
}

/// The "Default PDF app" section of Preferences is only shown where this is true.
#[tauri::command]
fn default_apps_supported() -> bool {
    cfg!(windows)
}

/// Whether a program saved earlier is still on disk (it may have been uninstalled since).
#[tauri::command]
fn app_exe_exists(exe: String) -> bool {
    Path::new(&exe).is_file()
}

/// Percent-encodes everything but unreserved characters, for the query of an `ms-settings:` link.
fn uri_encode(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// The Settings link: straight to `app`'s page when given (Windows 11), else the Default apps list.
/// A name Windows does not know just lands on the list.
fn default_apps_uri(app: Option<&str>) -> String {
    match app.filter(|a| !a.is_empty()) {
        Some(app) => format!("ms-settings:defaultapps?registeredAppUser={}", uri_encode(app)),
        None => "ms-settings:defaultapps".into(),
    }
}

/// Opens Windows Settings → Default apps (on `app`'s own page when named); the user picks there.
#[cfg(windows)]
#[tauri::command]
fn open_default_apps_settings(app: Option<String>) -> Result<(), String> {
    std::process::Command::new("explorer.exe")
        .arg(default_apps_uri(app.as_deref()))
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(not(windows))]
#[tauri::command]
fn open_default_apps_settings(_app: Option<String>) -> Result<(), String> {
    Err("Only available on Windows".into())
}

/// Makes the running exe show up in Windows' list of PDF apps (the NSIS installer does this for
/// itself; a self-installed copy does not). Per-user keys only, written with `reg.exe`, skipped when
/// they already point at this exe. Never fails startup.
#[cfg(windows)]
fn register_pdf_app() {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const PROG_ID: &str = "OPMPdfEditor.Document";
    const CAPS: &str = r"Software\OPM PDF Editor\Capabilities";
    let Ok(exe) = std::env::current_exe() else { return };
    let exe = exe.to_string_lossy().into_owned();
    let command = format!("\"{exe}\" \"%1\"");

    let reg = |args: &[&str]| -> Option<String> {
        let out = Command::new("reg")
            .args(args)
            .stdin(Stdio::null())
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .output()
            .ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    };
    let open_key = format!(r"HKCU\Software\Classes\{PROG_ID}\shell\open\command");
    if reg(&["query", &open_key, "/ve"]).is_some_and(|out| out.contains(&exe)) {
        return;
    }
    let add = |key: &str, name: Option<&str>, kind: &str, data: &str| {
        let mut args = vec!["add", key];
        match name {
            Some(name) => args.extend(["/v", name]),
            None => args.push("/ve"),
        }
        args.extend(["/t", kind]);
        if kind != "REG_NONE" {
            args.extend(["/d", data]);
        }
        args.push("/f");
        let _ = reg(&args);
    };
    let classes = format!(r"HKCU\Software\Classes\{PROG_ID}");
    add(&classes, None, "REG_SZ", "PDF Document");
    add(&format!(r"{classes}\DefaultIcon"), None, "REG_SZ", &format!("\"{exe}\",0"));
    add(&open_key, None, "REG_SZ", &command);
    add(r"HKCU\Software\Classes\.pdf\OpenWithProgids", Some(PROG_ID), "REG_NONE", "");
    let caps = format!(r"HKCU\{CAPS}");
    add(&caps, Some("ApplicationName"), "REG_SZ", "OPM PDF Editor");
    add(&caps, Some("ApplicationDescription"), "REG_SZ", "View and edit PDF documents");
    add(&format!(r"{caps}\FileAssociations"), Some(".pdf"), "REG_SZ", PROG_ID);
    add(r"HKCU\Software\RegisteredApplications", Some("OPM PDF Editor"), "REG_SZ", CAPS);
}

#[cfg(test)]
mod default_app_tests {
    use super::*;

    #[test]
    fn same_path_ignores_case_prefix_and_slashes() {
        let me = Path::new("C:\\Apps\\Foo\\opm.exe");
        assert!(same_path("c:/apps/foo/OPM.EXE", me));
        assert!(same_path(r"\\?\C:\Apps\Foo\opm.exe", me));
        assert!(!same_path("C:\\Apps\\Bar\\opm.exe", me));
        assert!(!same_path("", me));
    }

    #[test]
    fn settings_link_names_the_app() {
        assert_eq!(default_apps_uri(None), "ms-settings:defaultapps");
        assert_eq!(default_apps_uri(Some("")), "ms-settings:defaultapps");
        assert_eq!(
            default_apps_uri(Some("OPM PDF Editor")),
            "ms-settings:defaultapps?registeredAppUser=OPM%20PDF%20Editor"
        );
        assert_eq!(uri_encode("A&B é"), "A%26B%20%C3%A9");
    }
}

// ---------- app updates ----------
//
// Preferences → "App update". The build server on the LAN (the Bun server's /download) publishes the exe and
// `/api/app-version` (SHA-256, size, build time). A check compares that hash with the running exe; on the user's
// press the exe is downloaded next to the running one, verified, swapped in (a running exe can be renamed but
// not overwritten, like `self_install`) and the app restarts into it. Plain HTTP: no TLS, so the hash is only
// as trustworthy as the LAN.

/// Tried in order. `OPM_UPDATE_URL` (a single base URL) replaces them.
const UPDATE_SERVERS: &[&str] = &["http://opm-app.local:3000", "http://10.0.0.11:3000"];
const UPDATE_EXE_PATH: &str = "/download/opm-pdf-editor.exe";

/// Path of the exe that was swapped in, for `update_restart` (set by `update_install`).
#[derive(Default)]
struct InstalledUpdate(Mutex<Option<PathBuf>>);

#[derive(serde::Deserialize)]
struct RemoteBuild {
    sha256: String,
    size: u64,
    built: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateInfo {
    /// The published exe differs from the running one.
    available: bool,
    /// Build time of the published exe (ISO 8601).
    built: String,
    size: u64,
    /// Which server answered.
    server: String,
}

#[derive(serde::Serialize, Clone)]
struct UpdateProgress {
    done: u64,
    total: u64,
}

fn update_servers() -> Vec<String> {
    match std::env::var("OPM_UPDATE_URL") {
        Ok(url) if !url.trim().is_empty() => vec![url.trim().trim_end_matches('/').to_owned()],
        _ => UPDATE_SERVERS.iter().map(|s| s.to_string()).collect(),
    }
}

fn ensure_update_supported() -> Result<(), String> {
    if !cfg!(windows) {
        Err("Updates are only available in the Windows app".into())
    } else if cfg!(debug_assertions) {
        Err("Updates are disabled in debug builds".into())
    } else {
        Ok(())
    }
}

fn http_get(url: &str) -> Result<ureq::Response, String> {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(4))
        .timeout_read(Duration::from_secs(20))
        .build()
        .get(url)
        .call()
        .map_err(|e| match e {
            ureq::Error::Status(code, _) => format!("HTTP {code}"),
            ureq::Error::Transport(t) => t.to_string(),
        })
}

/// The first server that answers: its base URL and the build it publishes.
fn fetch_remote(servers: &[String]) -> Result<(String, RemoteBuild), String> {
    let mut last = String::from("no update server is configured");
    for base in servers {
        let attempt = http_get(&format!("{base}/api/app-version")).and_then(|response| {
            let text = response.into_string().map_err(|e| e.to_string())?;
            serde_json::from_str::<RemoteBuild>(&text).map_err(|e| e.to_string())
        });
        match attempt {
            Ok(build) => return Ok((base.clone(), build)),
            Err(e) => last = format!("{base}: {e}"),
        }
    }
    Err(format!("Could not reach the update server ({last})"))
}

fn hex_sha256(bytes: impl AsRef<[u8]>) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(bytes))
}

fn file_sha256(path: &Path) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            return Ok(format!("{:x}", hasher.finalize()));
        }
        hasher.update(&buf[..n]);
    }
}

fn download_inner(url: &str, remote: &RemoteBuild, dest: &Path, mut progress: impl FnMut(u64)) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    let mut reader = http_get(url)?.into_reader();
    let mut out = std::fs::File::create(dest).map_err(|e| format!("Cannot write {}: {e}", dest.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut done = 0u64;
    loop {
        let n = reader.read(&mut buf).map_err(|e| format!("Download interrupted: {e}"))?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n]).map_err(|e| format!("Cannot write {}: {e}", dest.display()))?;
        hasher.update(&buf[..n]);
        done += n as u64;
        progress(done);
    }
    out.flush().map_err(|e| e.to_string())?;
    if done != remote.size || format!("{:x}", hasher.finalize()) != remote.sha256.to_lowercase() {
        return Err("The downloaded file does not match the server's checksum. Try again.".into());
    }
    Ok(())
}

/// Downloads `url` to `dest` and checks size + SHA-256 against `remote`; `dest` is removed on any failure.
fn download_verified(url: &str, remote: &RemoteBuild, dest: &Path, progress: impl FnMut(u64)) -> Result<(), String> {
    let result = download_inner(url, remote, dest, progress);
    if result.is_err() {
        let _ = std::fs::remove_file(dest);
    }
    result
}

/// `new` becomes `exe`; the old one is kept as `old` (it may be running, so it is renamed, not deleted).
fn swap_in(exe: &Path, new: &Path, old: &Path) -> Result<(), String> {
    let _ = std::fs::remove_file(old);
    if let Err(e) = std::fs::rename(exe, old) {
        let _ = std::fs::remove_file(new);
        return Err(format!("Cannot replace the app: {e}"));
    }
    if let Err(e) = std::fs::rename(new, exe) {
        let _ = std::fs::rename(old, exe); // put the working copy back
        let _ = std::fs::remove_file(new);
        return Err(format!("Cannot replace the app: {e}"));
    }
    Ok(())
}

fn check_update() -> Result<UpdateInfo, String> {
    ensure_update_supported()?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let (server, remote) = fetch_remote(&update_servers())?;
    let mine = file_sha256(&exe).map_err(|e| format!("Cannot read the running app: {e}"))?;
    Ok(UpdateInfo {
        available: mine != remote.sha256.to_lowercase(),
        built: remote.built,
        size: remote.size,
        server,
    })
}

fn install_update(app: &AppHandle) -> Result<(), String> {
    ensure_update_supported()?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let (server, remote) = fetch_remote(&update_servers())?;
    if file_sha256(&exe).is_ok_and(|mine| mine == remote.sha256.to_lowercase()) {
        return Err("Already up to date".into());
    }
    let new = exe.with_extension("exe.new");
    let old = exe.with_extension("exe.old");
    let total = remote.size;
    let mut last_emit: Option<Instant> = None;
    download_verified(&format!("{server}{UPDATE_EXE_PATH}"), &remote, &new, |done| {
        // At most ~10 events a second (always the last one).
        if done == total || last_emit.is_none_or(|t| t.elapsed() >= Duration::from_millis(100)) {
            last_emit = Some(Instant::now());
            let _ = app.emit("update-progress", UpdateProgress { done, total });
        }
    })?;
    swap_in(&exe, &new, &old)?;
    *app.state::<InstalledUpdate>().0.lock().unwrap() = Some(exe);
    Ok(())
}

/// The "App update" section of Preferences is only shown where this is true.
#[tauri::command]
fn update_supported() -> bool {
    ensure_update_supported().is_ok()
}

/// Asks the build server whether it has a different exe than the running one.
#[tauri::command]
async fn update_check() -> Result<UpdateInfo, String> {
    tauri::async_runtime::spawn_blocking(check_update).await.map_err(|e| e.to_string())?
}

/// Downloads, verifies and swaps in the published exe (emits `update-progress`). Does not restart.
#[tauri::command]
async fn update_install(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || install_update(&app)).await.map_err(|e| e.to_string())?
}

/// The windows other than the first of the session an update restart carries over; started by
/// `take_launch_paths` of the first window.
#[derive(Default)]
struct RestoredSession(Mutex<Vec<String>>);

struct RestartReply {
    label: String,
    /// False: the user declined to deal with unsaved edits, so the restart is off.
    ok: bool,
    /// The file the window shows.
    path: Option<String>,
}

/// Where the replies of the windows to `update-prepare` arrive, while a restart is being prepared.
#[derive(Default)]
struct RestartReplies(Mutex<Option<std::sync::mpsc::Sender<RestartReply>>>);

/// How long the windows get to save / ask about unsaved edits before the restart gives up.
const RESTART_REPLY_TIMEOUT: Duration = Duration::from_secs(180);

/// A window's answer to `update-prepare`: its unsaved edits are dealt with (`ok`) and the file it shows.
#[tauri::command]
fn update_prepared(window: tauri::WebviewWindow, ok: bool, path: Option<String>, state: State<RestartReplies>) {
    if let Some(tx) = state.0.lock().unwrap().as_ref() {
        let _ = tx.send(RestartReply { label: window.label().to_owned(), ok, path });
    }
}

/// Waits for every window in `labels` to answer. `Ok(None)`: one declined. Otherwise the files the windows
/// show, in the order of `labels` (windows without a file left out).
fn collect_replies(
    rx: &std::sync::mpsc::Receiver<RestartReply>,
    labels: &[String],
    timeout: Duration,
) -> Result<Option<Vec<String>>, String> {
    let deadline = Instant::now() + timeout;
    let mut answers: std::collections::HashMap<String, Option<String>> = Default::default();
    while labels.iter().any(|l| !answers.contains_key(l)) {
        let left = deadline.saturating_duration_since(Instant::now());
        let reply = rx
            .recv_timeout(left)
            .map_err(|_| "A window did not answer in time, so the app was not restarted".to_string())?;
        if !reply.ok {
            return Ok(None);
        }
        answers.insert(reply.label, reply.path);
    }
    Ok(Some(labels.iter().filter_map(|l| answers.get(l).cloned().flatten()).collect()))
}

fn session_file() -> PathBuf {
    std::env::temp_dir().join("OPM PDF Editor").join("restart-session.json")
}

/// The files to reopen after the restart, one per window in window order (the first becomes the first window,
/// the others join the split in the same order).
fn write_session(files: &[String]) -> std::io::Result<PathBuf> {
    let file = session_file();
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(&file, serde_json::to_vec(files).map_err(std::io::Error::other)?)?;
    Ok(file)
}

/// Reads and deletes the session file; empty when it is missing or garbled.
fn take_session(file: &Path) -> Vec<String> {
    let files = std::fs::read(file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
    let _ = std::fs::remove_file(file);
    files.unwrap_or_default()
}

/// Asks every window to deal with its unsaved edits (`update-prepare`), then starts the freshly installed exe
/// and quits. `Ok(false)`: a window declined, nothing happened. The files the windows show are handed to the new
/// process, which reopens them in the same windows / split arrangement.
/// The new process waits for this one to release `<exe>.old` (see `wait_for_previous_exe`), otherwise the
/// single-instance plugin would hand its start over to this still-running window and quit.
fn restart_into_update(app: &AppHandle) -> Result<bool, String> {
    let exe = app.state::<InstalledUpdate>().0.lock().unwrap().clone().ok_or("No update has been installed")?;
    let labels = tiling::open_labels(app);
    let (tx, rx) = std::sync::mpsc::channel();
    *app.state::<RestartReplies>().0.lock().unwrap() = Some(tx);
    let _ = app.emit("update-prepare", ());
    let replies = collect_replies(&rx, &labels, RESTART_REPLY_TIMEOUT);
    *app.state::<RestartReplies>().0.lock().unwrap() = None;
    let Some(files) = replies? else { return Ok(false) };

    let mut cmd = std::process::Command::new(&exe);
    cmd.env("OPM_RESTART_WAIT", exe.with_extension("exe.old"));
    if !files.is_empty() {
        // Not fatal: without the file the app just starts empty.
        if let Ok(session) = write_session(&files) {
            cmd.env("OPM_RESTORE_SESSION", session);
        }
    }
    if let Some(dir) = exe.parent() {
        cmd.current_dir(dir);
    }
    cmd.spawn().map_err(|e| format!("Cannot start the new version: {e}"))?;
    app.exit(0);
    Ok(true)
}

/// Restarts into the installed update (see `restart_into_update`); false when a window declined.
#[tauri::command]
async fn update_restart(app: AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || restart_into_update(&app)).await.map_err(|e| e.to_string())?
}

/// After an update restart: wait (up to 10 s) until the previous process has exited, which is when its
/// renamed exe can finally be deleted.
fn wait_for_previous_exe() {
    let Some(old) = std::env::var_os("OPM_RESTART_WAIT").map(PathBuf::from) else { return };
    std::env::remove_var("OPM_RESTART_WAIT");
    for _ in 0..100 {
        if !old.exists() || std::fs::remove_file(&old).is_ok() {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(test)]
mod update_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// Serves `routes` (path -> body) over HTTP on a free local port until the process ends.
    fn serve(routes: Vec<(&'static str, Vec<u8>)>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]).into_owned();
                let path = request.split_whitespace().nth(1).unwrap_or("").to_owned();
                let (status, body) = match routes.iter().find(|(p, _)| *p == path) {
                    Some((_, body)) => ("200 OK", body.clone()),
                    None => ("404 Not Found", b"nope".to_vec()),
                };
                let head = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&body);
            }
        });
        base
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("opm-update-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn version_json(exe: &[u8]) -> Vec<u8> {
        format!(r#"{{"sha256":"{}","size":{},"built":"2026-11-11T10:00:00.000Z"}}"#, hex_sha256(exe), exe.len()).into_bytes()
    }

    #[test]
    fn sha256_matches_the_known_digest() {
        assert_eq!(hex_sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let dir = scratch("hash");
        std::fs::write(dir.join("f"), "abc").unwrap();
        assert_eq!(file_sha256(&dir.join("f")).unwrap(), hex_sha256("abc"));
    }

    #[test]
    fn falls_through_to_the_next_server_and_reads_the_build() {
        let exe = b"MZ new build".to_vec();
        let good = serve(vec![("/api/app-version", version_json(&exe))]);
        let dead = "http://127.0.0.1:1".to_owned(); // nothing listens there
        let (server, build) = fetch_remote(&[dead.clone(), good.clone()]).unwrap();
        assert_eq!(server, good);
        assert_eq!(build.size, exe.len() as u64);
        assert_eq!(build.sha256, hex_sha256(&exe));
        assert_eq!(build.built, "2026-11-11T10:00:00.000Z");
        let err = fetch_remote(&[dead]).err().unwrap();
        assert!(err.starts_with("Could not reach the update server"), "{err}");
    }

    #[test]
    fn download_is_verified_and_swapped_in() {
        let exe: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        let base = serve(vec![
            ("/api/app-version", version_json(&exe)),
            ("/download/opm-pdf-editor.exe", exe.clone()),
            ("/download/corrupt.exe", exe.iter().map(|b| b ^ 1).collect()),
        ]);
        let (_, remote) = fetch_remote(&[base.clone()]).unwrap();
        let dir = scratch("swap");
        let (target, new, old) = (dir.join("app.exe"), dir.join("app.exe.new"), dir.join("app.exe.old"));
        std::fs::write(&target, b"MZ old build").unwrap();
        std::fs::write(&old, b"stale").unwrap();

        // A corrupted download is rejected and leaves nothing behind.
        let err = download_verified(&format!("{base}/download/corrupt.exe"), &remote, &new, |_| {}).unwrap_err();
        assert!(err.contains("checksum"), "{err}");
        assert!(!new.exists());
        // A missing file reports the HTTP status.
        let err = download_verified(&format!("{base}/download/missing.exe"), &remote, &new, |_| {}).unwrap_err();
        assert_eq!(err, "HTTP 404");

        let mut seen = 0;
        download_verified(&format!("{base}/download/opm-pdf-editor.exe"), &remote, &new, |done| seen = done).unwrap();
        assert_eq!(seen, exe.len() as u64);
        swap_in(&target, &new, &old).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), exe);
        assert_eq!(std::fs::read(&old).unwrap(), b"MZ old build");
        assert!(!new.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn waiting_for_the_previous_exe_returns_once_it_is_deletable() {
        let dir = scratch("wait");
        let old = dir.join("app.exe.old");
        std::fs::write(&old, b"x").unwrap();
        std::env::set_var("OPM_RESTART_WAIT", &old);
        wait_for_previous_exe();
        assert!(!old.exists());
        assert!(std::env::var_os("OPM_RESTART_WAIT").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn reply(label: &str, ok: bool, path: Option<&str>) -> RestartReply {
        RestartReply { label: label.into(), ok, path: path.map(str::to_owned) }
    }

    fn labels(names: &[&str]) -> Vec<String> {
        names.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn replies_come_back_in_window_order_without_the_empty_windows() {
        let (tx, rx) = std::sync::mpsc::channel();
        // Answered out of order; win-2 shows nothing.
        tx.send(reply("win-3", true, Some("c.pdf"))).unwrap();
        tx.send(reply("main", true, Some("a.pdf"))).unwrap();
        tx.send(reply("win-2", true, None)).unwrap();
        let files = collect_replies(&rx, &labels(&["main", "win-2", "win-3"]), Duration::from_secs(1)).unwrap();
        assert_eq!(files, Some(vec!["a.pdf".to_string(), "c.pdf".to_string()]));
    }

    #[test]
    fn a_declining_window_cancels_the_restart() {
        let (tx, rx) = std::sync::mpsc::channel();
        tx.send(reply("main", true, Some("a.pdf"))).unwrap();
        tx.send(reply("win-1", false, Some("b.pdf"))).unwrap();
        assert_eq!(collect_replies(&rx, &labels(&["main", "win-1"]), Duration::from_secs(1)), Ok(None));
    }

    #[test]
    fn a_silent_window_times_out() {
        let (tx, rx) = std::sync::mpsc::channel();
        tx.send(reply("main", true, None)).unwrap();
        let err = collect_replies(&rx, &labels(&["main", "win-1"]), Duration::from_millis(50)).unwrap_err();
        assert!(err.contains("did not answer"), "{err}");
        drop(tx);
    }

    #[test]
    fn the_session_file_is_read_once_and_removed() {
        let dir = scratch("session");
        let file = dir.join("restart-session.json");
        let files = vec!["C:\\a b\\x.pdf".to_string(), "D:\\y.pdf".to_string()];
        std::fs::write(&file, serde_json::to_vec(&files).unwrap()).unwrap();
        assert_eq!(take_session(&file), files);
        assert!(!file.exists());
        assert!(take_session(&file).is_empty()); // gone
        std::fs::write(&file, b"not json").unwrap();
        assert!(take_session(&file).is_empty()); // garbled: start empty
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Release builds on Windows: if the exe is not running from the app folder
/// (`%LOCALAPPDATA%\OPM PDF Editor`), copy it there and relaunch from the copy. Running a newer exe
/// from anywhere is therefore the whole update procedure. Never blocks startup: on any failure the
/// app just keeps running from where it is.
#[cfg(windows)]
fn self_install() {
    use std::{env, fs, process::Command};

    if cfg!(debug_assertions)
        || env::var_os("OPM_NO_SELF_INSTALL").is_some()
        || env::var_os("OPM_SELF_INSTALLED").is_some()
    {
        return;
    }
    let (Some(base), Ok(source)) = (env::var_os("LOCALAPPDATA"), env::current_exe()) else {
        return;
    };
    let Some(name) = source.file_name() else { return };
    let dir = PathBuf::from(base).join("OPM PDF Editor");
    let target = dir.join(name);

    if let (Ok(a), Ok(b)) = (fs::canonicalize(&source), fs::canonicalize(&target)) {
        if a == b {
            return; // already running from the app folder
        }
    }

    let install = || -> std::io::Result<()> {
        fs::create_dir_all(&dir)?;
        let same = match (fs::metadata(&source), fs::metadata(&target)) {
            (Ok(s), Ok(t)) => s.len() == t.len() && s.modified().ok() == t.modified().ok(),
            _ => false,
        };
        if same {
            return Ok(());
        }
        let new = target.with_extension("exe.new");
        let old = target.with_extension("exe.old");
        fs::copy(&source, &new)?;
        if target.exists() {
            // A running exe cannot be overwritten or deleted, but it can be renamed.
            let _ = fs::remove_file(&old);
            fs::rename(&target, &old)?;
        }
        fs::rename(&new, &target)?;
        // Keep the source's mtime so the "same file" check above holds on the next launch.
        if let Ok(modified) = fs::metadata(&source).and_then(|m| m.modified()) {
            if let Ok(f) = fs::OpenOptions::new().write(true).open(&target) {
                let _ = f.set_modified(modified);
            }
        }
        Ok(())
    };
    if install().is_err() {
        return;
    }

    let mut cmd = Command::new(&target);
    cmd.args(env::args().skip(1)).env("OPM_SELF_INSTALLED", "1");
    if let Ok(cwd) = env::current_dir() {
        cmd.current_dir(cwd);
    }
    if cmd.spawn().is_ok() {
        std::process::exit(0);
    }
}

#[cfg(not(windows))]
fn self_install() {}

fn main() {
    wait_for_previous_exe();
    self_install();
    #[cfg(windows)]
    {
        if !cfg!(debug_assertions) && std::env::var_os("OPM_NO_SELF_INSTALL").is_none() {
            // Off the main thread: a few `reg.exe` calls must not delay the window.
            std::thread::spawn(register_pdf_app);
            // The exe an update replaced is still locked while the previous process runs; try once now.
            if let Ok(exe) = std::env::current_exe() {
                let _ = std::fs::remove_file(exe.with_extension("exe.old"));
            }
        }
    }
    tauri::Builder::default()
        // Must be the first plugin. A second launch (e.g. double-clicking another PDF) hands its
        // command line to the running window instead of starting a new process.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let paths = pdf_paths(app, argv.into_iter().skip(1), Some(Path::new(&cwd)));
            tiling::activate(app, paths);
        }))
        // Installed fonts for PDFium (PDFs that name a font without embedding it). Async: indexing the
        // font folders the first time must not hold up the webview.
        .register_asynchronous_uri_scheme_protocol("sysfont", |_ctx, request, responder| {
            let path = request.uri().path().to_owned();
            std::thread::spawn(move || responder.respond(sysfonts::respond(&path)));
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // Must come after the fs plugin: persists the scope that dialogs grant.
        .plugin(tauri_plugin_persisted_scope::init())
        .manage(LaunchPaths::default())
        .manage(Windows::default())
        .manage(InstalledUpdate::default())
        .manage(RestoredSession::default())
        .manage(RestartReplies::default())
        .setup(|app| {
            let mut paths = pdf_paths(app.handle(), std::env::args().skip(1), None);
            // Started by an update restart: the files that were open come back, one window each.
            if let Some(file) = std::env::var_os("OPM_RESTORE_SESSION") {
                std::env::remove_var("OPM_RESTORE_SESSION");
                let mut restored = pdf_paths(app.handle(), take_session(Path::new(&file)).into_iter(), None);
                if paths.is_empty() && !restored.is_empty() {
                    paths = vec![restored.remove(0)];
                    *app.state::<RestoredSession>().0.lock().unwrap() = restored;
                }
            }
            app.state::<LaunchPaths>().0.lock().unwrap().insert("main".into(), paths);
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Focused(true) => tiling::window_focused(window.app_handle(), window.label()),
            WindowEvent::Destroyed => tiling::window_closed(window.app_handle(), window.label()),
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            take_launch_paths,
            set_window_prefs,
            autosave_write,
            autosave_find,
            autosave_read,
            autosave_clear,
            default_pdf_app,
            default_apps_supported,
            app_exe_exists,
            open_default_apps_settings,
            update_supported,
            update_check,
            update_install,
            update_restart,
            update_prepared
        ])
        .run(tauri::generate_context!())
        .expect("error while running the PDF editor");
}
