// 左側常駐的資料夾樹（仿 Adobe Bridge「檔案夾」面板）：
// 常用位置與所有磁碟為最上層，展開時才讀取子資料夾；切換資料夾時樹維持原狀，
// 目前的資料夾會反白，並自動展開到它所在的位置。

import { invoke } from "@tauri-apps/api/core";

interface DirNode {
  name: string;
  path: string;
  has_children: boolean;
}

interface RootNode extends DirNode {
  kind: "home" | "desktop" | "downloads" | "pictures" | "volume";
}

interface Node {
  name: string;
  path: string;
  icon: string;
  hasChildren: boolean;
  children?: Node[];
  open: boolean;
  loading: boolean;
  error?: string;
}

const ICONS: Record<RootNode["kind"], string> = {
  home: "🏠",
  desktop: "🖥",
  downloads: "⬇️",
  pictures: "🖼",
  volume: "💽",
};

function esc(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

function sepOf(p: string) {
  return p.includes("\\") && !p.includes("/") ? "\\" : "/";
}

/** p 是否在 root 底下（或就是 root） */
function under(p: string, root: string) {
  if (p === root) return true;
  const sep = sepOf(root);
  const r = root.endsWith(sep) ? root : root + sep;
  return p.startsWith(r);
}

const MY_FAV_KEY = "myFavoriteFolders";

function baseName(p: string) {
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
}

export class FolderTree {
  /** 使用者自訂的「我的最愛」（仿 Bridge 我的最愛面板），存在這台電腦 */
  private mine: Node[] = [];
  private favs: Node[] = [];
  private vols: Node[] = [];
  private current = "";
  private openRoots = new Set<string>();

  constructor(
    private el: HTMLElement,
    private onOpen: (path: string, ev?: MouseEvent) => void,
    /** 目前開啟的資料夾（「＋」加入我的最愛用） */
    private currentDir: () => string = () => this.current,
    /** 「我的最愛」獨立顯示的地方（不跟著資料夾樹捲動，永遠看得到）；沒有就放在資料夾樹最上面 */
    private favEl?: HTMLElement,
  ) {
    el.addEventListener("click", (ev) => this.onClick(ev));
    favEl?.addEventListener("click", (ev) => this.onClick(ev));
    this.loadMine();
  }

  private loadMine() {
    let list: { path: string; name?: string }[] = [];
    try {
      const v = JSON.parse(localStorage.getItem(MY_FAV_KEY) ?? "[]");
      if (Array.isArray(v)) list = v.filter((x) => x && typeof x.path === "string");
    } catch {
      /* ignore */
    }
    const old = new Map(this.mine.map((n) => [n.path, n]));
    this.mine = list.map(
      (f) => old.get(f.path) ?? { name: f.name || baseName(f.path), path: f.path, icon: "📁", hasChildren: true, open: false, loading: false },
    );
  }

  private saveMine() {
    try {
      localStorage.setItem(MY_FAV_KEY, JSON.stringify(this.mine.map((n) => ({ path: n.path, name: n.name }))));
    } catch {
      /* ignore */
    }
  }

  isFavorite(path: string) {
    return this.mine.some((n) => n.path === path);
  }

  addFavorite(path: string): boolean {
    if (!path || this.isFavorite(path)) return false;
    this.mine.push({ name: baseName(path), path, icon: "📁", hasChildren: true, open: false, loading: false });
    this.openRoots.delete("mine");
    this.saveMine();
    this.render();
    return true;
  }

  removeFavorite(path: string) {
    this.mine = this.mine.filter((n) => n.path !== path);
    this.saveMine();
    this.render();
  }

  /** 我的最愛裡上移（-1）/ 下移（1） */
  moveFavorite(path: string, d: -1 | 1) {
    const i = this.mine.findIndex((n) => n.path === path);
    const j = i + d;
    if (i < 0 || j < 0 || j >= this.mine.length) return;
    [this.mine[i], this.mine[j]] = [this.mine[j], this.mine[i]];
    this.saveMine();
    this.render();
  }

  /** 資料夾改名 / 移動後更新我的最愛的路徑 */
  renameFavorite(from: string, to: string) {
    let changed = false;
    for (const n of this.mine) {
      if (n.path === from) {
        n.path = to;
        n.name = baseName(to);
        n.children = undefined;
        changed = true;
      }
    }
    if (changed) {
      this.saveMine();
      this.render();
    }
  }

  async init() {
    const roots = await invoke<RootNode[]>("list_roots").catch(() => [] as RootNode[]);
    const mk = (r: RootNode): Node => ({
      name: r.name,
      path: r.path,
      icon: ICONS[r.kind] ?? "📁",
      hasChildren: r.has_children,
      open: false,
      loading: false,
    });
    this.favs = roots.filter((r) => r.kind !== "volume").map(mk);
    this.vols = roots.filter((r) => r.kind === "volume").map(mk);
    this.render();
    if (this.current) await this.reveal(this.current);
  }

  /** 重新讀取（新增 / 改名資料夾、插上外接硬碟之後） */
  async refresh() {
    const keepOpen = new Set<string>();
    const walk = (ns: Node[]) =>
      ns.forEach((n) => {
        if (n.open) keepOpen.add(n.path);
        if (n.children) walk(n.children);
      });
    walk([...this.favs, ...this.vols]);
    await this.init();
    // 重新展開原本開著的資料夾
    const reopen = async (ns: Node[]) => {
      for (const n of ns) {
        if (keepOpen.has(n.path) && n.hasChildren) {
          await this.load(n);
          n.open = true;
          if (n.children) await reopen(n.children);
        }
      }
    };
    await reopen([...this.favs, ...this.vols]);
    this.render();
  }

  private async load(n: Node) {
    if (n.children || n.loading) return;
    n.loading = true;
    this.render();
    try {
      const list = await invoke<DirNode[]>("list_dirs", { path: n.path });
      n.children = list.map((d) => ({ name: d.name, path: d.path, icon: "📁", hasChildren: d.has_children, open: false, loading: false }));
      n.hasChildren = n.children.length > 0;
      n.error = undefined;
    } catch (e) {
      n.children = [];
      n.error = String(e);
    } finally {
      n.loading = false;
    }
  }

  /** 標示目前的資料夾，並展開到它的位置 */
  async reveal(path: string) {
    this.current = path;
    // 找出包含這個路徑、路徑最長（最貼近）的最上層節點
    const roots = [...this.favs, ...this.vols];
    let root: Node | undefined;
    for (const r of roots) if (under(path, r.path) && (!root || r.path.length > root.path.length)) root = r;
    if (root) {
      let node = root;
      while (node.path !== path) {
        await this.load(node);
        node.open = true;
        const next = node.children?.find((c) => under(path, c.path));
        if (!next) break;
        node = next;
      }
    }
    this.render();
    // 只捲動資料夾樹本身（不用 scrollIntoView，否則整個側欄也會被捲到最下面）
    const row = this.el.querySelector<HTMLElement>(".tree-row.current");
    if (row) {
      const top = row.getBoundingClientRect().top - this.el.getBoundingClientRect().top + this.el.scrollTop;
      const bottom = top + row.offsetHeight;
      if (top < this.el.scrollTop) this.el.scrollTop = top - 4;
      else if (bottom > this.el.scrollTop + this.el.clientHeight) this.el.scrollTop = bottom - this.el.clientHeight + 4;
    }
  }

  private find(path: string, ns = [...this.favs, ...this.vols]): Node | undefined {
    for (const n of ns) {
      if (n.path === path) return n;
      if (n.children && under(path, n.path)) {
        const f = this.find(path, n.children);
        if (f) return f;
      }
    }
    return undefined;
  }

  private async onClick(ev: MouseEvent) {
    const t = ev.target as HTMLElement;
    if (t.closest("[data-act=refresh]")) return void this.refresh();
    if (t.closest("[data-act=add-fav]")) {
      const d = this.currentDir();
      if (d) this.addFavorite(d);
      return;
    }
    const sec = t.closest<HTMLElement>("[data-section]");
    if (sec && !t.closest(".tree-row")) {
      const k = sec.dataset.section!;
      this.openRoots.has(k) ? this.openRoots.delete(k) : this.openRoots.add(k);
      return this.render();
    }
    const row = t.closest<HTMLElement>(".tree-row");
    if (!row) return;
    const n = row.dataset.mine ? this.find(row.dataset.path!, this.mine) : this.find(row.dataset.path!);
    if (!n) return;
    if (t.closest(".twisty")) {
      // 點箭頭：展開 / 收合
      if (!n.open) await this.load(n);
      n.open = !n.open && !!n.hasChildren;
      return this.render();
    }
    // 點名稱：開啟資料夾（樹維持原狀）；⌘ + 點 = 新分頁
    this.onOpen(n.path, ev);
  }

  private nodeHtml(n: Node, depth: number, mine = false): string {
    const twisty = n.loading ? "…" : n.hasChildren ? (n.open ? "▾" : "▸") : "";
    const cur = n.path === this.current ? " current" : "";
    let html = `<div class="tree-row${cur}" data-path="${esc(n.path)}"${mine ? ` data-mine="${depth === 0 ? "root" : "sub"}"` : ""} style="padding-left:${4 + depth * 14}px" title="${esc(n.path)}">
      <span class="twisty">${twisty}</span><span class="ico">${n.icon}</span><span class="nm">${esc(n.name)}</span></div>`;
    if (n.open && n.children) {
      if (n.error) html += `<div class="tree-note" style="padding-left:${22 + depth * 14}px">${esc(n.error)}</div>`;
      html += n.children.map((c) => this.nodeHtml(c, depth + 1, mine)).join("");
    }
    return html;
  }

  render() {
    const section = (key: string, title: string, nodes: Node[], extra = "", empty = "") => {
      if (!nodes.length && !empty) return "";
      const closed = this.openRoots.has(key); // 預設展開；點標題收合
      const mine = key === "mine";
      return `<div class="tree-section" data-section="${key}"><span>${closed ? "▸" : "▾"} ${title}</span>${extra}</div>
        ${closed ? "" : nodes.length ? nodes.map((n) => this.nodeHtml(n, 0, mine)).join("") : `<div class="tree-note fav-empty">${empty}</div>`}`;
    };
    const scroll = this.el.scrollTop;
    const favEmpty = "按上方「＋ 加入目前資料夾」，或在資料夾上按右鍵「加入我的最愛」";
    if (this.favEl) {
      const fs = this.favEl.scrollTop;
      this.favEl.innerHTML = this.mine.length
        ? this.mine.map((n) => this.nodeHtml(n, 0, true)).join("")
        : `<div class="tree-note fav-empty">${favEmpty}</div>`;
      this.favEl.scrollTop = fs;
    }
    this.el.innerHTML =
      (this.favEl ? "" : section("mine", "我的最愛", this.mine, `<button class="fav-add" data-act="add-fav" title="把目前開啟的資料夾加入我的最愛">＋</button>`, favEmpty)) +
      section("fav", "常用", this.favs) +
      section("vol", "裝置", this.vols);
    this.el.scrollTop = scroll;
  }
}
