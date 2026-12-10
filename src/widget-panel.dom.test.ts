// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FrameEvents, WidgetFrame } from "./widget-frame";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: vi.fn(), invoke: vi.fn() }));

const frameEvents = new Map<string, FrameEvents>();

vi.mock("./widget-frame", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./widget-frame")>()),
  createWidgetFrame: (widgetId: string, _name: string, events: FrameEvents): WidgetFrame => {
    frameEvents.set(widgetId, events);
    return { element: document.createElement("div"), load: () => undefined, dispose: () => undefined };
  },
}));

import { invoke } from "@tauri-apps/api/core";

import { mountWidgetPanel } from "./widget-panel";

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
  beforeEach(async () => {
    frameEvents.clear();
    document.body.replaceChildren();
    vi.mocked(invoke).mockResolvedValue([{ status: "ready", id: "notes", name: "Notes", scope: "global" }]);
    const workspace = document.createElement("div");
    const work = document.createElement("div");
    workspace.append(work);
    document.body.append(workspace);
    mountWidgetPanel(workspace, work);
    await vi.waitFor(() => {
      expect(iconOf("notes")).not.toBeNull();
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
