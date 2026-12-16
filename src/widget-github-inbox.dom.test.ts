// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInThisContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixtures from "../fixtures/gh-search-prs.json";

/** The port the widget talks through, recording what it posts. */
interface FakePort {
  postMessage: ReturnType<typeof vi.fn>;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/** Reads a file of the GitHub inbox widget, from the repository root where the tests run. */
function widgetFile(name: string): string {
  return readFileSync(join(process.cwd(), "src-tauri", "widget-github-inbox", name), "utf8");
}

const page = new DOMParser().parseFromString(widgetFile("index.html"), "text/html");
const scripts = `${widgetFile("logic.js")}\n${widgetFile("widget.js")}`;

/** The `message` listener the widget installed on the window, captured at load. */
let helloListener: ((event: { data: unknown; ports: unknown[] }) => void) | undefined;

/** Loads the widget page and its scripts in the document, as the frame would. */
function loadWidget(): void {
  page.querySelectorAll("script").forEach((script) => {
    script.remove();
  });
  document.body.innerHTML = page.body.innerHTML;
  const spy = vi.spyOn(window, "addEventListener");
  runInThisContext(`(function () {\n${scripts}\n})()`);
  const call = spy.mock.calls.find(([type]) => type === "message");
  helloListener = call?.[1] as typeof helloListener;
  spy.mockRestore();
}

/** Sends the `hello` of a global widget, carrying a fresh port, and returns that port. */
function hello(theme: Record<string, string> = {}): FakePort {
  const port: FakePort = { postMessage: vi.fn(), onmessage: null };
  helloListener?.({ data: { type: "hello", theme }, ports: [port] });
  return port;
}

/** Delivers `data` to the widget through `port`. */
function send(port: FakePort, data: unknown): void {
  port.onmessage?.({ data });
}

type FixtureName = keyof typeof fixtures;

/** The `result` of command `commandId` carrying fixture `name` of `fixtures/gh-search-prs.json`. */
function result(commandId: string, name: FixtureName = commandId as FixtureName) {
  return { type: "result", commandId, ...fixtures[name] };
}

/** Answers a whole series through `port`, each command with the fixture `answers` gives for it, or its own. */
function answerSeries(port: FakePort, answers: Partial<Record<string, FixtureName>> = {}): void {
  for (const commandId of ["login", "review", "inbox"]) {
    send(port, result(commandId, answers[commandId] ?? (commandId as FixtureName)));
  }
}

/** The messages `port` posted, in order. */
function posted(port: FakePort): unknown[] {
  return port.postMessage.mock.calls.map(([message]) => message as unknown);
}

/** The messages `port` posted, without the `alive` ones. */
function postedButAlive(port: FakePort): unknown[] {
  return posted(port).filter((message) => (message as { type: string }).type !== "alive");
}

/** The element of the widget page with `id`. */
function byId(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) {
    throw new Error(`no #${id}`);
  }
  return element;
}

/** The `run` message of command `commandId`. */
const run = (commandId: string) => ({ type: "run", commandId });

const SERIES = [run("login"), run("review"), run("inbox")];

/** A wait past the short retry after a series ended with no answer from gh, and well under the 2-minute refresh. */
const SHORT_RETRY_BOUND_MS = 10 * 1000;

const ALREADY_RUNNING = { type: "refused", request: "run", code: "already-running", reason: "a command is running" };

const NO_PROJECT = { type: "refused", request: "run", code: "no-project", reason: "no project is shown" };

/** The visibility messages `port` posted, in order. */
function visibility(port: FakePort): unknown[] {
  return posted(port).filter((message) => (message as { type: string }).type === "visibility");
}

beforeEach(() => {
  vi.useFakeTimers();
  loadWidget();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("GitHub inbox widget page: running the commands", () => {
  it("asks for the login once the hello comes, and for nothing else before its result", () => {
    expect(byId("waiting").hidden).toBe(false);
    const port = hello();
    expect(posted(port)).toEqual([run("login")]);
  });

  it("asks for each command only once the previous one answered", () => {
    const port = hello();
    send(port, result("login"));
    expect(postedButAlive(port)).toEqual([run("login"), run("review")]);
    send(port, result("review"));
    expect(postedButAlive(port)).toEqual(SERIES);
    expect(byId("waiting").hidden).toBe(false);
    send(port, result("inbox"));
    expect(postedButAlive(port)).toEqual(SERIES);
    expect(byId("waiting").hidden).toBe(true);
  });

  it("starts no new series on Refresh or on the timer while one is under way", () => {
    const port = hello();
    send(port, result("login"));
    byId("refresh").click();
    vi.advanceTimersByTime(2 * 60 * 1000);
    expect(postedButAlive(port)).toEqual([run("login"), run("review")]);
  });

  it("starts a new series on Refresh once the last one ended, even on an error", () => {
    const port = hello();
    answerSeries(port);
    byId("refresh").click();
    expect(postedButAlive(port)).toEqual([...SERIES, run("login")]);
    send(port, result("login", "offline"));
    byId("refresh").click();
    expect(postedButAlive(port)).toEqual([...SERIES, run("login"), run("login")]);
  });

  it("starts a new series on Refresh after a failure in the middle of the last one", () => {
    const port = hello();
    send(port, result("login"));
    send(port, result("review", "offline"));
    byId("refresh").click();
    expect(postedButAlive(port)).toEqual([run("login"), run("review"), run("login")]);
  });

  it("starts a new series on Refresh after a command stopped in the middle of the last one", () => {
    const port = hello();
    send(port, result("login"));
    send(port, { type: "refused", request: "run", code: "timed-out", reason: "stopped" });
    byId("refresh").click();
    expect(postedButAlive(port)).toEqual([run("login"), run("review"), run("login")]);
  });

  it("draws nothing for a run refused as already running, and starts a new series on Refresh right after it", () => {
    const port = hello();
    send(port, ALREADY_RUNNING);
    expect(byId("error").hidden).toBe(true);
    expect(byId("waiting").hidden).toBe(false);
    byId("refresh").click();
    expect(postedButAlive(port)).toEqual([run("login"), run("login")]);
    answerSeries(port);
    expect(byId("list").querySelectorAll("button.pr")).toHaveLength(4);
  });

  it("tries a new series again shortly, well before 2 minutes, after the login was refused as already running", () => {
    const port = hello();
    send(port, ALREADY_RUNNING);
    vi.advanceTimersByTime(SHORT_RETRY_BOUND_MS);
    expect(postedButAlive(port)).toEqual([run("login"), run("login")]);
    answerSeries(port);
    expect(byId("list").querySelectorAll("button.pr")).toHaveLength(4);
  });

  it("tries a new series again shortly after a command in the middle of the series was refused as already running", () => {
    const port = hello();
    send(port, result("login"));
    send(port, ALREADY_RUNNING);
    vi.advanceTimersByTime(SHORT_RETRY_BOUND_MS);
    expect(postedButAlive(port)).toEqual([run("login"), run("review"), run("login")]);
  });

  it("tries a new series again shortly after no project was given, and is shown again once a list comes", () => {
    const port = hello();
    send(port, NO_PROJECT);
    expect(visibility(port)).toEqual([{ type: "visibility", hidden: true }]);
    vi.advanceTimersByTime(SHORT_RETRY_BOUND_MS);
    expect(postedButAlive(port).filter((message) => (message as { type: string }).type === "run")).toEqual([run("login"), run("login")]);
    answerSeries(port);
    expect(visibility(port)).toEqual([
      { type: "visibility", hidden: true },
      { type: "visibility", hidden: false },
    ]);
    expect(byId("list").querySelectorAll("button.pr")).toHaveLength(4);
  });

  for (const [name, end] of [
    ["a list", (port: FakePort) => {
      answerSeries(port);
    }],
    ["no pull request waiting", (port: FakePort) => {
      answerSeries(port, { review: "empty", inbox: "empty" });
    }],
    ["gh signed out", (port: FakePort) => {
      send(port, result("login", "signedOut"));
    }],
    ["an offline error", (port: FakePort) => {
      send(port, result("login", "offline"));
    }],
    ["gh not installed", (port: FakePort) => {
      send(port, { type: "refused", request: "run", code: "program-not-found", reason: 'the program "gh" is not on the PATH' });
    }],
    ["a command that timed out", (port: FakePort) => {
      send(port, { type: "refused", request: "run", code: "timed-out", reason: "stopped" });
    }],
  ] as const) {
    it(`waits the 2 minutes, with no short retry, after a series ended by ${name}`, () => {
      const port = hello();
      end(port);
      const before = postedButAlive(port).filter((message) => (message as { type: string }).type === "run").length;
      vi.advanceTimersByTime(SHORT_RETRY_BOUND_MS);
      expect(postedButAlive(port).filter((message) => (message as { type: string }).type === "run")).toHaveLength(before);
    });
  }

  it("starts a new series every 2 minutes, and not sooner", () => {
    const port = hello();
    answerSeries(port);
    vi.advanceTimersByTime(2 * 60 * 1000 - 1);
    expect(postedButAlive(port)).toEqual(SERIES);
    vi.advanceTimersByTime(1);
    expect(postedButAlive(port)).toEqual([...SERIES, run("login")]);
  });

  it("says alive every second", () => {
    const port = hello();
    vi.advanceTimersByTime(3000);
    expect(posted(port).filter((message) => (message as { type: string }).type === "alive")).toHaveLength(3);
  });

  it("applies the theme of the hello and of a later theme message", () => {
    const port = hello({ "--background": "#101010" });
    expect(document.documentElement.style.getPropertyValue("--background")).toBe("#101010");
    send(port, { type: "theme", theme: { "--background": "#202020" } });
    expect(document.documentElement.style.getPropertyValue("--background")).toBe("#202020");
  });
});

describe("GitHub inbox widget page: the list", () => {
  it("shows one row per pull request, review requests first: its title, then its repository, number and reason", () => {
    const port = hello();
    answerSeries(port);
    const rows = [...byId("list").querySelectorAll("button.pr")];
    expect(rows.map((row) => row.querySelector(".pr-title")?.textContent)).toEqual([
      "feat: add a parser",
      "chore: release",
      "fix: broken link",
      "docs: mention the CLI",
    ]);
    expect(rows.map((row) => row.querySelector(".pr-meta")?.textContent)).toEqual([
      "example/tools #7 · review requested",
      "octo/demo #132 · author",
      "example/site #12 · assigned",
      "example/docs #3 · involved",
    ]);
    expect(rows[0].classList.contains("pr-review")).toBe(true);
    expect(byId("error").hidden).toBe(true);
  });

  it("asks to open the pull request under the GitHub link on a click", () => {
    const port = hello();
    answerSeries(port);
    byId("list").querySelector<HTMLButtonElement>("button.pr")?.click();
    const messages = posted(port);
    expect(messages[messages.length - 1]).toEqual({ type: "open", linkId: "github", url: "https://github.com/example/tools/pull/7" });
  });

  it("does not run markup found in a title", () => {
    const port = hello();
    send(port, result("login"));
    send(port, result("review", "empty"));
    const stdout = JSON.stringify([
      { number: 1, title: "<img src=x onerror=alert(1)>", repository: { nameWithOwner: "example/repo" }, url: "https://github.com/example/repo/pull/1" },
    ]);
    send(port, { type: "result", commandId: "inbox", exitCode: 0, stdout, stderr: "" });
    expect(byId("list").querySelector("img")).toBeNull();
    expect(byId("list").querySelector(".pr-title")?.textContent).toBe("<img src=x onerror=alert(1)>");
  });
});

describe("GitHub inbox widget page: hidden without an error", () => {
  for (const [name, answer] of [
    ["gh is not installed", (port: FakePort) => {
      send(port, { type: "refused", request: "run", code: "program-not-found", reason: 'the program "gh" is not on the PATH' });
    }],
    ["no project is given", (port: FakePort) => {
      send(port, { type: "refused", request: "run", code: "no-project", reason: "no project is shown" });
    }],
    ["gh is signed out", (port: FakePort) => {
      send(port, result("login", "signedOut"));
    }],
    ["no pull request waits on the user", (port: FakePort) => {
      answerSeries(port, { review: "empty", inbox: "empty" });
    }],
  ] as const) {
    it(`asks to be hidden when ${name}`, () => {
      const port = hello();
      answer(port);
      expect(postedButAlive(port).filter((message) => (message as { type: string }).type === "visibility")).toEqual([
        { type: "visibility", hidden: true },
      ]);
      expect(byId("error").hidden).toBe(true);
    });
  }

  it("asks to be shown again when a list comes back", () => {
    const port = hello();
    answerSeries(port, { review: "empty", inbox: "empty" });
    byId("refresh").click();
    answerSeries(port);
    expect(postedButAlive(port).filter((message) => (message as { type: string }).type === "visibility")).toEqual([
      { type: "visibility", hidden: true },
      { type: "visibility", hidden: false },
    ]);
    expect(byId("list").querySelectorAll("button.pr")).toHaveLength(4);
  });
});

describe("GitHub inbox widget page: errors", () => {
  it("shows what to do above the last list, which is kept", () => {
    const port = hello();
    answerSeries(port);
    byId("refresh").click();
    answerSeries(port, { review: "offline" });
    expect(byId("error").hidden).toBe(false);
    expect(byId("error").querySelector(".error-title")?.textContent).toBe("GitHub is out of reach");
    expect(byId("list").querySelectorAll("button.pr")).toHaveLength(4);
    expect(postedButAlive(port)).toEqual([...SERIES, run("login"), run("review")]);
  });

  it("gives the command to sign in again for an expired session", () => {
    const port = hello();
    send(port, result("login", "expired"));
    expect(byId("error").querySelector("code")?.textContent).toBe("gh auth login");
    expect(byId("waiting").hidden).toBe(true);
  });

  it("gives the reset time of a rate limit", () => {
    const port = hello();
    answerSeries(port, { inbox: "rateLimit" });
    expect(byId("error").textContent).toContain("2026-12-09 18:00:00 UTC");
  });

  it("says GitHub took too long when a command timed out", () => {
    const port = hello();
    send(port, result("login"));
    send(port, { type: "refused", request: "run", code: "timed-out", reason: "the command ran longer than 20s and was stopped" });
    expect(byId("error").querySelector(".error-title")?.textContent).toBe("GitHub took too long to answer");
  });

  it("clears the error when the next list comes", () => {
    const port = hello();
    send(port, result("login", "offline"));
    byId("refresh").click();
    answerSeries(port);
    expect(byId("error").hidden).toBe(true);
    expect(byId("error").childElementCount).toBe(0);
  });
});
