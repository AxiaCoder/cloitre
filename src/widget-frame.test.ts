import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: vi.fn() }));

import { parseProbeReport, probeRows, variantQuery } from "./widget-frame";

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

describe("variantQuery", () => {
  it("asks for csp=off only for the variant without CSP", () => {
    expect(variantQuery("csp")).toBe("");
    expect(variantQuery("csp-off")).toBe("?csp=off");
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
