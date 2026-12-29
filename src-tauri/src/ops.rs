//! 檔案操作：把選中的照片（連同配對的 RAW/JPEG 與 .xmp 附屬檔）複製或移動到其他資料夾。
//! 絕不覆蓋既有檔案：目標已存在時整組加上 _1、_2… 後綴，讓配對關係維持一致。

use crate::scan::Item;
use serde::Serialize;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

#[derive(Serialize, Default)]
pub struct TransferResult {
    pub done: usize,
    pub failed: Vec<String>,
    /// 產生的檔案（給「在 Finder 中顯示」選取用）
    pub files: Vec<String>,
    /// 移到垃圾桶的檔案：[原本的路徑, 在垃圾桶裡的路徑]（給「復原」放回原處用；Windows 不需要第二個，留空）
    pub trashed: Vec<[String; 2]>,
}

/// 文字檔的附屬檔（notes.txt.xmp）：回傳它所屬檔案在 files 裡的位置
fn text_sidecar_owner(files: &[PathBuf], p: &Path) -> Option<usize> {
    if !p.extension().is_some_and(|e| e.eq_ignore_ascii_case("xmp")) {
        return None;
    }
    let stem = p.file_stem()?.to_string_lossy().to_lowercase();
    files.iter().position(|q| q.file_name().is_some_and(|n| n.to_string_lossy().to_lowercase() == stem))
}

fn target_names(files: &[PathBuf], dest: &Path) -> Vec<PathBuf> {
    let mut n = 0;
    loop {
        let mut names: Vec<PathBuf> = files
            .iter()
            .map(|p| {
                let stem = p.file_stem().unwrap_or_default().to_string_lossy();
                let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
                if n == 0 { dest.join(format!("{stem}{ext}")) } else { dest.join(format!("{stem}_{n}{ext}")) }
            })
            .collect();
        // 文字檔的附屬檔跟著文字檔的新名稱（notes_1.txt → notes_1.txt.xmp）
        for (i, p) in files.iter().enumerate() {
            if let Some(o) = text_sidecar_owner(files, p) {
                let owner = names[o].file_name().unwrap_or_default().to_string_lossy().into_owned();
                names[i] = dest.join(format!("{owner}.xmp"));
            }
        }
        if names.iter().all(|p| !p.exists()) {
            return names;
        }
        n += 1;
    }
}

fn copy_preserving(src: &Path, dst: &Path) -> io::Result<()> {
    fs::copy(src, dst)?;
    if let Ok(md) = fs::metadata(src) {
        let _ = filetime::set_file_mtime(dst, filetime::FileTime::from_last_modification_time(&md));
    }
    Ok(())
}

fn move_file(src: &Path, dst: &Path) -> io::Result<()> {
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        // 跨磁碟時 rename 會失敗，改成複製後刪除
        Err(_) => {
            copy_preserving(src, dst)?;
            fs::remove_file(src)
        }
    }
}

/// 把項目（含配對的 RAW/JPEG 與 .xmp 附屬檔）移到系統垃圾桶，可從垃圾桶復原。
///
/// macOS 先用系統 API（NSFileManager，不需額外權限）；若因隱私權保護（例如「桌面」「文件」
/// 資料夾）被拒絕，改請 Finder 代為移到垃圾桶（第一次會詢問是否允許控制 Finder）。
pub fn trash_items(items: &[&Item]) -> TransferResult {
    let mut res = TransferResult::default();
    #[allow(unused_mut)]
    let mut retry: Vec<(&Item, Vec<PathBuf>, String)> = Vec::new();
    for it in items {
        let paths: Vec<PathBuf> = it.all_paths().into_iter().filter(|p| p.exists()).collect();
        if paths.is_empty() {
            res.done += 1; // 檔案已經不在了，視同已刪除
            continue;
        }
        let mut err: Option<String> = None;
        for p in &paths {
            match trash_one(p) {
                Ok(at) => res.trashed.push([p.to_string_lossy().into_owned(), at]),
                Err(e) => {
                    err = Some(e);
                    break;
                }
            }
        }
        match err {
            None => res.done += 1,
            Some(e) => {
                // 部分檔案可能已經移走，只重試還在的
                let left: Vec<PathBuf> = paths.into_iter().filter(|p| p.exists()).collect();
                if left.is_empty() {
                    res.done += 1;
                } else {
                    retry.push((it, left, e));
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    if !retry.is_empty() {
        // 一次交給 Finder，只會跳一次權限詢問、速度也快
        let all: Vec<PathBuf> = retry.iter().flat_map(|(_, p, _)| p.clone()).collect();
        let (batch_ok, at) = finder_trash(&all);
        for (p, a) in all.iter().zip(at) {
            if !p.exists() {
                res.trashed.push([p.to_string_lossy().into_owned(), a]);
            }
        }
        let mut still = Vec::new();
        for (it, paths, e) in retry {
            let left: Vec<PathBuf> = paths.into_iter().filter(|p| p.exists()).collect();
            if left.is_empty() {
                res.done += 1;
            } else if !batch_ok {
                let (ok, at) = finder_trash(&left);
                for (p, a) in left.iter().zip(at) {
                    if !p.exists() {
                        res.trashed.push([p.to_string_lossy().into_owned(), a]);
                    }
                }
                if ok && left.iter().all(|p| !p.exists()) {
                    res.done += 1;
                } else {
                    still.push((it, format!("{e}；Finder 也無法移到垃圾桶")));
                }
            } else {
                still.push((it, e));
            }
        }
        for (it, e) in still {
            res.failed.push(format!("{}：{}", it.name, friendly_trash_error(&e)));
        }
        return res;
    }
    for (it, _, e) in retry {
        res.failed.push(format!("{}：{}", it.name, friendly_trash_error(&e)));
    }
    res
}

/// 把一個檔案移到垃圾桶，回傳它在垃圾桶裡的路徑（macOS；其他系統回傳空字串，復原時再從垃圾桶清單找）
#[cfg(target_os = "macos")]
fn trash_one(p: &Path) -> Result<String, String> {
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let url = NSURL::fileURLWithPath(&NSString::from_str(&p.to_string_lossy()));
    let mut out = None;
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&url, Some(&mut out))
        .map_err(|e| format!("While deleting '{}', `trashItemAtURL` failed: {e}", p.display()))?;
    Ok(out.and_then(|u| u.path()).map(|s| s.to_string()).unwrap_or_default())
}
#[cfg(not(target_os = "macos"))]
fn trash_one(p: &Path) -> Result<String, String> {
    trash::delete(p).map(|_| String::new()).map_err(|e| e.to_string())
}

/// 請 Finder 把檔案移到垃圾桶（受保護的資料夾用）。回傳是否成功，以及每個檔案在垃圾桶裡的路徑（拿不到就是空字串）
#[cfg(target_os = "macos")]
fn finder_trash(paths: &[PathBuf]) -> (bool, Vec<String>) {
    let list = paths
        .iter()
        .map(|p| format!("\"{}\"", p.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"")))
        .collect::<Vec<_>>()
        .join(", ");
    let script = format!(
        "set out to {{}}\ntell application \"Finder\"\nrepeat with p in {{{list}}}\ntry\nset r to delete (POSIX file (contents of p) as alias)\nset end of out to POSIX path of (r as alias)\non error\nset end of out to \"\"\nend try\nend repeat\nend tell\nset AppleScript's text item delimiters to linefeed\nreturn out as text"
    );
    match std::process::Command::new("osascript").arg("-e").arg(script).output() {
        Ok(o) if o.status.success() => {
            let text = String::from_utf8_lossy(&o.stdout);
            let mut v: Vec<String> = text.trim_end_matches('\n').split('\n').map(|s| s.to_string()).collect();
            v.resize(paths.len(), String::new());
            (true, v)
        }
        _ => (false, vec![String::new(); paths.len()]),
    }
}

/// 復原刪除：把垃圾桶裡的檔案放回原處。原處已經有同名檔案就不覆蓋
pub fn restore_trashed(pairs: &[[String; 2]]) -> TransferResult {
    let mut res = TransferResult::default();
    let mut todo: Vec<&[String; 2]> = Vec::new();
    for pr in pairs {
        let orig = Path::new(&pr[0]);
        if orig.exists() {
            res.failed.push(format!("{}：原來的位置已經有同名檔案", file_name(orig)));
        } else {
            todo.push(pr);
        }
    }
    #[cfg(target_os = "macos")]
    for pr in todo {
        let (orig, at) = (Path::new(&pr[0]), Path::new(&pr[1]));
        if pr[1].is_empty() || !at.exists() {
            res.failed.push(format!("{}：在垃圾桶裡找不到（可能已經清空），請到垃圾桶手動放回", file_name(orig)));
            continue;
        }
        if let Some(d) = orig.parent() {
            let _ = fs::create_dir_all(d);
        }
        match fs::rename(at, orig).or_else(|_| finder_move_back(at, orig)) {
            Ok(()) => {
                res.done += 1;
                res.files.push(pr[0].clone());
            }
            Err(e) => res.failed.push(format!("{}：{e}", file_name(orig))),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let listed = match trash::os_limited::list() {
            Ok(l) => l,
            Err(e) => {
                for pr in todo {
                    res.failed.push(format!("{}：讀不到垃圾桶（{e}）", file_name(Path::new(&pr[0]))));
                }
                return res;
            }
        };
        let mut pick = Vec::new();
        for pr in todo {
            let orig = PathBuf::from(&pr[0]);
            // 同一個位置刪過好幾次：放回最近刪掉的那一個
            let hit = listed
                .iter()
                .filter(|t| t.original_path() == orig)
                .max_by_key(|t| t.time_deleted)
                .cloned();
            match hit {
                Some(t) => {
                    pick.push(t);
                    res.files.push(pr[0].clone());
                }
                None => res.failed.push(format!("{}：在垃圾桶裡找不到（可能已經清空），請到垃圾桶手動放回", file_name(&orig))),
            }
        }
        let n = pick.len();
        match trash::os_limited::restore_all(pick) {
            Ok(()) => res.done += n,
            Err(e) => {
                res.files.clear();
                res.failed.push(format!("放回原處失敗：{e}"));
            }
        }
    }
    res
}

#[cfg(target_os = "macos")]
fn finder_move_back(at: &Path, orig: &Path) -> io::Result<()> {
    let q = |p: &Path| p.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
    let dir = orig.parent().unwrap_or(Path::new("/"));
    let script = format!(
        "tell application \"Finder\"\nset r to move (POSIX file \"{}\" as alias) to (POSIX file \"{}\" as alias)\nreturn POSIX path of (r as alias)\nend tell",
        q(at),
        q(dir)
    );
    let o = std::process::Command::new("osascript").arg("-e").arg(script).output()?;
    if !o.status.success() {
        return Err(io::Error::other(format!("Finder 無法放回：{}", String::from_utf8_lossy(&o.stderr).trim())));
    }
    // Finder 放回來時用的是垃圾桶裡的名字（同名時垃圾桶會改名），改回原來的檔名
    let back = PathBuf::from(String::from_utf8_lossy(&o.stdout).trim().trim_end_matches('/'));
    if back != orig && back.exists() {
        fs::rename(&back, orig)?;
    }
    Ok(())
}

fn file_name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn friendly_trash_error(e: &str) -> String {
    let lower = e.to_lowercase();
    if lower.contains("permission") || lower.contains("not permitted") || lower.contains("-1743") || lower.contains("not authorized") {
        "沒有權限".into()
    } else {
        e.chars().take(160).collect()
    }
}

pub fn transfer(items: &[&Item], dest: &Path, mv: bool, bake: bool) -> TransferResult {
    transfer_ex(items, dest, mv, bake, false)
}

/// dup = true：複製到同一個資料夾時另存一份（檔名加 _1、_2，用於 ⌘V 貼上）
pub fn transfer_ex(items: &[&Item], dest: &Path, mv: bool, bake: bool, dup: bool) -> TransferResult {
    let mut res = TransferResult::default();
    if let Err(e) = fs::create_dir_all(dest) {
        res.failed.push(format!("{}：{e}", dest.display()));
        return res;
    }
    for it in items {
        let files = it.all_paths();
        let targets = target_names(&files, dest);
        // 有調整的 JPEG / 一般影像：在目的地輸出「已套用調整」的新檔案
        let baked = bake && crate::bake::needs_bake(it);
        let disp = it.display().path.clone();
        let mut ok = true;
        for (src, dst) in files.iter().zip(&targets) {
            if src.parent() == Some(dest) && !mv && !dup {
                continue;
            }
            let r = if baked && *src == disp {
                crate::bake::bake_to(it, dst).map(|_| ()).map_err(|e| io::Error::other(format!("{e:#}")))
            } else if mv {
                move_file(src, dst)
            } else {
                copy_preserving(src, dst)
            };
            if let Err(e) = r {
                ok = false;
                res.failed.push(format!("{}：{e}", src.display()));
            }
        }
        if baked && ok {
            // RAW+JPEG：JPEG 已套用調整，附屬檔裡的調整設定移除（RAW 維持原樣），避免重複套用
            if let Some(sc) = files.iter().zip(&targets).find(|(s, _)| s.extension().is_some_and(|e| e.eq_ignore_ascii_case("xmp"))) {
                crate::bake::strip_sidecar(sc.1);
            }
            // 移動：原本未調整的檔案移到垃圾桶（可以從垃圾桶救回）
            if mv && disp.parent() != Some(dest) {
                if let Err(e) = trash_paths(std::slice::from_ref(&disp)) {
                    res.failed.push(format!("{}：已輸出調整後的照片，但原檔無法移到垃圾桶（{e}）", disp.display()));
                }
            }
        }
        if ok {
            res.done += 1;
            if let Some((_, dst)) = files.iter().zip(&targets).find(|(s, _)| **s == disp) {
                res.files.push(dst.to_string_lossy().into_owned());
            }
        }
    }
    res
}

/// 從 Finder 拷貝來的檔案 / 資料夾：原樣複製到 dest（同名時加 _1、_2）
pub fn copy_plain(paths: &[PathBuf], dest: &Path) -> TransferResult {
    let mut res = TransferResult::default();
    for p in paths {
        let mut last: Option<PathBuf> = None;
        let r = if p.is_dir() {
            let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
            let mut dst = dest.join(&name);
            let mut n = 1;
            while dst.exists() {
                dst = dest.join(format!("{name}_{n}"));
                n += 1;
            }
            if dest.starts_with(p) {
                Err(io::Error::other("不能把資料夾貼到它自己裡面"))
            } else {
                copy_dir(p, &dst).map(|_| last = Some(dst))
            }
        } else {
            let dst = target_names(std::slice::from_ref(p), dest).remove(0);
            copy_preserving(p, &dst).map(|_| last = Some(dst))
        };
        match r {
            Ok(()) => {
                res.done += 1;
                if let Some(d) = last.take() {
                    res.files.push(d.to_string_lossy().into_owned());
                }
            }
            Err(e) => res.failed.push(format!("{}：{e}", p.display())),
        }
    }
    res
}

/// 從外面（Finder / 檔案總管）拖進來的檔案或資料夾：移到目標資料夾（同名自動加編號）。
/// 同一個磁碟直接改路徑；不同磁碟（外接硬碟、隨身碟）先拷貝、確認成功後才刪除原本的
pub fn move_plain(paths: &[PathBuf], dest: &Path) -> TransferResult {
    let mut res = TransferResult::default();
    for p in paths {
        if p.parent() == Some(dest) {
            res.failed.push(format!("{}：已經在這個資料夾裡", p.display()));
            continue;
        }
        let r = if p.is_dir() {
            let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
            let mut dst = dest.join(&name);
            let mut n = 1;
            while dst.exists() {
                dst = dest.join(format!("{name}_{n}"));
                n += 1;
            }
            if dest.starts_with(p) {
                Err(io::Error::other("不能把資料夾移到它自己裡面"))
            } else {
                fs::rename(p, &dst)
                    .or_else(|_| copy_dir(p, &dst).and_then(|_| fs::remove_dir_all(p)))
                    .map(|_| dst)
            }
        } else {
            let dst = target_names(std::slice::from_ref(p), dest).remove(0);
            fs::rename(p, &dst)
                .or_else(|_| copy_preserving(p, &dst).and_then(|_| fs::remove_file(p)))
                .map(|_| dst)
        };
        match r {
            Ok(d) => {
                res.done += 1;
                res.files.push(d.to_string_lossy().into_owned());
            }
            Err(e) => res.failed.push(format!("{}：{e}", p.display())),
        }
    }
    res
}

fn copy_dir(src: &Path, dst: &Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for e in fs::read_dir(src)? {
        let e = e?;
        let to = dst.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &to)?;
        } else {
            copy_preserving(&e.path(), &to)?;
        }
    }
    Ok(())
}

/// 把整個資料夾（連同裡面的檔案）移到垃圾桶
/// 回傳 [原本的路徑, 在垃圾桶裡的路徑]，給「復原」放回原處用
pub fn trash_folder(path: &Path) -> Result<Vec<[String; 2]>, String> {
    if !path.is_dir() {
        return Err("找不到這個資料夾".into());
    }
    let orig = path.to_string_lossy().into_owned();
    match trash_one(path) {
        Ok(at) => Ok(vec![[orig, at]]),
        #[allow(unused_variables)]
        Err(e) => {
            #[cfg(target_os = "macos")]
            {
                let (ok, at) = finder_trash(&[path.to_path_buf()]);
                if ok && !path.exists() {
                    return Ok(vec![[orig, at.into_iter().next().unwrap_or_default()]]);
                }
            }
            Err(friendly_trash_error(&e))
        }
    }
}

/// 把檔案移到垃圾桶（macOS 被隱私權保護擋下時改請 Finder 代勞）
fn trash_paths(paths: &[PathBuf]) -> Result<(), String> {
    #[allow(unused_mut)]
    let mut ctx = trash::TrashContext::default();
    #[cfg(target_os = "macos")]
    {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        ctx.set_delete_method(DeleteMethod::NsFileManager);
    }
    match ctx.delete_all(paths) {
        Ok(()) => Ok(()),
        #[allow(unused_variables)]
        Err(e) => {
            #[cfg(target_os = "macos")]
            {
                use trash::macos::{DeleteMethod, TrashContextExtMacos};
                let left: Vec<PathBuf> = paths.iter().filter(|p| p.exists()).cloned().collect();
                let mut finder = trash::TrashContext::default();
                finder.set_delete_method(DeleteMethod::Finder);
                return finder.delete_all(&left).map_err(|e2| friendly_trash_error(&format!("{e}；{e2}")));
            }
            #[allow(unreachable_code)]
            Err(friendly_trash_error(&e.to_string()))
        }
    }
}

// ---------------------------------------------------------------- 重新命名（單張 / 批次）

pub enum RenameMode {
    /// 在相同資料夾中重新命名
    InPlace,
    /// 改名並移到其他資料夾
    Move(PathBuf),
    /// 改名並拷貝到其他資料夾（原檔不動）
    Copy(PathBuf),
}

fn new_path(dir: &Path, src: &Path, stem: &str) -> PathBuf {
    // 文字檔的附屬檔：notes.txt.xmp → 新名.txt.xmp
    if src.extension().is_some_and(|e| e.eq_ignore_ascii_case("xmp")) {
        if let Some(inner) = src.file_stem().map(Path::new).and_then(|s| s.extension()) {
            let ie = inner.to_string_lossy().to_lowercase();
            if crate::text::TEXT_EXTS.contains(&ie.as_str()) || crate::video::VIDEO_EXTS.contains(&ie.as_str()) {
                return dir.join(format!("{stem}.{}.xmp", inner.to_string_lossy()));
            }
        }
    }
    match src.extension() {
        Some(e) => dir.join(format!("{stem}.{}", e.to_string_lossy())),
        None => dir.join(stem),
    }
}

fn lower(p: &Path) -> String {
    p.to_string_lossy().to_lowercase()
}

/// 在 XMP 記錄原始檔名：JPEG 寫進檔案內；RAW 寫在附屬檔（沒有就建立）
fn preserve_names(it: &Item) -> io::Result<()> {
    use crate::scan::Class;
    if let Some(raw) = it.raw() {
        crate::xmp::preserve_name_sidecar(&it.sidecar_path(), &raw.name)?;
    }
    for f in it.files.iter().filter(|f| f.class == Class::Jpeg) {
        crate::xmp::preserve_name_jpeg(&f.path, &f.name)?;
    }
    Ok(())
}

/// 批次重新命名。`items` = (項目, 新的主檔名，不含副檔名)。
/// 配對的 RAW / JPEG 與 .xmp 附屬檔使用相同的新檔名，副檔名維持原樣。
/// 在相同資料夾改名時：先全部檢查，有任何衝突就完全不動；
/// 再分兩階段（先改成暫存名稱、再改成新名稱），名稱互換也不會出錯，失敗時還原。
pub fn batch_rename(
    items: &[(&Item, String)],
    mode: &RenameMode,
    preserve: bool,
    cache: &crate::cache::Cache,
    bake: bool,
) -> TransferResult {
    let mut res = TransferResult::default();
    if preserve {
        for (it, _) in items {
            if let Err(e) = preserve_names(it) {
                res.failed.push(format!("{}：無法寫入原始檔名（{e}）", it.name));
            }
        }
        if !res.failed.is_empty() {
            return res;
        }
    }

    match mode {
        RenameMode::InPlace => {
            let mut plan: Vec<(PathBuf, PathBuf)> = Vec::new();
            for (it, stem) in items {
                for src in it.all_paths() {
                    let dir = src.parent().unwrap_or(Path::new(".")).to_path_buf();
                    let dst = new_path(&dir, &src, stem);
                    if dst != src {
                        plan.push((src, dst));
                    }
                }
            }
            // 檢查：新檔名不能重複，也不能撞到不在這次改名範圍內的既有檔案
            let srcs: std::collections::HashSet<String> = plan.iter().map(|(s, _)| lower(s)).collect();
            let mut seen = std::collections::HashSet::new();
            for (_, dst) in &plan {
                let name = dst.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                if !seen.insert(lower(dst)) {
                    res.failed.push(format!("新檔名重複：{name}"));
                } else if dst.exists() && !srcs.contains(&lower(dst)) {
                    res.failed.push(format!("已有同名檔案：{name}"));
                }
            }
            if !res.failed.is_empty() {
                return res;
            }
            // 第一階段：改成暫存名稱
            let mut temps: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::new();
            for (i, (src, dst)) in plan.iter().enumerate() {
                let tmp = src.with_file_name(format!(
                    ".ps-rename-{i}-{}",
                    src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
                ));
                if let Err(e) = fs::rename(src, &tmp) {
                    for (s, _, t) in temps.iter().rev() {
                        let _ = fs::rename(t, s);
                    }
                    res.failed.push(format!("{}：{e}", src.display()));
                    return res;
                }
                temps.push((src.clone(), dst.clone(), tmp));
            }
            // 第二階段：改成新名稱
            for (k, (src, dst, tmp)) in temps.iter().enumerate() {
                if let Err(e) = fs::rename(tmp, dst) {
                    res.failed.push(format!("{}：{e}", dst.display()));
                    // 還原：已完成的改回原名，其餘從暫存名稱改回
                    for (s, d, _) in &temps[..k] {
                        let _ = fs::rename(d, s);
                    }
                    for (s, _, t) in &temps[k..] {
                        let _ = fs::rename(t, s);
                    }
                    return res;
                }
                cache.rename_path(&src.to_string_lossy(), &dst.to_string_lossy());
            }
            res.done = items.len();
        }
        RenameMode::Move(dest) | RenameMode::Copy(dest) => {
            let mv = matches!(mode, RenameMode::Move(_));
            if let Err(e) = fs::create_dir_all(dest) {
                res.failed.push(format!("{}：{e}", dest.display()));
                return res;
            }
            for (it, stem) in items {
                let pairs: Vec<(PathBuf, PathBuf)> =
                    it.all_paths().into_iter().map(|src| { let d = new_path(dest, &src, stem); (src, d) }).collect();
                if let Some((_, d)) = pairs.iter().find(|(_, d)| d.exists()) {
                    res.failed.push(format!("{}：目的地已有同名檔案 {}", it.name, d.display()));
                    continue;
                }
                // 有調整的 JPEG / 一般影像：目的地輸出已套用調整的檔案（與複製 / 移動相同）
                let baked = bake && crate::bake::needs_bake(it);
                let disp = it.display().path.clone();
                let mut ok = true;
                for (src, dst) in &pairs {
                    let r = if baked && *src == disp {
                        crate::bake::bake_to(it, dst).map(|_| ()).map_err(|e| io::Error::other(format!("{e:#}")))
                    } else if mv {
                        move_file(src, dst).map(|_| cache.rename_path(&src.to_string_lossy(), &dst.to_string_lossy()))
                    } else {
                        copy_preserving(src, dst)
                    };
                    if let Err(e) = r {
                        ok = false;
                        res.failed.push(format!("{}：{e}", src.display()));
                    }
                }
                if baked && ok {
                    if let Some((_, d)) = pairs.iter().find(|(s, _)| s.extension().is_some_and(|e| e.eq_ignore_ascii_case("xmp"))) {
                        crate::bake::strip_sidecar(d);
                    }
                    if mv {
                        if let Err(e) = trash_paths(std::slice::from_ref(&disp)) {
                            res.failed.push(format!("{}：已輸出調整後的照片，但原檔無法移到垃圾桶（{e}）", disp.display()));
                        }
                    }
                }
                if ok {
                    res.done += 1;
                    if let Some((_, d)) = pairs.iter().find(|(s, _)| *s == disp) {
                        res.files.push(d.to_string_lossy().into_owned());
                    }
                }
            }
        }
    }
    res
}

/// 在 Finder 中顯示並選取多個檔案（Windows：選取第一個）
pub fn reveal_many(paths: &[PathBuf]) -> io::Result<()> {
    let paths: Vec<&PathBuf> = paths.iter().filter(|p| p.exists()).take(300).collect();
    let Some(first) = paths.first() else { return Err(io::Error::other("找不到檔案")) };
    #[cfg(target_os = "macos")]
    {
        if paths.len() == 1 {
            return reveal(first);
        }
        // open -R 只會選取其中一個；改用系統的 NSWorkspace（與 Finder「顯示原始項目」相同），
        // 一次選取全部，不需要「控制 Finder」的權限
        let js = "function run(argv){ObjC.import('AppKit');var a=[];\
for(var i=0;i<argv.length;i++)a.push($.NSURL.fileURLWithPath(argv[i]));\
$.NSWorkspace.sharedWorkspace.activateFileViewerSelectingURLs($(a));return 'ok';}";
        let ok = std::process::Command::new("osascript").args(["-l", "JavaScript", "-e", js]).args(&paths).status().is_ok_and(|s| s.success());
        return if ok { Ok(()) } else { reveal(first) };
    }
    #[allow(unreachable_code)]
    reveal(first)
}

/// 在 Finder（Windows：檔案總管）中顯示並選取檔案
pub fn reveal(path: &Path) -> io::Result<()> {
    use std::process::Command;
    #[cfg(target_os = "macos")]
    let status = Command::new("open").arg("-R").arg(path).status()?;
    #[cfg(target_os = "windows")]
    let status = Command::new("explorer").arg(format!("/select,{}", path.display())).status()?;
    #[cfg(all(unix, not(target_os = "macos")))]
    let status = Command::new("xdg-open").arg(path.parent().unwrap_or(path)).status()?;
    if status.success() || cfg!(target_os = "windows") {
        Ok(())
    } else {
        Err(io::Error::other(format!("無法開啟（{status}）")))
    }
}

#[cfg(test)]
mod rename_tests {
    use super::*;

    #[test]
    fn swaps_pairs_and_rejects_conflicts() {
        let dir = std::env::temp_dir().join(format!("ps-ren-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for n in ["A.CR2", "A.JPG", "A.xmp", "B.jpg", "C.jpg"] {
            fs::write(dir.join(n), n).unwrap();
        }
        let cache = crate::cache::Cache::open(&dir.join("cache")).unwrap();
        let (items, _) = crate::scan::scan_dir(&dir).unwrap();
        let by = |n: &str| items.iter().find(|i| i.name == n).unwrap();
        // 衝突：B 改成 C（C 不在改名範圍）→ 完全不動
        let r = batch_rename(&[(by("B"), "C".into())], &RenameMode::InPlace, false, &cache, true);
        assert_eq!(r.done, 0);
        assert!(r.failed[0].contains("已有同名檔案"));
        assert!(dir.join("B.jpg").exists());
        // 互換：A ↔ B（A 是 RAW+JPEG 配對含附屬檔）
        let r = batch_rename(&[(by("A"), "B".into()), (by("B"), "A".into())], &RenameMode::InPlace, false, &cache, true);
        assert_eq!((r.done, r.failed.len()), (2, 0), "{:?}", r.failed);
        assert_eq!(fs::read_to_string(dir.join("B.CR2")).unwrap(), "A.CR2");
        assert_eq!(fs::read_to_string(dir.join("B.JPG")).unwrap(), "A.JPG");
        assert_eq!(fs::read_to_string(dir.join("B.xmp")).unwrap(), "A.xmp");
        assert_eq!(fs::read_to_string(dir.join("A.jpg")).unwrap(), "B.jpg");
        assert!(fs::read_dir(&dir).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().starts_with(".ps-rename")));
        fs::remove_dir_all(&dir).unwrap();
    }
}

/// 用系統的檔案管理員開啟資料夾（macOS：Finder）
pub fn open_dir(dir: &Path) -> io::Result<()> {
    if !dir.is_dir() {
        return Err(io::Error::new(io::ErrorKind::NotFound, "找不到這個資料夾"));
    }
    open_with_system(dir.as_os_str())
}

/// 用預設瀏覽器開啟小日子寫真館網站（固定網址，不接受其他網址）
pub fn open_website() -> io::Result<()> {
    open_url(crate::WEBSITE)
}

/// 用預設瀏覽器開啟網址（呼叫端只會傳入程式內建、固定的網址）
pub fn open_url(url: &str) -> io::Result<()> {
    open_with_system(std::ffi::OsStr::new(url))
}

/// 用系統預設的程式開啟檔案（影片 → QuickTime Player 等）
pub fn open_file(path: &Path) -> io::Result<()> {
    open_with_system(path.as_os_str())
}

fn open_with_system(target: &std::ffi::OsStr) -> io::Result<()> {
    use std::process::Command;
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "start", ""]);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = Command::new("xdg-open");
    cmd.arg(target).spawn().map(|_| ())
}

#[cfg(test)]
mod transfer_bake_tests {
    use super::*;
    use crate::edit::Params;
    use crate::xmp;
    use image::{DynamicImage, RgbImage};

    fn jpg(path: &Path, v: u8) {
        let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(64, 48, image::Rgb([v, v, v])));
        fs::write(path, crate::render::encode_jpeg(&img, 95).unwrap()).unwrap();
    }

    #[test]
    fn copy_and_move_apply_edits() {
        let dir = std::env::temp_dir().join(format!("transfer-bake-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let (src, out_c, out_m) = (dir.join("src"), dir.join("copy"), dir.join("move"));
        fs::create_dir_all(&src).unwrap();
        jpg(&src.join("E.jpg"), 80); // 有調整
        jpg(&src.join("P.jpg"), 80); // 沒調整
        jpg(&src.join("R.JPG"), 80); // RAW+JPEG 配對、有調整
        fs::write(src.join("R.NEF"), b"fake raw").unwrap();
        let p = Params { exposure: 1.0, ..Default::default() };
        xmp::update_jpeg_props(&src.join("E.jpg"), &p.xmp_props()).unwrap();
        xmp::update_jpeg_props(&src.join("R.JPG"), &p.xmp_props()).unwrap();
        xmp::update_props(&src.join("R.xmp"), &p.xmp_props()).unwrap();
        let (items, _) = crate::scan::scan_dir(&src).unwrap();
        let refs: Vec<&Item> = items.iter().collect();

        // 複製：E、R 輸出變亮的 JPEG，P 原樣；RAW 原樣、附屬檔的調整移除；原檔都還在
        let r = transfer(&refs, &out_c, false, true);
        assert_eq!(r.done, 3, "{:?}", r.failed);
        let bright = |p: &Path| image::open(p).unwrap().to_rgb8().get_pixel(5, 5)[0];
        assert!(bright(&out_c.join("E.jpg")) > 110);
        assert!(bright(&out_c.join("R.JPG")) > 110);
        assert!(bright(&out_c.join("P.jpg")) < 90);
        assert_eq!(fs::read(out_c.join("R.NEF")).unwrap(), b"fake raw");
        assert!(!fs::read_to_string(out_c.join("R.xmp")).unwrap().contains("sd:"));
        assert!(xmp::read_jpeg_xml(&out_c.join("E.jpg")).map_or(true, |x| !x.contains("sd:")));
        assert!(src.join("E.jpg").exists() && src.join("R.NEF").exists());
        // 目的地的照片不會被重複套用調整
        let (copied, _) = crate::scan::scan_dir(&out_c).unwrap();
        assert!(copied.iter().all(|i| crate::edit::load(i).is_none()));

        // 關閉套用：原檔照搬（調整設定跟著走）
        let out_raw = dir.join("raw");
        transfer(&refs, &out_raw, false, false);
        assert!(bright(&out_raw.join("E.jpg")) < 90);
        assert!(xmp::read_jpeg_xml(&out_raw.join("E.jpg")).unwrap().contains("sd:Exposure"));

        // 移動：只移動 E → 目的地是調整後的照片，原檔不在原處（進了垃圾桶）
        let e: Vec<&Item> = items.iter().filter(|i| i.name == "E").collect();
        let r = transfer(&e, &out_m, true, true);
        assert_eq!(r.done, 1, "{:?}", r.failed);
        assert!(bright(&out_m.join("E.jpg")) > 110);
        assert!(!src.join("E.jpg").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod rename_bake_tests {
    use super::*;
    use crate::edit::Params;
    use image::{DynamicImage, RgbImage};

    #[test]
    fn batch_rename_copy_applies_edits_and_drag_cache() {
        let dir = std::env::temp_dir().join(format!("rename-bake-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let src = dir.join("src");
        fs::create_dir_all(&src).unwrap();
        let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(64, 48, image::Rgb([80, 80, 80])));
        fs::write(src.join("E.jpg"), crate::render::encode_jpeg(&img, 95).unwrap()).unwrap();
        crate::xmp::update_jpeg_props(&src.join("E.jpg"), &Params { exposure: 1.0, ..Default::default() }.xmp_props()).unwrap();
        let (items, _) = crate::scan::scan_dir(&src).unwrap();
        let cache = crate::cache::Cache::open(&dir.join("cache")).unwrap();
        let out = dir.join("out");
        let r = batch_rename(&[(&items[0], "Wedding_001".into())], &RenameMode::Copy(out.clone()), false, &cache, true);
        assert_eq!(r.done, 1, "{:?}", r.failed);
        let px = image::open(out.join("Wedding_001.jpg")).unwrap().to_rgb8().get_pixel(5, 5)[0];
        assert!(px > 110, "改名後拷貝要套用調整");
        // 拖曳用暫存檔：同名、套用調整、第二次直接沿用
        let root = dir.join("baked");
        let a = crate::bake::cached(&items[0], &root).unwrap();
        assert_eq!(a.file_name().unwrap(), "E.jpg");
        assert!(image::open(&a).unwrap().to_rgb8().get_pixel(5, 5)[0] > 110);
        let b = crate::bake::cached(&items[0], &root).unwrap();
        assert_eq!(a, b);
        let _ = fs::remove_dir_all(&dir);
    }
}
