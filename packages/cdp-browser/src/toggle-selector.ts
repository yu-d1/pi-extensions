import {
  Container,
  Input,
  Key,
  Spacer,
  Text,
  fuzzyFilter,
  matchesKey,
  type Focusable,
} from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface ToggleOptionItem {
  id: string;
  label: string;
  badge?: string;
  detail?: string;
}

export interface PickToolsOptions {
  title: string;
  subtitle: string;
  countLabel: string;
  items: ToggleOptionItem[];
  initialMarked: string[];
  onSave?: (selected: string[]) => void | Promise<void>;
}

class ToolToggleComponent extends Container implements Focusable {
  readonly capturesViewportInput = true;
  private _focused = false;

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  private readonly allItems: ToggleOptionItem[];
  private markedIds: string[];
  private filtered: ToggleOptionItem[] = [];
  private selectedIndex = 0;
  private readonly searchInput: Input;
  private readonly listContainer: Container;
  private readonly footerText: Text;
  private readonly maxVisible = 13;
  private isDirty = false;
  private saving = false;
  private saveNote = "";
  private discardArmed = false;

  private readonly options: PickToolsOptions;
  private readonly tui: any;
  private readonly keybindings: any;
  private readonly theme: any;
  private readonly done: (result: string[] | null) => void;

  constructor(
    tui: any,
    options: PickToolsOptions,
    keybindings: any,
    theme: any,
    done: (result: string[] | null) => void,
  ) {
    super();
    this.allItems = options.items;
    this.markedIds = [...options.initialMarked];
    this.options = options;
    this.tui = tui;
    this.keybindings = keybindings;
    this.theme = theme;
    this.done = done;

    const border = this.theme.fg("border", "─".repeat(58));
    this.addChild(new Text(border, 0, 0));
    this.addChild(new Spacer(1));
    this.addChild(new Text(this.theme.fg("accent", this.theme.bold(options.title)), 0, 0));
    this.addChild(new Text(this.theme.fg("muted", options.subtitle), 0, 0));
    this.addChild(new Spacer(1));

    this.searchInput = new Input({ placeholder: "输入关键词筛选工具…" });
    this.searchInput.focused = true;
    this._focused = true;
    this.addChild(this.searchInput);
    this.addChild(new Spacer(1));

    this.listContainer = new Container();
    this.addChild(this.listContainer);
    this.addChild(new Spacer(1));

    this.footerText = new Text("", 0, 0);
    this.addChild(this.footerText);
    this.addChild(new Text(border, 0, 0));

    this.refresh();
  }

  private keyLabel(id: string): string {
    try {
      const keys = this.keybindings?.getKeys?.(id);
      return Array.isArray(keys) && keys.length > 0 ? keys.join("/") : "";
    } catch {
      return "";
    }
  }

  private refresh(): void {
    const query = this.searchInput.getValue().trim();
    this.filtered = query
      ? fuzzyFilter(this.allItems, query, (item) => `${item.label} ${item.badge ?? ""}`)
      : this.allItems;

    if (this.selectedIndex >= this.filtered.length) {
      this.selectedIndex = Math.max(0, this.filtered.length - 1);
    }
    this.updateList();
    this.updateFooter();
    this.tui?.requestRender?.();
  }

  private updateList(): void {
    this.listContainer.clear();
    if (this.filtered.length === 0) {
      this.listContainer.addChild(new Text(this.theme.fg("muted", "  没有匹配的工具"), 0, 0));
      return;
    }

    const startIndex = Math.max(
      0,
      Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), this.filtered.length - this.maxVisible),
    );
    const endIndex = Math.min(startIndex + this.maxVisible, this.filtered.length);

    for (let i = startIndex; i < endIndex; i++) {
      const item = this.filtered[i];
      const isSelected = i === this.selectedIndex;
      const marked = this.markedIds.includes(item.id);
      const prefix = isSelected ? this.theme.fg("accent", "→ ") : "  ";
      const mark = marked ? this.theme.fg("success", "✓ ") : this.theme.fg("dim", "✗ ");
      const label = isSelected ? this.theme.fg("accent", item.label) : item.label;
      const badge = item.badge ? this.theme.fg("muted", `  ${item.badge}`) : "";
      this.listContainer.addChild(new Text(`${prefix}${mark}${label}${badge}`, 0, 0));
    }

    const selected = this.filtered[this.selectedIndex];
    if (selected?.detail) {
      this.listContainer.addChild(new Spacer(1));
      this.listContainer.addChild(new Text(this.theme.fg("muted", `  ${selected.detail}`), 0, 0));
    }
  }

  private updateFooter(): void {
    const parts = [
      `${this.keyLabel("tui.select.confirm") || "空格"} 切换`,
      `${this.keyLabel("app.models.enableAll") || "^a"} 全选`,
      `${this.keyLabel("app.models.clearAll") || "^x"} 清空`,
      `${this.keyLabel("app.models.save") || "^s"} 保存`,
      this.discardArmed ? "esc 再按一次放弃" : "esc 完成",
      `${this.options.countLabel} ${this.markedIds.length}/${this.allItems.length}`,
    ];
    const text = `  ${parts.join(" · ")}${this.saveNote ? ` · ${this.saveNote}` : ""}`;
    this.footerText.setText(
      this.isDirty
        ? this.theme.fg("dim", text) + this.theme.fg("warning", " （未保存）")
        : this.theme.fg("dim", text),
    );
  }

  private triggerSave(): void {
    if (this.saving) return;
    const selected = [...this.markedIds];
    if (!this.options.onSave) {
      this.isDirty = false;
      this.saveNote = "已保存";
      this.discardArmed = false;
      this.refresh();
      return;
    }

    this.saving = true;
    this.saveNote = "";
    this.refresh();

    Promise.resolve()
      .then(() => this.options.onSave!(selected))
      .then(() => {
        this.saving = false;
        this.isDirty = false;
        this.discardArmed = false;
        this.saveNote = "已保存";
        this.refresh();
      })
      .catch((err) => {
        this.saving = false;
        this.saveNote = `保存失败: ${err instanceof Error ? err.message : String(err)}`;
        this.refresh();
      });
  }

  private handleEscape(): void {
    if (this.saving) return;
    if (this.searchInput.getValue()) {
      this.searchInput.setValue("");
      this.discardArmed = false;
      this.refresh();
      return;
    }
    if (this.isDirty && !this.discardArmed) {
      this.discardArmed = true;
      this.saveNote = "有未保存修改";
      this.refresh();
      return;
    }
    if (this.isDirty) {
      this.done(null);
      return;
    }
    this.done([...this.markedIds]);
  }

  handleInput(data: string): void {
    const kb = this.keybindings;

    if (kb?.matches?.(data, "tui.select.up")) {
      if (this.filtered.length === 0) return;
      this.selectedIndex = this.selectedIndex === 0 ? this.filtered.length - 1 : this.selectedIndex - 1;
      this.updateList();
      this.tui?.requestRender?.();
      return;
    }

    if (kb?.matches?.(data, "tui.select.down")) {
      if (this.filtered.length === 0) return;
      this.selectedIndex = this.selectedIndex === this.filtered.length - 1 ? 0 : this.selectedIndex + 1;
      this.updateList();
      this.tui?.requestRender?.();
      return;
    }

    if (kb?.matches?.(data, "tui.select.confirm") || matchesKey(data, Key.space)) {
      const item = this.filtered[this.selectedIndex];
      if (item) {
        const idx = this.markedIds.indexOf(item.id);
        if (idx >= 0) this.markedIds.splice(idx, 1);
        else this.markedIds.push(item.id);
        this.isDirty = true;
        this.discardArmed = false;
        this.saveNote = "";
        this.refresh();
      }
      return;
    }

    if (kb?.matches?.(data, "app.models.enableAll")) {
      const targets = this.searchInput.getValue()
        ? this.filtered.map((i) => i.id)
        : this.allItems.map((i) => i.id);
      for (const id of targets) {
        if (!this.markedIds.includes(id)) this.markedIds.push(id);
      }
      this.isDirty = true;
      this.discardArmed = false;
      this.saveNote = "";
      this.refresh();
      return;
    }

    if (kb?.matches?.(data, "app.models.clearAll")) {
      if (this.searchInput.getValue()) {
        const drop = new Set(this.filtered.map((i) => i.id));
        this.markedIds = this.markedIds.filter((id) => !drop.has(id));
      } else {
        this.markedIds = [];
      }
      this.isDirty = true;
      this.discardArmed = false;
      this.saveNote = "";
      this.refresh();
      return;
    }

    if (kb?.matches?.(data, "app.models.save")) {
      this.triggerSave();
      return;
    }

    if (matchesKey(data, Key.ctrl("c"))) {
      if (this.searchInput.getValue()) {
        this.searchInput.setValue("");
        this.refresh();
      } else {
        this.done(null);
      }
      return;
    }

    if (matchesKey(data, Key.escape)) {
      this.handleEscape();
      return;
    }

    this.searchInput.handleInput(data);
    this.refresh();
  }
}

export async function pickEnabledTools(
  ctx: ExtensionContext,
  options: PickToolsOptions,
): Promise<string[] | null> {
  if (ctx.mode !== "tui" || typeof ctx.ui?.custom !== "function") {
    return null;
  }
  return ctx.ui.custom<string[] | null>((tui, theme, keybindings, done) =>
    new ToolToggleComponent(tui, options, keybindings, theme, done),
  );
}
