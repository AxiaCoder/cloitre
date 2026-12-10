import { describe, expect, it } from "vitest";

import {
  clampPanelWidth,
  closePanel,
  columnLayout,
  DEFAULT_PANEL_WIDTH,
  EMPTY_COLUMN,
  entryOf,
  followList,
  frameReloaded,
  MIN_PANEL_WIDTH,
  parseWidgetList,
  scopeLabel,
  setVisibility,
  toggleWidget,
  widgetsToReload,
  type WidgetEntry,
} from "./widget-column";

const projectA: WidgetEntry = { status: "ready", id: "pull-requests", name: "Pull requests", label: "PRs", icon: "icon.svg", scope: "project" };
const globalB: WidgetEntry = { status: "ready", id: "clock", name: "clock", label: "Clock", icon: "icons/clock.svg", scope: "global" };
const projectC: WidgetEntry = { status: "ready", id: "issues", name: "Issues", label: "Issues", icon: "icon.svg", scope: "project" };
const refusedD: WidgetEntry = { status: "refused", name: "Unnamed widget", reason: "the widget scope is missing" };

describe("parseWidgetList", () => {
  it("keeps well-formed entries in order", () => {
    expect(parseWidgetList([projectA, refusedD, globalB])).toEqual([projectA, refusedD, globalB]);
  });

  it("leaves out malformed entries and reads a non-array as empty", () => {
    expect(
      parseWidgetList([
        null,
        { status: "ready", id: "x", name: "X", scope: "everywhere" },
        { status: "ready", name: "X", scope: "global" },
        { status: "refused", name: "X" },
        { status: "other", name: "X", reason: "" },
        { status: "refused", reason: "the widget scope is missing" },
        { status: "ready", id: "x", scope: "global" },
        { status: "ready", id: "x", name: "X", icon: "icon.svg", scope: "global" },
        { status: "ready", id: "x", name: "X", label: "X", scope: "global" },
        projectA,
      ]),
    ).toEqual([projectA]);
    expect(parseWidgetList({})).toEqual([]);
  });
});

describe("columnLayout", () => {
  it("puts project widgets first, then global and refused ones, each in list order", () => {
    const layout = columnLayout([globalB, projectA, refusedD, projectC], new Set());
    expect(layout.project.map((item) => item.key)).toEqual(["pull-requests", "issues"]);
    expect(layout.global.map((item) => item.key)).toEqual(["clock", "refused:2"]);
    expect(layout.global.map((item) => item.label)).toEqual(["Clock", "Unnamed widget"]);
  });

  it("leaves hidden widgets out", () => {
    const layout = columnLayout([projectA, globalB], new Set(["clock"]));
    expect(layout.project.map((item) => item.key)).toEqual(["pull-requests"]);
    expect(layout.global).toEqual([]);
  });

  it("leaves a hidden refused widget out by its position key", () => {
    const layout = columnLayout([refusedD, globalB], new Set(["refused:0"]));
    expect(layout.global.map((item) => item.key)).toEqual(["clock"]);
  });

  it("gives an empty column for no widget", () => {
    expect(columnLayout([], new Set())).toEqual({ project: [], global: [] });
  });
});

describe("entryOf", () => {
  it("finds a ready widget by id and a refused one by position", () => {
    const entries = [projectA, refusedD];
    expect(entryOf(entries, "pull-requests")).toBe(projectA);
    expect(entryOf(entries, "refused:1")).toBe(refusedD);
    expect(entryOf(entries, "refused:0")).toBeUndefined();
  });
});

describe("toggleWidget", () => {
  it("opens, swaps, then closes the open widget", () => {
    const opened = toggleWidget(EMPTY_COLUMN, "a");
    expect(opened.open).toBe("a");
    const swapped = toggleWidget(opened, "b");
    expect(swapped.open).toBe("b");
    expect(toggleWidget(swapped, "b").open).toBeUndefined();
  });

  it("closes with the close button", () => {
    expect(closePanel(toggleWidget(EMPTY_COLUMN, "a")).open).toBeUndefined();
  });

  it("keeps the hidden widgets when opening or closing", () => {
    const hidden = setVisibility(EMPTY_COLUMN, "c", true);
    expect([...toggleWidget(hidden, "a").hidden]).toEqual(["c"]);
    expect([...closePanel(toggleWidget(hidden, "a")).hidden]).toEqual(["c"]);
  });
});

describe("setVisibility", () => {
  it("hides a widget and closes its panel when it is open", () => {
    const hidden = setVisibility(toggleWidget(EMPTY_COLUMN, "a"), "a", true);
    expect(hidden.open).toBeUndefined();
    expect([...hidden.hidden]).toEqual(["a"]);
  });

  it("keeps another widget open", () => {
    expect(setVisibility(toggleWidget(EMPTY_COLUMN, "b"), "a", true).open).toBe("b");
  });

  it("shows a hidden widget again without opening it", () => {
    const shown = setVisibility(setVisibility(EMPTY_COLUMN, "a", true), "a", false);
    expect([...shown.hidden]).toEqual([]);
    expect(shown.open).toBeUndefined();
  });
});

describe("frameReloaded", () => {
  it("shows the icon of a hidden widget again and keeps the others hidden", () => {
    const hidden = setVisibility(setVisibility(EMPTY_COLUMN, "a", true), "b", true);
    expect([...frameReloaded(hidden, "a").hidden]).toEqual(["b"]);
  });

  it("leaves the open widget as it is", () => {
    const state = setVisibility(toggleWidget(EMPTY_COLUMN, "b"), "a", true);
    expect(frameReloaded(state, "a").open).toBe("b");
  });

  it("returns the same state when the widget was not hidden", () => {
    const state = setVisibility(EMPTY_COLUMN, "b", true);
    expect(frameReloaded(state, "a")).toBe(state);
  });
});

describe("followList", () => {
  it("keeps the open widget when it is still listed", () => {
    const state = toggleWidget(EMPTY_COLUMN, "pull-requests");
    expect(followList(state, [projectA], [globalB, projectA]).open).toBe("pull-requests");
  });

  it("moves to the widget of the same name when a refused one now starts", () => {
    const fixed: WidgetEntry = { status: "ready", id: "fixed", name: "Unnamed widget", label: "Fixed", icon: "icon.svg", scope: "global" };
    const state = toggleWidget(EMPTY_COLUMN, "refused:1");
    expect(followList(state, [projectA, refusedD], [projectA, fixed]).open).toBe("fixed");
  });

  it("keeps the open widget by its id when another widget has the same name", () => {
    const twin: WidgetEntry = { status: "ready", id: "issues-copy", name: "Issues", label: "Issues", icon: "icon.svg", scope: "global" };
    const state = toggleWidget(EMPTY_COLUMN, "issues");
    expect(followList(state, [projectC], [twin, projectC]).open).toBe("issues");
  });

  it("keeps a closed panel closed", () => {
    expect(followList(EMPTY_COLUMN, [projectA], [projectA, globalB]).open).toBeUndefined();
  });

  it("closes the panel when a refused widget is listed again under another name", () => {
    const state = toggleWidget(EMPTY_COLUMN, "refused:0");
    expect(followList(state, [refusedD], [projectA]).open).toBeUndefined();
  });

  it("keeps the open refused widget after Try again when it is still refused at the same place", () => {
    const state = toggleWidget(EMPTY_COLUMN, "refused:1");
    expect(followList(state, [projectA, refusedD], [projectA, refusedD]).open).toBe("refused:1");
  });

  it("keeps hidden widgets that are still listed", () => {
    const state = setVisibility(setVisibility(EMPTY_COLUMN, "clock", true), "issues", true);
    expect([...followList(state, [globalB, projectC], [globalB]).hidden]).toEqual(["clock"]);
  });

  it("closes the panel when the open widget is gone, and drops gone hidden widgets", () => {
    const state = setVisibility(toggleWidget(EMPTY_COLUMN, "issues"), "clock", true);
    const next = followList(state, [projectC, globalB], [projectA]);
    expect(next.open).toBeUndefined();
    expect([...next.hidden]).toEqual([]);
  });
});

describe("widgetsToReload", () => {
  it("reloads every ready project widget when the folder changes, never a global one", () => {
    expect(widgetsToReload([projectA, globalB, refusedD, projectC], "/work/one", "/work/two")).toEqual([
      "pull-requests",
      "issues",
    ]);
    expect(widgetsToReload([projectA], "", "/work/one")).toEqual(["pull-requests"]);
  });

  it("reloads nothing when the folder is the same", () => {
    expect(widgetsToReload([projectA, globalB], "/work/one", "/work/one")).toEqual([]);
  });

  it("reloads no global widget, even when the project is closed", () => {
    expect(widgetsToReload([globalB, refusedD], "/work/one", "")).toEqual([]);
    expect(widgetsToReload([projectA, globalB], "/work/one", "")).toEqual(["pull-requests"]);
  });
});

describe("scopeLabel", () => {
  it("names the shown project for a project widget and all projects for a global one", () => {
    expect(scopeLabel(projectA, "sample-app")).toBe("sample-app");
    expect(scopeLabel(projectA, undefined)).toBe("No project");
    expect(scopeLabel(globalB, "sample-app")).toBe("All projects");
    expect(scopeLabel(refusedD, "sample-app")).toBe("");
  });
});

describe("clampPanelWidth", () => {
  it("keeps a width between the minimum and the room left", () => {
    expect(clampPanelWidth(400, 1000)).toBe(400);
    expect(clampPanelWidth(100, 1000)).toBe(MIN_PANEL_WIDTH);
    expect(clampPanelWidth(900, 500)).toBe(500);
    expect(clampPanelWidth(MIN_PANEL_WIDTH, 1000)).toBe(MIN_PANEL_WIDTH);
    expect(clampPanelWidth(DEFAULT_PANEL_WIDTH, DEFAULT_PANEL_WIDTH)).toBe(DEFAULT_PANEL_WIDTH);
  });

  it("gives way to the terminals when the window is too narrow", () => {
    expect(clampPanelWidth(340, 120)).toBe(120);
    expect(clampPanelWidth(340, -50)).toBe(0);
  });
});
