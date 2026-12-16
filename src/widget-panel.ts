import { invoke } from "@tauri-apps/api/core";

import {
  clampPanelWidth,
  closePanel,
  columnLayout,
  DEFAULT_PANEL_WIDTH,
  EMPTY_COLUMN,
  entryOf,
  followList,
  frameReloaded,
  MIN_TERMINAL_WIDTH,
  parseWidgetList,
  scopeLabel,
  setVisibility,
  toggleWidget,
  widgetsToReload,
  type ColumnItem,
  type ColumnState,
  type WidgetEntry,
  type WidgetScope,
} from "./widget-column";
import { createWidgetFrame, widgetFileUrl, type FrameStatus, type WidgetFrame } from "./widget-frame";

/** The project whose widgets the column shows: its name and folder. */
export interface ShownProject {
  name: string;
  path: string;
}

/** What `main.ts` keeps of the mounted widgets column. */
export interface WidgetPanelHandle {
  /** Tells the column which project is shown now, `undefined` when none is; reloads the project widgets when its folder changed. */
  showProject: (project: ShownProject | undefined) => void;
}

/** A ready widget's frame and what it is doing. */
interface FrameRecord {
  frame: WidgetFrame;
  status: FrameStatus;
}

/** The SVG namespace, for the close button's cross and the refused widget's alert. */
const SVG_NS = "http://www.w3.org/2000/svg";

/** Creates a button of class `className` holding `children`. */
function button(className: string, ...children: (Node | string)[]): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.append(...children);
  return element;
}

/** Creates a `tag` element of class `className` with text `text`. */
function textElement<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ""): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

/** The cross drawn in the panel's close button. */
function crossIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M6 6l12 12M18 6L6 18");
  svg.append(path);
  return svg;
}

/** The alert drawn in the column for a refused widget, in the text color. */
function alertIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "widget-glyph widget-alert");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M12 3L2 21h20L12 3zM12 10v5M12 17.5v.5");
  svg.append(path);
  return svg;
}

/**
 * The glyph of `item` in the column: the widget's own `.svg` icon as a mask
 * painted in the text color, so the widget's SVG never enters the page, or
 * the alert for a refused widget.
 */
function glyphOf(item: ColumnItem): Element {
  if (item.entry.status === "refused") {
    return alertIcon();
  }
  const glyph = textElement("span", "widget-glyph");
  glyph.setAttribute("aria-hidden", "true");
  glyph.style.setProperty("mask-image", `url("${widgetFileUrl(item.entry.id, item.entry.icon)}")`);
  return glyph;
}

/**
 * The widgets column on the right edge of the workspace and the panel showing
 * the open widget between the terminal area and the column. Every ready widget
 * keeps one frame alive in the panel body, shown only while it is open, so a
 * hidden widget can still ask to be shown again.
 */
class WidgetPanel implements WidgetPanelHandle {
  private entries: WidgetEntry[] = [];
  private column: ColumnState = EMPTY_COLUMN;
  private readonly frames = new Map<string, FrameRecord>();
  private project: ShownProject | undefined;
  private projectPath = "";
  private wantedWidth = DEFAULT_PANEL_WIDTH;
  private readonly nav = document.createElement("nav");
  private readonly icons = textElement("div", "widget-icons");
  private readonly aside = document.createElement("aside");
  private readonly name = textElement("span", "widget-panel-name");
  private readonly scope = textElement("span", "widget-panel-scope");
  private readonly body = textElement("div", "widget-panel-body");
  private readonly state = textElement("div", "widget-state");

  /** Builds the column and the closed panel after `work`, the terminal area, inside `workspace`. */
  constructor(
    private readonly workspace: HTMLElement,
    private readonly work: HTMLElement,
  ) {
    this.nav.className = "widget-column";
    this.nav.setAttribute("aria-label", "Widgets");
    const slot = button("widget-icon widget-slot", textElement("span", "widget-initial", "+"), textElement("span", "widget-label", "Widgets"));
    slot.disabled = true;
    slot.title = "Install and manage widgets — second batch";
    this.nav.append(this.icons, slot);

    this.aside.className = "widget-panel";
    this.aside.hidden = true;
    const handle = textElement("div", "widget-panel-handle");
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", "vertical");
    handle.setAttribute("aria-label", "Resize the panel");
    this.dragWith(handle);
    const close = button("widget-panel-close", crossIcon());
    close.setAttribute("aria-label", "Close the panel");
    close.title = "Close the panel";
    close.addEventListener("click", () => {
      this.update(closePanel(this.column));
    });
    const header = textElement("header", "widget-panel-header");
    header.append(this.name, this.scope, close);
    this.state.hidden = true;
    this.body.append(this.state);
    this.aside.append(handle, header, this.body);

    this.work.after(this.aside, this.nav);
    window.addEventListener("resize", () => {
      this.applyWidth();
    });
    this.render();
    void this.refreshList();
  }

  /**
   * Notes the shown project, reloading the project widgets with its folder
   * when it changed, pointing the requests of the global widgets at it without
   * reloading them, and redraws the header.
   */
  showProject(project: ShownProject | undefined): void {
    this.project = project;
    const path = project?.path ?? "";
    const reload = widgetsToReload(this.entries, this.projectPath, path);
    this.projectPath = path;
    for (const id of reload) {
      this.frames.get(id)?.frame.load(path);
    }
    for (const entry of this.entries) {
      if (entry.status === "ready" && entry.scope === "global") {
        this.frames.get(entry.id)?.frame.runIn(path);
      }
    }
    this.render();
  }

  /**
   * Asks Rust for the widget list again and follows it: new widgets get a
   * frame, gone ones lose theirs, a widget whose frame failed is loaded again.
   * The list is kept as it was when Rust refuses.
   */
  private async refreshList(): Promise<void> {
    let entries: WidgetEntry[];
    try {
      entries = parseWidgetList(await invoke("widget_list"));
    } catch {
      return;
    }
    this.column = followList(this.column, this.entries, entries);
    this.entries = entries;
    const ready = new Map(entries.flatMap((entry) => (entry.status === "ready" ? [[entry.id, entry] as const] : [])));
    for (const [id, record] of this.frames) {
      if (!ready.has(id)) {
        record.frame.dispose();
        this.frames.delete(id);
      }
    }
    for (const entry of ready.values()) {
      const record = this.frames.get(entry.id);
      if (record === undefined) {
        this.startFrame(entry.id, entry.name, entry.scope);
      } else if (record.status.kind === "failed") {
        this.loadFrame(record.frame, entry.scope);
      }
    }
    this.render();
  }

  /**
   * Loads `frame` of a widget of scope `scope`: a project widget for the shown
   * project's folder; a global widget for no project, its requests run in the
   * shown project's folder.
   */
  private loadFrame(frame: WidgetFrame, scope: WidgetScope): void {
    if (scope === "project") {
      frame.load(this.projectPath);
    } else {
      frame.load(undefined);
      frame.runIn(this.projectPath);
    }
  }

  /** Creates the frame of widget `id`, named `name`, of scope `scope`, and loads it. */
  private startFrame(id: string, name: string, scope: WidgetScope): void {
    const frame = createWidgetFrame(id, name, {
      status: (status) => {
        const record = this.frames.get(id);
        if (record !== undefined) {
          record.status = status;
          this.render();
        }
      },
      visibility: (hidden) => {
        this.update(setVisibility(this.column, id, hidden));
      },
      loading: () => {
        const column = frameReloaded(this.column, id);
        if (column !== this.column) {
          this.update(column);
        }
      },
    });
    this.frames.set(id, { frame, status: { kind: "starting" } });
    this.body.append(frame.element);
    this.loadFrame(frame, scope);
  }

  /** Replaces the column state with `column` and redraws. */
  private update(column: ColumnState): void {
    this.column = column;
    this.render();
  }

  /** Redraws the column and the panel from the current state. */
  private render(): void {
    this.renderColumn();
    this.renderPanel();
  }

  /** Redraws the icons, keeping the focus on the icon that had it. */
  private renderColumn(): void {
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.widget : undefined;
    const layout = columnLayout(this.entries, this.column.hidden);
    const icons: HTMLElement[] = layout.project.map((item) => this.icon(item));
    if (layout.project.length > 0 && layout.global.length > 0) {
      icons.push(textElement("div", "widget-divider"));
    }
    icons.push(...layout.global.map((item) => this.icon(item)));
    this.icons.replaceChildren(...icons);
    if (focused !== undefined) {
      this.icons.querySelector<HTMLElement>(`[data-widget="${CSS.escape(focused)}"]`)?.focus();
    }
  }

  /** The column button of `item`, pressed when its widget is open. */
  private icon(item: ColumnItem): HTMLButtonElement {
    const icon = button("widget-icon", glyphOf(item), textElement("span", "widget-label", item.label));
    icon.dataset.widget = item.key;
    icon.title = item.name;
    icon.setAttribute("aria-pressed", String(this.column.open === item.key));
    icon.addEventListener("click", () => {
      this.update(toggleWidget(this.column, item.key));
    });
    return icon;
  }

  /** The entry open in the panel, if any. */
  private openEntry(): WidgetEntry | undefined {
    const { open } = this.column;
    return open === undefined ? undefined : entryOf(this.entries, open);
  }

  /** Shows the open widget's frame and state in the panel, or hides the panel when none is open. */
  private renderPanel(): void {
    const entry = this.openEntry();
    this.aside.hidden = entry === undefined;
    const openId = entry?.status === "ready" ? entry.id : undefined;
    for (const [id, record] of this.frames) {
      record.frame.element.hidden = id !== openId;
    }
    if (entry === undefined) {
      this.state.hidden = true;
      return;
    }
    this.name.textContent = entry.name;
    this.scope.textContent = scopeLabel(entry, this.project?.name);
    if (entry.status === "refused") {
      this.showFailure(entry.reason);
    } else {
      this.showStatus(this.frames.get(entry.id)?.status ?? { kind: "starting" });
    }
    this.applyWidth();
  }

  /** Shows status `status` of the open widget over its frame, or nothing while it runs. */
  private showStatus(status: FrameStatus): void {
    switch (status.kind) {
      case "running":
        this.state.hidden = true;
        this.state.replaceChildren();
        return;
      case "starting":
        this.showMessage("Starting the widget…");
        return;
      case "recovering":
        this.showMessage("Not responding. Reloading it…");
        return;
      case "failed":
        this.showFailure(status.reason);
    }
  }

  /** Shows `text` over the open widget's frame. */
  private showMessage(text: string): void {
    this.state.replaceChildren(textElement("p", "", text));
    this.state.hidden = false;
  }

  /** Shows that the open widget could not start, the reason `reason`, and a button that asks Rust for the list again. */
  private showFailure(reason: string): void {
    const retry = button("primary", "Try again");
    retry.addEventListener("click", () => {
      void this.refreshList();
    });
    this.state.replaceChildren(textElement("h2", "", "This widget could not start"), textElement("p", "widget-reason", reason), retry);
    this.state.hidden = false;
  }

  /** The widest the panel may be now, in CSS pixels: what the terminal area and the panel hold, less the terminal's minimum. */
  private room(): number {
    return this.work.clientWidth + this.aside.offsetWidth - MIN_TERMINAL_WIDTH;
  }

  /** Gives the open panel its wanted width, within the room the window leaves. */
  private applyWidth(): void {
    if (!this.aside.hidden && this.workspace.isConnected) {
      this.aside.style.width = `${String(clampPanelWidth(this.wantedWidth, this.room()))}px`;
    }
  }

  /** Lets `handle`, the panel's left edge, resize the panel by dragging; the width reached is kept. */
  private dragWith(handle: HTMLElement): void {
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      const startX = event.clientX;
      const startWidth = this.aside.offsetWidth;
      const room = this.room();
      const move = (moved: PointerEvent): void => {
        this.wantedWidth = clampPanelWidth(startWidth + startX - moved.clientX, room);
        this.applyWidth();
      };
      const stop = (): void => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", stop);
        handle.removeEventListener("pointercancel", stop);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", stop);
      handle.addEventListener("pointercancel", stop);
    });
  }
}

/**
 * Mounts the widgets column and its panel after `work`, the terminal area,
 * inside `workspace`, and lists the widgets from Rust.
 */
export function mountWidgetPanel(workspace: HTMLElement, work: HTMLElement): WidgetPanelHandle {
  return new WidgetPanel(workspace, work);
}
