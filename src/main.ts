import "./polyfill";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { downloadDir, homeDir, join } from "@tauri-apps/api/path";
import { open as openDialog, ask, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  api,
  url,
  Item,
  Meta,
  OpenResult,
  DirInfo,
  LABELS,
  LABEL_PRESETS,
  labelPresetOf,
  OLD_BRIDGE_ZH,
  LabelKey,
  LabelNames,
  labelColor,
  labelKey,
  labelName,
  getLabelNames,
  setLabelNames,
  stars,
  fmtBytes,
  FileInfo,
} from "./api";
import { Grid } from "./grid";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import { BatchRename } from "./rename";
import { Exporter } from "./exporter";
import { Editor, ZERO as EDIT_ZERO } from "./editor";
import { TextEditor } from "./textedit";
import { Annotator } from "./annotate";
import { convertFileSrc } from "@tauri-apps/api/core";
import { FolderTree } from "./foldertree";
import { setImg, clearImg, prefetchImg, onImageDiag } from "./imgload";
import { Cull, Analysis, drawFaces, contentRect } from "./cull";
import {
  Slideshow,
  SlideSettings,
  DEFAULT_SETTINGS,
  fileName,
  fmtTime,
  audioDuration,
  audioSrc,
  audioErrors,
  mediaErrorText,
} from "./slideshow";

// ---------------------------------------------------------------- state

type FilterKey = "suggest" | "eyes" | "sharp" | "rating" | "label" | "edited" | "kind" | "camera" | "lens";

const cull = new Cull();

const S = {
  session: 0,
  dir: "",
  parent: null as string | null,
  items: [] as Item[],
  /** 目前資料夾裡的子資料夾（顯示在縮圖區最前面） */
  subdirs: [] as DirInfo[],
  /** 「含子資料夾」：一併顯示所有子資料夾裡的照片（每個分頁各自記住） */
  recursive: false,
  /** 縮圖區選取的資料夾（"" = 沒有）；選了資料夾時評等 / 標籤鍵作用在資料夾上 */
  folderSel: "",
  meta: new Map<number, Meta>(),
  overrides: new Map<number, Partial<Meta>>(), // 中繼資料還沒讀到前，使用者就先評分的值
  view: [] as Item[],
  viewIndex: new Map<number, number>(),
  selected: new Set<number>(),
  focus: null as number | null,
  anchor: null as number | null,
  filters: {
    rating: new Set<string>(),
    label: new Set<string>(),
    kind: new Set<string>(),
    camera: new Set<string>(),
    lens: new Set<string>(),
    sharp: new Set<string>(),
    suggest: new Set<string>(),
    eyes: new Set<string>(),
    edited: new Set<string>(),
  } as Record<FilterKey, Set<string>>,
  /** 已刪除（移到垃圾桶）的項目：留在陣列裡維持 id = 索引，但不再顯示 */
  removed: new Set<number>(),
  sort: "name",
  /** 自訂排序（拖移排序）：項目鍵 → 位置；存在資料夾的 .photoselector-order.json */
  customOrder: new Map<string, number>(),
  sortDesc: false,
  metaLoaded: 0,
  loupe: false,
  zoom: false,
  compare: [] as number[],
  compareActive: 0,
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const gridEl = $("grid");
const grid = new Grid(gridEl, $("grid-spacer"), {
  session: () => S.session,
  view: () => S.view,
  meta: (id) => S.meta.get(id),
  isSelected: (id) => S.selected.has(id),
  focusId: () => (S.folderSel ? null : S.focus),
  badges: (id) => cull.badges(id),
  onCellClick,
  onCellMenu: (i, ev) => showCellMenu(i, ev),
  onCellDrag,
  onCellUp,
  onCellOpen: (i) => {
    setFocus(S.view[i].id, false);
    // 文字檔：按兩下直接用內建編輯器開啟
    if (S.view[i].kind === "text") return void textEditor.openEdit(S.session, S.view[i].id);
    openLoupe();
  },
  // 調整視窗開著時由它管理（縮圖列的照片不一定在主畫面上，不能被當成捲出畫面而取消）
  onViewport: debounce((ids: number[]) => {
    if (editor.isOpen) return;
    api.setViewport(S.session, ids).catch(() => {});
  }, 30),
  onFolderOpen: (path) => void openFolder(path),
  onFolderMenu: (path, ev) => showFolderMenu(path, ev),
  onFolderDrag: (path, name, ev) => startFolderDrag(path, name, ev),
  onFolderSelect: (path) => {
    S.folderSel = path;
    if (path) S.selected = new Set();
    grid.refresh();
    renderStatus();
  },
  onOrder: debounce((ids: number[]) => {
    api.setOrder(S.session, ids).catch(() => {});
  }, 200),
});

// ---------------------------------------------------------------- helpers

/** 事件監聽是非同步註冊的；開啟資料夾前要等全部註冊完，否則小資料夾的事件會在註冊前就送完而漏接 */
const listeners: Promise<unknown>[] = [];
function on<T>(event: string, cb: (e: { payload: T }) => void) {
  listeners.push(listen<T>(event, cb));
}

function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let t = 0;
  return (...a: A) => {
    clearTimeout(t);
    t = window.setTimeout(() => fn(...a), ms);
  };
}

let toastTimer = 0;
let toastRemaining = 0;
let toastStarted = 0;

function hideToastLater(ms: number) {
  clearTimeout(toastTimer);
  toastRemaining = ms;
  toastStarted = Date.now();
  toastTimer = window.setTimeout(() => $("toast").classList.add("hidden"), ms);
}

function toast(msg: string, ms = 2600) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden", "has-action");
  hideToastLater(ms);
}

/** 可點選的提示訊息（例如「在 Finder 中開啟」）。滑鼠停在訊息上時暫停倒數 */
function notify(msg: string, action?: { label: string; run: () => void }, ms = toastSeconds() * 1000) {
  const t = $("toast");
  t.innerHTML = "";
  const span = document.createElement("span");
  span.textContent = msg;
  t.appendChild(span);
  if (action) {
    const b = document.createElement("button");
    b.className = "toast-action";
    b.textContent = action.label;
    b.addEventListener("click", () => {
      action.run();
      t.classList.add("hidden");
    });
    t.appendChild(b);
  }
  t.classList.toggle("has-action", !!action);
  t.classList.remove("hidden");
  hideToastLater(ms);
}

function toastSeconds(): number {
  const v = Number(storage("toastSeconds", 4));
  return Number.isFinite(v) && v >= 1 ? Math.min(60, v) : 4;
}

{
  const t = document.getElementById("toast")!;
  t.addEventListener("mouseenter", () => {
    clearTimeout(toastTimer);
    toastRemaining = Math.max(800, toastRemaining - (Date.now() - toastStarted));
  });
  t.addEventListener("mouseleave", () => {
    if (!t.classList.contains("hidden")) hideToastLater(toastRemaining);
  });
}

/** 「在 Finder 中開啟」這個資料夾 */
function openDirAction(dir: string) {
  const isMac = /Mac/.test(navigator.platform) || navigator.userAgent.includes("Mac OS X");
  return {
    label: isMac ? "在 Finder 中開啟" : "開啟資料夾",
    run: () => api.openDir(dir).catch((e) => toast(`無法開啟資料夾：${e}`)),
  };
}

/** 「在 Finder 中顯示」：打開資料夾並選取這些檔案；沒有檔案時只打開資料夾 */
function revealAction(files: string[] | undefined, dir: string) {
  if (!files?.length) return openDirAction(dir);
  return {
    label: IS_MAC_UI ? "在 Finder 中顯示" : "在檔案總管中顯示",
    run: () => api.revealPaths(files).catch(() => api.openDir(dir).catch((e) => toast(`無法開啟資料夾：${e}`))),
  };
}

function folderName(p: string) {
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
}

function storage<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function store(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* 無法寫入就算了 */
  }
}

function metaOf(id: number): Meta {
  let m = S.meta.get(id);
  if (!m) {
    m = { rating: 0, label: null };
    S.meta.set(id, m);
  }
  return m;
}


function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

// ---------------------------------------------------------------- filters & sorting

const RATING_ROWS: [string, string][] = [
  ["rej", "✕ 拒絕"],
  ["0", "無評等"],
  ["1", "★"],
  ["2", "★★"],
  ["3", "★★★"],
  ["4", "★★★★"],
  ["5", "★★★★★"],
];
const KIND_NAMES: Record<string, string> = {
  folder: "資料夾",
  "raw+jpeg": "RAW + JPEG",
  raw: "RAW",
  jpeg: "JPEG",
  image: "其他影像",
  other: "其他格式",
  text: "文字",
  video: "影片",
};

const LOADING = "\u0000loading";

/** 資料夾也能用「評等」「標籤」「檔案類型」篩選（仿 Bridge） */
const FOLDER_KEYS = new Set<FilterKey>(["rating", "label", "kind"]);
function folderFacet(key: FilterKey, d: DirInfo): string {
  if (key === "rating") {
    const r = d.rating ?? 0;
    return r < 0 ? "rej" : String(r);
  }
  if (key === "label") return d.label ? (labelKey(d.label) ?? "other") : "none";
  return "folder";
}

/** 依篩選條件要顯示的資料夾：有照片專屬的篩選（相機、調整…）時不顯示資料夾 */
function visibleFolders(): DirInfo[] {
  // 含子資料夾：照片已經全部攤開，不顯示資料夾格子
  if (S.recursive) return [];
  const active = FILTER_KEYS.filter((k) => S.filters[k].size);
  if (active.some((k) => !FOLDER_KEYS.has(k))) return [];
  return S.subdirs.filter((d) => matchesSearch(d.name) && active.every((k) => S.filters[k].has(folderFacet(k, d))));
}

function facet(key: FilterKey, it: Item): string {
  const m = S.meta.get(it.id);
  switch (key) {
    case "rating": {
      const r = m?.rating ?? 0;
      return r < 0 ? "rej" : String(r);
    }
    case "label":
      return m?.label ? (labelKey(m.label) ?? "other") : "none";
    case "edited":
      return m?.edited ? "yes" : "no";
    case "kind":
      return it.kind;
    // 還沒讀完 EXIF 的照片不算「未知」（讀完才知道有沒有），用 LOADING 表示，不出現在篩選選項裡
    case "camera":
      return m ? (m.camera ?? "未知") : LOADING;
    case "lens":
      return m ? (m.lens ?? "未知") : LOADING;
    case "suggest":
    case "eyes":
    case "sharp":
      return cull.facet(key, it.id);
  }
}

const FILTER_KEYS: FilterKey[] = ["suggest", "eyes", "sharp", "rating", "label", "edited", "kind", "camera", "lens"];

/** 尚未刪除的項目 */
function live(): Item[] {
  return S.removed.size ? S.items.filter((it) => !S.removed.has(it.id)) : S.items;
}

/** 檔名搜尋（不分大小寫；比對項目名稱、所有檔名與所在子資料夾） */
let searchText = "";
function matchesSearch(name: string, extra: string[] = []) {
  if (!searchText) return true;
  return [name, ...extra].some((s) => s.toLowerCase().includes(searchText));
}

/** 在大圖、比較、幻燈片裡改了星號 / 標籤而不再符合篩選的照片：先留在畫面上，離開大圖後才隱藏
 *（以前會被立刻篩掉，大圖還停在那張、資訊卻換成下一張，張數也跟著變少，客戶看不懂） */
const stick = new Set<number>();
function holdIfViewing(ids: number[]) {
  if (S.loupe || S.compare.length || slideshow.active) ids.forEach((id) => stick.add(id));
}
function releaseStick() {
  if (!stick.size) return;
  stick.clear();
  update();
}
function passes(it: Item, ignoreStick = false) {
  if (S.removed.has(it.id)) return false;
  if (!ignoreStick && stick.has(it.id)) return true;
  if (searchText && !matchesSearch(it.name, [...it.files, it.sub ?? ""])) return false;
  for (const k of FILTER_KEYS) {
    const f = S.filters[k];
    if (f.size && !f.has(facet(k, it))) return false;
  }
  return true;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function sortValue(it: Item): number | string {
  const m = S.meta.get(it.id);
  switch (S.sort) {
    case "date":
      return m?.capture ?? new Date(it.mtime).toISOString().replace("T", " ");
    case "mtime":
      return it.mtime;
    case "added":
      return it.added ?? it.mtime;
    case "rating":
      return m?.rating ?? 0;
    case "size":
      return it.size;
    case "sharp":
      return cull.analysis.get(it.id)?.sharp ?? -1;
    case "custom":
      // 沒排過的（新加入的照片）排在最後，依檔名
      return S.customOrder.get(orderKey(it)) ?? 1e9 + it.id;
    default:
      return "";
  }
}

/** 排序值相同時的次要順序：依時間排序時再比修改時間 → 拍攝時間，最後都比檔名（id 就是檔名順序） */
function tieBreak(a: Item, b: Item): number {
  const timeSort = S.sort === "date" || S.sort === "mtime" || S.sort === "added";
  if (!timeSort) return a.id - b.id;
  if (S.sort !== "mtime") {
    const d = a.mtime - b.mtime;
    if (d) return d;
  }
  if (S.sort !== "date") {
    const ca = S.meta.get(a.id)?.capture;
    const cb = S.meta.get(b.id)?.capture;
    if (ca && cb && ca !== cb) return collator.compare(ca, cb);
  }
  return a.id - b.id;
}

/** 自訂排序用的鍵（含子資料夾時加上子資料夾，避免同名衝突） */
function orderKey(it: Item): string {
  return it.sub ? `${it.sub}/${it.name}` : it.name;
}

/** 讀取資料夾的自訂排序 */
function loadCustomOrder(dir: string) {
  S.customOrder = new Map();
  api
    .loadCustomOrder(dir)
    .then((keys) => {
      if (S.dir !== dir) return;
      S.customOrder = new Map(keys.map((k, i) => [k, i]));
      if (S.sort === "custom") update();
    })
    .catch(() => {});
}

/** 拖移排序：把拖曳的照片插到縮圖區第 target 個位置之前（target = 畫面上的順序） */
async function reorderTo(target: number, ids: number[]) {
  const moving = new Set(ids.filter((id) => S.viewIndex.has(id)));
  if (!moving.size) return;
  const view = S.view;
  const moved = view.filter((it) => moving.has(it.id));
  const rest = view.filter((it) => !moving.has(it.id));
  const at = view.slice(0, target).filter((it) => !moving.has(it.id)).length;
  const next = [...rest.slice(0, at), ...moved, ...rest.slice(at)];
  if (next.every((it, i) => it === view[i])) return; // 放回原位：不用改
  // 沒顯示出來的照片（被篩選掉）排在後面，維持原本的相對順序
  const shown = new Set(next.map((it) => it.id));
  const hidden = S.items.filter((it) => !shown.has(it.id)).sort((a, b) => (sortValueCustom(a) as number) - (sortValueCustom(b) as number));
  const keys = [...next, ...hidden].map(orderKey);
  S.customOrder = new Map(keys.map((k, i) => [k, i]));
  const switched = S.sort !== "custom";
  S.sort = "custom";
  S.sortDesc = false;
  $<HTMLSelectElement>("sort").value = "custom";
  $("sort-dir").textContent = "↓";
  update();
  if (switched) toast("已改用「自訂（拖移排序）」，可以在排序選單改回其他排序");
  try {
    await api.saveCustomOrder(S.dir, keys);
  } catch (e) {
    toast(`無法儲存排序：${e}`, 6000);
  }
}

function sortValueCustom(it: Item): number {
  return S.customOrder.get(orderKey(it)) ?? 1e9 + it.id;
}

/** 拖放座標下的照片格子與要插入的位置（格子左半 = 插在它前面，右半 = 後面）；不在照片上回傳 null */
function insertAt(pos: { x: number; y: number } | undefined): { cell: HTMLElement; target: number; after: boolean } | null {
  if (!pos) return null;
  return insertAtEl(elementAtDrop(pos), IS_MAC_UI ? pos.x : pos.x / (window.devicePixelRatio || 1));
}

/** 同上，用網頁座標（元素、x） */
function insertAtEl(el: Element | null, x: number): { cell: HTMLElement; target: number; after: boolean } | null {
  const cell = el?.closest<HTMLElement>(".cell:not(.folder-cell)");
  if (!cell) return null;
  const r = cell.getBoundingClientRect();
  const after = x > r.left + r.width / 2;
  return { cell, target: Number(cell.dataset.index) + (after ? 1 : 0), after };
}

function markInsert(m: { cell: HTMLElement; after: boolean } | null) {
  document.querySelectorAll<HTMLElement>(".cell.drop-before, .cell.drop-after").forEach((c) => {
    if (c !== m?.cell) c.classList.remove("drop-before", "drop-after");
  });
  if (m) {
    m.cell.classList.toggle("drop-before", !m.after);
    m.cell.classList.toggle("drop-after", m.after);
  }
}

function recomputeView() {
  const oldIdx = S.focus !== null ? (S.viewIndex.get(S.focus) ?? 0) : 0;
  const v = S.items.filter((it) => passes(it));
  if (S.sort === "name") {
    if (S.sortDesc) v.reverse();
  } else {
    const keyed = v.map((it) => [sortValue(it), it] as const);
    keyed.sort((a, b) => {
      const r =
        typeof a[0] === "number" ? (a[0] as number) - (b[0] as number) : collator.compare(a[0] as string, b[0] as string);
      // 時間一樣（例如整批拷貝進來的照片加入時間相同）：再比修改時間、最後比檔名，
      // 而且同樣跟著升冪 / 降冪——以前同分時固定照檔名升冪，降冪看起來就像沒有排序
      const t = r || tieBreak(a[1], b[1]);
      return S.sortDesc ? -t : t;
    });
    v.splice(0, v.length, ...keyed.map((k) => k[1]));
  }
  S.view = v;
  S.viewIndex = new Map(v.map((it, i) => [it.id, i]));
  // 焦點被篩掉時，移到原本位置附近的那一張
  if (S.focus !== null && !S.viewIndex.has(S.focus)) {
    const n = v[Math.min(oldIdx, v.length - 1)];
    S.focus = n ? n.id : null;
    S.selected = new Set(n ? [n.id] : []);
  }
  for (const id of [...S.selected]) if (!S.viewIndex.has(id)) S.selected.delete(id);
}

function renderFilters() {
  const box = $("filters");
  const groups: [FilterKey, string, [string, string][]][] = [];
  const counts = (k: FilterKey) => {
    const c = new Map<string, number>();
    for (const it of live()) {
      const v = facet(k, it);
      c.set(v, (c.get(v) ?? 0) + 1);
    }
    if (FOLDER_KEYS.has(k))
      for (const d of S.subdirs) {
        const v = folderFacet(k, d);
        c.set(v, (c.get(v) ?? 0) + 1);
      }
    return c;
  };
  // 動態選項（相機、鏡頭）：有照片的值 + 已勾選的值（勾了就不會因為數量變 0 而消失、無法取消）
  const dyn = (k: FilterKey) =>
    [...new Set([...counts(k).keys(), ...S.filters[k]])].filter((v) => v !== LOADING).sort((a, b) => (a === "未知" ? 1 : b === "未知" ? -1 : collator.compare(a, b))).map((v) => [v, v] as [string, string]);

  if (cull.analysis.size) {
    groups.push(["suggest", "選片建議", [["cull", "建議淘汰"], ["keep", "沒有問題"], ["na", "尚未分析"]]]);
    if (cull.checksEyes)
      groups.push(["eyes", "眼睛", [["closed", "有人閉眼"], ["open", "沒有閉眼"], ["noface", "沒有人臉"], ["na", "尚未分析"]]]);
    groups.push(["sharp", "對焦", [["blur", "模糊 / 眼睛失焦"], ["ok", "清晰"], ["na", "尚未分析"]]]);
  }
  groups.push(["rating", "評等", RATING_ROWS]);
  groups.push([
    "label",
    "標籤",
    [
      ["none", "無標籤"],
      ...LABELS.map((l) => [l.key, `${l.zh} · ${labelName(l.key)}`] as [string, string]),
      ["other", "其他標籤名稱"],
    ],
  ]);
  groups.push(["edited", "調整", [["yes", "已調整"], ["no", "未調整"]]]);
  groups.push(["kind", "檔案類型", Object.entries(KIND_NAMES)]);
  groups.push(["camera", "相機", dyn("camera")]);
  groups.push(["lens", "鏡頭", dyn("lens")]);

  let html = "";
  const CHEV = `<svg class="fg-chev" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  /** 一組篩選的勾選列（沒有照片、也沒勾選的值不顯示） */
  const rowsHtml = (key: FilterKey, rows: [string, string][]) => {
    const c = counts(key);
    let out = "";
    for (const [v, label] of rows) {
      const on = S.filters[key].has(v);
      if (!((c.get(v) ?? 0) > 0 || on)) continue;
      const lc = key === "label" && v !== "none" && v !== "other" ? LABELS.find((l) => l.key === v)?.color : null;
      const dot = lc ? `<span class="dot" style="background:${lc}"></span>` : "";
      out += `<div class="filter-row${on ? " on" : ""}" data-k="${key}" data-v="${escapeHtml(v)}">
        <input type="checkbox" ${on ? "checked" : ""}>${dot}<span class="label">${escapeHtml(label)}</span>
        <span class="n">${c.get(v) ?? 0}</span></div>`;
    }
    return out;
  };
  const labelRows = groups.find((g) => g[0] === "label")?.[2] ?? [];
  for (const [key, title, rows] of groups) {
    // 系統設定裡關掉的篩選組不顯示；標籤併在「評等」裡一起顯示
    if (hiddenGroups.has(key) || key === "label") continue;
    const c = counts(key);
    const visible = rows.filter(([v]) => (c.get(v) ?? 0) > 0 || S.filters[key].has(v));
    // 「調整」：只要有調整過的照片就顯示（即使全部都調整過）
    const always = key === "rating" || key === "suggest" || key === "eyes" || key === "sharp" || (key === "edited" && (c.get("yes") ?? 0) > 0);
    if (!visible.length || (!always && visible.length < 2 && !S.filters[key].size)) continue;
    // 每組都可以收合（狀態記住）；收合時若有勾選，標題旁顯示數量
    const folded = collapsedGroups.has(key);
    const nOn = S.filters[key].size + (key === "rating" ? S.filters.label.size : 0);
    html += `<div class="filter-group foldable${folded ? " folded" : ""}" data-group="${key}"><h4 class="fg-head" title="點一下收合 / 展開">${CHEV}<span>${title}</span>${folded && nOn ? `<span class="fg-on">${nOn}</span>` : ""}</h4>`;
    html += rowsHtml(key, rows);
    if (key === "rating") {
      // 色彩標籤接在星等下面
      const lr = rowsHtml("label", labelRows);
      if (lr) html += `<div class="filter-sep"></div>${lr}`;
    }
    html += `</div>`;
  }
  box.innerHTML = html || `<p class="muted small">開啟資料夾後顯示</p>`;
}

/** 收合的篩選組 / 資料夾區塊（記在本機） */
const collapsedGroups = new Set<string>(storage<string[]>("collapsedGroups", []));
function toggleGroup(key: string) {
  if (collapsedGroups.has(key)) collapsedGroups.delete(key);
  else collapsedGroups.add(key);
  store("collapsedGroups", [...collapsedGroups]);
}

$("filters").addEventListener("click", (ev) => {
  const head = (ev.target as HTMLElement).closest<HTMLElement>(".fg-head");
  if (head) {
    toggleGroup(head.parentElement!.dataset.group!);
    return renderFilters();
  }
  const row = (ev.target as HTMLElement).closest(".filter-row") as HTMLElement | null;
  if (!row) return;
  const set = S.filters[row.dataset.k as FilterKey];
  const v = row.dataset.v!;
  set.has(v) ? set.delete(v) : set.add(v);
  stick.clear();
  update({ resetGrid: true });
});
$("btn-clear-filter").addEventListener("click", () => {
  for (const k of FILTER_KEYS) S.filters[k].clear();
  setSearch("");
  stick.clear();
  update({ resetGrid: true });
});

const searchInput = $<HTMLInputElement>("search");
function setSearch(v: string) {
  searchInput.value = v;
  searchText = v.trim().toLowerCase();
  searchInput.classList.toggle("on", !!searchText);
}
searchInput.addEventListener(
  "input",
  debounce(() => {
    setSearch(searchInput.value);
    gridEl.scrollTop = 0;
    update({ resetGrid: true });
  }, 150),
);
searchInput.addEventListener("keydown", (e) => {
  if (composing(e)) return;
  if (e.key === "Escape") {
    e.preventDefault();
    setSearch("");
    update({ resetGrid: true });
    gridEl.focus();
  } else if (e.key === "Enter" || e.key === "ArrowDown") {
    e.preventDefault();
    gridEl.focus();
  }
});

// ---------------------------------------------------------------- updates

let pendingUpdate = 0;
/** 重新計算檢視並重畫。resetGrid = 排序或篩選改變，需要重新配置格子 */
function update(opts: { resetGrid?: boolean } = {}) {
  updatePrivateButton();
  updateUndoButton();
  recomputeView();
  // 子資料夾排在照片前面（也依評等 / 標籤 / 檔案類型篩選）
  grid.setFolders(visibleFolders());
  renderFilters();
  updateAspect();
  if (opts.resetGrid) grid.reset();
  else grid.render();
  grid.refresh();
  renderStatus();
  if (S.loupe) renderLoupeInfo();
  if (S.compare.length) renderCompare(false);
  if (slideshow.active) slideshow.refreshCaption();
}
/** 大量中繼資料湧入時節流更新 */
function scheduleUpdate() {
  if (pendingUpdate) return;
  pendingUpdate = window.setTimeout(() => {
    pendingUpdate = 0;
    const before = S.view.length;
    const needsReset = FILTER_KEYS.some((k) => S.filters[k].size) || S.sort !== "name";
    update({ resetGrid: needsReset || before !== S.view.length });
  }, 200);
}

/** 依資料夾內照片的方向決定縮圖框形狀：幾乎都是直幅 → 直的框，都是橫幅 → 橫的框，混合 → 正方形 */
function updateAspect() {
  let portrait = 0;
  let landscape = 0;
  for (const it of live()) {
    const m = S.meta.get(it.id);
    if (!m?.width || !m?.height) continue;
    if (m.height > m.width) portrait++;
    else landscape++;
  }
  const n = portrait + landscape;
  grid.setAspect(!n ? 1 : portrait / n >= 0.8 ? 1.5 : landscape / n >= 0.8 ? 2 / 3 : 1);
}

function renderStatus() {
  const total = live().length;
  const shown = S.view.length;
  const sel = S.selected.size;
  $("count").textContent = total
    ? `${shown === total ? `${total} 個項目` : `顯示 ${shown} / ${total}`}${sel > 1 ? ` · 已選取 ${sel}` : ""}`
    : "";
  let p = "";
  if (total && S.metaLoaded < total) p = `讀取中繼資料 ${S.metaLoaded}/${total}`;
  if (cull.running) p += `${p ? " · " : ""}選片分析 ${cull.analysis.size}/${total}`;
  $("progress").textContent = p;
  renderFileInfo();
  prepareDragSoon();
}

/** 選取了有調整的照片 → 背景先做好「套用調整後」的拖曳用檔案（拖曳時不必等） */
const prepareDragSoon = debounce(() => {
  if (!dragBake.checked) return;
  const ids = [...S.selected].filter((id) => S.meta.get(id)?.edited).slice(0, 30);
  if (ids.length) api.prepareDrag(S.session, ids).catch(() => {});
}, 500);

// ---------------------------------------------------------------- 狀態列：目前照片的檔案資訊

const fileInfoCache = new Map<string, FileInfo>();
let fileInfoTimer = 0;

function fmtDateTime(ms: number | null) {
  if (!ms) return "—";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fileInfoHtml(id: number, info: FileInfo | undefined) {
  const m = S.meta.get(id);
  const seg: string[] = [];
  if (info) {
    const fmt = info.parts.map((p) => p.ext).join(" + ");
    const size = info.parts.map((p) => fmtBytes(p.size)).join(" + ");
    seg.push(`<b>${escapeHtml(fmt)}</b>`);
    const sub = S.items[id]?.sub;
    if (sub) seg.push(`📁 ${escapeHtml(sub)}`);
    // 相機品牌與型號（讀得到 EXIF 才顯示）
    if (m?.camera) seg.push(escapeHtml(m.camera));
    const w = m?.width || info.width;
    const h = m?.height || info.height;
    if (w && h) seg.push(`${w} × ${h}`);
    seg.push(size);
    seg.push(`建立 ${fmtDateTime(info.created)}`);
    seg.push(`修改 ${fmtDateTime(info.modified)}`);
    if (S.items[id]?.kind !== "text" && S.items[id]?.kind !== "video") seg.push(`色彩空間 ${escapeHtml(info.color_space ?? "未標示（視為 sRGB）")}`);
  } else {
    if (m?.camera) seg.push(escapeHtml(m.camera));
    if (m?.width && m?.height) seg.push(`${m.width} × ${m.height}`);
  }
  return seg.map((x) => `<span>${x}</span>`).join("");
}

function renderFileInfo() {
  const el = $("file-info");
  const id = S.focus;
  const it = id !== null ? S.items[id] : undefined;
  if (id === null || !it || S.removed.has(id) || !S.selected.has(id)) {
    el.innerHTML = "";
    el.title = "";
    return;
  }
  const key = `${S.session}:${id}`;
  // 文字檔可能剛在內建編輯器改過：大小、修改時間每次重新讀
  if (it.kind === "text") fileInfoCache.delete(key);
  const cached = fileInfoCache.get(key);
  el.innerHTML = fileInfoHtml(id, cached);
  el.title = it.files.join("\n");
  if (cached) return;
  // 快速按方向鍵瀏覽時不必每張都讀
  clearTimeout(fileInfoTimer);
  const session = S.session;
  fileInfoTimer = window.setTimeout(() => {
    api
      .fileInfo(session, id)
      .then((info) => {
        if (fileInfoCache.size > 2000) fileInfoCache.clear();
        fileInfoCache.set(`${session}:${id}`, info);
        if (S.session === session && S.focus === id) renderFileInfo();
      })
      .catch(() => {});
  }, 80);
}


// ---------------------------------------------------------------- folder

function trimSep(p: string) {
  return p.length > 1 ? p.replace(/[\\/]+$/, "") : p;
}
function samePath(a: string, b: string) {
  return trimSep(a) === trimSep(b);
}
/** 複製的目的地在目前資料夾底下、但它所在的第一層子資料夾還沒顯示（剛在選擇視窗裡新建的） */
function newSubdirFor(dest: string) {
  if (!S.dir) return false;
  const base = trimSep(S.dir);
  const d = trimSep(dest);
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  const prefix = base.endsWith(sep) ? base : base + sep;
  if (!d.startsWith(prefix)) return false;
  const first = d.slice(prefix.length).split(/[\\/]/)[0];
  return !!first && !S.subdirs.some((x) => samePath(x.path, prefix + first));
}

/** 開啟資料夾；成功回傳 true（quiet：失敗時不顯示錯誤，由呼叫端處理） */
/**
 * 還在寫入檔案的評等 / 標籤。重新讀取資料夾（新增資料夾、重新整理、切換分頁…）前要先等它們寫完，
 * 否則會讀到還沒寫進去的舊評等，畫面上看起來像評等被清掉
 */
const pendingWrites = new Set<Promise<unknown>>();
function trackWrite<T>(p: Promise<T>): Promise<T> {
  pendingWrites.add(p);
  const done = () => pendingWrites.delete(p);
  p.then(done, done);
  return p;
}

async function openFolder(path: string, quiet = false): Promise<boolean> {
  if (pendingWrites.size) await Promise.allSettled([...pendingWrites]);
  stick.clear();
  let res: OpenResult;
  try {
    res = await api.openFolder(path, S.recursive);
  } catch (e) {
    if (!quiet) toast(String(e));
    return false;
  }
  setEmptyMessage(null);
  Object.assign(S, {
    session: res.session,
    dir: res.dir,
    parent: res.parent,
    items: res.items,
    subdirs: res.subdirs,
    folderSel: "",
    focus: res.items.length ? 0 : null,
    anchor: res.items.length ? 0 : null,
    metaLoaded: 0,
  });
  S.meta.clear();
  S.overrides.clear();
  S.removed.clear();
  cull.clear();
  loadCustomOrder(res.dir);
  S.selected = new Set(res.items.length ? [0] : []);
  for (const k of FILTER_KEYS) S.filters[k].clear();
  flushEarlyMeta();

  const recent = [res.dir, ...storage<string[]>("recent", []).filter((p) => p !== res.dir)].slice(0, 8);
  store("recent", recent);
  store("last", res.dir);
  syncTabDir(res.dir);

  pathInput.value = res.dir;
  pathInput.scrollLeft = pathInput.scrollWidth;
  $("empty").classList.toggle("hidden", true);
  void folderTree.reveal(res.dir); // 資料夾樹維持原狀，只反白目前資料夾並展開到它的位置
  gridEl.scrollTop = 0;
  update({ resetGrid: true });
  gridEl.focus();
  const cloudN = res.items.filter((it) => it.cloud).length;
  if (cloudN)
    toast(`有 ${cloudN} 個項目還在 iCloud 上（顯示雲朵）。選取後按右鍵「從 iCloud 下載」，下載好就會出現縮圖`, 8000);
  else if (res.truncated) toast(`項目太多，只顯示前 ${res.items.length} 個（可以改開比較下層的資料夾）`, 6000);
  else if (!res.items.length && !res.subdirs.length) toast("這個資料夾沒有支援的照片");
  return true;
}

function folderLabel(p: string) {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

/** 空白畫面的說明文字（null = 預設） */
function setEmptyMessage(msg: string | null) {
  $("empty").querySelector("p")!.textContent = msg ?? "開啟一個照片資料夾開始選片";
}

/**
 * 開啟資料夾；資料夾已不存在（被刪除、改名、外接硬碟沒接上）時改開最近一層還存在的上層資料夾。
 * 回傳實際開啟的資料夾；連上層都找不到時清空畫面並回傳 null（不會繼續顯示別的資料夾的照片）
 */
async function openFolderOrParent(dir: string): Promise<string | null> {
  if (await openFolder(dir, true)) return S.dir;
  const parent = await api.existingAncestor(dir).catch(() => null);
  if (parent && (await openFolder(parent, true))) {
    toast(`「${folderLabel(dir)}」已不存在，改為顯示上一層「${folderLabel(parent)}」`, 5000);
    return S.dir;
  }
  showMissingFolder(dir);
  return null;
}

/** 找不到資料夾：清空畫面並說明（分頁記錄的路徑保留，外接硬碟接回來後切回分頁就能開） */
function showMissingFolder(dir: string) {
  Object.assign(S, { dir: "", parent: null, items: [], subdirs: [], focus: null, anchor: null, folderSel: "" });
  S.selected = new Set();
  S.meta.clear();
  for (const k of FILTER_KEYS) S.filters[k].clear();
  pathInput.value = dir;
  setEmptyMessage(`找不到資料夾「${folderLabel(dir)}」，可能已被刪除、改名，或外接硬碟沒有接上。`);
  $("empty").classList.remove("hidden");
  update({ resetGrid: true });
  toast(`找不到資料夾「${folderLabel(dir)}」`, 5000);
}

/** 重新整理（⌘R）：重新讀取資料夾（新增 / 變更的檔案），保留選取、篩選與捲動位置，並重新載入縮圖 */
let refreshing = false;
async function refreshFolder() {
  if (!S.dir || refreshing) return;
  refreshing = true;
  try {
    await doRefreshFolder();
  } finally {
    refreshing = false;
  }
}

const recursiveBox = $<HTMLInputElement>("recursive");
function setRecursive(on: boolean) {
  S.recursive = on;
  recursiveBox.checked = on;
}
recursiveBox.addEventListener("change", () => {
  setRecursive(recursiveBox.checked);
  if (tabs[activeTab]) tabs[activeTab] = { ...tabs[activeTab], recursive: S.recursive };
  saveTabs();
  if (S.dir) void doRefreshFolder(true).then(() => toast(S.recursive ? "已顯示所有子資料夾裡的照片" : "只顯示這個資料夾的照片"));
  gridEl.focus();
});

/** 從 iCloud 下載：背景下載，每幾秒檢查一次，下載好的照片換上縮圖；全部好了重新讀取資料夾（讀評等等資料） */
async function downloadFromCloud(ids: number[]) {
  if (!ids.length) return;
  const session = S.session;
  let n: number;
  try {
    n = await api.downloadCloud(session, ids);
  } catch (e) {
    return toast(`無法從 iCloud 下載：${e}`);
  }
  if (!n) return void doRefreshFolder(true);
  toast(`正在從 iCloud 下載 ${n} 個檔案，好了會自動顯示縮圖`, 5000);
  let left = new Set(ids);
  const started = Date.now();
  const tick = async () => {
    if (S.session !== session) return;
    const still = new Set(await api.cloudStatus(session, [...left]).catch(() => [...left]));
    const done = [...left].filter((id) => !still.has(id));
    if (done.length) {
      for (const id of done) if (S.items[id]) S.items[id].cloud = false;
      grid.reloadThumbs(new Set(done));
      grid.refresh();
    }
    left = still;
    if (!left.size) {
      toast("iCloud 下載完成");
      return void doRefreshFolder(true);
    }
    if (Date.now() - started < 60 * 60 * 1000) setTimeout(() => void tick(), 4000);
  };
  setTimeout(() => void tick(), 3000);
}

/**
 * 開著資料夾時，照片被 iCloud 移到雲端（「最佳化 Mac 儲存空間」）或下載回來：
 * 每 15 秒檢查一次目前資料夾的照片，有變化就更新 iCloud 標記與縮圖，不用手動重新整理
 */
setInterval(() => {
  if (document.hidden || !S.dir || !S.view.length || editor.isOpen || slideshow.active) return;
  const session = S.session;
  const ids = S.view.slice(0, 3000).filter((it) => it.kind !== "text").map((it) => it.id);
  void api
    .cloudStatus(session, ids)
    .then((inCloud) => {
      if (S.session !== session) return;
      const now = new Set(inCloud);
      const changed = new Set<number>();
      for (const id of ids) {
        const it = S.items[id];
        if (it && !!it.cloud !== now.has(id)) {
          it.cloud = now.has(id);
          changed.add(id);
        }
      }
      if (changed.size) {
        grid.reloadThumbs(changed);
        grid.refresh();
      }
    })
    .catch(() => {});
}, 15000);

/** 第一次啟動的預設資料夾：下載項目（系統回報不出來時用 家目錄/Downloads） */
async function defaultStartFolder(): Promise<string | null> {
  const d = await downloadDir().catch(() => null);
  if (d) return d;
  const h = await homeDir().catch(() => null);
  return h ? join(h, "Downloads").catch(() => null) : null;
}

async function doRefreshFolder(quiet = false) {
  const selNames = new Set([...S.selected].map((id) => S.items[id]?.name));
  const focusName = S.focus !== null ? S.items[S.focus]?.name : undefined;
  const filters = FILTER_KEYS.map((k) => [k, new Set(S.filters[k])] as const);
  const top = gridEl.scrollTop;
  const before = S.dir;
  const opened = await openFolderOrParent(before);
  if (opened !== before) return; // 資料夾已不存在：已改開上一層（或清空畫面）
  for (const [k, v] of filters) S.filters[k] = v;
  const sel = S.items.filter((it) => selNames.has(it.name)).map((it) => it.id);
  if (sel.length) {
    S.selected = new Set(sel);
    const f = S.items.find((it) => it.name === focusName);
    S.focus = f ? f.id : sel[0];
    S.anchor = S.focus;
  }
  update();
  gridEl.scrollTop = top;
  grid.reloadThumbs();
  if (!quiet) toast("已重新整理");
}

// ---------------------------------------------------------------- 分頁（多個資料夾）
// 每個分頁記住自己的資料夾、選取、焦點、篩選、排序與捲動位置；切換分頁時重新開啟那個資料夾並還原
// （縮圖與預覽都在快取裡，切換很快）。分頁清單存在本機，下次開啟沿用。

interface TabState {
  dir: string;
  sel?: string[];
  focus?: string | null;
  anchor?: string | null;
  filters?: Partial<Record<FilterKey, string[]>>;
  sort?: string;
  sortDesc?: boolean;
  scroll?: number;
  /** 含子資料夾 */
  recursive?: boolean;
}

const IS_MAC_UI = /Mac/.test(navigator.platform) || navigator.userAgent.includes("Mac OS X");
let tabs: TabState[] = storage<TabState[]>("tabs", []).filter((t) => t && typeof t.dir === "string" && t.dir);
let activeTab = Math.min(Math.max(0, storage<number>("activeTab", 0)), Math.max(0, tabs.length - 1));
let switchingTab = false;

function saveTabs() {
  store("tabs", tabs);
  store("activeTab", activeTab);
}

/** 目前畫面的狀態 → 分頁記錄 */
function captureTab(): TabState {
  const name = (id: number | null) => (id !== null ? (S.items[id]?.name ?? null) : null);
  return {
    dir: S.dir,
    sel: [...S.selected].map((id) => S.items[id]?.name).filter((n): n is string => !!n),
    focus: name(S.focus),
    anchor: name(S.anchor),
    filters: Object.fromEntries(FILTER_KEYS.filter((k) => S.filters[k].size).map((k) => [k, [...S.filters[k]]])),
    sort: S.sort,
    sortDesc: S.sortDesc,
    scroll: gridEl.scrollTop,
    recursive: S.recursive,
  };
}

/** 開完資料夾後，還原分頁記住的選取、篩選、排序與捲動 */
function restoreTab(t: TabState) {
  stick.clear();
  const byName = new Map(S.items.map((it) => [it.name, it.id]));
  for (const k of FILTER_KEYS) S.filters[k] = new Set(t.filters?.[k] ?? []);
  if (t.sort) {
    S.sort = t.sort;
    $<HTMLSelectElement>("sort").value = t.sort;
  }
  if (typeof t.sortDesc === "boolean") {
    S.sortDesc = t.sortDesc;
    $("sort-dir").textContent = S.sortDesc ? "↑" : "↓";
  }
  const sel = (t.sel ?? []).map((n) => byName.get(n)).filter((id): id is number => id !== undefined);
  if (sel.length) S.selected = new Set(sel);
  const f = t.focus ? byName.get(t.focus) : undefined;
  if (f !== undefined) S.focus = f;
  const a = t.anchor ? byName.get(t.anchor) : undefined;
  S.anchor = a ?? S.focus;
  renderFilters();
  update({ resetGrid: true });
  const top = t.scroll ?? 0;
  requestAnimationFrame(() => {
    gridEl.scrollTop = top;
    grid.refreshViewport();
  });
}

/** 開資料夾後：目前分頁改成這個資料夾（沒有分頁時建立第一個） */
function syncTabDir(dir: string) {
  if (!tabs.length) {
    tabs = [{ dir }];
    activeTab = 0;
  } else if (!switchingTab) tabs[activeTab] = { ...tabs[activeTab], dir };
  saveTabs();
  renderTabs();
}

function canSwitchTab() {
  if (editor.isOpen) return toast("請先關閉調整視窗"), false;
  if (slideshow.active) return toast("請先結束幻燈片"), false;
  if (S.loupe) closeLoupe();
  if (S.compare.length) closeCompare();
  return true;
}

async function switchTab(i: number) {
  if (i === activeTab || i < 0 || i >= tabs.length || !canSwitchTab()) return;
  if (S.dir) tabs[activeTab] = captureTab();
  activeTab = i;
  await openTab(tabs[i]);
}

async function openTab(t: TabState) {
  switchingTab = true;
  try {
    renderTabs();
    setRecursive(!!t.recursive);
    const opened = await openFolderOrParent(t.dir);
    if (opened === t.dir) restoreTab(t);
    else if (opened) {
      // 改開了上層資料夾：分頁跟著換成這個資料夾（原本的選取、捲動位置不適用）
      Object.assign(t, { dir: opened, sel: [], focus: null, anchor: null, scroll: 0 });
      tabs[activeTab] = t;
    }
  } finally {
    switchingTab = false;
  }
  saveTabs();
  renderTabs();
}

/** 開新分頁（預設開同一個資料夾，之後在新分頁裡換資料夾即可） */
async function newTab(dir?: string) {
  if (!canSwitchTab()) return;
  const target = dir ?? S.dir;
  if (!target) return pickFolder();
  if (S.dir && tabs.length) tabs[activeTab] = captureTab();
  tabs.push({ dir: target });
  activeTab = tabs.length - 1;
  await openTab(tabs[activeTab]);
}

async function closeTab(i: number) {
  if (tabs.length <= 1) return toast("至少要保留一個分頁");
  if (i === activeTab && !canSwitchTab()) return;
  tabs.splice(i, 1);
  if (i < activeTab) {
    activeTab--;
    saveTabs();
    return renderTabs();
  }
  if (i > activeTab) {
    saveTabs();
    return renderTabs();
  }
  activeTab = Math.min(i, tabs.length - 1);
  await openTab(tabs[activeTab]);
}

/** 關閉其他分頁：只留下 keep 這一個（預設目前的分頁） */
async function closeOtherTabs(keep = activeTab) {
  if (tabs.length <= 1) return toast("目前只有一個分頁");
  if (keep !== activeTab) {
    if (!canSwitchTab()) return;
    await switchTab(keep);
  }
  const n = tabs.length - 1;
  tabs = [S.dir ? captureTab() : tabs[activeTab]];
  activeTab = 0;
  saveTabs();
  renderTabs();
  toast(`已關閉其他 ${n} 個分頁`);
}

function tabName(dir: string) {
  const parts = dir.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? dir;
}

function renderTabs() {
  const bar = $("tabbar");
  bar.innerHTML =
    tabs
      .map(
        (t, i) =>
          `<div class="tab${i === activeTab ? " active" : ""}" data-tab="${i}" title="${escapeHtml(t.dir)}${i < 9 ? `（⌘${i + 1}）` : ""}"><span class="tab-name">${escapeHtml(tabName(t.dir))}</span>${tabs.length > 1 ? `<button class="tab-x" data-close="${i}" title="關閉分頁（⌘W）">✕</button>` : ""}</div>`,
      )
      .join("") +
    `<button id="tab-new" class="tab-new" title="新增分頁（⌘T）">＋</button>` +
    // 關閉其他分頁（只有一個分頁時不顯示）
    (tabs.length > 1
      ? `<button id="tab-close-others" class="tab-close-others" title="關閉其他分頁，只留下目前這個（⌥⌘W）"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="4.5" y="1.5" width="10" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M2 5v7.5A1.5 1.5 0 0 0 3.5 14H11" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M7.5 4.5l4 4M11.5 4.5l-4 4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></button>`
      : "");
}

// ---- 把照片拖到其他分頁 = 複製 / 移動到那個分頁的資料夾
// 縮圖拖曳是系統原生拖曳（也能拖到 Finder 等其他程式），所以在視窗的 drop 事件裡判斷放在哪個分頁上

/** macOS 拖放座標含標題列（紅黃綠按鈕那一條）的高度：量一次標題列高度，換算成網頁座標時扣掉 */
let titleBarH = 0;
async function measureTitleBar() {
  if (!IS_MAC_UI) return;
  try {
    const w = getCurrentWindow();
    const [inner, outer, sf] = await Promise.all([w.innerPosition(), w.outerPosition(), w.scaleFactor()]);
    const h = (inner.y - outer.y) / (sf || 1);
    titleBarH = h > 0 && h < 120 ? h : 28;
  } catch {
    titleBarH = 28;
  }
}
void measureTitleBar();
window.addEventListener("resize", () => void measureTitleBar());

/** 拖放座標下的網頁元素（macOS：座標是點、從視窗最上緣含標題列算起；其他系統是實體像素） */
function elementAtDrop(pos: { x: number; y: number } | undefined): HTMLElement | null {
  if (!pos) return null;
  if (IS_MAC_UI) return document.elementFromPoint(pos.x, pos.y - titleBarH) as HTMLElement | null;
  const dpr = window.devicePixelRatio || 1;
  return document.elementFromPoint(pos.x / dpr, pos.y / dpr) as HTMLElement | null;
}

/** 視窗座標下的分頁索引；不在分頁上回傳 -1 */
function tabAt(pos: { x: number; y: number } | undefined): number {
  const t = elementAtDrop(pos)?.closest<HTMLElement>("[data-tab]");
  return t ? Number(t.dataset.tab) : -1;
}

/** 視窗座標下縮圖區的資料夾格子 */
function folderCellAt(pos: { x: number; y: number } | undefined): HTMLElement | null {
  return elementAtDrop(pos)?.closest<HTMLElement>(".folder-cell[data-path]") ?? null;
}

function markDropTab(i: number) {
  document.querySelectorAll<HTMLElement>("#tabbar [data-tab]").forEach((t) => t.classList.toggle("drop-target", Number(t.dataset.tab) === i && i !== activeTab));
}

function markDropFolder(el: HTMLElement | null) {
  document.querySelectorAll<HTMLElement>(".folder-cell.drop-target").forEach((c) => c !== el && c.classList.remove("drop-target"));
  el?.classList.add("drop-target");
}

/** 放到分頁上：問要複製還是移動（仿 Finder 的右鍵拖曳選單） */
function dropOnTab(i: number, ids: number[]) {
  const t = tabs[i];
  if (!t || i === activeTab || !ids.length) return;
  if (t.dir === S.dir) return toast("這個分頁和目前是同一個資料夾");
  const tabEl = document.querySelector<HTMLElement>(`#tabbar [data-tab="${i}"]`);
  showDropMenu(tabEl?.getBoundingClientRect(), tabName(t.dir), t.dir, ids);
}

/** 放到縮圖區的子資料夾上：一樣問要複製還是移動 */
function dropOnFolder(el: HTMLElement, ids: number[]) {
  const path = el.dataset.path;
  if (!path || !ids.length) return;
  const r = el.getBoundingClientRect();
  showDropMenu(new DOMRect(r.left, r.top + r.height * 0.55, r.width, 0), folderLabel(path), path, ids);
}

function showDropMenu(r: DOMRect | undefined, name: string, dest: string, ids: number[]) {
  const menu = $("tab-drop-menu");
  $("tab-drop-title").textContent = `${ids.length} 個項目 → 「${name}」`;
  menu.style.left = `${Math.max(8, Math.min(window.innerWidth - 230, r ? r.left : 100))}px`;
  menu.style.top = `${r ? r.bottom + 4 : 80}px`;
  menu.classList.remove("hidden");
  const done = (mode: "copy" | "move" | null) => {
    menu.classList.add("hidden");
    menu.onclick = null;
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("pointerdown", onAway, true);
    if (mode) void transferIds(ids, dest, mode, false);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") e.preventDefault(), e.stopPropagation(), done(null);
    if (e.key === "Enter") e.preventDefault(), e.stopPropagation(), done("copy");
  };
  const onAway = (e: PointerEvent) => {
    if (!menu.contains(e.target as Node)) done(null);
  };
  menu.onclick = (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-drop]");
    if (b) done(b.dataset.drop === "cancel" ? null : (b.dataset.drop as "copy" | "move"));
  };
  setTimeout(() => {
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onAway, true);
  }, 0);
}

/** 拖曳開始時的照片（放下時選取可能已改變）與拖出去的檔案路徑（用來認出「自己的拖曳」） */
let dragIds: number[] = [];
let dragFiles = new Set<string>();
let dragAt = 0;

$("tabbar").addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const x = t.closest<HTMLElement>("[data-close]");
  if (x) return void closeTab(Number(x.dataset.close));
  if (t.closest("#tab-new")) return void newTab();
  if (t.closest("#tab-close-others")) return void closeOtherTabs();
  const tab = t.closest<HTMLElement>("[data-tab]");
  if (tab) void switchTab(Number(tab.dataset.tab));
});
// 右鍵點分頁：關閉分頁 / 關閉其他分頁
let ctxTab = -1;
$("tabbar").addEventListener("contextmenu", (e) => {
  const tab = (e.target as HTMLElement).closest<HTMLElement>("[data-tab]");
  if (!tab) return;
  e.preventDefault();
  ctxTab = Number(tab.dataset.tab);
  const mod = IS_MAC_UI ? "⌘" : "Ctrl+";
  const alt = IS_MAC_UI ? "⌥" : "Alt+";
  ctxMenu.innerHTML =
    `<div class="item" data-a="t-rename"><span>重新命名資料夾…</span><kbd></kbd></div><div class="sep"></div>` +
    [
      ["t-close", "關閉分頁", ctxTab === activeTab ? `${mod}W` : ""],
      ["t-others", "關閉其他分頁", ctxTab === activeTab ? `${alt}${mod}W` : ""],
    ]
      .map(([a, label, key]) => `<div class="item${tabs.length <= 1 ? " disabled" : ""}" data-a="${a}"><span>${label}</span><kbd>${key}</kbd></div>`)
      .join("");
  ctxMenu.classList.remove("hidden");
  ctxMenu.style.left = `${Math.min(e.clientX, innerWidth - ctxMenu.offsetWidth - 6)}px`;
  ctxMenu.style.top = `${Math.min(e.clientY, innerHeight - ctxMenu.offsetHeight - 6)}px`;
});
// 中鍵點分頁 = 關閉（與瀏覽器相同）
$("tabbar").addEventListener("auxclick", (e) => {
  if (e.button !== 1) return;
  const tab = (e.target as HTMLElement).closest<HTMLElement>("[data-tab]");
  if (tab) void closeTab(Number(tab.dataset.tab));
});
// 雙擊分頁列空白處 = 新分頁
$("tabbar").addEventListener("dblclick", (e) => {
  if (e.target === $("tabbar")) void newTab();
});

/** 重新產生選取照片的縮圖（刪掉快取重新讀取原檔） */
async function regenerateThumbs() {
  const ids = [...S.selected];
  if (!ids.length) return toast("請先選取照片");
  try {
    await api.forgetThumbs(S.session, ids);
  } catch (e) {
    return toast(`無法重新產生縮圖：${e}`);
  }
  grid.reloadThumbs(new Set(ids));
  toast(`正在重新產生 ${ids.length} 張縮圖`);
}

async function pickFolder() {
  const dir = await openDialog({ directory: true, defaultPath: S.dir || undefined });
  if (typeof dir === "string") openFolder(dir);
}

const folderTree = new FolderTree(
  $("folder-tree"),
  (path, ev) => {
    // ⌘ / Ctrl + 點資料夾：在新分頁開啟
    if (ev && (ev.metaKey || ev.ctrlKey)) return void newTab(path);
    if (path !== S.dir) void openFolder(path);
  },
  () => S.dir,
  $("fav-tree"),
);
$("fav-add-btn").addEventListener("click", () => {
  if (!S.dir) return toast("請先開啟一個資料夾");
  toast(folderTree.addFavorite(S.dir) ? `已把「${folderLabel(S.dir)}」加入我的最愛` : "這個資料夾已經在我的最愛裡");
});

/** 右鍵選單裡「我的最愛」的項目（mineRoot = 點的是我的最愛最上層那一列） */
function favMenuItems(path: string, mineRoot = false): [string, string][] {
  if (mineRoot)
    return [
      ["fav-up", "在我的最愛中上移"],
      ["fav-down", "在我的最愛中下移"],
      ["fav-remove", "從我的最愛移除"],
    ];
  return [folderTree.isFavorite(path) ? ["fav-remove", "從我的最愛移除"] : ["fav-add", "加入我的最愛"]];
}
$("tree-refresh").addEventListener("click", () => void folderTree.refresh());
// 左側資料夾按右鍵：開啟、在新分頁開啟、在 Finder 中開啟、重新命名
const onTreeContext = (e: MouseEvent) => {
  e.preventDefault();
  const row = (e.target as HTMLElement).closest<HTMLElement>(".tree-row");
  if (!row?.dataset.path) return;
  ctxFolder = row.dataset.path;
  const items: [string, string][] = [
    ["f-open", "開啟"],
    ["f-tab", "在新分頁開啟"],
    ["f-reveal", IS_MAC_UI ? "在 Finder 中開啟" : "在檔案總管中開啟"],
    ["-", ""],
    ...favMenuItems(row.dataset.path, row.dataset.mine === "root"),
    ["-", ""],
    ["f-rename", "重新命名…"],
  ];
  ctxMenu.innerHTML = items
    .map(([a, label]) => (a === "-" ? `<div class="sep"></div>` : `<div class="item" data-a="${a}"><span>${label}</span><kbd></kbd></div>`))
    .join("");
  ctxMenu.classList.remove("hidden");
  ctxMenu.style.left = `${Math.min(e.clientX, innerWidth - ctxMenu.offsetWidth - 6)}px`;
  ctxMenu.style.top = `${Math.min(e.clientY, innerHeight - ctxMenu.offsetHeight - 6)}px`;
};
// 左側資料夾也可以拖到分頁列的「＋」開新分頁
const onTreeDown = (ev: MouseEvent) => {
  const row = (ev.target as HTMLElement).closest<HTMLElement>(".tree-row");
  if (!row || ev.button !== 0 || !row.dataset.path) return;
  startFolderDrag(row.dataset.path, row.querySelector(".nm")?.textContent ?? row.dataset.path, ev);
};
for (const id of ["folder-tree", "fav-tree"]) {
  $(id).addEventListener("contextmenu", onTreeContext);
  $(id).addEventListener("mousedown", onTreeDown);
}
$("btn-open").addEventListener("click", pickFolder);
$("btn-open-2").addEventListener("click", pickFolder);
// 我的最愛、資料夾區塊收合
for (const [treeId, group] of [["folder-tree", "folders"], ["fav-tree", "favs"]] as const) {
  const sec = $(treeId).closest("section")!;
  sec.classList.add("folder-sec");
  const h3 = sec.querySelector("h3")!;
  h3.classList.add("fg-head");
  h3.insertAdjacentHTML("afterbegin", `<svg class="fg-chev" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`);
  const apply = () => sec.classList.toggle("folded", collapsedGroups.has(group));
  apply();
  h3.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("button")) return;
    toggleGroup(group);
    apply();
  });
}

$("btn-up").addEventListener("click", () => S.parent && openFolder(S.parent));
$("btn-refresh").addEventListener("click", () => void refreshFolder());
$("recent").addEventListener("click", (ev) => {
  const li = (ev.target as HTMLElement).closest("li") as HTMLElement | null;
  if (li?.dataset.path) openFolder(li.dataset.path);
});

// 小資料夾的中繼資料可能在「開啟資料夾」的回應之前就送到（此時還不知道新的 session），
// 先暫存，等 openFolder 設定好 session 再套用，避免評等、標籤沒有顯示
const earlyMeta: { session: number; metas?: [number, Meta][]; done?: boolean }[] = [];

/**
 * 標籤名稱自動跟上 Bridge 的語言：設定還是英文的 Bridge 預設（Select、Approved…），
 * 檔案裡卻是中文 Bridge 寫的（選取、已審批…）→ 自動改用中文那組，之後在這裡標的 Bridge 也認得
 */
let labelAutoChecked = false;
function autoMatchLabelNames(metas: [number, Meta][]) {
  if (labelAutoChecked) return;
  const cur = getLabelNames();
  const isEnBridge = LABELS.every((l) => cur[l.key] === LABEL_PRESETS[0].names[l.key]);
  if (LABELS.every((l) => cur[l.key] === OLD_BRIDGE_ZH[l.key])) {
    // 上一版自動套用的繁中名稱有三個寫錯，直接更正成 Bridge 實際的名稱
    labelAutoChecked = true;
    setLabelNames({ ...LABEL_PRESETS.find((x) => x.id === "bridge-zh")!.names });
    return;
  }
  if (!isEnBridge) return void (labelAutoChecked = true);
  for (const [, m] of metas) {
    const pid = labelPresetOf(m.label);
    if (!pid) continue;
    labelAutoChecked = true;
    if (pid === "bridge-zh" || pid === "bridge-zhcn") {
      const p = LABEL_PRESETS.find((x) => x.id === pid)!;
      setLabelNames({ ...p.names });
      toast(`偵測到 Bridge 使用中文標籤名稱，已自動改用「${p.name}」（系統設定 → 標籤名稱）`, 6000);
    }
    return;
  }
}

function applyMetaBatch(metas: [number, Meta][]) {
  for (const [id, m] of metas) {
    const o = S.overrides.get(id);
    S.meta.set(id, o ? { ...m, ...o } : m);
  }
  autoMatchLabelNames(metas);
  S.metaLoaded += metas.length;
  scheduleUpdate();
  // 焦點那張的相機資訊剛讀到：更新最下面的檔案資訊
  if (S.focus !== null && metas.some(([id]) => id === S.focus)) renderFileInfo();
}

function flushEarlyMeta() {
  const mine = earlyMeta.filter((e) => e.session === S.session);
  earlyMeta.length = 0;
  for (const e of mine) {
    if (e.metas) applyMetaBatch(e.metas);
    if (e.done) {
      S.metaLoaded = S.items.length;
      scheduleUpdate();
    }
  }
}

on<{ session: number; metas: [number, Meta][] }>("meta-batch", (e) => {
  if (e.payload.session > S.session) return void earlyMeta.push({ session: e.payload.session, metas: e.payload.metas });
  if (e.payload.session !== S.session) return;
  applyMetaBatch(e.payload.metas);
});
on<number>("meta-done", (e) => {
  if (e.payload > S.session) return void earlyMeta.push({ session: e.payload, done: true });
  if (e.payload !== S.session) return;
  S.metaLoaded = S.items.length;
  scheduleUpdate();
});

// ---------------------------------------------------------------- 選片分析

// 「選片分析」功能已從介面移除（後端程式保留，未來需要時可再開啟）

on<{ session: number; results: [number, Analysis][] }>("analysis-batch", (e) => {
  if (e.payload.session !== S.session) return;
  for (const [id, a] of e.payload.results) cull.add(id, a);
  cull.recompute();
  scheduleUpdate();
  if (S.loupe && e.payload.results.some(([id]) => id === S.focus)) renderFaces();
});
on<number>("analysis-done", (e) => {
  if (e.payload !== S.session) return;
  cull.running = false;
  cull.recompute();
  const n = live().filter((i) => cull.issues(i.id)?.cull).length;
  toast(`選片分析完成：${n} 張建議淘汰（左側「選片建議」可篩選）`, 4000);
  update({ resetGrid: true });
});


// ---------------------------------------------------------------- selection

// 在縮圖上選到一張照片時，背景先準備它的全螢幕預覽，按空白鍵時多半已經好了
const gridPrefetched: unknown[] = [];
const prefetchFocus = debounce((id: number) => {
  if (S.loupe || S.focus !== id) return;
  gridPrefetched.length = 0;
  prefetchImg(url.medium(S.session, id), gridPrefetched);
  prefetchImg(url.preview(S.session, id), gridPrefetched);
}, 350);

function setFocus(id: number, extend: boolean) {
  // 回到照片：取消資料夾的選取
  if (S.folderSel) grid.selectFolder("");
  S.focus = id;
  // 還在 iCloud 上的照片不要預先載入（會觸發下載）
  if (!S.loupe && !S.items[id]?.cloud) prefetchFocus(id);
  if (extend && S.anchor !== null && S.viewIndex.has(S.anchor)) {
    const a = S.viewIndex.get(S.anchor)!;
    const b = S.viewIndex.get(id)!;
    S.selected = new Set(S.view.slice(Math.min(a, b), Math.max(a, b) + 1).map((i) => i.id));
  } else {
    S.selected = new Set([id]);
    S.anchor = id;
  }
  const idx = S.viewIndex.get(id);
  if (idx !== undefined) grid.scrollToIndex(idx);
  grid.render();
  grid.refresh();
  renderStatus();
  if (S.loupe) showLoupe();
}

function onCellClick(index: number, ev: MouseEvent) {
  const id = S.view[index].id;
  gridEl.focus();
  if (ev.shiftKey) {
    setFocus(id, true);
  } else if (ev.ctrlKey || ev.metaKey) {
    S.selected.has(id) ? S.selected.delete(id) : S.selected.add(id);
    S.focus = id;
    S.anchor = id;
    grid.refresh();
    renderStatus();
  } else if (S.selected.has(id) && S.selected.size > 1) {
    // 在多選中的某張上按下：先保留整組選取（可能要拖曳到其他程式），
    // 放開時若沒有拖曳才改成只選這一張（與 Finder / Bridge 相同）
    if (ev.button === 0) pendingCollapse = id;
  } else {
    setFocus(id, false);
  }
}

let pendingCollapse: number | null = null;

function onCellUp(index: number) {
  const id = S.view[index]?.id;
  if (pendingCollapse !== null && pendingCollapse === id) setFocus(id, false);
  pendingCollapse = null;
}

// ---------------------------------------------------------------- 拖曳到其他程式

const dragRaw = $<HTMLInputElement>("drag-raw");
dragRaw.checked = storage("dragRaw", false);
dragRaw.addEventListener("change", () => store("dragRaw", dragRaw.checked));

let dragging = false;

/** 把目前選取的照片（依畫面順序）拖到 Finder、LINE、瀏覽器、Photoshop… */
async function onCellDrag(index: number) {
  pendingCollapse = null;
  const id = S.view[index]?.id;
  if (id === undefined || dragging) return;
  if (!S.selected.has(id)) setFocus(id, false);
  const ids = S.view.filter((it) => S.selected.has(it.id)).map((it) => it.id);
  if (!ids.length) return;
  // Windows / Linux：視窗內的拖移（排序、拖到分頁或子資料夾）自己處理；拖出視窗時才交給系統拖曳
  if (!IS_MAC_UI && !(await innerDrag(ids))) return;
  dragging = true;
  dragIds = ids;
  try {
    const edited = dragBake.checked && ids.some((id) => S.meta.get(id)?.edited);
    if (edited) document.body.style.cursor = "progress";
    const { files, icon } = await api.dragPrepare(S.session, ids, dragRaw.checked, dragBake.checked).finally(() => {
      document.body.style.cursor = "";
    });
    dragFiles = new Set(files);
    dragAt = Date.now();
    await startDrag({ item: files, icon, mode: "copy" });
  } catch (e) {
    console.warn("drag failed", e);
  } finally {
    dragging = false;
  }
}

/**
 * 視窗內拖移（Windows 的系統拖曳放回自己視窗時收不到正確的放下事件）：
 * 跟著滑鼠顯示插入位置 / 反白分頁、子資料夾；在視窗內放開就直接處理。
 * 滑鼠拖出視窗（要拖到檔案總管、LINE…）時回傳 true，改由系統拖曳接手
 */
function innerDrag(ids: number[]): Promise<boolean> {
  return new Promise((resolve) => {
    const ghost = document.createElement("div");
    ghost.className = "inner-drag-ghost";
    ghost.textContent = ids.length > 1 ? `${ids.length} 張` : "1 張";
    document.body.appendChild(ghost);
    document.body.classList.add("inner-dragging");
    const hit = (ev: MouseEvent) => {
      const el = document.elementFromPoint(ev.clientX, ev.clientY);
      const t = tabs.length > 1 ? el?.closest<HTMLElement>("#tabbar [data-tab]") : null;
      const ti = t ? Number(t.dataset.tab) : -1;
      const fc = ti < 0 ? (el?.closest<HTMLElement>(".folder-cell[data-path]") ?? null) : null;
      const ins = ti < 0 && !fc && !editor.isOpen ? insertAtEl(el, ev.clientX) : null;
      return { ti, fc, ins };
    };
    const clear = () => {
      markDropTab(-1);
      markDropFolder(null);
      markInsert(null);
    };
    const finish = (out: boolean) => {
      window.removeEventListener("mousemove", move, true);
      window.removeEventListener("mouseup", up, true);
      document.removeEventListener("keydown", key, true);
      ghost.remove();
      document.body.classList.remove("inner-dragging");
      clear();
      resolve(out);
    };
    const move = (ev: MouseEvent) => {
      if ((ev.buttons & 1) === 0) return up(ev);
      const outside = ev.clientX <= 1 || ev.clientY <= 1 || ev.clientX >= window.innerWidth - 2 || ev.clientY >= window.innerHeight - 2;
      if (outside) return finish(true);
      ghost.style.left = `${ev.clientX + 14}px`;
      ghost.style.top = `${ev.clientY + 12}px`;
      const h = hit(ev);
      markDropTab(h.ti);
      markDropFolder(h.fc);
      markInsert(h.ins);
    };
    const up = (ev: MouseEvent) => {
      const h = hit(ev);
      finish(false);
      if (h.ti >= 0) dropOnTab(h.ti, ids);
      else if (h.fc) dropOnFolder(h.fc, ids);
      else if (h.ins) void reorderTo(h.ins.target, ids);
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        finish(false);
      }
    };
    window.addEventListener("mousemove", move, true);
    window.addEventListener("mouseup", up, true);
    document.addEventListener("keydown", key, true);
  });
}

/** 大圖裡換下一張 / 上一張：有圈選時只在圈選的照片之間換，而且不取消圈選 */
function loupeStep(delta: number) {
  if (!loupeSet) return moveFocus(delta);
  const set = loupeSet.filter((id) => S.viewIndex.has(id));
  if (!set.length) return;
  const cur = S.focus === null ? -1 : set.indexOf(S.focus);
  const id = set[Math.max(0, Math.min(set.length - 1, cur + delta))];
  if (id === S.focus) return;
  S.focus = id;
  const idx = S.viewIndex.get(id);
  if (idx !== undefined) grid.scrollToIndex(idx);
  grid.render();
  grid.refresh();
  renderStatus();
  showLoupe();
}

function moveFocus(delta: number, extend = false) {
  if (!S.view.length) return;
  const cur = S.focus !== null ? (S.viewIndex.get(S.focus) ?? 0) : -1;
  const next = Math.max(0, Math.min(S.view.length - 1, cur + delta));
  setFocus(S.view[next].id, extend);
}

/** 評分 / 標籤要套用的對象 */
// ---------------------------------------------------------------- 刪除（移到垃圾桶）

function settingBox(id: string, key: string, def: boolean) {
  const el = $<HTMLInputElement>(id);
  el.checked = storage(key, def);
  el.addEventListener("change", () => store(key, el.checked));
  return el;
}
const transferBake = settingBox("transfer-bake", "transferBake", true);
const renameBake = settingBox("rename-bake", "renameBake", true);
const dragBake = settingBox("drag-bake", "dragBake", true);
const zipBake = settingBox("zip-bake", "zipBake", true);
const zipRaw = settingBox("zip-raw", "zipRaw", false);

// 系統設定：左側要顯示哪些篩選組（調整 / 相機 / 鏡頭）
// 預設不顯示「相機」「鏡頭」篩選（可在系統設定打開）
const hiddenGroups = new Set<string>(storage<string[]>("hiddenFilterGroups", ["camera", "lens"]));
document.querySelectorAll<HTMLInputElement>("[data-show-group]").forEach((cb) => {
  const k = cb.dataset.showGroup!;
  cb.checked = !hiddenGroups.has(k);
  cb.addEventListener("change", () => {
    if (cb.checked) hiddenGroups.delete(k);
    else {
      hiddenGroups.add(k);
      // 隱藏時一併清掉這組的勾選，避免看不到的篩選還在作用
      if (S.filters[k as FilterKey].size) {
        S.filters[k as FilterKey].clear();
        update({ resetGrid: true });
      }
    }
    store("hiddenFilterGroups", [...hiddenGroups]);
    renderFilters();
  });
});

const confirmDelete = $<HTMLInputElement>("confirm-delete");
confirmDelete.checked = storage("confirmDelete", true);
confirmDelete.addEventListener("change", () => store("confirmDelete", confirmDelete.checked));
let deleting = false;

async function deleteTargets() {
  const ids = targets();
  if (!ids.length || deleting) return;
  const files = ids.reduce((n, id) => n + S.items[id].files.length, 0);
  const what = ids.length === 1 ? `「${S.items[ids[0]].name}」` : `${ids.length} 張照片`;
  if (confirmDelete.checked) {
    const extra = files > ids.length ? `（含配對的 RAW/JPEG，共 ${files} 個檔案）` : "";
    const ok = await ask(`把${what}${extra}移到垃圾桶？\n刪錯了可以按 ${IS_MAC_UI ? "⌘Z" : "Ctrl+Z"} 或「↶ 復原」放回原處。`, {
      title: "刪除照片",
      kind: "warning",
      okLabel: "移到垃圾桶",
      cancelLabel: "取消",
    });
    if (!ok) return;
  }
  deleting = true;
  try {
    const r = await api.deleteItems(S.session, ids);
    const failedNames = new Set(r.failed.map((f) => f.split("：")[0]));
    const gone = ids.filter((id) => !failedNames.has(S.items[id].name));
    gone.forEach((id) => S.removed.add(id));
    // 記下垃圾桶裡的位置，按「復原」就能放回原處
    if (gone.length && r.trashed?.length) {
      pushUndo({ session: S.session, field: "delete", ids: gone, pairs: r.trashed });
    }
    // 停在同一個資料夾，焦點移到原本位置的下一張（recomputeView 會處理）
    // 只看圈選時：刪掉的從圈選裡拿掉，焦點留在圈選裡的下一張；刪光了就離開大圖
    let setNext: number | null = null;
    if (S.loupe && loupeSet) {
      const at = S.focus === null ? 0 : Math.max(0, loupeSet.indexOf(S.focus));
      const rest = loupeSet.filter((id) => !S.removed.has(id));
      const after = loupeSet.slice(at).find((id) => !S.removed.has(id));
      setNext = after ?? rest[rest.length - 1] ?? null;
      loupeSet = rest;
      if (!rest.length) closeLoupe();
    }
    if (S.loupe && !live().length) closeLoupe();
    update({ resetGrid: true }); // 重新排版（保留捲動位置）
    if (S.loupe && loupeSet && setNext !== null && S.viewIndex.has(setNext)) {
      S.focus = setNext;
      S.selected = new Set(loupeSet.filter((id) => S.viewIndex.has(id)));
      grid.refresh();
      renderStatus();
    }
    if (S.loupe) showLoupe();
    if (r.failed.length) {
      console.warn(r.failed);
      const perm = r.failed.some((f) => f.includes("沒有權限"));
      const isMac = /Mac/.test(navigator.platform) || navigator.userAgent.includes("Mac OS X");
      const names = r.failed.slice(0, 3).map((f) => f.split("：")[0]).join("、") + (r.failed.length > 3 ? "…" : "");
      toast(
        `有 ${r.failed.length} 個項目無法刪除（${names}）` +
          (perm && isMac
            ? "：沒有權限。請到「系統設定 → 隱私權與安全性 → 自動化」允許小日子寫真館控制 Finder，或在「檔案與檔案夾」允許存取該資料夾後再試一次。"
            : perm
              ? "：沒有權限。"
              : `：${r.failed[0].split("：").slice(1).join("：")}`),
        10000,
      );
    }
    else toast(`已將${what}移到垃圾桶（按 ${IS_MAC_UI ? "⌘Z" : "Ctrl+Z"} 或「↶ 復原」可以放回）`, 3500);
  } catch (e) {
    toast(`刪除失敗：${e}`);
  } finally {
    deleting = false;
  }
}

function targets(): number[] {
  // 選了資料夾：照片相關的動作（評等、刪除、旋轉…）都不作用在照片上
  if (S.folderSel && !S.loupe && !S.compare.length && !slideshow.active) return [];
  if (slideshow.active) {
    const id = slideshow.currentId();
    return id === null ? [] : [id];
  }
  if (S.compare.length) return [S.compare[S.compareActive]];
  if (S.loupe) return S.focus !== null ? [S.focus] : [];
  if (S.focus !== null && S.selected.has(S.focus) && S.selected.size > 1) return [...S.selected];
  return S.focus !== null ? [S.focus] : [];
}

/** 復原（⌘Z / Ctrl+Z、工具列「↶ 復原」）：一步一步退回星號、拒絕、色彩標籤的修改。換資料夾就清空 */
type UndoStep =
  | { session: number; field: "rating" | "label"; prev: [number, number | string | null][] }
  | { session: number; field: "delete"; ids: number[]; pairs: [string, string][] }
  | { session: number; field: "folder"; name: string; pairs: [string, string][] };
const undoStack: UndoStep[] = [];
function pushUndo(step: UndoStep) {
  undoStack.push(step);
  if (undoStack.length > 200) undoStack.shift();
  updateUndoButton();
}
function updateUndoButton() {
  const b = document.getElementById("btn-undo") as HTMLButtonElement | null;
  if (!b) return;
  const n = undoStack.filter((u) => u.session === S.session).length;
  b.disabled = !n;
  b.title = n ? `復原上一步的星號 / 標籤修改或刪除（${IS_MAC_UI ? "⌘Z" : "Ctrl+Z"}），還可以復原 ${n} 步` : "沒有可以復原的動作";
}
async function undo() {
  while (undoStack.length && undoStack[undoStack.length - 1].session !== S.session) undoStack.pop();
  const step = undoStack.pop();
  updateUndoButton();
  if (!step) return toast("沒有可以復原的動作", 1500);
  if (step.field === "delete") return void undoDelete(step);
  if (step.field === "folder") return void undoFolder(step);
  const ids = step.prev.map(([id]) => id).filter((id) => S.items[id] && !S.removed.has(id));
  if (!ids.length) return;
  const now = new Map(ids.map((id) => [id, step.field === "rating" ? metaOf(id).rating : (metaOf(id).label ?? null)] as const));
  const byValue = new Map<number | string | null, number[]>();
  for (const [id, v] of step.prev) if (ids.includes(id)) byValue.set(v, [...(byValue.get(v) ?? []), id]);
  for (const [v, g] of byValue) g.forEach((id) => setLocal(id, step.field === "rating" ? { rating: v as number } : { label: v as string | null }));
  holdIfViewing(ids);
  update();
  if (!S.compare.length && !slideshow.active) {
    if (ids.length === 1) setFocus(ids[0], false);
    else if (!S.loupe) {
      S.focus = ids[0];
      S.selected = new Set(ids.filter((id) => S.viewIndex.has(id)));
      const idx = S.viewIndex.get(ids[0]);
      if (idx !== undefined) grid.scrollToIndex(idx);
      grid.refresh();
      renderStatus();
    }
  }
  toast(`已復原 ${ids.length} 張照片的${step.field === "rating" ? "星號" : "標籤"}`, 1500);
  try {
    for (const [v, g] of byValue)
      await trackWrite(step.field === "rating" ? api.setRating(S.session, g, v as number) : api.setLabel(S.session, g, v as string | null));
  } catch (e) {
    now.forEach((v, id) => setLocal(id, step.field === "rating" ? { rating: v as number } : { label: v as string | null }));
    update();
    toast(`復原失敗：${e}`);
  }
}

/** 復原刪除資料夾：放回原處後重新讀取目前的資料夾 */
async function undoFolder(step: Extract<UndoStep, { field: "folder" }>) {
  try {
    const r = await api.restoreTrashed(step.pairs);
    if (r.failed.length) return toast(`沒辦法放回資料夾「${step.name}」：${r.failed[0].split("：").slice(1).join("：")}`, 8000);
  } catch (e) {
    undoStack.push(step);
    updateUndoButton();
    return toast(`復原刪除失敗：${e}`);
  }
  await refreshFolder();
  void folderTree.refresh();
  toast(`已復原刪除：資料夾「${step.name}」放回原處`, 2000);
}

/** 復原刪除：把剛才移到垃圾桶的檔案放回原處，照片回到縮圖區並選起來 */
async function undoDelete(step: Extract<UndoStep, { field: "delete" }>) {
  let r: Awaited<ReturnType<typeof api.restoreTrashed>>;
  try {
    r = await api.restoreTrashed(step.pairs);
  } catch (e) {
    undoStack.push(step);
    updateUndoButton();
    return toast(`復原刪除失敗：${e}`);
  }
  // 這次會話還記得這些照片：檔案放回去之後直接讓它們重新出現（不用重新讀資料夾）
  const back = new Set((r.files ?? []).map((f) => f.split(/[\\/]/).pop()!));
  const ids = step.ids.filter((id) => S.items[id]?.files.some((f) => back.has(f)));
  ids.forEach((id) => S.removed.delete(id));
  update({ resetGrid: true });
  const shown = ids.filter((id) => S.viewIndex.has(id));
  if (shown.length && !S.compare.length && !slideshow.active) {
    if (shown.length === 1) setFocus(shown[0], false);
    else {
      S.focus = shown[0];
      S.anchor = shown[0];
      S.selected = new Set(shown);
      const idx = S.viewIndex.get(shown[0]);
      if (idx !== undefined) grid.scrollToIndex(idx);
      grid.refresh();
      renderStatus();
    }
  }
  const what = ids.length === 1 ? `「${S.items[ids[0]].name}」` : `${ids.length} 張照片`;
  if (r.failed.length)
    toast(`${ids.length ? `已放回${what}；` : ""}有 ${r.failed.length} 個檔案沒辦法放回：${r.failed.slice(0, 2).join("、")}`, 8000);
  else toast(`已復原刪除：${what}放回原處`, 2000);
}

function setLocal(id: number, patch: Partial<Meta>) {
  Object.assign(metaOf(id), patch);
  S.overrides.set(id, { ...(S.overrides.get(id) ?? {}), ...patch });
}

async function applyRating(rating: number | "toggle-reject") {
  const ids = targets();
  if (!ids.length) return;
  let value: number;
  if (rating === "toggle-reject") value = ids.every((id) => metaOf(id).rating < 0) ? 0 : -1;
  else value = rating;
  const prev = ids.map((id) => [id, metaOf(id).rating] as const);
  if (prev.every(([, r]) => r === value)) return void afterEdit(advanceTarget(ids));
  const advanceTo = advanceTarget(ids);
  const step: UndoStep = { session: S.session, field: "rating", prev: prev.map(([id, r]) => [id, r]) };
  pushUndo(step);
  holdIfViewing(ids);
  ids.forEach((id) => setLocal(id, { rating: value }));
  afterEdit(advanceTo);
  try {
    await trackWrite(api.setRating(S.session, ids, value));
  } catch (e) {
    prev.forEach(([id, r]) => setLocal(id, { rating: r }));
    undoStack.splice(undoStack.indexOf(step) >>> 0, 1);
    updateUndoButton();
    update();
    toast(`寫入評等失敗：${e}`);
  }
}

async function applyLabel(key: LabelKey) {
  const ids = targets();
  if (!ids.length) return;
  // 與 Bridge 相同：再按一次同色就移除標籤。寫入的文字使用設定的標籤名稱
  const value = ids.every((id) => labelKey(metaOf(id).label) === key) ? null : labelName(key);
  const prev = ids.map((id) => [id, metaOf(id).label ?? null] as const);
  const advanceTo = advanceTarget(ids);
  const step: UndoStep = { session: S.session, field: "label", prev: prev.map(([id, l]) => [id, l]) };
  pushUndo(step);
  holdIfViewing(ids);
  ids.forEach((id) => setLocal(id, { label: value }));
  afterEdit(advanceTo);
  try {
    await trackWrite(api.setLabel(S.session, ids, value));
  } catch (e) {
    prev.forEach(([id, l]) => setLocal(id, { label: l }));
    undoStack.splice(undoStack.indexOf(step) >>> 0, 1);
    updateUndoButton();
    update();
    toast(`寫入標籤失敗：${e}`);
  }
}

/** 資料夾評等（寫在資料夾裡的隱藏檔） */
async function rateFolder(rating: number | "toggle-reject") {
  const d = S.subdirs.find((x) => x.path === S.folderSel);
  if (!d) return;
  const prev = d.rating ?? 0;
  const value = rating === "toggle-reject" ? (prev < 0 ? 0 : -1) : rating;
  d.rating = value;
  update();
  try {
    await api.setFolderRating(d.path, value);
  } catch (e) {
    d.rating = prev;
    update();
    toast(String(e));
  }
}

/** 資料夾標籤：再按一次同色就移除（與照片相同） */
async function labelFolder(key: LabelKey) {
  const d = S.subdirs.find((x) => x.path === S.folderSel);
  if (!d) return;
  const prev = d.label ?? null;
  const value = labelKey(prev) === key ? null : labelName(key);
  d.label = value;
  update();
  try {
    await api.setFolderLabel(d.path, value);
  } catch (e) {
    d.label = prev;
    update();
    toast(String(e));
  }
}

function advanceTarget(ids: number[]): number | null {
  if (!($("auto-advance") as HTMLInputElement).checked || ids.length !== 1 || S.compare.length || slideshow.active) return null;
  const i = S.viewIndex.get(ids[0]);
  return i !== undefined && i + 1 < S.view.length ? S.view[i + 1].id : null;
}

function afterEdit(advanceTo: number | null) {
  update();
  if (advanceTo !== null && S.viewIndex.has(advanceTo)) setFocus(advanceTo, false);
}

// ---------------------------------------------------------------- loupe

const loupe = $("loupe");
const loupeImg = $<HTMLImageElement>("loupe-img");
const stage = $("loupe-stage");
const prefetched: unknown[] = [];
const faceLayer = $("loupe-faces");
let showFaces = storage("showFaces", true);

function renderFaces() {
  if (!S.loupe || S.zoom || !showFaces || S.focus === null) {
    faceLayer.innerHTML = "";
    return;
  }
  drawFaces(faceLayer, loupeImg, cull.analysis.get(S.focus), cull, S.focus);
}
loupeImg.addEventListener("load", renderFaces);
window.addEventListener("resize", () => S.loupe && renderFaces());

/** 圈選多張再按空白鍵：大圖只在圈選的這幾張之間切換（依目前排序）；null = 全部 */
let loupeSet: number[] | null = null;

function openLoupe() {
  if (S.focus === null) return;
  loupeSet = S.selected.size > 1 && S.selected.has(S.focus) ? S.view.filter((it) => S.selected.has(it.id)).map((it) => it.id) : null;
  S.loupe = true;
  loupe.classList.remove("hidden");
  showLoupe();
  if (loupeSet) toast(`只看圈選的 ${loupeSet.length} 張・← → 切換`, 1800);
}

function closeLoupe() {
  S.loupe = false;
  loupeSet = null;
  resetZoom();
  loupe.classList.add("hidden");
  chain = null;
  hideLoupeText();
  hideLoupeVideo();
  clearImg(loupeImg);
  faceLayer.innerHTML = "";
  gridEl.focus();
  releaseStick();
}

const loupeText = $("loupe-text");
const loupeTextBody = $("loupe-text-body");
let loupeTextSeq = 0;

/** 文字檔的預覽：顯示完整內容（可捲動） */
function showLoupeText(id: number) {
  const seq = ++loupeTextSeq;
  chain = null;
  clearImg(loupeImg);
  stage.classList.add("hidden");
  loupeText.classList.remove("hidden");
  loupeTextBody.textContent = "讀取中…";
  api
    .readText(S.session, id)
    .then((r) => {
      if (seq !== loupeTextSeq) return;
      loupeTextBody.textContent = r.text || "（空白）";
      loupeTextBody.classList.toggle("empty", !r.text);
      loupeText.scrollTop = 0;
    })
    .catch((e) => {
      if (seq === loupeTextSeq) loupeTextBody.textContent = `無法讀取：${e}`;
    });
}

const loupeVideo = $<HTMLVideoElement>("loupe-video");
let loupeVideoSeq = 0;

/** 影片的預覽：直接播放（macOS 內建解碼，支援 H.264 / HEVC） */
function showLoupeVideo(id: number) {
  const seq = ++loupeVideoSeq;
  chain = null;
  clearImg(loupeImg);
  stage.classList.add("hidden");
  loupeVideo.classList.remove("hidden");
  if (S.items[id]?.cloud) toast("這支影片還在 iCloud 上，正在下載，可能要等一下才會開始播放", 5000);
  api
    .videoSrc(S.session, id)
    .then((src) => {
      if (seq !== loupeVideoSeq) return;
      loupeVideo.dataset.direct = src;
      loupeVideo.dataset.fallback = "";
      loupeVideo.src = src;
      void loupeVideo.play().catch(() => {});
    })
    .catch((e) => toast(String(e)));
}

function hideLoupeVideo() {
  loupeVideoSeq++;
  $("loupe-video-err").classList.add("hidden");
  if (loupeVideo.src.startsWith("blob:")) URL.revokeObjectURL(loupeVideo.src);
  if (loupeVideo.getAttribute("src")) {
    loupeVideo.pause();
    loupeVideo.removeAttribute("src");
    loupeVideo.load();
  }
  loupeVideo.classList.add("hidden");
}
// 直接播放失敗：600MB 以下的影片改成整個讀進來再播；更大或仍失敗就提供「用 QuickTime Player 開啟」
loupeVideo.addEventListener("error", () => {
  if (!loupeVideo.getAttribute("src") || S.focus === null) return;
  const seq = loupeVideoSeq;
  const it = S.items[S.focus];
  const direct = loupeVideo.dataset.direct;
  if (direct && !loupeVideo.dataset.fallback && it && it.size < 600 * 1024 * 1024) {
    loupeVideo.dataset.fallback = "1";
    void fetch(direct)
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((b) => {
        if (seq !== loupeVideoSeq) return;
        loupeVideo.src = URL.createObjectURL(b);
        void loupeVideo.play().catch(() => {});
      })
      .catch(() => seq === loupeVideoSeq && $("loupe-video-err").classList.remove("hidden"));
    return;
  }
  $("loupe-video-err").classList.remove("hidden");
});
$("loupe-video-open").addEventListener("click", () => {
  if (S.focus !== null) api.openItem(S.session, S.focus).catch((e) => toast(String(e)));
});

function hideLoupeText() {
  loupeTextSeq++;
  loupeText.classList.add("hidden");
  stage.classList.remove("hidden");
}

$("loupe-text-edit").addEventListener("click", () => {
  if (S.focus !== null) void textEditor.openEdit(S.session, S.focus);
});
loupeText.addEventListener("dblclick", () => {
  if (S.focus !== null) void textEditor.openEdit(S.session, S.focus);
});

function showLoupe() {
  if (S.focus === null) return;
  resetZoom();
  faceLayer.innerHTML = "";
  const kind = S.items[S.focus]?.kind;
  if (kind !== "video") hideLoupeVideo();
  if (kind === "text") showLoupeText(S.focus);
  else if (kind === "video") {
    hideLoupeText();
    showLoupeVideo(S.focus);
  } else {
    hideLoupeText();
    startChain(S.focus);
  }
  renderLoupeInfo();
  // 預先載入前後兩張，翻頁時幾乎零等待
  prefetched.length = 0;
  const i = S.viewIndex.get(S.focus) ?? 0;
  for (const d of [1, -1, 2, -2]) {
    const n = S.view[i + d];
    if (!n) continue;
    prefetchImg(url.medium(S.session, n.id), prefetched);
    if (Math.abs(d) === 1) prefetchImg(url.preview(S.session, n.id), prefetched);
  }
}

// 全螢幕分段顯示：縮圖（立即，已在快取）→ 中等預覽（相機內嵌，很快）→ 完整預覽（2560px）。
// 每一段載入完成才換下一段；換圖期間畫面保留上一段，不會出現黑畫面。
let chain: { id: number; steps: string[]; i: number } | null = null;

function startChain(id: number) {
  chain = { id, steps: [url.thumb(S.session, id), url.medium(S.session, id), url.preview(S.session, id)], i: 0 };
  stepChain();
}

function stepChain() {
  const c = chain;
  if (!c || S.zoom || !S.loupe) return;
  if (c.i >= c.steps.length) {
    chain = null;
    return;
  }
  const u = c.steps[c.i];
  setImg(loupeImg, u, () => {
    // 這一段載入失敗（例如縮圖被取消）→ 直接跳下一段
    if (chain === c && c.steps[c.i] === u) {
      c.i++;
      stepChain();
    }
  });
}

loupeImg.addEventListener("load", () => {
  const c = chain;
  if (c && loupeImg.dataset.want === c.steps[c.i]) {
    c.i++;
    stepChain();
  }
});

function renderLoupeInfo() {
  if (S.focus === null) return;
  const it = S.items[S.focus];
  const m = S.meta.get(it.id);
  const lc = labelColor(m?.label);
  const set = loupeSet?.filter((id) => S.viewIndex.has(id));
  const pos = set?.length
    ? `<span class="loupe-set" title="只看圈選的 ${set.length} 張（← → 切換），Esc 回到全部">圈選 ${set.indexOf(it.id) + 1} / ${set.length}</span>`
    : `<span>${(S.viewIndex.get(it.id) ?? 0) + 1} / ${S.view.length}</span>`;
  $("loupe-info").innerHTML =
    pos + `<b>${escapeHtml(it.name)}</b>` +
    `<span class="stars${(m?.rating ?? 0) < 0 ? " rej" : ""}">${stars(m?.rating ?? 0)}</span>` +
    (lc ? `<span class="dot" style="background:${lc}"></span>` : "") +
    cull.badges(it.id) +
    (stick.has(it.id) && !passes(it, true) ? `<span class="stick-note" title="這張已經不符合左邊的篩選條件；先留著讓你看清楚，離開大圖後就會隱藏">不符合篩選・離開大圖後隱藏</span>` : "") +
    `<span class="muted">${[m?.shutter, m?.aperture && `f/${m.aperture}`, m?.iso && `ISO ${m.iso}`, m?.focal && `${m.focal}mm`]
      .filter(Boolean)
      .join(" · ")}</span>`;
}

// ---- 全螢幕預覽的放大 / 縮小 / 拖移
// z = 相對「整張放進畫面」的倍數（1 = 符合畫面）；照片用 CSS 寬高 + 位移顯示，
// 放大到超過預覽圖的解析度時改載入原圖（寬高不變，換圖不會跳動）
const Z = { z: 1, tx: 0, ty: 0, fitW: 1, fitH: 1, full: false };
const zoomBadge = $("loupe-zoom");
let zoomBadgeTimer = 0;

function canZoom() {
  const k = S.focus === null ? null : S.items[S.focus]?.kind;
  return S.loupe && k !== null && k !== "text" && k !== "video";
}

function fitDims(): [number, number] {
  const nw = loupeImg.naturalWidth || 3;
  const nh = loupeImg.naturalHeight || 2;
  const s = Math.min(stage.clientWidth / nw, stage.clientHeight / nh);
  return [nw * s, nh * s];
}

/** 原圖的寬（像素）：用 EXIF 寬高，配合目前照片的方向；沒有就估 2.5 倍 */
function fullWidthPx(fitW: number): number {
  const m = S.focus === null ? undefined : S.meta.get(S.focus);
  const nw = loupeImg.naturalWidth || 3;
  const nh = loupeImg.naturalHeight || 2;
  if (m?.width && m?.height) return nw >= nh === m.width >= m.height ? m.width : m.height;
  return fitW * 2.5;
}

function zoomMax() {
  return Math.max(4, (fullWidthPx(Z.fitW) / Z.fitW) * 4);
}

function applyZoom() {
  const W = Z.fitW * Z.z;
  const H = Z.fitH * Z.z;
  const SW = stage.clientWidth;
  const SH = stage.clientHeight;
  Z.tx = W <= SW ? (SW - W) / 2 : Math.min(0, Math.max(SW - W, Z.tx));
  Z.ty = H <= SH ? (SH - H) / 2 : Math.min(0, Math.max(SH - H, Z.ty));
  loupeImg.style.width = `${W}px`;
  loupeImg.style.height = `${H}px`;
  loupeImg.style.transform = `translate(${Z.tx}px, ${Z.ty}px)`;
  if (!Z.full && S.focus !== null && W > (loupeImg.naturalWidth || 0) * 1.05) {
    Z.full = true;
    setImg(loupeImg, url.full(S.session, S.focus));
  }
  const pct = Math.round(((Z.fitW * Z.z) / fullWidthPx(Z.fitW)) * 100);
  zoomBadge.textContent = `${pct}%`;
  zoomBadge.classList.remove("hidden");
  clearTimeout(zoomBadgeTimer);
  zoomBadgeTimer = window.setTimeout(() => zoomBadge.classList.add("hidden"), 1200);
}

/** 縮放到 z 倍，(px, py) = 不動的點（畫面座標，預設中央） */
function setZoom(z: number, px?: number, py?: number) {
  if (!canZoom()) return;
  const SW = stage.clientWidth;
  const SH = stage.clientHeight;
  if (!S.zoom) {
    const [fw, fh] = fitDims();
    Object.assign(Z, { z: 1, fitW: fw, fitH: fh, tx: (SW - fw) / 2, ty: (SH - fh) / 2, full: false });
  }
  z = Math.min(zoomMax(), z);
  if (z <= 1.001) return exitZoom();
  if (!S.zoom) {
    S.zoom = true;
    chain = null;
    faceLayer.innerHTML = "";
    stage.classList.add("zoom");
  }
  const cx = px ?? SW / 2;
  const cy = py ?? SH / 2;
  Z.tx = cx - (cx - Z.tx) * (z / Z.z);
  Z.ty = cy - (cy - Z.ty) * (z / Z.z);
  Z.z = z;
  applyZoom();
}

/** 只清掉放大的樣式（換照片、關閉時） */
function resetZoom() {
  S.zoom = false;
  stage.classList.remove("zoom");
  loupeImg.style.width = "";
  loupeImg.style.height = "";
  loupeImg.style.transform = "";
  zoomBadge.classList.add("hidden");
}

/** 回到符合畫面 */
function exitZoom() {
  if (!S.zoom) return;
  const wasFull = Z.full;
  resetZoom();
  if (wasFull && S.focus !== null) setImg(loupeImg, url.preview(S.session, S.focus));
  renderFaces();
}

function zoomStep(dir: 1 | -1) {
  setZoom((S.zoom ? Z.z : 1) * (dir > 0 ? 1.25 : 0.8));
}

/** Z 鍵 / 點一下：符合畫面 ↔ 100%（以點的位置為中心） */
function toggleZoom(px?: number, py?: number) {
  if (S.zoom) return exitZoom();
  if (!canZoom()) return;
  const [fw] = fitDims();
  setZoom(Math.max(1.5, fullWidthPx(fw) / fw), px, py);
}

{
  // 按住左鍵拖移；沒有移動就當成點一下（切換 100% / 符合畫面）
  let drag: { x: number; y: number; tx: number; ty: number; moved: boolean } | null = null;
  stage.addEventListener("mousedown", (ev) => {
    if (ev.button !== 0 || !canZoom()) return;
    ev.preventDefault();
    drag = { x: ev.clientX, y: ev.clientY, tx: Z.tx, ty: Z.ty, moved: false };
    if (S.zoom) stage.classList.add("panning");
  });
  window.addEventListener("mousemove", (ev) => {
    if (!drag) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    if (!S.zoom) return;
    Z.tx = drag.tx + dx;
    Z.ty = drag.ty + dy;
    applyZoom();
  });
  window.addEventListener("mouseup", (ev) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    stage.classList.remove("panning");
    if (d.moved) return;
    // 沒放大時只在照片上點才放大（點旁邊空白不動）
    if (!S.zoom) {
      const r = contentRect(loupeImg);
      if (ev.clientX < r.left || ev.clientX > r.left + r.width || ev.clientY < r.top || ev.clientY > r.top + r.height) return;
    }
    const sr = stage.getBoundingClientRect();
    toggleZoom(ev.clientX - sr.left, ev.clientY - sr.top);
  });
  // 觸控板：雙指開合縮放、雙指滑動拖移；滑鼠滾輪：縮放
  stage.addEventListener(
    "wheel",
    (ev) => {
      if (!canZoom()) return;
      const sr = stage.getBoundingClientRect();
      const px = ev.clientX - sr.left;
      const py = ev.clientY - sr.top;
      const mouseWheel = ev.deltaMode !== 0 || (ev.deltaX === 0 && Math.abs(ev.deltaY) >= 50 && Number.isInteger(ev.deltaY));
      if (ev.ctrlKey || mouseWheel) {
        ev.preventDefault();
        const f = ev.ctrlKey ? Math.exp(-ev.deltaY * 0.01) : ev.deltaY < 0 ? 1.25 : 0.8;
        setZoom((S.zoom ? Z.z : 1) * f, px, py);
      } else if (S.zoom) {
        ev.preventDefault();
        Z.tx -= ev.deltaX;
        Z.ty -= ev.deltaY;
        applyZoom();
      }
    },
    { passive: false },
  );
  window.addEventListener("resize", () => {
    if (!S.zoom) return;
    const [fw, fh] = fitDims();
    Z.fitW = fw;
    Z.fitH = fh;
    applyZoom();
  });
}

// ---------------------------------------------------------------- compare

const compareEl = $("compare");

function openCompare() {
  const ids = (S.selected.size >= 2 ? S.view.filter((i) => S.selected.has(i.id)).map((i) => i.id) : []).slice(0, 4);
  if (ids.length < 2) {
    toast("請先選取 2–4 張照片（Ctrl / Shift + 點選）再按 C");
    return;
  }
  S.compare = ids;
  S.compareActive = Math.max(0, ids.indexOf(S.focus ?? -1));
  compareEl.classList.remove("hidden");
  renderCompare(true);
}

function closeCompare() {
  S.compare = [];
  compareEl.classList.add("hidden");
  $("compare-grid").innerHTML = "";
  gridEl.focus();
  releaseStick();
}

function renderCompare(rebuild: boolean) {
  const g = $("compare-grid");
  const n = S.compare.length;
  if (rebuild) {
    g.style.gridTemplateColumns = `repeat(${n <= 3 ? n : 2}, 1fr)`;
    g.style.gridTemplateRows = n === 4 ? "1fr 1fr" : "1fr";
    g.innerHTML = S.compare
      .map((id, i) => `<div class="cmp" data-i="${i}"><img data-id="${id}" alt=""><div class="overlay-info"></div></div>`)
      .join("");
    g.querySelectorAll<HTMLImageElement>("img[data-id]").forEach((im) =>
      setImg(im, url.preview(S.session, Number(im.dataset.id))),
    );
  }
  g.querySelectorAll<HTMLElement>(".cmp").forEach((el, i) => {
    const id = S.compare[i];
    const m = S.meta.get(id);
    const lc = labelColor(m?.label);
    el.classList.toggle("active", i === S.compareActive);
    el.querySelector(".overlay-info")!.innerHTML =
      `<b>${escapeHtml(S.items[id].name)}</b><span class="stars${(m?.rating ?? 0) < 0 ? " rej" : ""}">${stars(m?.rating ?? 0)}</span>` +
      (lc ? `<span class="dot" style="background:${lc}"></span>` : "") +
      cull.badges(id);
  });
}

$("compare-grid").addEventListener("click", (ev) => {
  const el = (ev.target as HTMLElement).closest(".cmp") as HTMLElement | null;
  if (!el) return;
  S.compareActive = Number(el.dataset.i);
  renderCompare(false);
});

// ---------------------------------------------------------------- transfer

async function transfer(mode: "copy" | "move") {
  const ids = S.selected.size ? [...S.selected] : S.focus !== null ? [S.focus] : [];
  if (!ids.length) return toast("沒有選取任何照片");
  const dest = await openDialog({ directory: true, title: mode === "copy" ? "複製到…" : "移動到…" });
  if (typeof dest !== "string") return;
  await transferIds(ids, dest, mode);
}

/** 複製 / 移動指定的照片到 dest（含配對 RAW/JPEG 與 .xmp；依設定套用調整） */
async function transferIds(ids: number[], dest: string, mode: "copy" | "move", confirmMove = true) {
  if (dest === S.dir) return toast("目的地就是目前的資料夾");
  const editedCount = transferBake.checked ? ids.filter((id) => S.meta.get(id)?.edited).length : 0;
  const bakeNote = editedCount
    ? `\n\n其中 ${editedCount} 張有調整過：會在目的地輸出套用調整後的照片${mode === "move" ? "，原本未調整的原檔移到垃圾桶" : ""}。`
    : "";
  if (mode === "move" && confirmMove && !(await ask(`確定要把 ${ids.length} 個項目（含配對的 RAW/JPEG 與 .xmp）移動到\n${dest}？${bakeNote}`, { title: "移動檔案", okLabel: "確定", cancelLabel: "取消" })))
    return;
  if (editedCount) toast(`正在輸出 ${editedCount} 張套用調整後的照片…`, 60000);
  try {
    const r = await api.transfer(S.session, ids, dest, mode, transferBake.checked);
    notify(
      `${mode === "copy" ? "已複製" : "已移動"} ${r.done} 個項目到「${folderName(dest)}」${r.failed.length ? `，${r.failed.length} 個檔案失敗` : ""}`,
      r.done ? revealAction(r.files, dest) : undefined,
    );
    if (r.failed.length) console.warn(r.failed);
    if (mode === "move") {
      const top = gridEl.scrollTop;
      await openFolder(S.dir);
      gridEl.scrollTop = top;
    } else if (newSubdirFor(dest)) {
      // 複製到目前資料夾底下的新資料夾（例如在選擇視窗裡新建的）：重新讀取，讓新資料夾出現在縮圖區
      await doRefreshFolder(true);
      void folderTree.refresh();
    }
  } catch (e) {
    toast(String(e));
  }
}
$("btn-copy").addEventListener("click", () => transfer("copy"));
$("btn-move").addEventListener("click", () => transfer("move"));

// ---------------------------------------------------------------- toolbar

const sizeInput = $<HTMLInputElement>("size");
sizeInput.value = String(storage("thumbSize", 180));
grid.setSize(Number(sizeInput.value));
sizeInput.addEventListener("input", () => {
  grid.setSize(Number(sizeInput.value));
  store("thumbSize", Number(sizeInput.value));
});
$("size-minus").addEventListener("click", () => bumpSize(-20));
$("size-plus").addEventListener("click", () => bumpSize(20));
function bumpSize(d: number) {
  sizeInput.value = String(Math.max(100, Math.min(380, Number(sizeInput.value) + d)));
  sizeInput.dispatchEvent(new Event("input"));
}

const autoAdv = $<HTMLInputElement>("auto-advance");
autoAdv.checked = storage("autoAdvance", true);
autoAdv.addEventListener("change", () => store("autoAdvance", autoAdv.checked));

$<HTMLSelectElement>("sort").addEventListener("change", (e) => {
  S.sort = (e.target as HTMLSelectElement).value;
  update({ resetGrid: true });
});
$("sort-dir").addEventListener("click", () => {
  S.sortDesc = !S.sortDesc;
  $("sort-dir").textContent = S.sortDesc ? "↑" : "↓";
  update({ resetGrid: true });
});


// 沒有自己選單的地方，不要跳出瀏覽器內建的英文右鍵選單（Reload / Inspect Element）；
// 文字框與可選取的文字保留系統的拷貝 / 貼上選單
document.addEventListener("contextmenu", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest?.('input, textarea, [contenteditable="true"], .lt-page')) return;
  e.preventDefault();
});

// ---------------------------------------------------------------- 截圖標註

const annotator = new Annotator({
  toast: (m) => toast(m),
  closed: () => gridEl.focus(),
  save: (name, data, overwrite) => {
    if (overwrite) return api.saveImage(S.dir, name, data, overwrite);
    if (!S.dir) return Promise.reject("請先開啟一個資料夾（標註圖會存在目前的資料夾）");
    return api.saveImage(S.dir, name, data);
  },
  copy: async (data) => {
    try {
      await api.copyImage(data);
    } catch (e) {
      // 非 macOS：改用瀏覽器的剪貼簿
      const bin = atob(data);
      const buf = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
      if (!("ClipboardItem" in window)) throw e;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([buf], { type: "image/png" }) })]);
    }
  },
  saved: () => {
    void doRefreshFolder(true);
  },
});

async function openInAnnotator(fetchUrl: string, baseName: string) {
  try {
    const r = await fetch(fetchUrl);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    await annotator.open(URL.createObjectURL(await r.blob()), baseName);
  } catch (e) {
    toast(`無法開啟圖片：${e}`);
  }
}

/** 截圖（拖曳框選，按空白鍵可改選視窗）→ 馬上打開標註編輯器 */
async function captureAndAnnotate() {
  if (annotator.isOpen) return;
  try {
    const path = await api.captureScreen();
    if (!path) return; // 按 Esc 取消
    await openInAnnotator(convertFileSrc(path), "截圖");
  } catch (e) {
    toast(String(e), 6000);
  }
}
$("btn-screenshot").addEventListener("click", () => void captureAndAnnotate());
if (!IS_MAC_UI) $("btn-screenshot").title = "截取螢幕畫面，馬上在上面加文字、箭頭、框線、星等標註（Ctrl+Shift+S）";

/** 在現有的照片上標註（存成新的 PNG，原圖不動） */
async function annotatePhoto(id: number) {
  const it = S.items[id];
  if (!it) return;
  await openInAnnotator(url.full(S.session, id), `${it.name.replace(/\.[^.]+$/, "")}_標註`);
}

// ---------------------------------------------------------------- 文字檔（內建簡易編輯器）

const textEditor = new TextEditor({
  toast: (m) => toast(m),
  closed: () => gridEl.focus(),
  saved: (r) => {
    if (r.kind === "edit") {
      grid.reloadThumbs(new Set([r.id]));
      if (S.loupe && S.focus === r.id) showLoupe();
      return;
    }
    // 新檔案：重新讀取資料夾（保留篩選與選取），再選取新檔案
    void (async () => {
      await doRefreshFolder(true);
      const it = S.items.find((i) => i.name === r.name);
      if (it && S.viewIndex.has(it.id)) setFocus(it.id, false);
      else if (it) toast(`已新增「${r.name}」，但目前的篩選條件把它隱藏了`);
    })();
  },
});
$("btn-new-text").addEventListener("click", () => textEditor.openNew(S.dir));

// ---------------------------------------------------------------- keyboard

// ---------------------------------------------------------------- 不公開 / 公開（檔名前面加上 / 移除「xxx-」）

// 用函式而不是常數：update() 可能在這段程式執行前就被呼叫
function privatePrefix() {
  return "xxx-";
}
/** 目前資料夾（不含子資料夾）裡的照片、影片與文字檔 */
function folderPhotos(): Item[] {
  return S.items.filter((it) => !it.sub && !S.removed.has(it.id));
}
/** 改名用的主檔名：影片 / 文字檔的項目名稱含副檔名，要去掉（副檔名由後端保留） */
function itemStem(it: Item): string {
  return it.kind === "text" || it.kind === "video" ? it.name.replace(/\.[^.]+$/, "") : it.name;
}
function isPrivateName(name: string) {
  return name.toLowerCase().startsWith(privatePrefix());
}
/** 資料夾裡的照片都已經加上 xxx- = 不公開 */
function folderIsPrivate(): boolean {
  const ph = folderPhotos();
  return ph.length > 0 && ph.every((it) => isPrivateName(it.name));
}
function updatePrivateButton() {
  const b = $<HTMLButtonElement>("btn-private");
  const priv = folderIsPrivate();
  b.textContent = priv ? "🔓 設為公開（移除 xxx-）" : "🔒 設為不公開（加上 xxx-）";
  b.classList.toggle("private-on", priv);
  b.disabled = !folderPhotos().length;
}
let privateBusy = false;
async function togglePrivate() {
  if (privateBusy || !S.dir) return;
  const ph = folderPhotos();
  if (!ph.length) return toast("這個資料夾沒有照片、影片或文字檔");
  const makePublic = folderIsPrivate();
  const entries = ph
    .map((it) => {
      const st = itemStem(it);
      return { id: it.id, cur: st, stem: makePublic ? (isPrivateName(st) ? st.slice(privatePrefix().length) : st) : isPrivateName(st) ? st : privatePrefix() + st };
    })
    .filter((e) => e.stem !== e.cur && e.stem.trim())
    .map(({ id, stem }) => ({ id, stem }));
  // 問要不要連資料夾名稱一起改（預設：套用）
  const dirName = folderLabel(S.dir);
  const dirPrivate = isPrivateName(dirName);
  const newDirName = makePublic ? (dirPrivate ? dirName.slice(privatePrefix().length) : "") : dirPrivate ? "" : privatePrefix() + dirName;
  let renameDir = false;
  if (newDirName.trim())
    renameDir = await ask(
      `要把資料夾名稱也一併${makePublic ? "移除" : "加上"}「xxx-」嗎？\n\n「${dirName}」\n→「${newDirName}」`,
      { title: makePublic ? "設為公開" : "設為不公開", okLabel: "套用", cancelLabel: "不套用" },
    );
  if (!entries.length && !renameDir) return updatePrivateButton();
  privateBusy = true;
  toast(`正在${makePublic ? "移除" : "加上"}「xxx-」：${entries.length} 個項目…`, 60000);
  try {
    const r = entries.length ? await api.batchRename(S.session, entries, "rename", null, false) : { done: 0, failed: [] as string[] };
    if (entries.length) await doRefreshFolder(true);
    let dirNote = "";
    if (renameDir) {
      try {
        await applyFolderRename(S.dir, newDirName);
        dirNote = `，資料夾改為「${newDirName}」`;
      } catch (e) {
        dirNote = `，資料夾名稱無法更改（${e}）`;
      }
    }
    toast(
      `${makePublic ? "已設為公開，移除" : "已設為不公開，加上"}「xxx-」：${r.done} 個項目${dirNote}${r.failed.length ? `，${r.failed.length} 個失敗：${r.failed[0]}` : ""}`,
      r.failed.length || dirNote.includes("無法") ? 8000 : 4000,
    );
  } catch (e) {
    toast(`無法更改檔名：${e}`, 6000);
  } finally {
    privateBusy = false;
    updatePrivateButton();
  }
}
$("btn-private").addEventListener("click", () => void togglePrivate());

// ---------------------------------------------------------------- ⌘C 拷貝 / ⌘V 貼上（照片檔案）

/** 現在可以處理照片的拷貝 / 貼上（不是在打字、沒有其他視窗擋著） */
function clipReady(): boolean {
  if (editor.isOpen || textEditor.isOpen || annotator.isOpen) return false;
  if (document.querySelector("dialog[open], .modal:not(.hidden)")) return false;
  const t = document.activeElement as HTMLElement | null;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return false;
  // 有選取網頁文字（例如資訊面板）時讓系統拷貝文字
  return !(window.getSelection()?.toString() ?? "");
}

let lastClipAt = 0;
async function copyToClipboard() {
  const ids = targets();
  const folders = !ids.length && S.folderSel ? [S.folderSel] : [];
  if (!ids.length && !folders.length) return toast("沒有選取任何照片");
  try {
    const n = await api.clipboardCopy(S.session, ids, folders);
    toast(`已拷貝 ${n} 個項目，到其他資料夾按 ⌘V 貼上`);
  } catch (e) {
    toast(String(e), 6000);
  }
}

async function pasteFromClipboard() {
  if (!S.dir) return toast("請先開啟一個資料夾");
  try {
    const r = await api.clipboardPaste(S.dir, transferBake.checked);
    notify(`已貼上 ${r.done} 個項目${r.failed.length ? `，${r.failed.length} 個檔案失敗：${r.failed[0]}` : ""}`);
    if (r.failed.length) console.warn(r.failed);
    await doRefreshFolder(true);
    void folderTree.refresh();
  } catch (e) {
    toast(String(e), 6000);
  }
}

// 選單的「拷貝 / 貼上」（⌘C / ⌘V）會送出 copy / paste 事件；直接按鍵也處理（避免兩邊重複執行）
document.addEventListener("copy", (ev) => {
  if (!clipReady() || Date.now() - lastClipAt < 400) return;
  ev.preventDefault();
  lastClipAt = Date.now();
  void copyToClipboard();
});
document.addEventListener("paste", (ev) => {
  if (!clipReady() || Date.now() - lastClipAt < 400) return;
  ev.preventDefault();
  lastClipAt = Date.now();
  void pasteFromClipboard();
});
document.addEventListener(
  "keydown",
  (ev) => {
    const mod = IS_MAC_UI ? ev.metaKey : ev.ctrlKey;
    if (!mod || ev.shiftKey || ev.altKey || !clipReady()) return;
    const k = ev.key.toLowerCase();
    if (k !== "c" && k !== "v") return;
    ev.stopPropagation();
    if (Date.now() - lastClipAt < 400) return ev.preventDefault();
    ev.preventDefault();
    lastClipAt = Date.now();
    void (k === "c" ? copyToClipboard() : pasteFromClipboard());
  },
  true,
);

/** 焦點在可以打字的欄位（搜尋、路徑、改名…）：按鍵是在打字，不當快捷鍵 */
function isTyping(t: HTMLElement | null): boolean {
  if (!t) return false;
  if (t.tagName === "TEXTAREA" || t.isContentEditable) return true;
  if (t.tagName !== "INPUT") return false;
  const type = ((t as HTMLInputElement).type || "text").toLowerCase();
  return !["checkbox", "radio", "range", "button", "submit", "reset", "color", "file"].includes(type);
}

/** 輸入法正在組字（注音、拼音選字中）：這個按鍵是在打字，不能當快捷鍵 */
function composing(ev: KeyboardEvent): boolean {
  return ev.isComposing || ev.keyCode === 229 || ev.key === "Process";
}

/** 照片區的快捷鍵不管目前是中文還是英文輸入法都要能用：注音模式下按 1 送來的是「ㄅ」或組字中的訊號，
 *  這時改看實體按鍵的位置（ev.code）。只在焦點不是文字輸入框時才會用到，所以打字命名不會被當成評分 */
function physicalKey(ev: KeyboardEvent): string | null {
  const c = ev.code;
  let m = /^(?:Digit|Numpad)([0-9])$/.exec(c);
  if (m) return ev.shiftKey ? null : m[1];
  m = /^Key([A-Z])$/.exec(c);
  if (m) return ev.shiftKey ? m[1] : m[1].toLowerCase();
  const named: Record<string, string> = {
    Space: " ", Enter: "Enter", NumpadEnter: "Enter", Escape: "Escape", Backspace: "Backspace", Delete: "Delete", Tab: "Tab",
    ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight", ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", Home: "Home", End: "End",
    PageUp: "PageUp", PageDown: "PageDown", BracketLeft: "[", BracketRight: "]", Equal: "=", Minus: "-", NumpadAdd: "+", NumpadSubtract: "-",
  };
  return named[c] ?? null;
}

document.addEventListener("keydown", (ev) => {
  // 調整視窗開著時，按鍵全部交給它（包含焦點在滑桿上時的 Esc / Enter）
  if (editor.isOpen) {
    if (editor.key(ev)) ev.preventDefault();
    return;
  }
  if (textEditor.isOpen || annotator.isOpen) return;
  if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === "s" && !IS_MAC_UI) return ev.preventDefault(), void captureAndAnnotate();
  const t = ev.target as HTMLElement;
  if (isTyping(t)) return;
  // 剛用滑鼠點過的勾選框、縮圖大小滑桿、排序選單、按鈕還留著焦點：
  // 以前會讓 1–5、Esc、方向鍵全部沒反應（看起來像當掉），現在把焦點還給照片區再照常處理
  if (t !== document.body && t !== gridEl && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "BUTTON") && !t.closest("dialog, .modal")) {
    t.blur();
    gridEl.focus({ preventScroll: true });
  }
  const mod = ev.ctrlKey || ev.metaKey;
  // 中文輸入法（注音、拼音…）開著也能評分、標籤：組字中或送來的是中文字元時，改用實體按鍵判斷。
  // 走到這裡焦點一定不在文字輸入框（上面 isTyping 已經擋掉），所以不會把打字當成評分
  let k = ev.key;
  if (composing(ev) || (k.length === 1 && k.charCodeAt(0) > 0x7e)) {
    const pk = physicalKey(ev);
    if (!pk) return;
    k = pk;
  }
  // 復原上一步的星號 / 標籤（⌘Z / Ctrl+Z）
  if (mod && !ev.shiftKey && !ev.altKey && k.toLowerCase() === "z" && !textEditor.isOpen) {
    ev.preventDefault();
    return void undo();
  }
  // 分頁：⌘1–9 切換、⌃Tab / ⌃⇧Tab 下一個 / 上一個、⌘T 新增、⌘W 關閉（macOS 由選單處理 ⌘T / ⌘W）
  if (mod && !ev.altKey && /^[1-9]$/.test(k) && tabs.length > 1) {
    ev.preventDefault();
    return void switchTab(Math.min(tabs.length, Number(k)) - 1);
  }
  if (ev.ctrlKey && k === "Tab" && tabs.length > 1) {
    ev.preventDefault();
    return void switchTab((activeTab + (ev.shiftKey ? tabs.length - 1 : 1)) % tabs.length);
  }
  if (mod && !ev.shiftKey && (k === "t" || k === "T") && !IS_MAC_UI) return ev.preventDefault(), void newTab();
  if (mod && ev.altKey && (k === "w" || k === "W" || ev.code === "KeyW") && !IS_MAC_UI) return ev.preventDefault(), void closeOtherTabs();
  if (mod && !ev.shiftKey && (k === "w" || k === "W") && !IS_MAC_UI) return ev.preventDefault(), void closeTab(activeTab);

  // 對話框開著時，鍵盤只用來關閉它（不要誤評分背景的照片）
  if (!ctxMenu.classList.contains("hidden") && k === "Escape") return ev.preventDefault(), hideMenu();
  if (!settingsDialog.classList.contains("hidden")) {
    if (k === "Escape") closeSettings();
    return;
  }
  if (exporter.isOpen) {
    if (k === "Escape") exporter.close();
    return;
  }
  if (batchRename.isOpen || !renameDialog.classList.contains("hidden") || !$("label-dialog").classList.contains("hidden")) {
    if (k === "Escape") {
      batchRename.close();
      renameDialog.classList.add("hidden");
      $("label-dialog").classList.add("hidden");
      gridEl.focus();
    }
    return;
  }
  if (k === "F2" && !S.loupe && !S.compare.length && !slideshow.active) return ev.preventDefault(), S.folderSel ? renameFolder(S.folderSel) : openRename();
  if (mod && ev.shiftKey && k.toLowerCase() === "r") return ev.preventDefault(), openBatchRename();
  if (mod && ev.shiftKey && k.toLowerCase() === "e") return ev.preventDefault(), openExport();
  if (mod && ev.shiftKey && k.toLowerCase() === "k") return ev.preventDefault(), void makeZip();
  if ((mod && !ev.shiftKey && k.toLowerCase() === "r") || k === "F5") return ev.preventDefault(), void refreshFolder();
  if (mod && ev.shiftKey && k.toLowerCase() === "g") return ev.preventDefault(), focusPath();
  if (mod && !ev.shiftKey && k.toLowerCase() === "f" && !S.loupe && !slideshow.active) return ev.preventDefault(), searchInput.focus(), searchInput.select();

  if (slideshow.active) {
    const lk = k.toLowerCase();
    const isRateKey = !mod && (/^[0-9]$/.test(k) || lk === "x");
    if (!isRateKey) {
      // 播放中：評分 / 標籤鍵交給下方共用處理，其他按鍵控制播放
      if (k === "Escape") slideshow.stop();
      else if (k === " ") slideshow.togglePause();
      else if (k === "ArrowRight" || k === "ArrowDown") slideshow.next();
      else if (k === "ArrowLeft" || k === "ArrowUp") slideshow.prev();
      else if (lk === "m") slideshow.toggleMute();
      else if (lk === "i") slideshow.toggleInfo();
      else if (lk === "f") slideshow.toggleFullscreen();
      ev.preventDefault();
      return;
    }
  }

  if (mod && k.toLowerCase() === "o") return ev.preventDefault(), void pickFolder();
  if (mod && k === "ArrowUp") {
    ev.preventDefault();
    if (S.parent) openFolder(S.parent);
    return;
  }
  // Mac 鍵盤的 delete 鍵送出的是 Backspace；Windows / 外接鍵盤則是 Delete
  if ((k === "Backspace" || k === "Delete") && !S.compare.length) {
    ev.preventDefault();
    // 選了縮圖區的資料夾：刪除資料夾
    if (S.folderSel && !S.loupe && !slideshow.active) void deleteFolder(S.folderSel);
    else void deleteTargets();
    return;
  }

  // 選了資料夾：評等 / 拒絕 / 標籤作用在資料夾上，Enter 開啟
  if (S.folderSel && !S.loupe && !S.compare.length && !slideshow.active) {
    if (!ev.altKey && /^[0-5]$/.test(k) && !mod) return ev.preventDefault(), void rateFolder(Number(k));
    if (k.toLowerCase() === "x" && !mod) return ev.preventDefault(), void rateFolder("toggle-reject");
    const fl = LABELS.find((l) => l.hotkey && l.hotkey === k);
    if (fl) return ev.preventDefault(), void labelFolder(fl.key);
    if (k === "Enter") return ev.preventDefault(), void openFolder(S.folderSel);
  }
  // 評等 / 拒絕 / 標籤（格狀、全螢幕、比較模式通用）
  if (!ev.altKey && /^[0-5]$/.test(k) && !mod) return ev.preventDefault(), void applyRating(Number(k));
  if (k.toLowerCase() === "x" && !mod) return ev.preventDefault(), void applyRating("toggle-reject");
  const lab = LABELS.find((l) => l.hotkey && l.hotkey === k);
  if (lab) return ev.preventDefault(), void applyLabel(lab.key);

  if (S.compare.length) {
    if (k === "Escape" || k.toLowerCase() === "c") closeCompare();
    else if (k === "ArrowRight" || k === "ArrowLeft") {
      const n = S.compare.length;
      S.compareActive = (S.compareActive + (k === "ArrowRight" ? 1 : n - 1)) % n;
      renderCompare(false);
    }
    ev.preventDefault();
    return;
  }

  if (S.loupe) {
    if (k === "Escape" || k === " " || k === "Enter") closeLoupe();
    else if (k === "ArrowRight" || k === "ArrowDown") loupeStep(1);
    else if (k === "ArrowLeft" || k === "ArrowUp") loupeStep(-1);
    else if (k.toLowerCase() === "z") toggleZoom();
    else if ((k === "+" || k === "=") && !mod) zoomStep(1);
    else if ((k === "-" || k === "_") && !mod) zoomStep(-1);
    else if (k.toLowerCase() === "e" && !mod) openEditor();
    else if ((k === "[" || k === "]") && !mod) void rotateTargets(k === "]");
    else if (k.toLowerCase() === "f") {
      showFaces = !showFaces;
      store("showFaces", showFaces);
      renderFaces();
      toast(showFaces ? "顯示人臉框" : "隱藏人臉框", 1200);
    }
    else return;
    ev.preventDefault();
    return;
  }

  const cols = grid.columns;
  switch (k) {
    case "ArrowRight": moveFocus(1, ev.shiftKey); break;
    case "ArrowLeft": moveFocus(-1, ev.shiftKey); break;
    case "ArrowDown": moveFocus(cols, ev.shiftKey); break;
    case "ArrowUp": moveFocus(-cols, ev.shiftKey); break;
    case "Home": moveFocus(-Infinity, ev.shiftKey); break;
    case "End": moveFocus(Infinity, ev.shiftKey); break;
    case "PageDown": moveFocus(cols * Math.max(1, Math.floor(gridEl.clientHeight / 200)), ev.shiftKey); break;
    case "PageUp": moveFocus(-cols * Math.max(1, Math.floor(gridEl.clientHeight / 200)), ev.shiftKey); break;
    case " ":
    case "Enter": openLoupe(); break;
    case "+":
    case "=": bumpSize(20); break;
    case "-": bumpSize(-20); break;
    case "Escape":
      if (S.focus !== null) S.selected = new Set([S.focus]);
      grid.refresh();
      renderStatus();
      break;
    default:
      if (mod && k.toLowerCase() === "a") selectAll();
      else if (k.toLowerCase() === "c" && !mod) openCompare();
      else if (k.toLowerCase() === "p" && !mod) openSlideDialog();
      else if (k.toLowerCase() === "e" && !mod) openEditor();
      else if ((k === "[" || k === "]") && !mod) void rotateTargets(k === "]");
      else return;
  }
  ev.preventDefault();
});

// ---------------------------------------------------------------- 幻燈片

const slideshow = new Slideshow($("slideshow"), {
  previewUrl: (id) => url.preview(S.session, id),
  caption: (id) => {
    const m = S.meta.get(id);
    const lc = labelColor(m?.label);
    return (
      `<b>${escapeHtml(S.items[id].name)}</b>` +
      `<span class="stars${(m?.rating ?? 0) < 0 ? " rej" : ""}">${stars(m?.rating ?? 0)}</span>` +
      (lc ? `<span class="dot" style="background:${lc}"></span>` : "")
    );
  },
  onExit: (lastId) => {
    releaseStick();
    if (lastId !== null && S.viewIndex.has(lastId)) setFocus(lastId, false);
    gridEl.focus();
  },
});

/** 幻燈片選項（在「系統設定」的右欄） */
const slideDialog = $("slide-options");
const slideFormShown = () => !$("settings-dialog").classList.contains("hidden");
const slideSettings: SlideSettings = { ...DEFAULT_SETTINGS, ...storage<Partial<SlideSettings>>("slideshow", {}) };
const durations = new Map<string, number>();

function saveSlideSettings() {
  store("slideshow", slideSettings);
}

/** 重新允許上次選過的音樂（asset 協定的允許清單每次啟動都會重置），找不到的檔案移除 */
async function restoreMusic() {
  if (!slideSettings.music.length) return;
  const ok = await api
    .allowAudio(slideSettings.music)
    .then((r) => r.allowed)
    .catch(() => [] as string[]);
  if (ok.length !== slideSettings.music.length) {
    slideSettings.music = slideSettings.music.filter((p) => ok.includes(p));
    if (!slideSettings.music.length) slideSettings.fitMusic = false;
    saveSlideSettings();
  }
}

function slideCandidates(scope: "view" | "selected", skipRejected: boolean): number[] {
  let ids = S.view.map((i) => i.id);
  if (scope === "selected") ids = ids.filter((id) => S.selected.has(id));
  if (skipRejected) ids = ids.filter((id) => (S.meta.get(id)?.rating ?? 0) >= 0);
  // 幻燈片只放照片（影片、文字檔略過）
  return ids.filter((id) => S.items[id]?.kind !== "video");
}

const ss = {
  scope: $<HTMLSelectElement>("ss-scope"),
  skip: $<HTMLInputElement>("ss-skip-rejected"),
  order: $<HTMLSelectElement>("ss-order"),
  start: $<HTMLSelectElement>("ss-start"),
  interval: $<HTMLInputElement>("ss-interval"),
  intervalV: $("ss-interval-v"),
  transition: $<HTMLSelectElement>("ss-transition"),
  loop: $<HTMLInputElement>("ss-loop"),
  fullscreen: $<HTMLInputElement>("ss-fullscreen"),
  info: $<HTMLInputElement>("ss-info"),
  music: $("ss-music"),
  volume: $<HTMLInputElement>("ss-volume"),
  fit: $<HTMLInputElement>("ss-fit"),
  summary: $("ss-summary"),
};

function readSlideForm() {
  Object.assign(slideSettings, {
    scope: ss.scope.value as SlideSettings["scope"],
    skipRejected: ss.skip.checked,
    order: ss.order.value as SlideSettings["order"],
    start: ss.start.value as SlideSettings["start"],
    interval: Number(ss.interval.value),
    transition: ss.transition.value as SlideSettings["transition"],
    loop: ss.loop.checked,
    fullscreen: ss.fullscreen.checked,
    showInfo: ss.info.checked,
    volume: Number(ss.volume.value),
    fitMusic: ss.fit.checked && slideSettings.music.length > 0,
  });
  saveSlideSettings();
}

function renderSlideForm() {
  const st = slideSettings;
  const canSelected = S.selected.size >= 2;
  if (st.scope === "selected" && !canSelected) st.scope = "view";
  ss.scope.value = st.scope;
  ss.scope.querySelector<HTMLOptionElement>('[value="selected"]')!.disabled = !canSelected;
  ss.skip.checked = st.skipRejected;
  ss.order.value = st.order;
  ss.start.value = st.start;
  ss.interval.value = String(st.interval);
  ss.transition.value = st.transition;
  ss.loop.checked = st.loop;
  ss.fullscreen.checked = st.fullscreen;
  ss.info.checked = st.showInfo;
  ss.volume.value = String(st.volume);
  ss.fit.checked = st.fitMusic;
  ss.fit.disabled = !st.music.length;
  ss.music.innerHTML = st.music.length
    ? st.music
        .map(
          (p, i) => {
            const err = !durations.has(p) ? audioErrors.get(p) : undefined;
            const playing = previewing === p;
            return `<li title="${escapeHtml(p)}"${err ? ' class="bad"' : ""}>
          <button data-play="${i}" title="${playing ? "停止試聽" : "試聽"}">${playing ? "■" : "▶"}</button>
          <span class="t">${escapeHtml(fileName(p))}${err ? `<small>⚠ ${escapeHtml(err)}</small>` : ""}</span>
          <span class="d">${durations.has(p) ? fmtTime(durations.get(p)!) : err ? "" : "讀取中…"}</span>
          <button data-up="${i}" title="往前移">↑</button><button data-del="${i}" title="移除">✕</button></li>`;
          },
        )
        .join("")
    : `<li class="music-empty">尚未選擇音樂（不加音樂也可以，會安靜播放）</li>`;
  updateSlideSummary();
}

function updateSlideSummary() {
  const n = slideCandidates(ss.scope.value as SlideSettings["scope"], ss.skip.checked).length;
  const total = slideSettings.music.reduce((a, p) => a + (durations.get(p) ?? 0), 0);
  const fit = ss.fit.checked && total > 0 && n > 0;
  const per = fit ? Math.min(30, Math.max(2, total / n)) : Number(ss.interval.value);
  ss.interval.disabled = fit;
  ss.intervalV.textContent = `${per.toFixed(1)} 秒${fit ? "（依音樂）" : ""}`;
  let note = "";
  if (fit && total / n < 2) note = "（音樂較短，會重複播放）";
  else if (fit && total / n > 30) note = "（音樂較長，照片播完會淡出）";
  ss.summary.textContent = n
    ? `共 ${n} 張，約 ${fmtTime(n * per)}${total ? `；音樂 ${fmtTime(total)}` : ""}${note}`
    : "沒有可播放的照片";
}

async function loadDurations() {
  for (const p of slideSettings.music) {
    if (!durations.has(p)) {
      const d = await audioDuration(p);
      if (isFinite(d)) durations.set(p, d);
    }
  }
  if (slideFormShown()) renderSlideForm();
}

/** 幻燈片按鈕 / P：依「系統設定 › 幻燈片選項」直接開始播放 */
function openSlideDialog() {
  if (!S.items.length) return toast("請先開啟照片資料夾");
  if (S.loupe) closeLoupe();
  if (S.compare.length) closeCompare();
  renderSlideForm();
  if (!slideCandidates(slideSettings.scope, slideSettings.skipRejected).length) return toast("沒有可播放的照片");
  void startSlideshow();
}

// 試聽：用和幻燈片相同的方式讀取與播放，確認音樂可以正常出聲
const previewAudio = new Audio();
let previewing: string | null = null;
let previewTimer = 0;

function stopPreview() {
  clearTimeout(previewTimer);
  previewAudio.pause();
  previewAudio.removeAttribute("src");
  if (previewing !== null) {
    previewing = null;
    if (slideFormShown()) renderSlideForm();
  }
}

async function togglePreview(path: string) {
  if (previewing === path) return stopPreview();
  stopPreview();
  previewing = path;
  renderSlideForm();
  try {
    previewAudio.src = await audioSrc(path);
    if (previewing !== path) return;
    previewAudio.volume = Number(ss.volume.value);
    await previewAudio.play();
    audioErrors.delete(path);
    previewTimer = window.setTimeout(stopPreview, 15000);
  } catch (e) {
    const err = e as { name?: string; message?: string };
    audioErrors.set(
      path,
      previewAudio.error ? mediaErrorText(previewAudio.error) : err?.name === "NotAllowedError" ? "系統不允許播放" : String(err?.message ?? e),
    );
    durations.delete(path);
    previewing = null;
    renderSlideForm();
  }
}
previewAudio.addEventListener("error", () => {
  if (!previewing) return;
  audioErrors.set(previewing, mediaErrorText(previewAudio.error));
  durations.delete(previewing);
  previewing = null;
  renderSlideForm();
});
previewAudio.addEventListener("ended", stopPreview);

async function startSlideshow() {
  readSlideForm();
  const ids = slideCandidates(slideSettings.scope, slideSettings.skipRejected);
  if (!ids.length) return;
  stopPreview();
  // 在使用者按下「開始播放」的當下就讓音樂開始（避免被系統的自動播放限制擋下）
  slideshow.primeAudio(slideSettings.music);
  const startIdx = slideSettings.start === "focus" && S.focus !== null ? Math.max(0, ids.indexOf(S.focus)) : 0;
  await slideshow.start(ids, slideSettings, startIdx);
}

slideDialog.addEventListener("input", () => {
  previewAudio.volume = Number(ss.volume.value);
  readSlideForm();
  updateSlideSummary();
});
slideDialog.addEventListener("click", (ev) => {
  const t = ev.target as HTMLElement;
  const play = t.getAttribute("data-play");
  if (play !== null) return void togglePreview(slideSettings.music[Number(play)]);
  const del = t.getAttribute("data-del");
  const up = t.getAttribute("data-up");
  if (del !== null) {
    if (previewing === slideSettings.music[Number(del)]) stopPreview();
    slideSettings.music.splice(Number(del), 1);
  } else if (up !== null && Number(up) > 0) {
    const i = Number(up);
    [slideSettings.music[i - 1], slideSettings.music[i]] = [slideSettings.music[i], slideSettings.music[i - 1]];
  } else return;
  if (!slideSettings.music.length) slideSettings.fitMusic = false;
  saveSlideSettings();
  renderSlideForm();
});
$("ss-add-music").addEventListener("click", async () => {
  const picked = await openDialog({
    multiple: true,
    title: "選擇背景音樂",
    filters: [{ name: "音樂", extensions: ["mp3", "m4a", "aac", "wav", "aif", "aiff", "flac", "ogg", "opus"] }],
  });
  const list = Array.isArray(picked) ? picked : typeof picked === "string" ? [picked] : [];
  if (!list.length) return;
  const { allowed: ok, rejected } = await api.allowAudio(list);
  if (rejected.length)
    toast(`${rejected.length} 個檔案無法加入：` + rejected.map(([p, r]) => `${fileName(p)}（${r}）`).join("、"), 6000);
  slideSettings.music.push(...ok.filter((p) => !slideSettings.music.includes(p)));
  saveSlideSettings();
  renderSlideForm();
  loadDurations();
});
$("btn-slideshow").addEventListener("click", openSlideDialog);
$("btn-undo").addEventListener("click", () => {
  gridEl.focus({ preventScroll: true });
  void undo();
});

// ---------------------------------------------------------------- macOS

const isMac = /Mac|iPhone|iPad/.test(navigator.platform) || navigator.userAgent.includes("Mac OS X");

/** Mac 上把介面中的 Ctrl 提示改成 ⌘ */
function applyMacLabels() {
  if (!isMac) return;
  document.querySelectorAll("kbd").forEach((k) => {
    if (k.textContent === "Ctrl") k.textContent = "⌘";
  });
  document.querySelectorAll<HTMLElement>("[title]").forEach((el) => {
    el.title = el.title.replace(/Ctrl\+/g, "⌘");
  });
}

function selectAll() {
  S.selected = new Set(S.view.map((i) => i.id));
  grid.refresh();
  renderStatus();
}

/** macOS 選單列的指令（Rust 端以 "menu" 事件送來） */
on<string>("menu", (e) => {
  switch (e.payload) {
    case "open":
      pickFolder();
      break;
    case "up":
      if (S.parent) openFolder(S.parent);
      break;
    case "website":
      api.openWebsite().catch((e) => toast(`無法開啟網站：${e}`));
      break;
    case "crop":
      api.openLink("crop").catch((e) => toast(`無法開啟「照片裁切輸出」：${e}`));
      break;
    case "batch-rename":
      openBatchRename();
      break;
    case "export":
      openExport();
      break;
    case "zip":
      void makeZip();
      break;
    case "edit":
      openEditor();
      break;
    case "goto":
      focusPath();
      break;
    case "refresh":
      void refreshFolder();
      break;
    case "new-tab":
      void newTab();
      break;
    case "close-tab":
      void closeTab(activeTab);
      break;
    case "screenshot":
      void captureAndAnnotate();
      break;
    case "close-other-tabs":
      void closeOtherTabs();
      break;
    case "next-tab":
      if (tabs.length > 1) void switchTab((activeTab + 1) % tabs.length);
      break;
    case "prev-tab":
      if (tabs.length > 1) void switchTab((activeTab - 1 + tabs.length) % tabs.length);
      break;
    case "rethumb":
      void regenerateThumbs();
      break;
    case "slideshow":
      if (!slideshow.active) openSlideDialog();
      break;
    case "select-all":
      if (!S.loupe && !S.compare.length) selectAll();
      break;
  }
});

// ---------------------------------------------------------------- 圖片診斷

onImageDiag((msg, isError) => {
  const el = $("diag");
  el.textContent = msg;
  el.classList.toggle("err", isError);
  el.title = msg;
  if (!isError) toast(msg, 4000);
});

// ---------------------------------------------------------------- 路徑列（可輸入 / 貼上路徑）

const pathInput = $<HTMLInputElement>("path");

function focusPath() {
  pathInput.focus();
  pathInput.select();
}

async function gotoPath() {
  const text = pathInput.value;
  if (!text.trim() || text.trim() === S.dir) return gridEl.focus();
  if (!(await openPath(text))) pathInput.select();
}

/** 開啟一個路徑：資料夾 → 開啟；照片檔 → 開啟所在資料夾並選取那張。成功回傳 true */
async function openPath(text: string): Promise<boolean> {
  try {
    const r = await api.resolvePath(text);
    await openFolder(r.dir);
    if (r.file) {
      const want = r.file.toLowerCase();
      const base = (p: string) => (p.split(/[\\/]/).pop() ?? p).toLowerCase();
      const it = S.items.find((i) => i.files.some((f) => f.toLowerCase() === want || base(f) === want));
      if (it && S.viewIndex.has(it.id)) setFocus(it.id, false);
    }
    gridEl.focus();
    return true;
  } catch (e) {
    toast(String(e), 4000);
    return false;
  }
}

// ---------------------------------------------------------------- 從 Finder 拖資料夾 / 照片進來

type DropAction = "open" | "move" | "copy";

/** 拖入檔案時的詢問視窗：1 開啟資料夾、2 移動到此資料夾、3 複製到此資料夾（Esc 取消） */
function askDropAction(paths: string[], dir: string): Promise<DropAction | null> {
  return new Promise((resolve) => {
    const base = (x: string) => x.split(/[\\/]/).filter(Boolean).pop() ?? x;
    const what = paths.length === 1 ? `「${base(paths[0])}」` : `${paths.length} 個項目`;
    const box = document.createElement("div");
    box.className = "modal drop-ask";
    box.innerHTML = `<div class="modal-box drop-ask-box"><h2>拖入${escapeHtml(what)}</h2>
      <p class="muted small">目前的資料夾：${escapeHtml(folderLabel(dir))}</p>
      <div class="drop-ask-list">
        <button data-a="open"><b>1</b><span>開啟資料夾<small>拖入的是照片時，開啟它所在的資料夾並選取那張</small></span></button>
        <button data-a="move"><b>2</b><span>移動到此資料夾<small>原本位置的檔案會移過來</small></span></button>
        <button data-a="copy"><b>3</b><span>複製到此資料夾<small>原本位置的檔案保留</small></span></button>
      </div>
      <div class="modal-actions"><span></span><button data-a="cancel">取消</button></div></div>`;
    document.body.appendChild(box);
    const finish = (a: DropAction | null) => {
      document.removeEventListener("keydown", onKey, true);
      box.remove();
      gridEl.focus();
      resolve(a);
    };
    // 視窗開著時，按鍵只給這個視窗（不要變成替照片評分）
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      e.preventDefault();
      if (e.key === "1") finish("open");
      else if (e.key === "2") finish("move");
      else if (e.key === "3") finish("copy");
      else if (e.key === "Escape") finish(null);
    };
    document.addEventListener("keydown", onKey, true);
    box.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>("[data-a]");
      if (b) finish(b.dataset.a === "cancel" ? null : (b.dataset.a as DropAction));
      else if (e.target === box) finish(null);
    });
    box.querySelector<HTMLButtonElement>('[data-a="open"]')?.focus();
  });
}

/** 把拖入的檔案移動 / 複製到目前資料夾，完成後重新讀取並選取它們 */
async function dropInto(paths: string[], dir: string, mode: "move" | "copy") {
  const verb = mode === "move" ? "移動" : "複製";
  const t = setTimeout(() => toast(`正在${verb} ${paths.length} 個項目…`, 60000), 400);
  try {
    const r = await api.dropFiles(paths, dir, mode);
    clearTimeout(t);
    if (S.dir === dir) await doRefreshFolder(true);
    void folderTree.refresh();
    // 選取剛放進來的照片
    const names = new Set((r.files ?? []).map((f) => (f.split(/[\\/]/).pop() ?? f).toLowerCase()));
    const got = S.items.filter((it) => it.files.some((f) => names.has(f.toLowerCase())) && S.viewIndex.has(it.id));
    if (got.length) {
      setFocus(got[0].id, false);
      S.selected = new Set(got.map((it) => it.id));
      update();
    }
    const fail = r.failed.length ? `，${r.failed.length} 個失敗：${r.failed[0]}` : "";
    toast(`已${verb} ${r.done} 個項目到「${folderLabel(dir)}」${fail}`, r.failed.length ? 8000 : 4000);
  } catch (e) {
    clearTimeout(t);
    toast(`${verb}失敗：${e}`, 6000);
  }
}

{
  const overlay = $("drop-overlay");
  let lastOwnDrag = 0;
  // 自己的拖曳：拖曳進行中，或放下的檔案正是剛剛拖出去的那些（有些系統 startDrag 會提早結束）
  const own = (paths?: string[]) =>
    dragging ||
    Date.now() - lastOwnDrag < 1500 ||
    (!!paths?.length && Date.now() - dragAt < 120000 && paths.every((x) => dragFiles.has(x)));
  // 自己的縮圖拖出去又放回視窗時不要當成「開啟」
  setInterval(() => {
    if (dragging) lastOwnDrag = Date.now();
  }, 200);
  let ownDrop = false;
  void getCurrentWebview().onDragDropEvent((ev) => {
    const p = ev.payload;
    // 自己的縮圖拖到分頁上：反白那個分頁；放下 = 複製 / 移動到那個分頁的資料夾
    const ps = "paths" in p ? (p as { paths: string[] }).paths : undefined;
    if (p.type === "enter" || p.type === "drop") ownDrop = own(ps);
    // 自己的縮圖拖到縮圖區的子資料夾上：反白那個資料夾；放下 = 複製 / 移動到該資料夾
    if (ownDrop) {
      if (p.type === "over" || p.type === "enter") {
        const ti = tabs.length > 1 ? tabAt(p.position) : -1;
        const fc = folderCellAt(p.position);
        markDropTab(ti);
        markDropFolder(fc);
        // 拖到縮圖區的照片之間：顯示插入位置（拖移排序）
        markInsert(ti < 0 && !fc && !editor.isOpen ? insertAt(p.position) : null);
      } else if (p.type === "leave") {
        markDropTab(-1);
        markDropFolder(null);
        markInsert(null);
      } else if (p.type === "drop") {
        markDropTab(-1);
        markDropFolder(null);
        markInsert(null);
        ownDrop = false;
        const i = tabs.length > 1 ? tabAt(p.position) : -1;
        const fc = folderCellAt(p.position);
        const ins = i < 0 && !fc && !editor.isOpen ? insertAt(p.position) : null;
        if (i >= 0) dropOnTab(i, dragIds);
        else if (fc) dropOnFolder(fc, dragIds);
        else if (ins) void reorderTo(ins.target, dragIds);
      }
      return;
    }
    if (ownDrop && (p.type === "over" || p.type === "leave")) return;
    if (p.type === "enter") {
      if (ownDrop || !p.paths.length) return;
      $("drop-text").textContent = S.dir
        ? `放開後選擇：開啟、移動或複製到此資料夾（${p.paths.length} 個項目）`
        : p.paths.length > 1
          ? `放開以分頁開啟這 ${p.paths.length} 個資料夾`
          : "放開以開啟這個資料夾";
      overlay.classList.remove("hidden");
    } else if (p.type === "leave") {
      overlay.classList.add("hidden");
    } else if (p.type === "drop") {
      overlay.classList.add("hidden");
      if (ownDrop || !p.paths.length) {
        ownDrop = false;
        return;
      }
      if (editor.isOpen || slideshow.active) return toast("請先關閉調整視窗或幻燈片，再拖入資料夾");
      if (S.loupe) closeLoupe();
      const paths = p.paths;
      void (async () => {
        // 已經開著資料夾：問要開啟、移動到這裡，還是複製到這裡
        if (S.dir) {
          const act = await askDropAction(paths, S.dir);
          if (!act) return;
          if (act !== "open") return void dropInto(paths, S.dir, act);
        }
        // 拖入多個資料夾：第一個在目前分頁開啟，其他各開一個新分頁
        if (!(await openPath(paths[0]))) return;
        for (const extra of paths.slice(1)) {
          try {
            const r = await api.resolvePath(extra);
            await newTab(r.dir);
          } catch {
            /* 不是資料夾或無法讀取：略過 */
          }
        }
      })();
    }
  });
}

pathInput.addEventListener("keydown", (ev) => {
  if (composing(ev)) return;
  if (ev.key === "Enter") {
    ev.preventDefault();
    void gotoPath();
  } else if (ev.key === "Escape") {
    pathInput.value = S.dir;
    gridEl.focus();
  }
});
pathInput.addEventListener("focus", () => setTimeout(() => pathInput.select(), 0));
pathInput.addEventListener("blur", () => {
  pathInput.value = S.dir;
  pathInput.scrollLeft = pathInput.scrollWidth;
});

/** 重新讀取目前資料夾，維持捲動位置，並選取指定名稱的照片 */
async function reloadFolder(focusName?: string | null) {
  const top = gridEl.scrollTop;
  const prevIdx = S.focus !== null ? (S.viewIndex.get(S.focus) ?? 0) : 0;
  await openFolder(S.dir);
  gridEl.scrollTop = top;
  const it = focusName ? S.items.find((i) => i.name === focusName) : S.view[Math.min(prevIdx, S.view.length - 1)];
  if (it && S.viewIndex.has(it.id)) setFocus(it.id, false);
}

// ---------------------------------------------------------------- 右鍵選單

const ctxMenu = $("ctx-menu");

function hideMenu() {
  ctxMenu.classList.add("hidden");
}

/** 已安裝的 Photoshop（沒安裝就不顯示右鍵的「用 Photoshop 開啟」） */
let photoshopName: string | null = null;
api.photoshopApp().then((n) => (photoshopName = n)).catch(() => {});

function showCellMenu(index: number, ev: MouseEvent) {
  const it = S.view[index];
  if (!it) return;
  if (!S.selected.has(it.id)) setFocus(it.id, false);
  else S.focus = it.id;
  const n = S.selected.size;
  const isMac = /Mac/.test(navigator.platform) || navigator.userAgent.includes("Mac OS X");
  const cloudSel = targets().filter((id) => S.items[id]?.cloud).length;
  const items: [string, string, string?][] = [
    ...(cloudSel ? ([["icloud", cloudSel > 1 ? `☁ 從 iCloud 下載 ${cloudSel} 個項目` : "☁ 從 iCloud 下載"], ["-", ""]] as [string, string][]) : []),
    ...(it.kind === "text" ? ([["textedit", "編輯文字…"], ["-", ""]] as [string, string][]) : []),
    ...(it.kind !== "text" && it.kind !== "video" ? ([["annotate", "標註…（加文字、箭頭、星等）"]] as [string, string][]) : []),
    ["reveal", `${isMac ? "在 Finder 中顯示" : "在檔案總管中顯示"}${n > 1 ? `（${n} 張）` : ""}`],
    ["clip-copy", n > 1 ? `拷貝 ${n} 張` : "拷貝", isMac ? "⌘C" : "Ctrl+C"],
    ...(photoshopName && it.kind !== "text" && it.kind !== "video"
      ? ([
          ["ps", n > 1 ? `用 Photoshop 開啟 ${n} 張` : "用 Photoshop 開啟"],
        ] as [string, string][])
      : []),
    ["rename", "重新命名…", "F2"],
    ["batch", n > 1 ? `批次重新命名 ${n} 張…` : "批次重新命名…", "⇧⌘R"],
    ["rotl", n > 1 ? `逆時針旋轉 ${n} 張` : "逆時針旋轉 90°", "["],
    ["rotr", n > 1 ? `順時針旋轉 ${n} 張` : "順時針旋轉 90°", "]"],
    ["edit", n > 1 ? `調整 ${n} 張照片…` : "調整照片…", "E"],
    ...((() => {
      const k = targets().filter((id) => S.meta.get(id)?.edited).length;
      return k ? ([["reset-edit", k > 1 ? `重設 ${k} 張的調整` : "重設調整"]] as [string, string][]) : [];
    })()),
    ["zip", n > 1 ? `壓縮打包 ${n} 張…` : "壓縮打包…", "⇧⌘K"],
    ["rethumb", n > 1 ? `重新產生 ${n} 張縮圖` : "重新產生縮圖"],
    ["export", n > 1 ? `影像轉存 ${n} 張…` : "影像轉存…", "⇧⌘E"],
    ["-", ""],
    ["copy", n > 1 ? `複製 ${n} 張到…` : "複製到…"],
    ["move", n > 1 ? `移動 ${n} 張到…` : "移動到…"],
    ["-", ""],
    ["trash", n > 1 ? `將 ${n} 張移到垃圾桶` : "移到垃圾桶", "⌫"],
  ];
  ctxMenu.innerHTML = items
    .map(([a, label, key]) =>
      a === "-" ? `<div class="sep"></div>` : `<div class="item${a === "trash" ? " danger" : ""}" data-a="${a}"><span>${label}</span><kbd>${key ?? ""}</kbd></div>`,
    )
    .join("");
  ctxMenu.classList.remove("hidden");
  const w = ctxMenu.offsetWidth;
  const h = ctxMenu.offsetHeight;
  ctxMenu.style.left = `${Math.min(ev.clientX, innerWidth - w - 6)}px`;
  ctxMenu.style.top = `${Math.min(ev.clientY, innerHeight - h - 6)}px`;
}

ctxMenu.addEventListener("click", (ev) => {
  const a = (ev.target as HTMLElement).closest<HTMLElement>("[data-a]")?.dataset.a;
  hideMenu();
  if (a === "t-rename") return void (tabs[ctxTab] && renameFolder(tabs[ctxTab].dir));
  if (a === "t-close") return void closeTab(ctxTab);
  if (a === "t-others") return void closeOtherTabs(ctxTab);
  if (a?.startsWith("f-")) {
    const p = ctxFolder;
    if (a === "f-open") void openFolder(p);
    else if (a === "f-tab") void newTab(p);
    else if (a === "f-reveal") api.openDir(p).catch((e) => toast(`無法開啟：${e}`));
    else if (a === "f-new") void newFolder();
    else if (a === "f-rename") renameFolder(p);
    else if (a === "f-trash") void deleteFolder(p);
    return;
  }
  if (a?.startsWith("fav-")) {
    const p = ctxFolder;
    if (a === "fav-add") folderTree.addFavorite(p) && toast(`已加入我的最愛：${folderName(p)}`, 1500);
    else if (a === "fav-remove") folderTree.removeFavorite(p);
    else if (a === "fav-up") folderTree.moveFavorite(p, -1);
    else if (a === "fav-down") folderTree.moveFavorite(p, 1);
    return;
  }
  if (!a || S.focus === null) return;
  if (a === "icloud") void downloadFromCloud(targets().filter((id) => S.items[id]?.cloud));
  else if (a === "textedit") void textEditor.openEdit(S.session, S.focus);
  else if (a === "annotate") void annotatePhoto(S.focus);
  else if (a === "ps") {
    const ids = targets().filter((id) => S.items[id] && S.items[id].kind !== "text" && S.items[id].kind !== "video");
    api.openInPhotoshop(S.session, ids).then(
      () => toast(`已用 ${photoshopName ?? "Photoshop"} 開啟`),
      (e) => toast(String(e), 6000),
    );
  } else if (a === "reveal") {
    // 選了多張：Finder 一次全部選取（依畫面順序）
    const ids = S.selected.size > 1 && S.selected.has(S.focus) ? S.view.filter((v) => S.selected.has(v.id)).map((v) => v.id) : [S.focus];
    (ids.length > 1 ? api.revealItems(S.session, ids) : api.revealItem(S.session, S.focus)).catch((e) => toast(`無法開啟：${e}`));
  }
  else if (a === "rename") openRename();
  else if (a === "batch") openBatchRename();
  else if (a === "export") openExport();
  else if (a === "rethumb") void regenerateThumbs();
  else if (a === "edit") openEditor();
  else if (a === "reset-edit") void resetEdits();
  else if (a === "clip-copy") void copyToClipboard();
  else if (a === "rotl") void rotateTargets(false);
  else if (a === "rotr") void rotateTargets(true);
  else if (a === "zip") void makeZip();
  else if (a === "copy") void transfer("copy");
  else if (a === "move") void transfer("move");
  else if (a === "trash") void deleteTargets();
});
document.addEventListener("mousedown", (ev) => {
  if (!ctxMenu.contains(ev.target as Node)) hideMenu();
});
gridEl.addEventListener("scroll", hideMenu, { passive: true });
window.addEventListener("blur", hideMenu);

// ---------------------------------------------------------------- 資料夾：新增、右鍵選單、拖到分頁列開新分頁

let ctxFolder = "";

function showFolderMenu(path: string, ev: MouseEvent) {
  ctxFolder = path;
  const isMac = /Mac/.test(navigator.platform) || navigator.userAgent.includes("Mac OS X");
  const items: [string, string][] = [
    ["f-open", "開啟"],
    ["f-tab", "在新分頁開啟"],
    ["f-reveal", isMac ? "在 Finder 中開啟" : "在檔案總管中開啟"],
    ["-", ""],
    ...favMenuItems(path),
    ["-", ""],
    ["f-rename", "重新命名…"],
    ["f-new", "新增資料夾…"],
    ["-", ""],
    ["f-trash", "移到垃圾桶"],
  ];
  ctxMenu.innerHTML = items
    .map(([a, label]) =>
      a === "-"
        ? `<div class="sep"></div>`
        : `<div class="item${a === "f-trash" ? " danger" : ""}" data-a="${a}"><span>${label}</span><kbd>${a === "f-trash" ? "⌫" : ""}</kbd></div>`,
    )
    .join("");
  ctxMenu.classList.remove("hidden");
  ctxMenu.style.left = `${Math.min(ev.clientX, innerWidth - ctxMenu.offsetWidth - 6)}px`;
  ctxMenu.style.top = `${Math.min(ev.clientY, innerHeight - ctxMenu.offsetHeight - 6)}px`;
}

/** 把資料夾（連同裡面的檔案）移到垃圾桶；確認方式與刪除照片相同 */
let deletingFolder = false;
async function deleteFolder(path: string) {
  const d = S.subdirs.find((x) => x.path === path);
  if (!d || deletingFolder) return;
  if (confirmDelete.checked) {
    const ok = await ask(`把資料夾「${d.name}」連同裡面所有的檔案移到垃圾桶？\n刪錯了可以按 ${IS_MAC_UI ? "⌘Z" : "Ctrl+Z"} 或「↶ 復原」放回原處。`, {
      title: "刪除資料夾",
      kind: "warning",
      okLabel: "移到垃圾桶",
      cancelLabel: "取消",
    });
    if (!ok) return;
  }
  deletingFolder = true;
  try {
    const pairs = await api.trashFolder(path);
    if (pairs.length) pushUndo({ session: S.session, field: "folder", name: d.name, pairs });
    S.subdirs = S.subdirs.filter((x) => x.path !== path);
    // 其他分頁開著這個資料夾（或它裡面的資料夾）：改成顯示目前這個資料夾（被刪資料夾的上一層）
    const inside = (p: string) => p === path || p.startsWith(path.endsWith("/") || path.endsWith("\\") ? path : path + (path.includes("\\") && !path.includes("/") ? "\\" : "/"));
    let moved = 0;
    tabs.forEach((t, i) => {
      if (i !== activeTab && inside(t.dir)) {
        tabs[i] = { dir: S.dir, sort: t.sort, sortDesc: t.sortDesc };
        moved++;
      }
    });
    if (moved) {
      saveTabs();
      renderTabs();
    }
    update();
    void folderTree.refresh();
    toast(`已將資料夾「${d.name}」移到垃圾桶（按 ${IS_MAC_UI ? "⌘Z" : "Ctrl+Z"} 或「↶ 復原」可以放回）`, 3500);
  } catch (e) {
    toast(`無法刪除資料夾「${d.name}」：${e}`, 8000);
  } finally {
    deletingFolder = false;
    gridEl.focus();
  }
}

/** 輸入名稱的小對話框；submit 回傳錯誤訊息時保持開啟並顯示錯誤 */
function askName(title: string, value: string, submit: (name: string) => Promise<string | null>, okLabel = "建立") {
  const box = document.createElement("div");
  box.className = "modal";
  box.innerHTML = `<div class="modal-box name-box"><h2>${escapeHtml(title)}</h2>
    <input type="text" spellcheck="false" autocomplete="off" />
    <div class="name-err"></div>
    <div class="modal-actions"><span></span><button data-a="cancel">取消</button><button data-a="ok" class="primary">${escapeHtml(okLabel)}</button></div></div>`;
  document.body.appendChild(box);
  const input = box.querySelector("input")!;
  const err = box.querySelector<HTMLElement>(".name-err")!;
  input.value = value;
  const close = () => {
    box.remove();
    gridEl.focus();
  };
  let busy = false;
  const ok = async () => {
    if (busy) return;
    busy = true;
    const e = await submit(input.value.trim());
    busy = false;
    if (e) {
      err.textContent = e;
      input.focus();
    } else close();
  };
  box.querySelector('[data-a="cancel"]')!.addEventListener("click", close);
  box.querySelector('[data-a="ok"]')!.addEventListener("click", () => void ok());
  input.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    // 注音選字按 Enter 是在確認文字，不是送出（以前會在打字打到一半就建立資料夾、關掉視窗，
    // 後面繼續打的字跑到照片區被當成評分快捷鍵）
    if (composing(ev)) return;
    if (ev.key === "Enter") ev.preventDefault(), void ok();
    else if (ev.key === "Escape") ev.preventDefault(), close();
  });
  input.focus();
  input.select();
}

/** 資料夾重新命名（縮圖區、分頁、左側資料夾樹共用）：開著它（或它裡面）的分頁跟著換成新路徑 */
function renameFolder(path: string) {
  const old = folderLabel(path);
  askName(
    "重新命名資料夾",
    old,
    async (name) => {
      if (name === old) return null;
      try {
        await applyFolderRename(path, name);
        toast(`已重新命名為「${name}」`);
        return null;
      } catch (e) {
        return String(e);
      }
    },
    "重新命名",
  );
}

/** 重新命名資料夾，並更新分頁、目前資料夾與資料夾樹；回傳新路徑 */
async function applyFolderRename(path: string, name: string): Promise<string> {
  const np = await api.renameFolder(path, name);
  const sep = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const moved = (p: string) => (p === path ? np : p.startsWith(path + sep) ? np + p.slice(path.length) : null);
  tabs.forEach((t, i) => {
    const m = moved(t.dir);
    if (m) tabs[i] = { ...t, dir: m };
  });
  saveTabs();
  renderTabs();
  folderTree.renameFavorite(path, np);
  const cur = S.dir ? moved(S.dir) : null;
  if (cur) {
    // 改的是目前這個資料夾（或它的上層）：換成新路徑重新讀取，保留選取與捲動
    S.dir = cur;
    pathInput.value = cur;
    await doRefreshFolder(true);
  } else if (S.subdirs.some((d) => d.path === path)) {
    await doRefreshFolder(true);
    grid.highlightFolder(np);
  }
  void folderTree.refresh();
  return np;
}

function newFolder() {
  if (!S.dir) return toast("請先開啟一個資料夾");
  askName("在目前的資料夾新增資料夾", "未命名資料夾", async (name) => {
    try {
      const path = await api.createFolder(S.dir, name);
      await doRefreshFolder(true);
      void folderTree.refresh();
      grid.highlightFolder(path);
      toast(`已新增資料夾「${name}」`);
      return null;
    } catch (e) {
      return String(e);
    }
  });
}
$("btn-new-folder").addEventListener("click", () => newFolder());
$("btn-rename-dir").addEventListener("click", () => {
  if (!S.dir) return toast("請先開啟一個資料夾");
  renameFolder(S.dir);
});

/** 按住資料夾拖曳：放到分頁列（「＋」）上就用新分頁開啟 */
function startFolderDrag(path: string, name: string, down: MouseEvent) {
  let ghost: HTMLDivElement | null = null;
  let overTabs = false;
  const plus = () => document.getElementById("tab-new");
  const move = (ev: MouseEvent) => {
    if (!ghost) {
      if ((ev.buttons & 1) === 0) return up(ev);
      if (Math.hypot(ev.clientX - down.clientX, ev.clientY - down.clientY) < 6) return;
      ghost = document.createElement("div");
      ghost.className = "folder-ghost";
      ghost.innerHTML = `<span>📁</span> ${escapeHtml(name)}<small>拖到上方「＋」開新分頁</small>`;
      document.body.appendChild(ghost);
      document.body.classList.add("folder-dragging");
    }
    ghost.style.transform = `translate(${ev.clientX + 14}px, ${ev.clientY + 10}px)`;
    const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
    overTabs = !!el?.closest("#tabbar");
    plus()?.classList.toggle("drop-target", overTabs);
  };
  const up = (ev: MouseEvent) => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up, true);
    if (!ghost) return;
    ghost.remove();
    document.body.classList.remove("folder-dragging");
    plus()?.classList.remove("drop-target");
    // 拖曳結束後的 click 不要當成「點資料夾」
    const swallow = (e: MouseEvent) => (e.stopPropagation(), e.preventDefault());
    window.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", swallow, true), 0);
    const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
    if (overTabs || el?.closest("#tabbar")) void newTab(path);
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up, true);
}

// ---------------------------------------------------------------- 重新命名（單張）

const renameDialog = $("rename-dialog");
const renameInput = $<HTMLInputElement>("rename-input");
let renameId: number | null = null;

function openRename() {
  if (S.focus === null) return;
  const it = S.items[S.focus];
  renameId = it.id;
  // 文字檔的名稱含副檔名：只改主檔名
  renameInput.value = it.kind === "text" || it.kind === "video" ? it.name.replace(/\.[^.]+$/, "") : it.name;
  $("rename-files").textContent = `會一起改名：${it.files.join("、")}（以及 .xmp 附屬檔，副檔名不變）`;
  $("rename-error").textContent = "";
  renameDialog.classList.remove("hidden");
  renameInput.focus();
  renameInput.select();
}

async function doRename() {
  if (renameId === null) return;
  const stem = renameInput.value.trim().replace(/[/:]/g, "-");
  if (!stem) return;
  const cur = S.items[renameId];
  const ext = cur.kind === "text" || cur.kind === "video" ? (cur.name.match(/\.[^.]+$/)?.[0] ?? "") : "";
  if (stem + ext === cur.name) {
    renameDialog.classList.add("hidden");
    return gridEl.focus();
  }
  const r = await api.batchRename(S.session, [{ id: renameId, stem }], "rename", null, false).catch((e) => ({
    done: 0,
    failed: [String(e)],
  }));
  if (r.failed.length) {
    $("rename-error").textContent = r.failed.join("；");
    return;
  }
  renameDialog.classList.add("hidden");
  await reloadFolder(stem + ext);
  gridEl.focus();
}

renameInput.addEventListener("keydown", (ev) => {
  if (composing(ev)) return;
  if (ev.key === "Enter") {
    ev.preventDefault();
    void doRename();
  } else if (ev.key === "Escape") {
    renameDialog.classList.add("hidden");
    gridEl.focus();
  }
});
$("rename-ok").addEventListener("click", () => void doRename());
$("rename-cancel").addEventListener("click", () => {
  renameDialog.classList.add("hidden");
  gridEl.focus();
});

// ---------------------------------------------------------------- 批次重新命名

const batchRename = new BatchRename($("batch-rename"), {
  session: () => S.session,
  targets: (scope) => (scope === "selected" ? S.view.filter((i) => S.selected.has(i.id)) : S.view),
  selectedCount: () => S.selected.size,
  viewCount: () => S.view.length,
  meta: (id) => S.meta.get(id),
  run: (entries, s) => api.batchRename(S.session, entries, s.dest, s.dest === "rename" ? null : s.destDir, s.preserve, renameBake.checked),
  done: async (s, firstNewName, files) => {
    if (s.dest === "copy") {
      notify(`已重新命名並拷貝到「${folderName(s.destDir)}」`, revealAction(files, s.destDir));
      return;
    }
    await reloadFolder(s.dest === "rename" ? firstNewName : null);
    if (s.dest === "move") notify(`已重新命名並移到「${folderName(s.destDir)}」`, revealAction(files, s.destDir));
    else toast("重新命名完成");
  },
});

function openBatchRename() {
  if (!S.items.length) return toast("請先開啟照片資料夾");
  if (S.loupe) closeLoupe();
  batchRename.open();
}
$("btn-batch-rename").addEventListener("click", openBatchRename);

// ---------------------------------------------------------------- 照片調整

const editor = new Editor($("editor"), {
  session: () => S.session,
  toast: (m) => toast(m, 6000),
  focus: (id) => {
    if (S.viewIndex.has(id) && S.focus !== id) {
      S.focus = id;
      S.anchor = id;
      if (!S.selected.has(id)) S.selected = new Set([id]);
      grid.scrollToIndex(S.viewIndex.get(id)!);
      grid.render();
      grid.refresh();
      renderStatus();
    }
  },
  saved: (results) => {
    for (const [id, edited] of results) {
      const m = S.meta.get(id);
      if (m) m.edited = edited;
    }
    grid.reloadThumbs(new Set(results.map(([id]) => id)));
    grid.refresh();
    renderFilters();
  },
  closed: () => {
    // 關閉時重新套用篩選（例如正在看「已調整」，剛重設的照片要離開清單）
    update();
    grid.refreshViewport();
    gridEl.focus();
  },
});

/** 右鍵「重設調整」：清除選取照片的所有調整（裁切、修補、液化、調色），原檔本來就沒動 */
async function resetEdits() {
  const ids = targets().filter((id) => S.meta.get(id)?.edited);
  if (!ids.length) return;
  const ok = await ask(`把 ${ids.length > 1 ? `${ids.length} 張照片` : `「${S.items[ids[0]]?.name ?? ""}」`}的調整全部清除，恢復成原始照片？\n（包含調色、裁切、修補、液化）`, {
    title: "重設調整",
    okLabel: "重設",
    cancelLabel: "取消",
  });
  if (!ok) return;
  try {
    const r = await api.saveEdit(S.session, ids, JSON.parse(JSON.stringify(EDIT_ZERO)), null);
    for (const [id, edited] of r.edited) {
      const m = S.meta.get(id);
      if (m) m.edited = edited;
    }
    grid.reloadThumbs(new Set(r.edited.map(([id]) => id)));
    grid.refresh();
    renderFilters();
    update();
    if (S.loupe) showLoupe();
    toast(r.failed.length ? `已重設 ${r.done} 張，${r.failed.length} 張失敗：${r.failed[0]}` : `已重設 ${r.done} 張的調整`, r.failed.length ? 6000 : 2600);
  } catch (e) {
    toast(`無法重設：${e}`, 6000);
  }
}

/** 調整：選取多張時逐張調整選取的照片，否則可在目前顯示的所有照片間切換 */
function openEditor() {
  if (S.focus === null || slideshow.active || S.compare.length) return;
  // 只把選取的照片帶進調整視窗；只選一張（或沒選）時就只開焦點那一張
  const sel = S.view.filter((it) => S.selected.has(it.id));
  const focusItem = S.view.find((it) => it.id === S.focus);
  const list = (sel.length > 1 ? sel : focusItem ? [focusItem] : []).filter((it) => it.kind !== "text" && it.kind !== "video");
  if (!list.length) {
    if (focusItem?.kind === "video") toast("影片不能調整；按空白鍵可以播放");
    else if (focusItem?.kind === "text") toast("文字檔不能調整；按兩下文字檔可以編輯內容");
    return;
  }
  // 從第一張開始
  const start = 0;
  const wasLoupe = S.loupe;
  if (wasLoupe) closeLoupe();
  void editor.open(list, start);
}
$("btn-edit").addEventListener("click", openEditor);

// ---------------------------------------------------------------- 旋轉（[ 逆時針、] 順時針）

let rotating = Promise.resolve();

/** 旋轉焦點 / 選取的照片 90°，結果存回原檔，縮圖跟著更新（連按會依序處理） */
function rotateTargets(clockwise: boolean) {
  const ids: number[] = targets().filter((id) => S.items[id]?.kind !== "text" && S.items[id]?.kind !== "video");
  if (!ids.length) return;
  rotating = rotating.then(async () => {
    try {
      const r = await api.rotate(S.session, ids, clockwise);
      for (const [id, o] of r.done) {
        const m = S.meta.get(id);
        // 寬高對調（狀態列的長 × 寬）
        if (m && m.width && m.height) [m.width, m.height] = [m.height, m.width];
        void o;
      }
      for (const k of [...fileInfoCache.keys()]) if (ids.some((id) => k === `${S.session}:${id}`)) fileInfoCache.delete(k);
      grid.reloadThumbs(new Set(ids));
      if (S.loupe) showLoupe();
      renderStatus();
      if (r.failed.length) toast(`有 ${r.failed.length} 張無法旋轉：${r.failed[0]}`, 8000);
    } catch (e) {
      toast(`無法旋轉：${e}`);
    }
  });
}

// ---------------------------------------------------------------- 壓縮打包

let zipping = false;
on<{ done: number; total: number }>("zip-progress", (e) => {
  if (zipping) toast(`正在準備照片 ${e.payload.done} / ${e.payload.total}…`, 60000);
});

async function makeZip() {
  if (zipping) return toast("正在壓縮打包中，請稍候");
  const ids = S.view.filter((it) => S.selected.has(it.id)).map((it) => it.id);
  if (!ids.length) return toast("請先選取要打包的照片");
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const base = `${folderName(S.dir) || "照片"}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.zip`;
  const sep = S.dir.includes("\\") ? "\\" : "/";
  let dest = await saveDialog({ title: `壓縮打包 ${ids.length} 張照片`, defaultPath: S.dir ? `${S.dir}${sep}${base}` : base, filters: [{ name: "ZIP 壓縮檔", extensions: ["zip"] }] });
  if (!dest) return;
  if (!/\.zip$/i.test(dest)) dest += ".zip";
  zipping = true;
  toast(`正在壓縮打包 ${ids.length} 張照片…`, 60000);
  try {
    const r = await api.makeZip(S.session, ids, dest, zipRaw.checked, zipBake.checked);
    const parent = dest.replace(/[\\/][^\\/]*$/, "");
    notify(
      `已打包 ${r.done} 張到「${fileName(dest)}」${r.failed.length ? `，${r.failed.length} 張失敗` : ""}`,
      revealAction([dest], parent),
      r.failed.length ? 10000 : undefined,
    );
    if (r.failed.length) console.warn(r.failed);
  } catch (e) {
    toast(`壓縮打包失敗：${e}`, 10000);
  } finally {
    zipping = false;
  }
}
$("btn-zip").addEventListener("click", () => void makeZip());

// ---------------------------------------------------------------- 影像轉存

const exporter = new Exporter($("export-dialog"), {
  session: () => S.session,
  selectedIds: () => S.view.filter((it) => S.selected.has(it.id) && it.kind !== "text" && it.kind !== "video").map((it) => it.id),
  currentDir: () => S.dir,
  toast: (m) => toast(m),
  done: (r) => {
    const dir = r.dirs[0];
    const more = r.dirs.length > 1 ? `（共 ${r.dirs.length} 個資料夾）` : dir ? `到「${folderName(dir)}」` : "";
    notify(
      `已轉存 ${r.done} 張${more}${r.failed.length ? `，${r.failed.length} 張失敗` : ""}`,
      dir ? revealAction(r.dirs.length === 1 ? r.files : undefined, dir) : undefined,
      r.failed.length ? Math.max(8000, toastSeconds() * 1000) : undefined,
    );
    if (r.failed.length) {
      console.warn(r.failed);
      if (!r.failed.every((f) => f.endsWith("已取消"))) toast(`轉存失敗：${r.failed.slice(0, 3).join("；")}`, 10000);
    }
  },
});

function openExport() {
  if (S.loupe || S.compare.length || slideshow.active) return;
  exporter.open();
}
$("btn-export").addEventListener("click", openExport);

// ---------------------------------------------------------------- 系統設定

const settingsDialog = $("settings-dialog");
$("btn-settings").addEventListener("click", () => {
  renderSlideForm();
  settingsDialog.classList.remove("hidden");
  void loadDurations();
});
function closeSettings() {
  stopPreview();
  settingsDialog.classList.add("hidden");
  gridEl.focus();
}
$("settings-close").addEventListener("click", closeSettings);
settingsDialog.addEventListener("mousedown", (e) => {
  if (e.target === settingsDialog) closeSettings();
});

// ---------------------------------------------------------------- 標籤名稱設定（與 Bridge 一致）

const labelDialog = $("label-dialog");

function renderLabelDialog(names: LabelNames) {
  $("label-fields").innerHTML = LABELS.map(
    (l) => `<label><span class="dot" style="background:${l.color}"></span><span class="zh">${l.zh}${l.hotkey ? `（${l.hotkey}）` : ""}</span>
      <input type="text" data-key="${l.key}" value="${escapeHtml(names[l.key])}" spellcheck="false" /></label>`,
  ).join("");
  const preset = LABEL_PRESETS.find((p) => LABELS.every((l) => p.names[l.key] === names[l.key]));
  $<HTMLSelectElement>("label-preset").value = preset ? preset.id : "custom";
}

function readLabelDialog(): LabelNames {
  const n = getLabelNames();
  labelDialog.querySelectorAll<HTMLInputElement>("input[data-key]").forEach((i) => {
    const v = i.value.trim();
    if (v) n[i.dataset.key as LabelKey] = v;
  });
  return n;
}

$<HTMLSelectElement>("label-preset").innerHTML =
  LABEL_PRESETS.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("") +
  `<option value="custom">自訂</option>`;
$("label-preset").addEventListener("change", (e) => {
  const p = LABEL_PRESETS.find((x) => x.id === (e.target as HTMLSelectElement).value);
  if (p) renderLabelDialog(p.names);
});
labelDialog.addEventListener("input", (e) => {
  if ((e.target as HTMLElement).dataset.key) {
    const n = readLabelDialog();
    const preset = LABEL_PRESETS.find((p) => LABELS.every((l) => p.names[l.key] === n[l.key]));
    $<HTMLSelectElement>("label-preset").value = preset ? preset.id : "custom";
  }
});
$("btn-label-names").addEventListener("click", () => {
  settingsDialog.classList.add("hidden");
  renderLabelDialog(getLabelNames());
  labelDialog.classList.remove("hidden");
});
$("label-cancel").addEventListener("click", () => labelDialog.classList.add("hidden"));
$("label-save").addEventListener("click", () => {
  setLabelNames(readLabelDialog());
  labelDialog.classList.add("hidden");
  update();
  toast("已儲存標籤名稱。之後加上的標籤會使用新名稱");
});

// ---------------------------------------------------------------- 品牌連結、提示秒數設定

$("brand").addEventListener("click", () => api.openWebsite().catch((e) => toast(`無法開啟網站：${e}`)));
$("btn-crop").addEventListener("click", () => api.openLink("crop").catch((e) => toast(`無法開啟「照片裁切輸出」：${e}`)));
$("btn-nine").addEventListener("click", () => api.openLink("nine").catch((e) => toast(`無法開啟「九宮格」：${e}`)));
{
  const inp = $<HTMLInputElement>("toast-seconds");
  inp.value = String(toastSeconds());
  inp.addEventListener("change", () => {
    const v = Math.round(Number(inp.value));
    const sec = Number.isFinite(v) && v >= 1 ? Math.min(60, v) : 4;
    inp.value = String(sec);
    store("toastSeconds", sec);
  });
}

// ---------------------------------------------------------------- 側欄寬度

const SIDE_DEFAULT = 240;
function setSideWidth(px: number) {
  const w = Math.max(170, Math.min(520, Math.round(px)));
  document.documentElement.style.setProperty("--side-w", `${w}px`);
  return w;
}
setSideWidth(storage("sideWidth", SIDE_DEFAULT));
{
  const handle = $("side-resizer");
  handle.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    handle.setPointerCapture(ev.pointerId);
    handle.classList.add("drag");
    document.body.classList.add("resizing");
    const move = (e: PointerEvent) => setSideWidth(e.clientX);
    const up = (e: PointerEvent) => {
      store("sideWidth", setSideWidth(e.clientX));
      handle.classList.remove("drag");
      document.body.classList.remove("resizing");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
  });
  handle.addEventListener("dblclick", () => store("sideWidth", setSideWidth(SIDE_DEFAULT)));
}

// ---------------------------------------------------------------- boot

(async function boot() {
  applyMacLabels();
  api
    .appVersion()
    .then((v) => ($("app-version").textContent = v))
    .catch(() => {});
  const recent = storage<string[]>("recent", []);
  $("recent").innerHTML = recent.map((p) => `<li data-path="${escapeHtml(p)}" title="${escapeHtml(p)}">${escapeHtml(p)}</li>`).join("");
  renderFilters();
  await Promise.all(listeners);
  await folderTree.init();
  await restoreMusic();
  // 每次啟動都用預設瀏覽器開啟官網
  api.openWebsite().catch(() => {});
  const initial = await api.initialFolder().catch(() => null);
  renderTabs();
  if (tabs.length) {
    // 還原上次的分頁；啟動時指定了資料夾就另開一個分頁
    if (initial && !tabs.some((t) => t.dir === initial)) {
      tabs.push({ dir: initial });
      activeTab = tabs.length - 1;
    }
    await openTab(tabs[activeTab]);
  } else {
    // 第一次安裝啟動（沒有分頁、也沒開過資料夾）：預設開啟「下載項目」
    const start = initial ?? storage<string | null>("last", null) ?? (await defaultStartFolder());
    if (start) await openFolderOrParent(start);
  }
})();
