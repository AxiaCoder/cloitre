import { describe, expect, it } from "vitest";

import {
  CONTRACT_VERSION,
  helloMessage,
  parseWidgetMessage,
  refused,
  resultMessage,
  themeMessage,
} from "./widget-contract";

describe("parseWidgetMessage", () => {
  it("accepts well-formed run, open and alive messages", () => {
    expect(parseWidgetMessage({ type: "run", commandId: "build" })).toEqual({ type: "run", commandId: "build" });
    expect(parseWidgetMessage({ type: "open", linkId: "docs", url: "https://example.com/docs/a" })).toEqual({
      type: "open",
      linkId: "docs",
      url: "https://example.com/docs/a",
    });
    expect(parseWidgetMessage({ type: "alive" })).toEqual({ type: "alive" });
  });

  it("accepts a visibility message", () => {
    expect(parseWidgetMessage({ type: "visibility", hidden: true })).toEqual({ type: "visibility", hidden: true });
    expect(parseWidgetMessage({ type: "visibility", hidden: false })).toEqual({ type: "visibility", hidden: false });
  });

  it("refuses a visibility message whose hidden is missing or not a boolean", () => {
    expect(parseWidgetMessage({ type: "visibility" })).toEqual(refused("visibility", "invalid-field", "missing or invalid field hidden"));
    for (const hidden of ["true", 1, null]) {
      expect(parseWidgetMessage({ type: "visibility", hidden })).toEqual(
        refused("visibility", "invalid-field", "missing or invalid field hidden"),
      );
    }
  });

  it("refuses a message of unknown type", () => {
    for (const data of [{ type: "exec", command: "rm" }, { type: "refused" }, { type: "toString" }, {}]) {
      expect(parseWidgetMessage(data)).toEqual(refused("unknown", "unknown-type", "unknown message type"));
    }
  });

  it("refuses data that is not an object", () => {
    for (const data of [null, undefined, "run", 3, [{ type: "alive" }]]) {
      expect(parseWidgetMessage(data)).toEqual(refused("unknown", "not-an-object", "the message is not an object"));
    }
  });

  it("refuses a message whose field is missing or not a string", () => {
    expect(parseWidgetMessage({ type: "run" })).toEqual(refused("run", "invalid-field", "missing or invalid field commandId"));
    expect(parseWidgetMessage({ type: "run", commandId: 1 })).toEqual(
      refused("run", "invalid-field", "missing or invalid field commandId"),
    );
    expect(parseWidgetMessage({ type: "open", linkId: null, url: "https://example.com/" })).toEqual(
      refused("open", "invalid-field", "missing or invalid field linkId"),
    );
  });

  it("refuses an open message whose url is missing or not a string", () => {
    expect(parseWidgetMessage({ type: "open", linkId: "docs" })).toEqual(refused("open", "invalid-field", "missing or invalid field url"));
    for (const url of [null, 1, ["https://example.com/"], { href: "https://example.com/" }]) {
      expect(parseWidgetMessage({ type: "open", linkId: "docs", url })).toEqual(
        refused("open", "invalid-field", "missing or invalid field url"),
      );
    }
  });

  it("refuses a message with a field the contract does not define", () => {
    expect(parseWidgetMessage({ type: "alive", at: 1 })).toEqual(refused("alive", "unexpected-field", "unexpected field at"));
    expect(parseWidgetMessage({ type: "run", commandId: "build", args: ["-x"] })).toEqual(
      refused("run", "unexpected-field", "unexpected field args"),
    );
    expect(parseWidgetMessage({ type: "open", commandId: "build" })).toEqual(
      refused("open", "unexpected-field", "unexpected field commandId"),
    );
    expect(parseWidgetMessage({ type: "run", commandId: "build", url: "https://example.com/" })).toEqual(
      refused("run", "unexpected-field", "unexpected field url"),
    );
    expect(parseWidgetMessage({ type: "visibility", hidden: true, height: 0 })).toEqual(
      refused("visibility", "unexpected-field", "unexpected field height"),
    );
  });
});

describe("outgoing messages", () => {
  it("carry their type and fields", () => {
    const theme = { "--background": "#000000" };
    expect(helloMessage("/work/sample", theme)).toEqual({
      type: "hello",
      version: CONTRACT_VERSION,
      projectPath: "/work/sample",
      theme,
    });
    expect(helloMessage("", theme)).toEqual({ type: "hello", version: CONTRACT_VERSION, projectPath: "", theme });
    expect(themeMessage(theme)).toEqual({ type: "theme", theme });
    expect(resultMessage("build", 0, "done", "")).toEqual({
      type: "result",
      commandId: "build",
      exitCode: 0,
      stdout: "done",
      stderr: "",
    });
  });

  it("builds a refusal carrying the code it is given", () => {
    expect(refused("run", "program-not-found", "the program \"git\" is not on the PATH")).toEqual({
      type: "refused",
      request: "run",
      code: "program-not-found",
      reason: 'the program "git" is not on the PATH',
    });
  });

  it("gives a global widget a hello without a projectPath key", () => {
    const theme = { "--background": "#000000" };
    const hello = helloMessage(undefined, theme);
    expect("projectPath" in hello).toBe(false);
    expect(hello).toEqual({ type: "hello", version: CONTRACT_VERSION, theme });
    expect("projectPath" in helloMessage("/work/sample", theme)).toBe(true);
  });
});
