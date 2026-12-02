//! Installed system fonts for PDFium, served over the `sysfont` protocol.
//!
//! A PDF may use a font it does not embed and address its glyphs by number (Identity-H CID fonts, as
//! Office writes them). PDFium then draws those glyph numbers from whatever font it is handed, so only
//! the real font file gives the right letters: Edge (also PDFium) borrows it from Windows, our WASM
//! PDFium has only its bundled Noto fallbacks and prints gibberish. The page asks for `index.json`
//! (normalized font name -> file number) and PDFium's font mapper fetches `/<number>` when a PDF names
//! an installed font.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use tauri::http::{header, Response, StatusCode};

struct Catalog {
    files: Vec<PathBuf>,
    /// JSON object: normalized name -> index into `files`.
    index_json: String,
}

static CATALOG: OnceLock<Catalog> = OnceLock::new();

/// Lowercase ASCII letters and digits only: "Arial Narrow Bold", "ArialNarrow-Bold" -> "arialnarrowbold".
pub fn normalize(name: &str) -> String {
    name.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_lowercase()).collect()
}

fn font_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(windir) = std::env::var_os("WINDIR") {
        dirs.push(Path::new(&windir).join("Fonts"));
    }
    // Fonts installed "for me only".
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        dirs.push(Path::new(&local).join("Microsoft").join("Windows").join("Fonts"));
    }
    if let Some(extra) = std::env::var_os("OPM_FONT_DIR") {
        dirs.push(PathBuf::from(extra));
    }
    dirs
}

fn build(dirs: &[PathBuf]) -> Catalog {
    let mut files = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else { continue };
        let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
        paths.sort();
        for path in paths {
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
            if !matches!(ext.as_str(), "ttf" | "otf" | "ttc") {
                continue;
            }
            let Some(names) = std::fs::read(&path).ok().and_then(|data| font_names(&data)) else { continue };
            let id = files.len();
            files.push(path);
            for name in names {
                let key = normalize(&name);
                // First file wins: the system folder comes before per-user fonts.
                if !key.is_empty() {
                    index.entry(key).or_insert(id);
                }
            }
        }
    }
    let index_json = serde_json::to_string(&index).unwrap_or_else(|_| "{}".into());
    Catalog { files, index_json }
}

fn catalog() -> &'static Catalog {
    CATALOG.get_or_init(|| build(&font_dirs()))
}

fn u16_at(d: &[u8], at: usize) -> Option<usize> {
    Some(u16::from_be_bytes(d.get(at..at + 2)?.try_into().ok()?) as usize)
}
fn u32_at(d: &[u8], at: usize) -> Option<usize> {
    Some(u32::from_be_bytes(d.get(at..at + 4)?.try_into().ok()?) as usize)
}

/// The names a PDF may use for the font (the first face of a collection, which is what PDFium loads
/// from a whole file): PostScript name, full name, and family + style ("Arial Narrow" + "Bold").
pub fn font_names(data: &[u8]) -> Option<Vec<String>> {
    let font = if data.get(0..4)? == b"ttcf" { u32_at(data, 12)? } else { 0 };
    let tables = u16_at(data, font + 4)?;
    let name_table = (0..tables).find_map(|i| {
        let rec = font + 12 + i * 16;
        (data.get(rec..rec + 4)? == b"name").then(|| u32_at(data, rec + 8))?
    })?;
    let count = u16_at(data, name_table + 2)?;
    let strings = name_table + u16_at(data, name_table + 4)?;
    let mut by_id: HashMap<usize, String> = HashMap::new();
    for i in 0..count {
        let rec = name_table + 6 + i * 12;
        let (platform, encoding, language) = (u16_at(data, rec)?, u16_at(data, rec + 2)?, u16_at(data, rec + 4)?);
        let (id, len, off) = (u16_at(data, rec + 6)?, u16_at(data, rec + 8)?, u16_at(data, rec + 10)?);
        if !matches!(id, 1 | 2 | 4 | 6 | 16 | 17) {
            continue;
        }
        let Some(raw) = data.get(strings + off..strings + off + len) else { continue };
        let text = match platform {
            // Windows, Unicode: UTF-16BE. Prefer English (US) names; take any language if that is all.
            3 if encoding == 1 || encoding == 0 => {
                let units: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
                if language != 0x409 && by_id.contains_key(&id) {
                    continue;
                }
                String::from_utf16_lossy(&units)
            }
            // Macintosh Roman: names are plain ASCII in practice.
            1 if encoding == 0 && !by_id.contains_key(&id) => String::from_utf8_lossy(raw).into_owned(),
            _ => continue,
        };
        by_id.insert(id, text);
    }
    let mut names = Vec::new();
    for id in [6, 4] {
        if let Some(n) = by_id.get(&id) {
            names.push(n.clone());
        }
    }
    // Typographic family/style (16/17) when present, else the legacy ones (1/2).
    for (fam, sub) in [(16, 17), (1, 2)] {
        if let Some(family) = by_id.get(&fam) {
            let style = by_id.get(&sub).map(String::as_str).unwrap_or("Regular");
            names.push(format!("{family} {style}"));
            if style.eq_ignore_ascii_case("regular") {
                names.push(family.clone());
            }
        }
    }
    (!names.is_empty()).then_some(names)
}

/// `sysfont://localhost/index.json` or `sysfont://localhost/<n>` (on Windows: http://sysfont.localhost/...).
pub fn respond(path: &str) -> Response<Vec<u8>> {
    let cat = catalog();
    let reply = |status: StatusCode, kind: &str, body: Vec<u8>| {
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, kind)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(body)
            .unwrap()
    };
    let path = path.trim_start_matches('/');
    if path == "index.json" {
        return reply(StatusCode::OK, "application/json", cat.index_json.clone().into_bytes());
    }
    // Only files from the catalog, by number: the protocol never reads a path it was given.
    match path.parse::<usize>().ok().and_then(|n| cat.files.get(n)).and_then(|p| std::fs::read(p).ok()) {
        Some(bytes) => reply(StatusCode::OK, "font/ttf", bytes),
        None => reply(StatusCode::NOT_FOUND, "text/plain", Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs against the Windows fonts when WSL can see them (skipped otherwise).
    #[test]
    fn indexes_windows_fonts() {
        let dir = PathBuf::from("/mnt/c/Windows/Fonts");
        if !dir.is_dir() {
            return;
        }
        let cat = build(&[dir]);
        let index: HashMap<String, usize> = serde_json::from_str(&cat.index_json).unwrap();
        let file = |key: &str| index.get(key).map(|&n| cat.files[n].file_name().unwrap().to_string_lossy().to_uppercase());
        assert_eq!(file("arialnarrowbold").as_deref(), Some("ARIALNB.TTF"));
        assert_eq!(file("arialnarrow").as_deref(), Some("ARIALN.TTF"));
        assert_eq!(file("arialmt").as_deref(), Some("ARIAL.TTF"));
        assert_eq!(file("arialboldmt").as_deref(), Some("ARIALBD.TTF"));
        assert_eq!(file("centurygothic").as_deref(), Some("GOTHIC.TTF"));
    }
}
