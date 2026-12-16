// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: vi.fn(() => "http://widget.localhost/index.html"),
  invoke: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";

import { createWidgetFrame, FREEZE_TIMEOUT_MS, type FrameEvents, type FrameStatus, type WidgetFrame } from "./widget-frame";

const invokeMock = vi.mocked(invoke);

/** A promise and the functions that settle it. */
interface Deferred {
  promise: Promise<unknown>;
  resolve: () => void;
  reject: (error: Error) => void;
}

/** A promise settled by hand. */
function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((ok, fail) => {
    resolve = () => {
      ok(undefined);
    };
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Makes the app's document hidden (`true`) or visible (`false`). */
function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
}

/** The number of `widget_recover` calls made to Rust. */
function recoverCalls(): number {
  return invokeMock.mock.calls.filter(([command]) => command === "widget_recover").length;
}

describe("createWidgetFrame", () => {
  let statuses: FrameStatus[];
  let loadings: number;
  let frame: WidgetFrame;

  beforeEach(() => {
    vi.useFakeTimers();
    setHidden(false);
    invokeMock.mockReset();
    statuses = [];
    loadings = 0;
    const events: FrameEvents = {
      status: (status) => statuses.push(status),
      visibility: () => undefined,
      loading: () => {
        loadings += 1;
      },
    };
    frame = createWidgetFrame("notes", "Notes", events);
    document.body.append(frame.element);
  });

  afterEach(() => {
    frame.dispose();
    vi.useRealTimers();
  });

  it("declares a frame that never finishes loading frozen after the timeout, and asks Rust to recover it", async () => {
    invokeMock.mockReturnValue(deferred().promise);
    frame.load(undefined);

    await vi.advanceTimersByTimeAsync(FREEZE_TIMEOUT_MS - 1000);
    expect(recoverCalls()).toBe(0);

    await vi.advanceTimersByTimeAsync(1000);
    expect(invokeMock).toHaveBeenCalledWith("widget_recover", { widgetId: "notes" });
    expect(statuses[statuses.length - 1]).toEqual({ kind: "recovering" });
  });

  it("replaces the frame once Rust has recovered it", async () => {
    invokeMock.mockResolvedValue(undefined);
    frame.load(undefined);
    const first = frame.element.querySelector("iframe");

    await vi.advanceTimersByTimeAsync(FREEZE_TIMEOUT_MS);

    expect(recoverCalls()).toBe(1);
    expect(frame.element.querySelectorAll("iframe")).toHaveLength(1);
    expect(frame.element.querySelector("iframe")).not.toBe(first);
  });

  it("ignores a recovery that succeeds after a load made while it was pending", async () => {
    const recovery = deferred();
    invokeMock.mockReturnValue(recovery.promise);
    frame.load(undefined);
    await vi.advanceTimersByTimeAsync(FREEZE_TIMEOUT_MS);
    expect(recoverCalls()).toBe(1);

    frame.load("/projects/demo");
    const loaded = frame.element.querySelector("iframe");
    const loadingsBefore = loadings;
    recovery.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(frame.element.querySelector("iframe")).toBe(loaded);
    expect(loadings).toBe(loadingsBefore);
  });

  it("ignores a recovery that Rust refuses after a load made while it was pending", async () => {
    const recovery = deferred();
    invokeMock.mockReturnValue(recovery.promise);
    frame.load(undefined);
    await vi.advanceTimersByTimeAsync(FREEZE_TIMEOUT_MS);

    frame.load("/projects/demo");
    recovery.reject(new Error("no renderer process"));
    await vi.advanceTimersByTimeAsync(0);

    expect(statuses[statuses.length - 1]).toEqual({ kind: "starting" });
  });

  it("reports a refused recovery as failed", async () => {
    invokeMock.mockRejectedValue(new Error("no renderer process"));
    frame.load(undefined);

    await vi.advanceTimersByTimeAsync(FREEZE_TIMEOUT_MS);

    expect(statuses[statuses.length - 1]).toEqual({ kind: "failed", reason: "no renderer process" });
  });

  it("checks nothing while the document is hidden, and counts again from the first visible tick", async () => {
    invokeMock.mockReturnValue(deferred().promise);
    frame.load(undefined);
    setHidden(true);

    await vi.advanceTimersByTimeAsync(2 * FREEZE_TIMEOUT_MS);
    expect(recoverCalls()).toBe(0);

    setHidden(false);
    await vi.advanceTimersByTimeAsync(FREEZE_TIMEOUT_MS + 999);
    expect(recoverCalls()).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(recoverCalls()).toBe(1);
  });

  it("stops watching a disposed frame", async () => {
    invokeMock.mockReturnValue(deferred().promise);
    frame.load(undefined);

    frame.dispose();
    await vi.advanceTimersByTimeAsync(2 * FREEZE_TIMEOUT_MS);

    expect(recoverCalls()).toBe(0);
  });

  it("ignores a recovery that succeeds after the frame was disposed", async () => {
    const recovery = deferred();
    invokeMock.mockReturnValue(recovery.promise);
    frame.load(undefined);
    await vi.advanceTimersByTimeAsync(FREEZE_TIMEOUT_MS);
    expect(recoverCalls()).toBe(1);

    frame.dispose();
    const loadingsBefore = loadings;
    recovery.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(loadings).toBe(loadingsBefore);
  });

  it("ignores a recovery that Rust refuses after the frame was disposed", async () => {
    const recovery = deferred();
    invokeMock.mockReturnValue(recovery.promise);
    frame.load(undefined);
    await vi.advanceTimersByTimeAsync(FREEZE_TIMEOUT_MS);

    frame.dispose();
    recovery.reject(new Error("no renderer process"));
    await vi.advanceTimersByTimeAsync(0);

    expect(statuses[statuses.length - 1]).toEqual({ kind: "recovering" });
  });

  it("tells the panel of every load, the one after a recovery included", async () => {
    invokeMock.mockResolvedValue(undefined);
    frame.load(undefined);
    expect(loadings).toBe(1);

    frame.load("/projects/demo");
    expect(loadings).toBe(2);

    await vi.advanceTimersByTimeAsync(FREEZE_TIMEOUT_MS);
    expect(recoverCalls()).toBe(1);
    expect(loadings).toBe(3);
  });
});

describe("createWidgetFrame requests", () => {
  /** Loads a frame of widget `probe-a` for `projectPath` and returns the port handed to it. */
  function greet(frame: WidgetFrame, projectPath: string | undefined): MessagePort {
    frame.load(projectPath);
    const iframe = frame.element.querySelector("iframe");
    if (iframe?.contentWindow == null) {
      throw new Error("the frame has no window");
    }
    const post = vi.spyOn(iframe.contentWindow, "postMessage").mockImplementation(() => undefined);
    iframe.dispatchEvent(new Event("load"));
    const transfer: unknown = (post.mock.calls[0] as unknown[] | undefined)?.[2];
    if (!Array.isArray(transfer) || !(transfer[0] instanceof MessagePort)) {
      throw new Error("no port was handed to the frame");
    }
    return transfer[0];
  }

  let frame: WidgetFrame;
  let port: MessagePort | undefined;

  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "" });
    frame = createWidgetFrame("probe-a", "Probe", { status: () => undefined, visibility: () => undefined, loading: () => undefined });
    document.body.append(frame.element);
  });

  afterEach(() => {
    port?.close();
    frame.dispose();
  });

  it("sends a run to Rust with the project the frame was loaded for", async () => {
    port = greet(frame, "/projects/demo");
    port.postMessage({ type: "run", commandId: "echo" });

    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("widget_request", {
        widgetId: "probe-a",
        kind: "run",
        id: "echo",
        url: undefined,
        projectPath: "/projects/demo",
      });
    });
  });

  it("sends the project of the latest load, not of an earlier one", async () => {
    greet(frame, "/projects/old").close();
    port = greet(frame, "/projects/new");
    port.postMessage({ type: "run", commandId: "echo" });

    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("widget_request", expect.objectContaining({ projectPath: "/projects/new" }));
    });
  });

  it("sends the folder set by runIn, without reloading the frame", async () => {
    port = greet(frame, undefined);
    frame.runIn("/projects/alpha");
    frame.runIn("/projects/beta");
    port.postMessage({ type: "run", commandId: "echo" });

    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("widget_request", expect.objectContaining({ kind: "run", projectPath: "/projects/beta" }));
    });
    expect(frame.element.querySelectorAll("iframe")).toHaveLength(1);
  });

  it("sends the project of a later load rather than an earlier runIn", async () => {
    frame.runIn("/projects/alpha");
    port = greet(frame, "/projects/beta");
    port.postMessage({ type: "run", commandId: "echo" });

    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("widget_request", expect.objectContaining({ kind: "run", projectPath: "/projects/beta" }));
    });
  });

  it("sends no project for a global widget", async () => {
    port = greet(frame, undefined);
    port.postMessage({ type: "run", commandId: "echo" });

    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("widget_request", expect.objectContaining({ kind: "run", projectPath: undefined }));
    });
  });
});
