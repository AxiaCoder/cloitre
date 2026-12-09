import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: vi.fn(), invoke: vi.fn() }));

import type { Project } from "./projects";
import {
  FREEZE_TIMEOUT_MS,
  freezeWatchdog,
  handleWidgetMessage,
  parseProbeReport,
  probeRows,
  readTheme,
  routeWidgetMessage,
  selectedProjectPath,
  widgetUrl,
  type WidgetMessageHandlers,
} from "./widget-frame";

describe("parseProbeReport", () => {
  it("returns the results of a probes report", () => {
    const results = [
      { name: "fetch", blocked: true, detail: "TypeError: Failed to fetch" },
      { name: "localStorage", blocked: false, detail: "readable, 0 keys" },
    ];
    expect(parseProbeReport({ type: "probes", results })).toEqual(results);
  });

  it("accepts an empty report", () => {
    expect(parseProbeReport({ type: "probes", results: [] })).toEqual([]);
  });

  it("ignores anything that is not a probes report", () => {
    for (const data of [
      null,
      undefined,
      "probes",
      42,
      [],
      { type: "hello" },
      { type: "probes" },
      { type: "probes", results: "none" },
    ]) {
      expect(parseProbeReport(data)).toBeUndefined();
    }
  });

  it("ignores a report with a malformed entry", () => {
    for (const entry of [
      null,
      { name: "fetch", blocked: "yes", detail: "" },
      { name: 1, blocked: true, detail: "" },
      { name: "fetch", blocked: true },
    ]) {
      const results = [{ name: "ok", blocked: true, detail: "" }, entry];
      expect(parseProbeReport({ type: "probes", results })).toBeUndefined();
    }
  });
});

describe("probeRows", () => {
  it("marks a probe that was not blocked as a leak, in order", () => {
    expect(
      probeRows([
        { name: "a", blocked: true, detail: "SecurityError: denied" },
        { name: "b", blocked: false, detail: "status 200" },
      ]),
    ).toEqual([
      { name: "a", verdict: "blocked", detail: "SecurityError: denied", leaked: false },
      { name: "b", verdict: "LEAK", detail: "status 200", leaked: true },
    ]);
  });
});

describe("widgetUrl", () => {
  it("puts the widget id in the Windows host", () => {
    expect(widgetUrl("probe-a", "http://widget.localhost/index.html")).toBe("http://widget.probe-a.localhost/index.html");
  });

  it("puts the widget id in the macOS host", () => {
    expect(widgetUrl("probe-b", "widget://localhost/index.html")).toBe("widget://probe-b.localhost/index.html");
  });

  it("refuses an address of another form", () => {
    for (const address of [
      "http://localhost/index.html",
      "https://widget.localhost/index.html",
      "http://widget.localhost.example.com/index.html",
      "asset://localhost/index.html",
      "index.html",
    ]) {
      expect(() => widgetUrl("probe-a", address)).toThrow(address);
    }
  });
});

describe("readTheme", () => {
  it("reads each token, trimmed", () => {
    const values: Record<string, string> = { "--text": " #fff", "--line": "#333 " };
    const style = { getPropertyValue: (name: string) => values[name] ?? "" };
    expect(readTheme(style, ["--text", "--line", "--none"])).toEqual({ "--text": "#fff", "--line": "#333", "--none": "" });
  });
});

describe("selectedProjectPath", () => {
  const project = (id: number, path: string): Project => ({
    id,
    name: `project-${String(id)}`,
    path,
    exists: true,
    tabs: [],
    activeTab: null,
    color: null,
    icon: null,
  });

  it("gives the folder of the selected project", () => {
    const projects = [project(1, "/work/one"), project(2, "/work/two")];
    expect(selectedProjectPath({ projects, warning: null, selected: 2 })).toBe("/work/two");
  });

  it("gives an empty string when no project is selected", () => {
    expect(selectedProjectPath({ projects: [project(1, "/work/one")], warning: null, selected: null })).toBe("");
    expect(selectedProjectPath({ projects: [], warning: null, selected: 3 })).toBe("");
  });
});

describe("routeWidgetMessage", () => {
  it("reads a probes report first", () => {
    const results = [{ name: "fetch", blocked: true, detail: "TypeError" }];
    expect(routeWidgetMessage({ type: "probes", results })).toEqual({ kind: "probes", results });
  });

  it("routes run and open to a request", () => {
    expect(routeWidgetMessage({ type: "run", commandId: "echo" })).toEqual({ kind: "request", request: "run", id: "echo" });
    expect(routeWidgetMessage({ type: "open", linkId: "home", url: "https://example.com/a" })).toEqual({
      kind: "request",
      request: "open",
      id: "home",
      url: "https://example.com/a",
    });
  });

  it("routes alive", () => {
    expect(routeWidgetMessage({ type: "alive" })).toEqual({ kind: "alive" });
  });

  it("refuses what the contract refuses, a malformed probes report included", () => {
    expect(routeWidgetMessage({ type: "exec" })).toEqual({
      kind: "refused",
      reply: { type: "refused", request: "unknown", reason: "unknown message type" },
    });
    expect(routeWidgetMessage({ type: "probes", results: "none" })).toEqual({
      kind: "refused",
      reply: { type: "refused", request: "unknown", reason: "unknown message type" },
    });
    expect(routeWidgetMessage({ type: "run" })).toEqual({
      kind: "refused",
      reply: { type: "refused", request: "run", reason: "missing or invalid field commandId" },
    });
  });
});

describe("handleWidgetMessage", () => {
  /** Handlers that record each call in `calls`, the request rejecting with `rejection` when given. */
  function recorder(rejection?: unknown): { handlers: WidgetMessageHandlers; calls: unknown[][] } {
    const calls: unknown[][] = [];
    const handlers: WidgetMessageHandlers = {
      reply: (message) => calls.push(["reply", message]),
      request: (request, id, url) => {
        calls.push(url === undefined ? ["request", request, id] : ["request", request, id, url]);
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Tauri rejects with the Rust error string
        return rejection === undefined ? Promise.resolve(null) : Promise.reject(rejection);
      },
      probes: (results) => calls.push(["probes", results]),
      alive: () => calls.push(["alive"]),
    };
    return { handlers, calls };
  }

  it("shows probes", async () => {
    const { handlers, calls } = recorder();
    await handleWidgetMessage({ type: "probes", results: [] }, handlers);
    expect(calls).toEqual([["probes", []]]);
  });

  it("answers a refused message on the port", async () => {
    const { handlers, calls } = recorder();
    await handleWidgetMessage("hi", handlers);
    expect(calls).toEqual([["reply", { type: "refused", request: "unknown", reason: "the message is not an object" }]]);
  });

  it("forwards run to Rust and sends its refusal back", async () => {
    const { handlers, calls } = recorder("the widget declares no command \"rm\"");
    await handleWidgetMessage({ type: "run", commandId: "rm" }, handlers);
    expect(calls).toEqual([
      ["request", "run", "rm"],
      ["reply", { type: "refused", request: "run", reason: 'the widget declares no command "rm"' }],
    ]);
  });

  it("forwards open to Rust and sends an Error refusal back as its message", async () => {
    const { handlers, calls } = recorder(new Error("not available yet"));
    await handleWidgetMessage({ type: "open", linkId: "home", url: "https://example.com/a" }, handlers);
    expect(calls).toEqual([
      ["request", "open", "home", "https://example.com/a"],
      ["reply", { type: "refused", request: "open", reason: "not available yet" }],
    ]);
  });

  it("forwards open to Rust and sends its undeclared link refusal back", async () => {
    const { handlers, calls } = recorder('the widget declares no link "admin"');
    await handleWidgetMessage({ type: "open", linkId: "admin", url: "https://example.com/" }, handlers);
    expect(calls).toEqual([
      ["request", "open", "admin", "https://example.com/"],
      ["reply", { type: "refused", request: "open", reason: 'the widget declares no link "admin"' }],
    ]);
  });

  it("answers an unknown message type without asking Rust", async () => {
    const { handlers, calls } = recorder();
    await handleWidgetMessage({ type: "exec", command: "rm" }, handlers);
    expect(calls).toEqual([["reply", { type: "refused", request: "unknown", reason: "unknown message type" }]]);
  });

  it("sends nothing back when Rust accepts", async () => {
    const { handlers, calls } = recorder();
    await handleWidgetMessage({ type: "run", commandId: "echo" }, handlers);
    expect(calls).toEqual([["request", "run", "echo"]]);
  });

  it("notes alive", async () => {
    const { handlers, calls } = recorder();
    await handleWidgetMessage({ type: "alive" }, handlers);
    expect(calls).toEqual([["alive"]]);
  });
});

describe("freezeWatchdog", () => {
  /** A watchdog on a clock the test moves by hand, greeted at time 0. */
  function greetedWatchdog() {
    const clock = { now: 0 };
    const watchdog = freezeWatchdog(() => clock.now);
    watchdog.greeted();
    return { clock, watchdog };
  }

  it("waits 5 seconds", () => {
    expect(FREEZE_TIMEOUT_MS).toBe(5000);
  });

  it("does not declare a frame frozen before the timeout", () => {
    const { clock, watchdog } = greetedWatchdog();
    clock.now = FREEZE_TIMEOUT_MS - 1;
    expect(watchdog.check()).toBe(false);
  });

  it("declares a frame frozen when no alive comes within the timeout of its hello", () => {
    const { clock, watchdog } = greetedWatchdog();
    clock.now = FREEZE_TIMEOUT_MS;
    expect(watchdog.check()).toBe(true);
  });

  it("restarts the timeout on every alive", () => {
    const { clock, watchdog } = greetedWatchdog();
    clock.now = 4000;
    watchdog.alive();
    clock.now = 4000 + FREEZE_TIMEOUT_MS - 1;
    expect(watchdog.check()).toBe(false);
    clock.now = 4000 + FREEZE_TIMEOUT_MS;
    expect(watchdog.check()).toBe(true);
  });

  it("declares a freeze once, until the frame is greeted again", () => {
    const { clock, watchdog } = greetedWatchdog();
    clock.now = FREEZE_TIMEOUT_MS;
    expect(watchdog.check()).toBe(true);
    clock.now = 60_000;
    watchdog.alive();
    expect(watchdog.check()).toBe(false);
    watchdog.greeted();
    expect(watchdog.check()).toBe(false);
    clock.now = 60_000 + FREEZE_TIMEOUT_MS;
    expect(watchdog.check()).toBe(true);
  });

  it("watches nothing before the first hello", () => {
    const clock = { now: 0 };
    const watchdog = freezeWatchdog(() => clock.now);
    watchdog.alive();
    clock.now = 60_000;
    expect(watchdog.check()).toBe(false);
  });
});

describe("the widget frame panel", () => {
  const source = readFileSync(new URL("./widget-frame.ts", import.meta.url), "utf8");

  it("sandboxes the frame with scripts only, never same-origin", () => {
    expect(source.match(/setAttribute\("sandbox", "([^"]*)"\)/g)).toEqual([
      'setAttribute("sandbox", "allow-scripts")',
    ]);
    expect(source).not.toContain("allow-same-origin");
  });

  it("reads only the messages of its own channel port", () => {
    expect(source.match(/onmessage|addEventListener\("message"/g)).toEqual(["onmessage"]);
    expect(source).toContain("channel.port1.onmessage =");
    expect(source).toContain("[channel.port2]");
  });

  it("hands the port over on the frame's first load only", () => {
    expect(source.match(/addEventListener\("load"/g)).toHaveLength(1);
    expect(source).toMatch(/addEventListener\("load", \(\) => \{[\s\S]*?\}, \{ once: true \}\);/);
  });

  it("is loaded by the app page in a development build only", () => {
    const main = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
    expect(main.match(/import\("\.\/widget-frame"\)/g)).toHaveLength(1);
    expect(main).toMatch(/if \(import\.meta\.env\.DEV\) \{\s*void import\("\.\/widget-frame"\)/);
    expect(main).not.toMatch(/^import .*widget-frame/m);
  });
});
