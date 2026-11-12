//! Several windows, split-screen style.
//!
//! "Open each file in its own window" (a preference, off by default) makes a second launch (double-click on
//! another PDF in Explorer while the app runs) open a new window instead of replacing the open file. The
//! first four windows share the screen: two sit side by side, three are a left half plus two stacked
//! quarters, four are a 2x2 grid. From the fifth on, windows open at the regular size and stay out of the
//! grid. Closing a window re-splits the rest; when one window is left it goes back to the position, size and
//! maximised / fullscreen state the first window had before the split began.
//!
//! Window calls block until the event loop answers, and the event loop itself calls `window_closed`, so
//! nothing here holds the state lock across a window call, and all the slow work runs on its own thread
//! under the `ops` lock (which the event loop never takes).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

/// Windows that share the screen; later ones open at the regular size.
pub const MAX_TILED: usize = 4;
/// Smallest a window may be while it is part of the split (small screens with four windows).
const SPLIT_MIN: (f64, f64) = (360.0, 240.0);
/// Smallest a window may be otherwise (same as `tauri.conf.json`).
const NORMAL_MIN: (f64, f64) = (720.0, 480.0);
/// Space, in pixels, left between split windows and between them and the screen edge (none: they touch).
const GAP: u32 = 0;
/// Size of windows outside the split (same as `tauri.conf.json`).
const REGULAR: (f64, f64) = (1280.0, 860.0);

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

/// The cell of each of `n` windows (in the order they were opened) inside `area`.
pub fn cells(area: Rect, n: usize) -> Vec<Rect> {
    let Rect { x, y, w, h } = area;
    let (left_w, right_w) = (w / 2, w - w / 2);
    let (top_h, bottom_h) = (h / 2, h - h / 2);
    let (right_x, bottom_y) = (x + left_w as i32, y + top_h as i32);
    let r = |x, y, w, h| Rect { x, y, w, h };
    match n {
        0 => vec![],
        1 => vec![area],
        2 => vec![r(x, y, left_w, h), r(right_x, y, right_w, h)],
        3 => vec![r(x, y, left_w, h), r(right_x, y, right_w, top_h), r(right_x, bottom_y, right_w, bottom_h)],
        _ => vec![
            r(x, y, left_w, top_h),
            r(right_x, y, right_w, top_h),
            r(x, bottom_y, left_w, bottom_h),
            r(right_x, bottom_y, right_w, bottom_h),
        ],
    }
}

/// How far the invisible frame reaches beyond the visible edge of `window` (left, top, right, bottom).
#[cfg(windows)]
fn invisible_insets(window: &WebviewWindow) -> Option<[i32; 4]> {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect;
    let hwnd = window.hwnd().ok()?.0 as _;
    let mut outer = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    let mut visible = outer;
    let ok = unsafe {
        GetWindowRect(hwnd, &mut outer) != 0
            && DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS as _,
                &mut visible as *mut RECT as *mut _,
                std::mem::size_of::<RECT>() as u32,
            ) == 0
    };
    ok.then(|| {
        [
            (visible.left - outer.left).max(0),
            (visible.top - outer.top).max(0),
            (outer.right - visible.right).max(0),
            (outer.bottom - visible.bottom).max(0),
        ]
    })
}

#[cfg(not(windows))]
fn invisible_insets(_window: &WebviewWindow) -> Option<[i32; 4]> {
    None
}

/// `rect` shrunk by `d` pixels on every side (never below 1x1).
pub fn inset(rect: Rect, d: u32) -> Rect {
    Rect {
        x: rect.x + d as i32,
        y: rect.y + d as i32,
        w: rect.w.saturating_sub(2 * d).max(1),
        h: rect.h.saturating_sub(2 * d).max(1),
    }
}

/// Whether `rect` shows enough of itself (a title bar's worth) inside one of the screen `areas` to be reachable.
pub fn reachable(rect: Rect, areas: &[Rect]) -> bool {
    const MIN_W: i64 = 120;
    const MIN_H: i64 = 60;
    if rect.w < 200 || rect.h < 150 {
        return false;
    }
    areas.iter().any(|a| {
        let w = (rect.x as i64 + rect.w as i64).min(a.x as i64 + a.w as i64) - (rect.x as i64).max(a.x as i64);
        let h = (rect.y as i64 + rect.h as i64).min(a.y as i64 + a.h as i64) - (rect.y as i64).max(a.y as i64);
        w >= MIN_W && h >= MIN_H
    })
}

/// The work areas of all connected monitors.
fn screen_areas(window: &WebviewWindow) -> Vec<Rect> {
    window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let work = m.work_area();
            Rect { x: work.position.x, y: work.position.y, w: work.size.width, h: work.size.height }
        })
        .collect()
}

/// Regular size, centred: the fallback when the remembered placement is unusable.
fn recentre(window: &WebviewWindow) {
    let _ = window.set_size(LogicalSize::new(REGULAR.0, REGULAR.1));
    let _ = window.center();
}

/// How the first window looked before the split, so the last one can get it back.
struct Original {
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    maximized: bool,
    fullscreen: bool,
}

struct Entry {
    label: String,
    tiled: bool,
}

struct State {
    /// The preference: a second launch opens a new window.
    multi: bool,
    /// The preference: focusing one split window brings the other split windows to the front too.
    raise_together: bool,
    /// When the split windows were last raised together (so the focus changes that causes are ignored).
    last_raise: Option<Instant>,
    /// Open windows, oldest first.
    entries: Vec<Entry>,
    /// Labels of the windows in the order they were last focused (most recent last).
    recent: Vec<String>,
    original: Option<Original>,
    /// Invisible part of a window's frame (left, top, right, bottom): Windows 10/11 add a transparent
    /// resize border that would otherwise show up as a gap between split windows.
    insets: [i32; 4],
    /// The screen area being split (the work area of the first window's monitor).
    area: Option<Rect>,
    counter: u32,
}

pub struct Windows {
    state: Mutex<State>,
    ops: Mutex<()>,
}

impl Default for Windows {
    fn default() -> Self {
        Windows {
            state: Mutex::new(State {
                multi: false,
                raise_together: true,
                last_raise: None,
                entries: vec![Entry { label: "main".into(), tiled: true }],
                recent: vec![],
                original: None,
                insets: [0; 4],
                area: None,
                counter: 0,
            }),
            ops: Mutex::new(()),
        }
    }
}

/// PDF paths waiting for a window's page to collect them (`take_launch_paths`), by window label.
#[derive(Default)]
pub struct LaunchPaths(pub Mutex<HashMap<String, Vec<String>>>);

pub fn set_prefs(app: &AppHandle, multi: bool, raise_together: bool) {
    let windows = app.state::<Windows>();
    let mut s = windows.state.lock().unwrap();
    s.multi = multi;
    s.raise_together = raise_together;
}

/// How long after a raise the focus changes it causes (un-minimising activates windows) are ignored.
const RAISE_QUIET: Duration = Duration::from_millis(600);

pub fn window_focused(app: &AppHandle, label: &str) {
    let raise = {
        let windows = app.state::<Windows>();
        let mut s = windows.state.lock().unwrap();
        s.recent.retain(|l| l != label);
        s.recent.push(label.to_owned());
        let in_split = s.entries.iter().filter(|e| e.tiled).count() >= 2 && s.entries.iter().any(|e| e.tiled && e.label == label);
        let quiet = s.last_raise.is_some_and(|t| t.elapsed() < RAISE_QUIET);
        let raise = s.raise_together && in_split && !quiet;
        if raise {
            s.last_raise = Some(Instant::now());
        }
        raise
    };
    if raise {
        raise_split(app, label);
    }
}

/// Brings the other split windows up with `label` (restoring minimised ones), then `label` itself on top
/// with focus, which un-minimising may have taken.
fn raise_group(app: &AppHandle, label: &str) {
    for other in tiled_labels(app).iter().filter(|l| *l != label) {
        let Some(window) = app.get_webview_window(other) else { continue };
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        // Raise without activating: topmost, then back to normal.
        let _ = window.set_always_on_top(true);
        let _ = window.set_always_on_top(false);
    }
    if let Some(window) = app.get_webview_window(label) {
        // Also works when Windows refuses to activate us (the launch came from Explorer).
        let _ = window.set_always_on_top(true);
        let _ = window.set_always_on_top(false);
        let _ = window.set_focus();
    }
    app.state::<Windows>().state.lock().unwrap().last_raise = Some(Instant::now());
}

fn raise_split(app: &AppHandle, label: &str) {
    let app = app.clone();
    let label = label.to_owned();
    std::thread::spawn(move || raise_group(&app, &label));
}

/// A second launch handed us `paths` (possibly none: the app was just started again).
pub fn activate(app: &AppHandle, paths: Vec<String>) {
    let app = app.clone();
    std::thread::spawn(move || {
        let windows = app.state::<Windows>();
        let _ops = windows.ops.lock().unwrap();
        let multi = windows.state.lock().unwrap().multi;
        if multi && !paths.is_empty() {
            for path in paths {
                open_new(&app, path);
            }
        } else {
            open_in_existing(&app, paths);
        }
    });
}

/// Opens each of `paths` in a new window (joining the split like a second launch in "new window" mode),
/// whatever the preference says: an update restart brings back the windows that were open.
pub fn reopen(app: &AppHandle, paths: Vec<String>) {
    let app = app.clone();
    std::thread::spawn(move || {
        let windows = app.state::<Windows>();
        let _ops = windows.ops.lock().unwrap();
        for path in paths {
            open_new(&app, path);
        }
    });
}

/// Labels of the open windows, oldest first.
pub fn open_labels(app: &AppHandle) -> Vec<String> {
    let windows = app.state::<Windows>();
    let s = windows.state.lock().unwrap();
    let labels = s.entries.iter().map(|e| e.label.clone()).filter(|l| app.get_webview_window(l).is_some()).collect();
    labels
}

/// The open window used most recently (else the oldest one).
fn most_recent(app: &AppHandle) -> Option<String> {
    let windows = app.state::<Windows>();
    let s = windows.state.lock().unwrap();
    let open = |l: &String| app.get_webview_window(l).is_some();
    let found = s.recent.iter().rev().find(|l| open(l)).or_else(|| s.entries.iter().map(|e| &e.label).find(|l| open(l))).cloned();
    found
}

/// Single-window mode: the most recently used window shows the (first) file.
fn open_in_existing(app: &AppHandle, paths: Vec<String>) {
    let Some(label) = most_recent(app) else { return };
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    if !paths.is_empty() {
        let _ = app.emit_to(label, "open-paths", paths);
    }
}

fn first_tiled(app: &AppHandle) -> Option<String> {
    let windows = app.state::<Windows>();
    let s = windows.state.lock().unwrap();
    let first = s.entries.iter().find(|e| e.tiled).map(|e| e.label.clone());
    first
}

fn tiled_labels(app: &AppHandle) -> Vec<String> {
    let windows = app.state::<Windows>();
    let s = windows.state.lock().unwrap();
    let labels = s.entries.iter().filter(|e| e.tiled).map(|e| e.label.clone()).collect();
    labels
}

/// Tells a window's page it is (no longer) fullscreen because of us.
fn tell_fullscreen(app: &AppHandle, label: &str, on: bool) {
    let _ = app.emit_to(label, "window-fullscreen", on);
}

/// The split is about to start with `label` as the only window: remember how it looks, take it out of
/// fullscreen / maximised and find the screen area to split. False when there is no screen to split.
fn begin_split(app: &AppHandle, label: &str) -> bool {
    let Some(window) = app.get_webview_window(label) else { return false };
    // A minimised window reports a position of about (-32000, -32000) and no size; bring it back first,
    // otherwise that is what the last window would be "restored" to.
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
        std::thread::sleep(Duration::from_millis(300));
    }
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let maximized = window.is_maximized().unwrap_or(false);
    if fullscreen {
        let _ = window.set_fullscreen(false);
        tell_fullscreen(app, label, false);
        std::thread::sleep(Duration::from_millis(250));
    }
    if maximized {
        let _ = window.unmaximize();
        std::thread::sleep(Duration::from_millis(150));
    }
    let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) else { return false };
    let monitor = window.current_monitor().ok().flatten().or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return false };
    let work = monitor.work_area();
    let area = Rect { x: work.position.x, y: work.position.y, w: work.size.width, h: work.size.height };
    let insets = invisible_insets(&window).unwrap_or([0; 4]);
    let windows = app.state::<Windows>();
    let mut s = windows.state.lock().unwrap();
    s.original = Some(Original { position, size, maximized, fullscreen });
    s.area = Some(area);
    s.insets = insets;
    true
}

/// Moves and sizes `window` so its visible frame fills `cell` (`insets`: the invisible border to push out of view).
fn place(window: &WebviewWindow, cell: Rect, insets: [i32; 4]) {
    if window.is_fullscreen().unwrap_or(false) {
        let _ = window.set_fullscreen(false);
    }
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    }
    let _ = window.set_min_size(Some(LogicalSize::new(SPLIT_MIN.0, SPLIT_MIN.1)));
    let [left, top, right, bottom] = insets;
    let outer_w = (cell.w as i32 + left + right).max(1) as u32;
    let outer_h = (cell.h as i32 + top + bottom).max(1) as u32;
    // set_size is the inner (client) size; take the title bar and borders off.
    let (frame_w, frame_h) = match (window.outer_size(), window.inner_size()) {
        (Ok(o), Ok(i)) => (o.width.saturating_sub(i.width), o.height.saturating_sub(i.height)),
        _ => (0, 0),
    };
    let _ = window.set_size(PhysicalSize::new(outer_w.saturating_sub(frame_w).max(1), outer_h.saturating_sub(frame_h).max(1)));
    let _ = window.set_position(PhysicalPosition::new(cell.x - left, cell.y - top));
}

fn layout(app: &AppHandle) {
    let labels = tiled_labels(app);
    let (area, insets) = {
        let windows = app.state::<Windows>();
        let s = windows.state.lock().unwrap();
        (s.area, s.insets)
    };
    let Some(area) = area else { return };
    for (label, cell) in labels.iter().zip(cells(inset(area, GAP / 2), labels.len())) {
        if let Some(window) = app.get_webview_window(label) {
            place(&window, inset(cell, GAP / 2), insets);
        }
    }
}

/// Opens `path` in a new window: in the split while there is room, otherwise at the regular size.
fn open_new(app: &AppHandle, path: String) {
    let windows = app.state::<Windows>();
    let (label, tiled, count) = {
        let mut s = windows.state.lock().unwrap();
        s.counter += 1;
        let count = s.entries.iter().filter(|e| e.tiled).count();
        (format!("win-{}", s.counter), count < MAX_TILED, count)
    };
    let mut tiled = tiled;
    if tiled && count == 1 {
        let started = match first_tiled(app) {
            Some(first) => begin_split(app, &first),
            None => false,
        };
        tiled = started;
    }

    app.state::<LaunchPaths>().0.lock().unwrap().insert(label.clone(), vec![path]);
    let built = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("pdfium.html".into()))
        .title("PDF Editor")
        .inner_size(REGULAR.0, REGULAR.1)
        .min_inner_size(NORMAL_MIN.0, NORMAL_MIN.1)
        .visible(false)
        .build();
    let window = match built {
        Ok(window) => window,
        Err(err) => {
            eprintln!("could not open a window: {err}");
            app.state::<LaunchPaths>().0.lock().unwrap().remove(&label);
            return;
        }
    };
    windows.state.lock().unwrap().entries.push(Entry { label: label.clone(), tiled });
    if tiled && count > 0 {
        layout(app);
    } else {
        let _ = window.center();
    }
    let _ = window.show();
    let _ = window.set_focus();
    // The windows already open may be minimised or behind other programs: bring the whole split forward.
    let together = windows.state.lock().unwrap().raise_together;
    if together && tiled && count > 0 {
        raise_group(app, &label);
    }
}

/// A window is gone: split the rest again, or give the last one its original size back.
pub fn window_closed(app: &AppHandle, label: &str) {
    {
        let windows = app.state::<Windows>();
        let mut s = windows.state.lock().unwrap();
        s.entries.retain(|e| e.label != label);
        s.recent.retain(|l| l != label);
    }
    app.state::<LaunchPaths>().0.lock().unwrap().remove(label);
    let app = app.clone();
    std::thread::spawn(move || {
        let windows = app.state::<Windows>();
        let _ops = windows.ops.lock().unwrap();
        let labels = tiled_labels(&app);
        match labels.len() {
            0 | 1 => {
                let original = {
                    let mut s = windows.state.lock().unwrap();
                    s.area = None;
                    s.original.take()
                };
                if let (Some(original), Some(window)) =
                    (original, labels.first().and_then(|l| app.get_webview_window(l)))
                {
                    restore(&app, &window, original);
                }
            }
            _ => layout(&app),
        }
        // The OS hands focus to some other program when a window closes; keep it in this app.
        if let Some(window) = most_recent(&app).and_then(|l| app.get_webview_window(&l)) {
            let _ = window.set_focus();
        }
    });
}

fn restore(app: &AppHandle, window: &WebviewWindow, original: Original) {
    // Whatever state the window is in (it may have been minimised or hidden while the split closed), it must
    // end up visible and on a screen.
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    let _ = window.show();
    let _ = window.set_min_size(Some(LogicalSize::new(NORMAL_MIN.0, NORMAL_MIN.1)));
    let placement = Rect {
        x: original.position.x,
        y: original.position.y,
        w: original.size.width,
        h: original.size.height,
    };
    if reachable(placement, &screen_areas(window)) {
        let _ = window.set_size(original.size);
        let _ = window.set_position(original.position);
    } else {
        recentre(window);
    }
    if original.maximized || original.fullscreen {
        // Let the new placement settle first: maximising / fullscreen remember where the window was.
        std::thread::sleep(Duration::from_millis(100));
    }
    if original.maximized {
        let _ = window.maximize();
    }
    if original.fullscreen {
        let _ = window.set_fullscreen(true);
        tell_fullscreen(app, window.label(), true);
    }
    if !original.maximized && !original.fullscreen {
        // Last check: if the window still is not on a screen, bring it back.
        std::thread::sleep(Duration::from_millis(100));
        if let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) {
            let rect = Rect { x: pos.x, y: pos.y, w: size.width, h: size.height };
            if !reachable(rect, &screen_areas(window)) {
                recentre(window);
            }
        }
    }
    let _ = window.set_focus();
}

#[cfg(test)]
mod tests {
    use super::*;

    const AREA: Rect = Rect { x: 10, y: 20, w: 1001, h: 601 };

    fn covers_area_exactly(cells: &[Rect]) -> bool {
        // Every pixel of the area belongs to exactly one cell.
        let mut hits = vec![0u8; (AREA.w * AREA.h) as usize];
        for c in cells {
            for y in c.y..c.y + c.h as i32 {
                for x in c.x..c.x + c.w as i32 {
                    let (px, py) = (x - AREA.x, y - AREA.y);
                    if px < 0 || py < 0 || px >= AREA.w as i32 || py >= AREA.h as i32 {
                        return false;
                    }
                    hits[(py as u32 * AREA.w + px as u32) as usize] += 1;
                }
            }
        }
        hits.iter().all(|&n| n == 1)
    }

    #[test]
    fn one_window_takes_the_whole_area() {
        assert_eq!(cells(AREA, 1), vec![AREA]);
    }

    #[test]
    fn two_to_four_windows_tile_the_area_without_gaps_or_overlap() {
        for n in 2..=4 {
            let c = cells(AREA, n);
            assert_eq!(c.len(), n);
            assert!(covers_area_exactly(&c), "{n} windows");
        }
    }

    #[test]
    fn gaps_between_cells() {
        let gap = 8;
        let c: Vec<Rect> = cells(inset(AREA, gap / 2), 4).into_iter().map(|r| inset(r, gap / 2)).collect();
        // left/right and top/bottom neighbours are exactly `gap` apart; the screen edge is `gap` away
        assert_eq!(c[1].x - (c[0].x + c[0].w as i32), gap as i32);
        assert_eq!(c[2].y - (c[0].y + c[0].h as i32), gap as i32);
        assert_eq!(c[0].x - AREA.x, gap as i32);
        assert_eq!(c[0].y - AREA.y, gap as i32);
        assert_eq!(inset(Rect { x: 0, y: 0, w: 3, h: 3 }, 8).w, 1);
    }

    #[test]
    fn unusable_placements_are_not_reachable() {
        let screens = [Rect { x: 0, y: 0, w: 1920, h: 1040 }, Rect { x: 1920, y: 0, w: 1280, h: 1000 }];
        let win = |x, y, w, h| Rect { x, y, w, h };
        assert!(reachable(win(100, 100, 1280, 860), &screens));
        assert!(reachable(win(1500, 100, 1280, 860), &screens)); // spans both screens
        assert!(reachable(win(-8, -8, 1936, 1056), &screens)); // maximised frame
        assert!(!reachable(win(-32000, -32000, 0, 0), &screens)); // minimised
        assert!(!reachable(win(-32000, -32000, 1280, 860), &screens));
        assert!(!reachable(win(100, 100, 0, 0), &screens));
        assert!(!reachable(win(4000, 100, 1280, 860), &screens)); // monitor unplugged
        assert!(!reachable(win(1900, 1030, 1280, 860), &screens)); // only a corner shows
    }

    #[test]
    fn layouts_by_count() {
        let two = cells(AREA, 2);
        assert_eq!((two[0].h, two[1].h), (AREA.h, AREA.h)); // side by side
        let three = cells(AREA, 3);
        assert_eq!(three[0].h, AREA.h); // left half full height
        assert_eq!(three[1].x, three[2].x); // two stacked on the right
        let four = cells(AREA, 4);
        assert_eq!((four[0].x, four[0].y), (AREA.x, AREA.y)); // first is top-left
        assert_eq!(four[1].y, AREA.y); // second top-right
        assert_eq!(four[2].x, AREA.x); // third bottom-left
    }
}
