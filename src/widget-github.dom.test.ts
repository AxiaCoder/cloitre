// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInThisContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixtures from "../fixtures/gh-pr-list.json";

/** The port the widget talks through, recording what it posts. */
interface FakePort {
  postMessage: ReturnType<typeof vi.fn>;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/** Reads a file of the GitHub widget, from the repository root where the tests run. */
function widgetFile(name: string): string {
  return readFileSync(join(process.cwd(), "src-tauri", "widget-github", name), "utf8");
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

/** Sends the `hello` carrying a fresh port, and returns that port. */
function hello(theme: Record<string, string> = {}): FakePort {
  const port: FakePort = { postMessage: vi.fn(), onmessage: null };
  helloListener?.({ data: { type: "hello", projectPath: "C:\\work\\alpha", theme }, ports: [port] });
  return port;
}

/** Delivers `data` to the widget through `port`. */
function send(port: FakePort, data: unknown): void {
  port.onmessage?.({ data });
}

/** The `result` of the `prs` command for fixture `name` of `fixtures/gh-pr-list.json`. */
function result(name: keyof typeof fixtures) {
  return { type: "result", commandId: "prs", ...fixtures[name] };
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

const RUN = { type: "run", commandId: "prs" };

beforeEach(() => {
  vi.useFakeTimers();
  loadWidget();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("GitHub widget page: refreshing", () => {
  it("asks for the list once the hello comes, and not before", () => {
    expect(byId("waiting").hidden).toBe(false);
    const port = hello();
    expect(posted(port)).toEqual([RUN]);
  });

  it("ignores a hello without a port", () => {
    expect(() => {
      helloListener?.({ data: { type: "hello", theme: {} }, ports: [] });
    }).not.toThrow();
    const port = hello();
    expect(posted(port)).toEqual([RUN]);
  });

  it("asks for the list again every 2 minutes, and not sooner", () => {
    const port = hello();
    vi.advanceTimersByTime(2 * 60 * 1000 - 1);
    expect(postedButAlive(port)).toEqual([RUN]);
    vi.advanceTimersByTime(1);
    expect(postedButAlive(port)).toEqual([RUN, RUN]);
    vi.advanceTimersByTime(2 * 60 * 1000);
    expect(postedButAlive(port)).toEqual([RUN, RUN, RUN]);
  });

  it("asks for the list again on the Refresh button", () => {
    const port = hello();
    byId("refresh").click();
    expect(posted(port)).toEqual([RUN, RUN]);
  });

  it("says alive every second", () => {
    const port = hello();
    vi.advanceTimersByTime(3000);
    expect(posted(port).filter((message) => (message as { type: string }).type === "alive")).toHaveLength(3);
  });

  it("applies the theme of the hello and of a later theme message", () => {
    const port = hello({ "--background": "#101010", color: "red" });
    expect(document.documentElement.style.getPropertyValue("--background")).toBe("#101010");
    expect(document.documentElement.style.getPropertyValue("color")).toBe("");
    send(port, { type: "theme", theme: { "--background": "#202020" } });
    expect(document.documentElement.style.getPropertyValue("--background")).toBe("#202020");
  });
});

describe("GitHub widget page: the list", () => {
  it("shows one row per pull request: its title, then its number, author and checks", () => {
    const port = hello();
    send(port, result("list"));
    expect(byId("list").querySelectorAll("button.pr")).toHaveLength(1);
    const row = byId("list").querySelector("button.pr");
    expect(row?.querySelector(".pr-title")?.textContent).toBe("chore(deps): Bump cross-spawn from 7.0.6 to 7.1.2");
    expect(row?.querySelector(".pr-meta")?.textContent).toBe("#115 · dependabot · checks passed");
    expect(row?.querySelector(".dot")?.classList.contains("dot-passed")).toBe(true);
    expect(byId("waiting").hidden).toBe(true);
    expect(byId("error").hidden).toBe(true);
  });

  it("asks to open the pull request under the GitHub link on a click", () => {
    const port = hello();
    send(port, result("list"));
    byId("list").querySelector<HTMLButtonElement>("button.pr")?.click();
    const messages = posted(port);
    expect(messages[messages.length - 1]).toEqual({ type: "open", linkId: "github", url: "https://github.com/example/repo/pull/115" });
  });

  it("writes the checks of each state in its row", () => {
    const port = hello();
    const entry = (number: number, statusCheckRollup: unknown[]) => ({
      number,
      title: `pr ${String(number)}`,
      author: { login: "someone" },
      url: `https://github.com/example/repo/pull/${String(number)}`,
      statusCheckRollup,
    });
    const stdout = JSON.stringify([
      entry(1, [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }]),
      entry(2, [{ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" }]),
      entry(3, []),
    ]);
    send(port, { type: "result", commandId: "prs", exitCode: 0, stdout, stderr: "" });
    const metas = [...byId("list").querySelectorAll(".pr-meta")].map((meta) => meta.textContent);
    expect(metas).toEqual(["#1 · someone · checks failed", "#2 · someone · checks running", "#3 · someone · no checks"]);
  });

  it("does not run markup found in a title", () => {
    const port = hello();
    const stdout = JSON.stringify([
      { number: 1, title: "<img src=x onerror=alert(1)>", author: null, url: "https://github.com/example/repo/pull/1", statusCheckRollup: [] },
    ]);
    send(port, { type: "result", commandId: "prs", exitCode: 0, stdout, stderr: "" });
    expect(byId("list").querySelector("img")).toBeNull();
    expect(byId("list").querySelector(".pr-title")?.textContent).toBe("<img src=x onerror=alert(1)>");
  });
});

describe("GitHub widget page: hidden without an error", () => {
  for (const [name, message] of [
    ["gh is not installed", { type: "refused", request: "run", code: "program-not-found", reason: 'the program "gh" is not on the PATH' }],
    ["no project is shown", { type: "refused", request: "run", code: "no-project", reason: "no project is shown" }],
    ["the folder has no GitHub remote", result("noGithubRemote")],
    ["gh is signed out", result("signedOut")],
    ["no pull request is open", result("empty")],
  ] as const) {
    it(`asks to be hidden, once, when ${name}`, () => {
      const port = hello();
      send(port, message);
      send(port, message);
      expect(postedButAlive(port)).toEqual([RUN, { type: "visibility", hidden: true }]);
      expect(byId("error").hidden).toBe(true);
    });
  }

  it("asks to be shown again when a list comes back", () => {
    const port = hello();
    send(port, result("empty"));
    send(port, result("list"));
    expect(postedButAlive(port)).toEqual([RUN, { type: "visibility", hidden: true }, { type: "visibility", hidden: false }]);
    expect(byId("list").querySelectorAll("button.pr")).toHaveLength(1);
  });
});

describe("GitHub widget page: errors", () => {
  it("shows what to do above the last list, which is kept", () => {
    const port = hello();
    send(port, result("list"));
    send(port, result("offline"));
    expect(byId("error").hidden).toBe(false);
    expect(byId("error").querySelector(".error-title")?.textContent).toBe("GitHub is out of reach");
    expect(byId("error").textContent).toContain("Check your connection");
    expect(byId("list").querySelectorAll("button.pr")).toHaveLength(1);
    expect(postedButAlive(port)).toEqual([RUN]);
  });

  it("gives the command to sign in again for an expired session", () => {
    const port = hello();
    send(port, result("expired"));
    expect(byId("error").querySelector("code")?.textContent).toBe("gh auth login");
    expect(byId("waiting").hidden).toBe(true);
  });

  it("gives the reset time of a rate limit", () => {
    const port = hello();
    send(port, {
      type: "result",
      commandId: "prs",
      exitCode: 1,
      stdout: "",
      stderr: "HTTP 403: API rate limit exceeded; resets at 2026-12-09 18:00:00 UTC\n",
    });
    expect(byId("error").textContent).toContain("2026-12-09 18:00:00 UTC");
    expect(byId("error").querySelector("code")).toBeNull();
  });

  it("says GitHub took too long when the command timed out", () => {
    const port = hello();
    send(port, { type: "refused", request: "run", code: "timed-out", reason: "the command ran longer than 20s and was stopped" });
    expect(byId("error").querySelector(".error-title")?.textContent).toBe("GitHub took too long to answer");
  });

  it("clears the error when the next list comes", () => {
    const port = hello();
    send(port, result("offline"));
    send(port, result("list"));
    expect(byId("error").hidden).toBe(true);
    expect(byId("error").childElementCount).toBe(0);
  });

  it("changes nothing for a run already waiting", () => {
    const port = hello();
    send(port, result("list"));
    send(port, { type: "refused", request: "run", code: "already-running", reason: "waiting" });
    expect(byId("error").hidden).toBe(true);
    expect(byId("list").querySelectorAll("button.pr")).toHaveLength(1);
  });
});
