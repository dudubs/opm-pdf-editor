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
        .invoke_handler(tauri::generate_handler![take_launch_paths])
        .run(tauri::generate_context!())
        .expect("error while running the PDF editor");
}
