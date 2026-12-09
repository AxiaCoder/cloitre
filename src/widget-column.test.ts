import { describe, expect, it } from "vitest";

import {
  clampPanelWidth,
  closePanel,
  columnLayout,
  EMPTY_COLUMN,
  entryOf,
  followList,
  initialOf,
  MIN_PANEL_WIDTH,
  parseWidgetList,
  scopeLabel,
  setVisibility,
  toggleWidget,
  widgetsToReload,
  type WidgetEntry,
} from "./widget-column";

const projectA: WidgetEntry = { status: "ready", id: "pull-requests", name: "Pull requests", scope: "project" };
const globalB: WidgetEntry = { status: "ready", id: "clock", name: "clock", scope: "global" };
const projectC: WidgetEntry = { status: "ready", id: "issues", name: "Issues", scope: "project" };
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
        projectA,
      ]),
    ).toEqual([projectA]);
    expect(parseWidgetList({})).toEqual([]);
  });
});

describe("initialOf", () => {
  it("gives the first letter upper-cased", () => {
    expect(initialOf("clock")).toBe("C");
    expect(initialOf("  élan")).toBe("É");
    expect(initialOf("")).toBe("?");
  });
});

describe("columnLayout", () => {
  it("puts project widgets first, then global and refused ones, each in list order", () => {
    const layout = columnLayout([globalB, projectA, refusedD, projectC], new Set());
    expect(layout.project.map((item) => item.key)).toEqual(["pull-requests", "issues"]);
    expect(layout.global.map((item) => item.key)).toEqual(["clock", "refused:2"]);
    expect(layout.global[0]?.initial).toBe("C");
  });

  it("leaves hidden widgets out", () => {
    const layout = columnLayout([projectA, globalB], new Set(["clock"]));
    expect(layout.project.map((item) => item.key)).toEqual(["pull-requests"]);
    expect(layout.global).toEqual([]);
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

describe("followList", () => {
  it("keeps the open widget when it is still listed", () => {
    const state = toggleWidget(EMPTY_COLUMN, "pull-requests");
    expect(followList(state, [projectA], [globalB, projectA]).open).toBe("pull-requests");
  });

  it("moves to the widget of the same name when a refused one now starts", () => {
    const fixed: WidgetEntry = { status: "ready", id: "fixed", name: "Unnamed widget", scope: "global" };
    const state = toggleWidget(EMPTY_COLUMN, "refused:1");
    expect(followList(state, [projectA, refusedD], [projectA, fixed]).open).toBe("fixed");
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
  });

  it("gives way to the terminals when the window is too narrow", () => {
    expect(clampPanelWidth(340, 120)).toBe(120);
    expect(clampPanelWidth(340, -50)).toBe(0);
  });
});
