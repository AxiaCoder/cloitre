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

  it("refuses a message of unknown type", () => {
    for (const data of [{ type: "exec", command: "rm" }, { type: "refused" }, { type: "toString" }, {}]) {
      expect(parseWidgetMessage(data)).toEqual(refused("unknown", "unknown message type"));
    }
  });

  it("refuses data that is not an object", () => {
    for (const data of [null, undefined, "run", 3, [{ type: "alive" }]]) {
      expect(parseWidgetMessage(data)).toEqual(refused("unknown", "the message is not an object"));
    }
  });

  it("refuses a message whose field is missing or not a string", () => {
    expect(parseWidgetMessage({ type: "run" })).toEqual(refused("run", "missing or invalid field commandId"));
    expect(parseWidgetMessage({ type: "run", commandId: 1 })).toEqual(
      refused("run", "missing or invalid field commandId"),
    );
    expect(parseWidgetMessage({ type: "open", linkId: null, url: "https://example.com/" })).toEqual(
      refused("open", "missing or invalid field linkId"),
    );
  });

  it("refuses an open message whose url is missing or not a string", () => {
    expect(parseWidgetMessage({ type: "open", linkId: "docs" })).toEqual(refused("open", "missing or invalid field url"));
    for (const url of [null, 1, ["https://example.com/"], { href: "https://example.com/" }]) {
      expect(parseWidgetMessage({ type: "open", linkId: "docs", url })).toEqual(
        refused("open", "missing or invalid field url"),
      );
    }
  });

  it("refuses a message with a field the contract does not define", () => {
    expect(parseWidgetMessage({ type: "alive", at: 1 })).toEqual(refused("alive", "unexpected field at"));
    expect(parseWidgetMessage({ type: "run", commandId: "build", args: ["-x"] })).toEqual(
      refused("run", "unexpected field args"),
    );
    expect(parseWidgetMessage({ type: "open", commandId: "build" })).toEqual(
      refused("open", "unexpected field commandId"),
    );
    expect(parseWidgetMessage({ type: "run", commandId: "build", url: "https://example.com/" })).toEqual(
      refused("run", "unexpected field url"),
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
    expect(themeMessage(theme)).toEqual({ type: "theme", theme });
    expect(resultMessage("build", 0, "done", "")).toEqual({
      type: "result",
      commandId: "build",
      exitCode: 0,
      stdout: "done",
      stderr: "",
    });
  });
});
