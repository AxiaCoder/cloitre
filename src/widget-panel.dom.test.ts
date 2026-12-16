// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FrameEvents, WidgetFrame } from "./widget-frame";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: vi.fn((path: string, protocol: string) => `http://${protocol}.localhost/${encodeURIComponent(path)}`),
  invoke: vi.fn(),
}));

const frameEvents = new Map<string, FrameEvents>();

/** What the panel asked of each frame, by widget id: `load` and `runIn` calls with their folder, in order. */
const frameCalls = new Map<string, [string, string | undefined][]>();

vi.mock("./widget-frame", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./widget-frame")>()),
  createWidgetFrame: (widgetId: string, _name: string, events: FrameEvents): WidgetFrame => {
    frameEvents.set(widgetId, events);
    const calls: [string, string | undefined][] = [];
    frameCalls.set(widgetId, calls);
    return {
      element: document.createElement("div"),
      load: (path) => {
        calls.push(["load", path]);
      },
      runIn: (path) => {
        calls.push(["runIn", path]);
      },
      dispose: () => undefined,
    };
  },
}));

import { invoke } from "@tauri-apps/api/core";

import { mountWidgetPanel, type WidgetPanelHandle } from "./widget-panel";

/** The column icon of widget `id`, if shown. */
function iconOf(id: string): HTMLElement | null {
  return document.querySelector(`.widget-icons [data-widget="${id}"]`);
}

/** The events the panel gave to the frame of widget `id`. */
function eventsOf(id: string): FrameEvents {
  const events = frameEvents.get(id);
  if (events === undefined) {
    throw new Error(`no frame for ${id}`);
  }
  return events;
}

describe("mountWidgetPanel", () => {
  let panel: WidgetPanelHandle;

  beforeEach(async () => {
    frameEvents.clear();
    frameCalls.clear();
    document.body.replaceChildren();
    vi.mocked(invoke).mockResolvedValue([
      { status: "ready", id: "notes", name: "Notes and reminders", label: "Notes", icon: "icons/notes.svg", scope: "global" },
      { status: "refused", name: "Broken widget", reason: "the widget icon is missing" },
      { status: "ready", id: "builds", name: "Builds", label: "Builds", icon: "icon.svg", scope: "project" },
    ]);
    const workspace = document.createElement("div");
    const work = document.createElement("div");
    workspace.append(work);
    document.body.append(workspace);
    panel = mountWidgetPanel(workspace, work);
    await vi.waitFor(() => {
      expect(iconOf("notes")).not.toBeNull();
    });
  });

  it("shows a ready widget's own icon as a mask in the text color, its label under it", () => {
    const icon = iconOf("notes");
    const glyph = icon?.firstElementChild;

    expect(glyph?.tagName).toBe("SPAN");
    expect(glyph?.className).toBe("widget-glyph");
    expect((glyph as HTMLElement).style.getPropertyValue("mask-image")).toBe('url("http://widget.notes.localhost/icons/notes.svg")');
    expect(icon?.lastElementChild?.className).toBe("widget-label");
    expect(icon?.lastElementChild?.textContent).toBe("Notes");
    expect(icon?.title).toBe("Notes and reminders");
  });

  it("shows a refused widget with the app's alert and its name as label", () => {
    const icon = iconOf("refused:1");

    expect(icon?.firstElementChild?.getAttribute("class")).toBe("widget-glyph widget-alert");
    expect(icon?.lastElementChild?.textContent).toBe("Broken widget");
    expect(icon?.title).toBe("Broken widget");
  });

  it("puts no widget image into the page", () => {
    expect(document.querySelector(".widget-column img, .widget-column object, .widget-column embed")).toBeNull();
    expect(document.querySelector(".widget-column [data-widget='notes'] svg")).toBeNull();
  });

  it("loads a global widget once, for no project, and points its requests at each shown project's folder", () => {
    panel.showProject({ name: "alpha", path: "/projects/alpha" });
    panel.showProject({ name: "beta", path: "/projects/beta" });

    expect(frameCalls.get("notes")).toEqual([
      ["load", undefined],
      ["runIn", ""],
      ["runIn", "/projects/alpha"],
      ["runIn", "/projects/beta"],
    ]);
  });

  it("reloads a project widget with each new project's folder and never points it elsewhere", () => {
    panel.showProject({ name: "alpha", path: "/projects/alpha" });
    panel.showProject({ name: "alpha", path: "/projects/alpha" });
    panel.showProject({ name: "beta", path: "/projects/beta" });

    expect(frameCalls.get("builds")).toEqual([
      ["load", ""],
      ["load", "/projects/alpha"],
      ["load", "/projects/beta"],
    ]);
  });

  it("reloads a failed global widget for no project, its requests still in the shown project's folder", async () => {
    panel.showProject({ name: "alpha", path: "/projects/alpha" });
    iconOf("notes")?.click();
    eventsOf("notes").status({ kind: "failed", reason: "it broke" });
    const calls = frameCalls.get("notes") ?? [];
    const before = calls.length;

    [...document.querySelectorAll<HTMLButtonElement>(".widget-panel button")].find((element) => element.textContent === "Try again")?.click();

    await vi.waitFor(() => {
      expect(calls.slice(before)).toEqual([
        ["load", undefined],
        ["runIn", "/projects/alpha"],
      ]);
    });
  });

  it("hides the icon of a widget that asks it", () => {
    eventsOf("notes").visibility(true);

    expect(iconOf("notes")).toBeNull();
  });

  it("shows again the icon of a hidden widget when its frame loads a new page", () => {
    eventsOf("notes").visibility(true);

    eventsOf("notes").loading();

    expect(iconOf("notes")).not.toBeNull();
  });
});
