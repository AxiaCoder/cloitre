/** Where a widget belongs: to each project, or the same for every project. */
export type WidgetScope = "project" | "global";

/** A widget as the `widget_list` command gives it: ready to run, or refused with the reason. */
export type WidgetEntry =
  | { status: "ready"; id: string; name: string; scope: WidgetScope }
  | { status: "refused"; name: string; reason: string };

/** An icon of the widgets column. */
export interface ColumnItem {
  /** The widget id for a ready widget, `refused:<index in the list>` for a refused one. */
  key: string;
  name: string;
  /** The first letter of the name, upper-cased: the icon. */
  initial: string;
  entry: WidgetEntry;
}

/** The icons of the column: the shown project's widgets first, then the global ones, refused ones included. */
export interface ColumnLayout {
  project: ColumnItem[];
  global: ColumnItem[];
}

/** Which widget is open in the panel, if any, and which widgets asked to be hidden, by key. */
export interface ColumnState {
  readonly open: string | undefined;
  readonly hidden: ReadonlySet<string>;
}

/** A column with no widget open and none hidden. */
export const EMPTY_COLUMN: ColumnState = { open: undefined, hidden: new Set() };

/** The width of the panel when first opened, in CSS pixels. */
export const DEFAULT_PANEL_WIDTH = 340;

/** The narrowest the panel may be dragged, in CSS pixels, when the window leaves room for it. */
export const MIN_PANEL_WIDTH = 240;

/** The width the terminal area always keeps beside the panel, in CSS pixels. */
export const MIN_TERMINAL_WIDTH = 360;

/** Whether `value` is one entry of the `widget_list` answer. */
function isWidgetEntry(value: unknown): value is WidgetEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  if (typeof entry.name !== "string") {
    return false;
  }
  if (entry.status === "ready") {
    return typeof entry.id === "string" && (entry.scope === "project" || entry.scope === "global");
  }
  return entry.status === "refused" && typeof entry.reason === "string";
}

/** The entries of `widget_list` answer `data`, in order; anything malformed is left out. */
export function parseWidgetList(data: unknown): WidgetEntry[] {
  return Array.isArray(data) ? data.filter(isWidgetEntry) : [];
}

/** The icon of a widget named `name`: its first letter, upper-cased, or `?` when the name is empty. */
export function initialOf(name: string): string {
  const first = name.trim().codePointAt(0);
  return first === undefined ? "?" : String.fromCodePoint(first).toUpperCase();
}

/** The column key of entry `entry`, found at position `index` of the list: its id when ready, `refused:<index>` otherwise. */
export function widgetKey(entry: WidgetEntry, index: number): string {
  return entry.status === "ready" ? entry.id : `refused:${String(index)}`;
}

/** The column items of `entries`, in list order, with their keys. */
function itemsOf(entries: readonly WidgetEntry[]): ColumnItem[] {
  return entries.map((entry, index) => ({ key: widgetKey(entry, index), name: entry.name, initial: initialOf(entry.name), entry }));
}

/** The entry of `entries` whose column key is `key`, if any. */
export function entryOf(entries: readonly WidgetEntry[], key: string): WidgetEntry | undefined {
  return entries.find((entry, index) => widgetKey(entry, index) === key);
}

/**
 * The icons of the column for `entries`, the widgets in `hidden` left out: the
 * project widgets in list order, then the global and refused ones in list order.
 */
export function columnLayout(entries: readonly WidgetEntry[], hidden: ReadonlySet<string>): ColumnLayout {
  const shown = itemsOf(entries).filter((item) => !hidden.has(item.key));
  const isProject = (item: ColumnItem): boolean => item.entry.status === "ready" && item.entry.scope === "project";
  return { project: shown.filter(isProject), global: shown.filter((item) => !isProject(item)) };
}

/** The column after a click on the icon of `key`: opens it, swaps to it, or closes it when it is the open one. */
export function toggleWidget(state: ColumnState, key: string): ColumnState {
  return { ...state, open: state.open === key ? undefined : key };
}

/** The column with the panel closed. */
export function closePanel(state: ColumnState): ColumnState {
  return { ...state, open: undefined };
}

/** The column after widget `key` asked to be hidden or shown; hiding the open widget closes the panel. */
export function setVisibility(state: ColumnState, key: string, hidden: boolean): ColumnState {
  const next = new Set(state.hidden);
  if (hidden) {
    next.add(key);
  } else {
    next.delete(key);
  }
  return { open: hidden && state.open === key ? undefined : state.open, hidden: next };
}

/**
 * The column once a new page of widget `key` starts loading in its frame: the
 * icon is shown again, since a hidden state belongs to the page that asked for
 * it. The same state is returned when the icon was not hidden.
 */
export function frameReloaded(state: ColumnState, key: string): ColumnState {
  return state.hidden.has(key) ? setVisibility(state, key, false) : state;
}

/**
 * The column once the widget list `before` is replaced by `after`: the open
 * widget stays open when its key is still there, or moves to the first entry
 * of the same name (a refused widget that now starts); otherwise the panel
 * closes. Hidden keys that no longer exist are dropped.
 */
export function followList(state: ColumnState, before: readonly WidgetEntry[], after: readonly WidgetEntry[]): ColumnState {
  const items = itemsOf(after);
  const keys = new Set(items.map((item) => item.key));
  const hidden = new Set([...state.hidden].filter((key) => keys.has(key)));
  if (state.open === undefined || keys.has(state.open)) {
    return { open: state.open, hidden };
  }
  const openName = itemsOf(before).find((item) => item.key === state.open)?.name;
  return { open: items.find((item) => item.name === openName)?.key, hidden };
}

/** The ids of the widgets to reload when the shown project's folder goes from `before` to `after`: every ready project widget, or none when the folder is the same. */
export function widgetsToReload(entries: readonly WidgetEntry[], before: string, after: string): string[] {
  if (before === after) {
    return [];
  }
  return entries.flatMap((entry) => (entry.status === "ready" && entry.scope === "project" ? [entry.id] : []));
}

/**
 * What the panel header shows beside the widget's name: the shown project's
 * name `projectName` for a project widget, `No project` without one,
 * `All projects` for a global widget, nothing for a refused one.
 */
export function scopeLabel(entry: WidgetEntry, projectName: string | undefined): string {
  if (entry.status === "refused") {
    return "";
  }
  if (entry.scope === "global") {
    return "All projects";
  }
  return projectName ?? "No project";
}

/**
 * The width the panel takes, in CSS pixels, for a wanted width `wanted` when
 * `room` pixels are free once the terminal area keeps its
 * {@link MIN_TERMINAL_WIDTH}: at least {@link MIN_PANEL_WIDTH}, never more than
 * `room`, never negative. The terminals win when both cannot fit.
 */
export function clampPanelWidth(wanted: number, room: number): number {
  return Math.max(0, Math.min(Math.max(wanted, MIN_PANEL_WIDTH), room));
}
