import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: vi.fn(), invoke: vi.fn() }));

import { convertFileSrc } from "@tauri-apps/api/core";

import {
  FREEZE_TIMEOUT_MS,
  freezeWatchdog,
  GENERIC_REFUSAL_CODE,
  handleWidgetMessage,
  readTheme,
  refusalOf,
  routeWidgetMessage,
  widgetFileUrl,
  widgetUrl,
  type WidgetMessageHandlers,
} from "./widget-frame";

describe("widgetFileUrl", () => {
  it("puts the file under the widget's own host on Windows and on macOS, each segment encoded", () => {
    vi.mocked(convertFileSrc).mockReturnValueOnce("http://widget.localhost/");
    expect(widgetFileUrl("probe-a", "icons/my icon.svg")).toBe("http://widget.probe-a.localhost/icons/my%20icon.svg");
    vi.mocked(convertFileSrc).mockReturnValueOnce("widget://localhost/");
    expect(widgetFileUrl("probe-b", "icon.svg")).toBe("widget://probe-b.localhost/icon.svg");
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

describe("routeWidgetMessage", () => {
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
      reply: { type: "refused", request: "unknown", code: "unknown-type", reason: "unknown message type" },
    });
    expect(routeWidgetMessage({ type: "probes", results: "none" })).toEqual({
      kind: "refused",
      reply: { type: "refused", request: "unknown", code: "unknown-type", reason: "unknown message type" },
    });
    expect(routeWidgetMessage({ type: "run" })).toEqual({
      kind: "refused",
      reply: { type: "refused", request: "run", code: "invalid-field", reason: "missing or invalid field commandId" },
    });
  });
});

describe("refusalOf", () => {
  it("reads the code and reason of a structured Rust refusal", () => {
    expect(refusalOf({ code: "timed-out", reason: "the command ran longer than 20s and was stopped" })).toEqual({
      code: "timed-out",
      reason: "the command ran longer than 20s and was stopped",
    });
  });

  it("falls back to the generic code for a refusal without a code and reason", () => {
    expect(refusalOf("no widget")).toEqual({ code: GENERIC_REFUSAL_CODE, reason: "no widget" });
    expect(refusalOf(new Error("broken"))).toEqual({ code: GENERIC_REFUSAL_CODE, reason: "broken" });
    expect(refusalOf({ code: 3, reason: "odd" })).toEqual({ code: GENERIC_REFUSAL_CODE, reason: "odd" });
    expect(refusalOf(null)).toEqual({ code: GENERIC_REFUSAL_CODE, reason: "null" });
  });
});

describe("handleWidgetMessage", () => {
  /** Handlers that record each call in `calls`, the request rejecting with `rejection` when given, else resolving with `outcome`. */
  function recorder(rejection?: unknown, outcome: unknown = null): { handlers: WidgetMessageHandlers; calls: unknown[][] } {
    const calls: unknown[][] = [];
    const handlers: WidgetMessageHandlers = {
      reply: (message) => calls.push(["reply", message]),
      request: (request, id, url) => {
        calls.push(url === undefined ? ["request", request, id] : ["request", request, id, url]);
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Tauri rejects with the Rust error string
        return rejection === undefined ? Promise.resolve(outcome) : Promise.reject(rejection);
      },
      alive: () => calls.push(["alive"]),
      visibility: (hidden) => calls.push(["visibility", hidden]),
    };
    return { handlers, calls };
  }

  it("passes visibility on", async () => {
    const { handlers, calls } = recorder();
    await handleWidgetMessage({ type: "visibility", hidden: true }, handlers);
    await handleWidgetMessage({ type: "visibility", hidden: false }, handlers);
    expect(calls).toEqual([
      ["visibility", true],
      ["visibility", false],
    ]);
  });

  it("refuses a probes report, which is outside the contract", async () => {
    const { handlers, calls } = recorder();
    await handleWidgetMessage({ type: "probes", results: [] }, handlers);
    expect(calls).toEqual([["reply", { type: "refused", request: "unknown", code: "unknown-type", reason: "unknown message type" }]]);
  });

  it("answers a refused message on the port", async () => {
    const { handlers, calls } = recorder();
    await handleWidgetMessage("hi", handlers);
    expect(calls).toEqual([["reply", { type: "refused", request: "unknown", code: "not-an-object", reason: "the message is not an object" }]]);
  });

  it("forwards run to Rust and sends its refusal back with its code", async () => {
    const { handlers, calls } = recorder({ code: "undeclared-command", reason: 'the widget declares no command "rm"' });
    await handleWidgetMessage({ type: "run", commandId: "rm" }, handlers);
    expect(calls).toEqual([
      ["request", "run", "rm"],
      ["reply", { type: "refused", request: "run", code: "undeclared-command", reason: 'the widget declares no command "rm"' }],
    ]);
  });

  it("forwards open to Rust and sends an Error refusal back as its message with the generic code", async () => {
    const { handlers, calls } = recorder(new Error("not supported on this platform"));
    await handleWidgetMessage({ type: "open", linkId: "home", url: "https://example.com/a" }, handlers);
    expect(calls).toEqual([
      ["request", "open", "home", "https://example.com/a"],
      ["reply", { type: "refused", request: "open", code: "refused", reason: "not supported on this platform" }],
    ]);
  });

  it("forwards open to Rust and sends its undeclared link refusal back", async () => {
    const { handlers, calls } = recorder({ code: "undeclared-link", reason: 'the widget declares no link "admin"' });
    await handleWidgetMessage({ type: "open", linkId: "admin", url: "https://example.com/" }, handlers);
    expect(calls).toEqual([
      ["request", "open", "admin", "https://example.com/"],
      ["reply", { type: "refused", request: "open", code: "undeclared-link", reason: 'the widget declares no link "admin"' }],
    ]);
  });

  it("sends a string refusal back with the generic code", async () => {
    const { handlers, calls } = recorder("the command could not be run: denied");
    await handleWidgetMessage({ type: "run", commandId: "echo" }, handlers);
    expect(calls).toEqual([
      ["request", "run", "echo"],
      ["reply", { type: "refused", request: "run", code: GENERIC_REFUSAL_CODE, reason: "the command could not be run: denied" }],
    ]);
  });

  it("answers an unknown message type without asking Rust", async () => {
    const { handlers, calls } = recorder();
    await handleWidgetMessage({ type: "exec", command: "rm" }, handlers);
    expect(calls).toEqual([["reply", { type: "refused", request: "unknown", code: "unknown-type", reason: "unknown message type" }]]);
  });

  it("answers an accepted run with its result", async () => {
    const { handlers, calls } = recorder(undefined, { exitCode: 2, stdout: "hi\r\n", stderr: "oops" });
    await handleWidgetMessage({ type: "run", commandId: "echo" }, handlers);
    expect(calls).toEqual([
      ["request", "run", "echo"],
      ["reply", { type: "result", commandId: "echo", exitCode: 2, stdout: "hi\r\n", stderr: "oops" }],
    ]);
  });

  it("refuses a run whose outcome is not readable", async () => {
    const { handlers, calls } = recorder(undefined, { exitCode: "0" });
    await handleWidgetMessage({ type: "run", commandId: "echo" }, handlers);
    expect(calls).toEqual([
      ["request", "run", "echo"],
      ["reply", { type: "refused", request: "run", code: "unreadable-result", reason: "the command returned no readable result" }],
    ]);
  });

  it("sends nothing back when Rust accepts an open", async () => {
    const { handlers, calls } = recorder();
    await handleWidgetMessage({ type: "open", linkId: "home", url: "https://example.com/a" }, handlers);
    expect(calls).toEqual([["request", "open", "home", "https://example.com/a"]]);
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

  it("counts the timeout again from a resume, whatever the silence before it", () => {
    const { clock, watchdog } = greetedWatchdog();
    clock.now = 300_000;
    watchdog.resume();
    clock.now = 300_000 + FREEZE_TIMEOUT_MS - 1;
    expect(watchdog.check()).toBe(false);
    clock.now = 300_000 + FREEZE_TIMEOUT_MS;
    expect(watchdog.check()).toBe(true);
  });

  it("does not end a freeze on resume", () => {
    const { clock, watchdog } = greetedWatchdog();
    clock.now = FREEZE_TIMEOUT_MS;
    expect(watchdog.check()).toBe(true);
    watchdog.resume();
    clock.now = 60_000;
    expect(watchdog.check()).toBe(false);
  });

  it("watches nothing on a resume before the first hello", () => {
    const clock = { now: 0 };
    const watchdog = freezeWatchdog(() => clock.now);
    watchdog.resume();
    clock.now = 60_000;
    expect(watchdog.check()).toBe(false);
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

  it("is loaded by the app page in a development build only, through the widget panel", () => {
    const main = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
    expect(main.match(/import\("\.\/widget-panel"\)/g)).toHaveLength(1);
    expect(main).toMatch(/if \(import\.meta\.env\.DEV\) \{[^}]*?void import\("\.\/widget-panel"\)/);
    expect(main).not.toMatch(/^import .*widget-(frame|panel|column)/m);
    expect(main).not.toContain("./widget-frame");
  });
});
