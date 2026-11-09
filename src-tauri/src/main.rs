// Hide the console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_fs::FsExt;

/// PDF paths the app was started with (file association / "open with" / command line), waiting for
/// the page to collect them with `take_launch_paths`.
#[derive(Default)]
struct LaunchPaths(Mutex<Vec<String>>);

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

#[tauri::command]
fn take_launch_paths(state: State<LaunchPaths>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().unwrap())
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
    self_install();
    tauri::Builder::default()
        // Must be the first plugin. A second launch (e.g. double-clicking another PDF) hands its
        // command line to the running window instead of starting a new process.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let paths = pdf_paths(app, argv.into_iter().skip(1), Some(Path::new(&cwd)));
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            if !paths.is_empty() {
                let _ = app.emit("open-paths", paths);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // Must come after the fs plugin: persists the scope that dialogs grant.
        .plugin(tauri_plugin_persisted_scope::init())
        .manage(LaunchPaths::default())
        .setup(|app| {
            let paths = pdf_paths(app.handle(), std::env::args().skip(1), None);
            *app.state::<LaunchPaths>().0.lock().unwrap() = paths;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            take_launch_paths,
            autosave_write,
            autosave_find,
            autosave_read,
            autosave_clear
        ])
        .run(tauri::generate_context!())
        .expect("error while running the PDF editor");
}
