import { invoke, convertFileSrc } from "@tauri-apps/api/core";

export type Kind = "raw+jpeg" | "raw" | "jpeg" | "image" | "other" | "text" | "video";

export interface Item {
  id: number;
  name: string;
  kind: Kind;
  files: string[];
  size: number;
  mtime: number;
  /** 加入時間（毫秒） */
  added?: number;
  /** 「含子資料夾」時所在的子資料夾（"" = 開啟的資料夾本身） */
  sub?: string;
  /** 開資料夾時有檔案還在 iCloud 上（尚未下載） */
  cloud?: boolean;
}

export interface Meta {
  capture?: string | null;
  camera?: string | null;
  lens?: string | null;
  iso?: number | null;
  aperture?: number | null;
  shutter?: string | null;
  focal?: number | null;
  width?: number | null;
  height?: number | null;
  rating: number;
  label?: string | null;
  /** 有用「調整」改過 */
  edited?: boolean;
  /** 影片長度（秒） */
  duration?: number;
}

export interface EditParams {
  temp: number;
  tint: number;
  exposure: number;
  contrast: number;
  highlights: number;
  shadows: number;
  whites: number;
  blacks: number;
  vibrance: number;
  saturation: number;
  /** 點曲線（RGB）：0–255 的 [輸入, 輸出]，空陣列 = 不套用 */
  curve: [number, number][];
  /** HSL：色相 8 格、飽和度 8 格、明亮度 8 格（紅、橙、黃、綠、水綠、藍、紫、洋紅），各 −100…100 */
  hsl: number[];
  /** 裁切：[中心 x, 中心 y, 寬, 高, 角度]（相對原圖寬高的比例；角度 −45…45）。空陣列 = 不裁切 */
  crop: number[];
  /** 局部修補（移除 / 修復 / 仿製） */
  spots: import("./heal").Spot[];
  /** 液化筆刷 */
  liquify: import("./liquify").LiqStroke[];
}

export interface DirInfo {
  name: string;
  path: string;
  /** 資料夾評等 / 標籤（縮圖區的子資料夾才有） */
  rating?: number;
  label?: string | null;
}

export interface OpenResult {
  session: number;
  dir: string;
  parent: string | null;
  subdirs: DirInfo[];
  /** 含子資料夾時項目太多，只列出前面一部分 */
  truncated?: boolean;
  items: Item[];
}

export interface TransferResult {
  done: number;
  failed: string[];
  /** 產生的檔案（在 Finder 中選取用） */
  files?: string[];
  /** 移到垃圾桶的檔案：[原本的路徑, 在垃圾桶裡的路徑]（給「復原」用） */
  trashed?: [string, string][];
}

export interface FileInfo {
  parts: { ext: string; size: number }[];
  created: number | null;
  modified: number | null;
  color_space: string | null;
  width: number | null;
  height: number | null;
}

export type ExportFormat = "jpeg" | "tiff" | "png";

export interface ExportOptions {
  /** null = 儲存至相同位置 */
  dest: string | null;
  formats: { format: ExportFormat; fit: [number, number] | null; quality: number; lzw: boolean }[];
  to_srgb: boolean;
  embed_icc: boolean;
  copyright: string;
}

export interface ExportResult {
  done: number;
  failed: string[];
  dirs: string[];
  files?: string[];
}

// Linux / macOS：img://localhost/   Windows：http://img.localhost/
const base = convertFileSrc("", "img");

// 每次載入都用不同的網址（?n=序號）。
// WebKit 會把「相同網址」的圖片共用同一個載入；若先前的載入因為捲出畫面而被取消，
// 之後同網址的 <img> 會一直卡住，既不顯示也不報錯（大檔案、快速捲動時特別容易發生）。
// 後端有記憶體快取，同一張圖重複要求仍然很快。
let seq = 0;
const n = () => `?n=${++seq}`;

export const url = {
  thumb: (session: number, id: number) => `${base}t/${session}/${id}${n()}`,
  /** 快速小縮圖（檔案內嵌的小圖，正式縮圖好之前先顯示） */
  quick: (session: number, id: number) => `${base}q/${session}/${id}${n()}`,
  medium: (session: number, id: number) => `${base}m/${session}/${id}${n()}`,
  preview: (session: number, id: number) => `${base}p/${session}/${id}${n()}`,
  full: (session: number, id: number) => `${base}f/${session}/${id}${n()}`,
  /** 調整視窗用：未套用調整的預覽 */
  base: (session: number, id: number) => `${base}o/${session}/${id}${n()}`,
};

export const api = {
  openFolder: (path: string, recursive = false) => invoke<OpenResult>("open_folder", { path, recursive }),
  setViewport: (session: number, ids: number[]) => invoke<void>("set_viewport", { session, ids }),
  setOrder: (session: number, ids: number[]) => invoke<void>("set_order", { session, ids }),
  readText: (session: number, id: number) => invoke<{ text: string; rtf: boolean; name: string }>("read_text", { session, id }),
  writeText: (session: number, id: number, text: string) => invoke<void>("write_text", { session, id, text }),
  createText: (dir: string, name: string, text: string) => invoke<string>("create_text", { dir, name, text }),
  createFolder: (dir: string, name: string) => invoke<string>("create_folder", { dir, name }),
  renameFolder: (path: string, name: string) => invoke<string>("rename_folder", { path, name }),
  setFolderRating: (path: string, rating: number) => invoke<void>("set_folder_rating", { path, rating }),
  trashFolder: (path: string) => invoke<[string, string][]>("trash_folder", { path }),
  existingAncestor: (path: string) => invoke<string | null>("existing_ancestor", { path }),
  videoSrc: (session: number, id: number) => invoke<string>("video_src", { session, id }).then((p) => convertFileSrc(p)),
  captureScreen: () => invoke<string | null>("capture_screen"),
  loadCustomOrder: (dir: string) => invoke<string[]>("load_custom_order", { dir }),
  saveCustomOrder: (dir: string, keys: string[]) => invoke<void>("save_custom_order", { dir, keys }),
  clipboardCopy: (session: number, ids: number[], folders: string[]) => invoke<number>("clipboard_copy", { session, ids, folders }),
  dropFiles: (paths: string[], dest: string, mode: "move" | "copy") =>
    invoke<{ done: number; failed: string[]; files?: string[] }>("drop_files", { paths, dest, mode }),
  clipboardPaste: (dest: string, applyEdits: boolean) => invoke<{ done: number; failed: string[] }>("clipboard_paste", { dest, applyEdits }),
  saveImage: (dir: string, name: string, data: string, overwrite?: string) => invoke<string>("save_image", { dir, name, data, overwrite: overwrite ?? null }),
  copyImage: (data: string) => invoke<void>("copy_image", { data }),
    openItem: (session: number, id: number) => invoke<void>("open_item", { session, id }),
    downloadCloud: (session: number, ids: number[]) => invoke<number>("download_cloud", { session, ids }),
  cloudStatus: (session: number, ids: number[]) => invoke<number[]>("cloud_status", { session, ids }),
  setFolderLabel: (path: string, label: string | null) => invoke<void>("set_folder_label", { path, label }),
  /** 旋轉 90°，存回原檔；回傳 [id, 新方向] */
  rotate: (session: number, ids: number[], clockwise: boolean) =>
    invoke<{ done: [number, number][]; failed: string[] }>("rotate", { session, ids, clockwise }),
  setRating: (session: number, ids: number[], rating: number) => invoke<void>("set_rating", { session, ids, rating }),
  setLabel: (session: number, ids: number[], label: string | null) => invoke<void>("set_label", { session, ids, label }),
  /** applyEdits：有調整的照片輸出「已套用調整」的檔案（移動時原檔移到垃圾桶） */
  transfer: (session: number, ids: number[], dest: string, mode: "copy" | "move", applyEdits = true) =>
    invoke<TransferResult>("transfer", { session, ids, dest, mode, applyEdits }),
  deleteItems: (session: number, ids: number[]) => invoke<TransferResult>("delete_items", { session, ids }),
  restoreTrashed: (pairs: [string, string][]) => invoke<TransferResult>("restore_trashed", { pairs }),
  batchRename: (
    session: number,
    entries: { id: number; stem: string }[],
    mode: "rename" | "move" | "copy",
    dest: string | null,
    preserve: boolean,
    applyEdits = true,
  ) => invoke<TransferResult>("batch_rename", { session, entries, mode, dest, preserve, applyEdits }),
  /** 拖曳到其他程式前：取得要拖的檔案路徑與拖曳圖示 */
  dragPrepare: (session: number, ids: number[], includeRaw: boolean, applyEdits = true) =>
    invoke<{ files: string[]; icon: string }>("drag_prepare", { session, ids, includeRaw, applyEdits }),
  /** 壓縮打包成 ZIP（進度：zip-progress 事件） */
  makeZip: (session: number, ids: number[], dest: string, includeRaw: boolean, applyEdits: boolean) =>
    invoke<TransferResult>("make_zip", { session, ids, dest, includeRaw, applyEdits }),
  /** 背景先準備好有調整照片的拖曳用檔案 */
  prepareDrag: (session: number, ids: number[]) => invoke<void>("prepare_drag", { session, ids }),
  forgetThumbs: (session: number, ids: number[]) => invoke<void>("forget_thumbs", { session, ids }),
  getEdit: (session: number, id: number) => invoke<EditParams>("get_edit", { session, id }),
  /** fields 有值時只覆寫這些項目（同步部分設定），其他保留各自的值 */
  saveEdit: (session: number, ids: number[], params: EditParams, fields: string[] | null = null) =>
    invoke<{ done: number; failed: string[]; edited: [number, boolean][] }>("save_edit", { session, ids, params, fields }),
  fileInfo: (session: number, id: number) => invoke<FileInfo>("file_info", { session, id }),
  exportImages: (session: number, ids: number[], options: ExportOptions) =>
    invoke<ExportResult>("export_images", { session, ids, options }),
  exportCancel: () => invoke<void>("export_cancel"),
  photoshopApp: () => invoke<string | null>("photoshop_app"),
  openInPhotoshop: (session: number, ids: number[]) => invoke<void>("open_in_photoshop", { session, ids }),
  revealItem: (session: number, id: number) => invoke<void>("reveal_item", { session, id }),
  openDir: (path: string) => invoke<void>("open_dir", { path }),
  revealItems: (session: number, ids: number[]) => invoke<void>("reveal_items", { session, ids }),
  revealPaths: (paths: string[]) => invoke<void>("reveal_paths", { paths }),
  openWebsite: () => invoke<void>("open_website"),
  /** 開啟內建連結：website = smallday.tw、crop = 照片裁切輸出 */
  openLink: (name: "website" | "crop" | "nine") => invoke<void>("open_link", { name }),
  resolvePath: (input: string) => invoke<{ dir: string; file: string | null }>("resolve_path", { input }),
  analyze: (session: number, ids: number[]) => invoke<void>("analyze", { session, ids }),
  cacheInfo: () => invoke<[string, number]>("cache_info"),
  clearCache: () => invoke<void>("clear_cache"),
  defaultFolder: () => invoke<string | null>("default_folder"),
  initialFolder: () => invoke<string | null>("initial_folder"),
  appVersion: () => invoke<string>("app_version"),
  allowAudio: (paths: string[]) =>
    invoke<{ allowed: string[]; rejected: [string, string][] }>("allow_audio", { paths }),
};

// ---------------------------------------------------------------- 色彩標籤
//
// Bridge / Lightroom 都是把「標籤名稱文字」寫進 XMP（xmp:Label），靠名稱對應顏色。
// Bridge 預設名稱是 Select / Second / Approved / Review / To Do（可在 Bridge 偏好設定 → 標籤 修改），
// Lightroom 則是 Red / Yellow / Green / Blue / Purple。名稱不同時 Bridge 只會顯示成白色標籤，
// 所以寫入時使用使用者設定的名稱（預設與 Bridge 相同），讀取時則認得各種常見名稱。

export type LabelKey = "red" | "yellow" | "green" | "blue" | "purple";

export const LABELS: { key: LabelKey; hotkey: string; zh: string; color: string }[] = [
  { key: "red", hotkey: "6", zh: "紅", color: "var(--red)" },
  { key: "yellow", hotkey: "7", zh: "黃", color: "var(--yellow)" },
  { key: "green", hotkey: "8", zh: "綠", color: "var(--green)" },
  { key: "blue", hotkey: "9", zh: "藍", color: "var(--blue)" },
  { key: "purple", hotkey: "", zh: "紫", color: "var(--purple)" },
];

export type LabelNames = Record<LabelKey, string>;

export const LABEL_PRESETS: { id: string; name: string; names: LabelNames }[] = [
  {
    id: "bridge",
    name: "Adobe Bridge 預設",
    names: { red: "Select", yellow: "Second", green: "Approved", blue: "Review", purple: "To Do" },
  },
  {
    id: "bridge-zh",
    name: "Adobe Bridge 預設（繁體中文）",
    names: { red: "選取", yellow: "附議", green: "已審批", blue: "檢視", purple: "待處理" },
  },
  {
    id: "bridge-zhcn",
    name: "Adobe Bridge 預設（簡體中文）",
    names: { red: "选择", yellow: "第二", green: "已批准", blue: "审阅", purple: "待办" },
  },
  {
    id: "lightroom",
    name: "Lightroom",
    names: { red: "Red", yellow: "Yellow", green: "Green", blue: "Blue", purple: "Purple" },
  },
];

const ZH_ALIASES: Record<LabelKey, string[]> = {
  red: ["紅", "紅色", "红", "红色", "選擇", "选取"],
  yellow: ["黃", "黃色", "黄", "黄色", "附议", "第二"],
  green: ["綠", "綠色", "绿", "绿色", "已核准", "已批准", "核准", "已審核", "已审批"],
  blue: ["藍", "藍色", "蓝", "蓝色", "審閱", "检阅", "審查", "檢閱", "检视"],
  purple: ["紫", "紫色", "待辦", "待处理", "待办事项", "待辦事項"],
};

function loadNames(): LabelNames {
  try {
    const v = JSON.parse(localStorage.getItem("labelNames") ?? "null");
    if (v && typeof v === "object") return { ...LABEL_PRESETS[0].names, ...v };
  } catch {
    /* ignore */
  }
  return { ...LABEL_PRESETS[0].names };
}

let labelNames: LabelNames = loadNames();

export function getLabelNames(): LabelNames {
  return { ...labelNames };
}

export function setLabelNames(n: LabelNames) {
  labelNames = { ...n };
  try {
    localStorage.setItem("labelNames", JSON.stringify(labelNames));
  } catch {
    /* ignore */
  }
}

/** 寫入檔案時使用的標籤文字 */
export function labelName(key: LabelKey): string {
  return labelNames[key];
}

/** 檔案中的標籤文字 → 顏色（認得目前設定、Bridge、Lightroom 與中文顏色名稱）；認不得回傳 null */
/** 比對用：去掉所有空白（含全形空白、零寬字元）、統一大小寫與 Unicode 正規化 */
function norm(s: string) {
  return s.normalize("NFC").replace(/[\s\u3000\u200b-\u200d\ufeff]/g, "").toLowerCase();
}

export function labelKey(text?: string | null): LabelKey | null {
  if (!text) return null;
  const t = norm(text);
  if (!t) return null;
  const keys = LABELS.map((l) => l.key);
  for (const k of keys) if (norm(labelNames[k]) === t) return k;
  for (const p of LABEL_PRESETS) for (const k of keys) if (norm(p.names[k]) === t) return k;
  for (const k of keys) if (ZH_ALIASES[k].some((a) => norm(a) === t)) return k;
  return null;
}

/** 上一版誤設的繁中名稱（第二、檢閱、待辦）：設定若還是這組，自動更正為 Bridge 實際的名稱 */
export const OLD_BRIDGE_ZH: LabelNames = { red: "選取", yellow: "第二", green: "已審批", blue: "檢閱", purple: "待辦" };

/** 檔案裡的標籤是哪一組預設名稱（自動切換設定用）；認不得回傳 null */
export function labelPresetOf(text?: string | null): string | null {
  if (!text) return null;
  const t = norm(text);
  for (const p of LABEL_PRESETS) if (p.id !== "bridge-zhcn" && LABELS.some((l) => norm(p.names[l.key]) === t)) return p.id;
  // 上一版寫進檔案的「第二、檢閱、待辦」也算繁中 Bridge（「第二」同時是簡中名稱，繁中優先）
  if (LABELS.some((l) => norm(OLD_BRIDGE_ZH[l.key]) === t)) return "bridge-zh";
  const cn = LABEL_PRESETS.find((p) => p.id === "bridge-zhcn")!;
  if (LABELS.some((l) => norm(cn.names[l.key]) === t)) return cn.id;
  return null;
}

export function labelColor(label?: string | null): string | null {
  if (!label) return null;
  const k = labelKey(label);
  return k ? LABELS.find((l) => l.key === k)!.color : "var(--muted)";
}

/** 顯示用名稱：「紅 · Select」；認不得的名稱原樣顯示 */
export function labelDisplay(label?: string | null): string {
  if (!label) return "";
  const k = labelKey(label);
  return k ? `${LABELS.find((l) => l.key === k)!.zh} · ${label}` : label;
}

export function stars(rating: number): string {
  if (rating < 0) return "✕ 拒絕";
  return "★".repeat(Math.min(rating, 5));
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
