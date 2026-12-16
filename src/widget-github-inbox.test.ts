import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { describe, expect, it } from "vitest";
import fixtures from "../fixtures/gh-search-prs.json";

type Reason = "review" | "author" | "assigned" | "involved";

interface Row {
  number: number;
  title: string;
  repository: string;
  url: string;
  reason: Reason;
}

interface SearchedPr {
  number: number;
  title: string;
  repository: string;
  url: string;
  author: string | null;
  assignees: string[];
}

interface WidgetError {
  kind: string;
  resetAt?: string | null;
  detail?: string;
}

type Outcome = { kind: "list"; prs: Row[] } | { kind: "hidden" } | { kind: "ignore" } | { kind: "error"; error: WidgetError };

interface View {
  hidden: boolean;
  prs: Row[] | null;
  error: WidgetError | null;
}

interface Series {
  index: number;
  answers: Record<string, unknown>;
}

interface Step {
  series: Series | null;
  run: string | null;
  outcome: Outcome;
}

/** What the GitHub inbox widget's `logic.js` defines as `GithubInbox`. */
interface GithubInbox {
  SERIES_COMMANDS: string[];
  INITIAL_VIEW: View;
  reasonText: (reason: string) => string;
  parseSearch: (stdout: string) => SearchedPr[] | null;
  mergePrs: (review: SearchedPr[], inbox: SearchedPr[], login: string) => Row[];
  startSeries: () => Series;
  awaited: (series: Series) => string;
  step: (series: Series | null, message: unknown) => Step;
  nextView: (view: View, outcome: Outcome) => View;
  describeError: (error: WidgetError) => { title: string; hint: string; command: string | null };
}

const source = readFileSync(new URL("../src-tauri/widget-github-inbox/logic.js", import.meta.url), "utf8");
const logic = runInThisContext(`(function () {\n${source}\nreturn GithubInbox;\n})()`) as GithubInbox;

type FixtureName = keyof typeof fixtures;

/** The `result` of command `commandId` carrying fixture `name` of `fixtures/gh-search-prs.json`. */
function result(commandId: string, name: FixtureName = commandId as FixtureName) {
  return { type: "result", commandId, ...fixtures[name] };
}

/** A `refused` answer to a `run` with `code`. */
function refusedRun(code: string, reason = "refused") {
  return { type: "refused", request: "run", code, reason };
}

/**
 * Runs a whole series, answering each command with the fixture `answers`
 * gives for it (the fixture of the same name by default), and returns every step.
 */
function runSeries(answers: Partial<Record<string, FixtureName>> = {}): Step[] {
  const steps: Step[] = [];
  let series: Series | null = logic.startSeries();
  while (series !== null) {
    const commandId = logic.awaited(series);
    const step = logic.step(series, result(commandId, answers[commandId] ?? (commandId as FixtureName)));
    steps.push(step);
    series = step.series;
  }
  return steps;
}

/** The outcome of a whole series answered with `answers`. */
function seriesOutcome(answers: Partial<Record<string, FixtureName>> = {}): Outcome {
  const steps = runSeries(answers);
  return steps[steps.length - 1].outcome;
}

const ROWS: Row[] = [
  { number: 7, title: "feat: add a parser", repository: "example/tools", url: "https://github.com/example/tools/pull/7", reason: "review" },
  { number: 132, title: "chore: release", repository: "octo/demo", url: "https://github.com/octo/demo/pull/132", reason: "author" },
  { number: 12, title: "fix: broken link", repository: "example/site", url: "https://github.com/example/site/pull/12", reason: "assigned" },
  { number: 3, title: "docs: mention the CLI", repository: "example/docs", url: "https://github.com/example/docs/pull/3", reason: "involved" },
];

describe("GitHub inbox widget: the series of commands", () => {
  it("asks for the login, then the review requests, then the pull requests involving the user, one at a time", () => {
    const steps = runSeries();
    expect(logic.awaited(logic.startSeries())).toBe("login");
    expect(steps.map((step) => step.run)).toEqual(["review", "inbox", null]);
    expect(steps.slice(0, 2).map((step) => step.outcome)).toEqual([{ kind: "ignore" }, { kind: "ignore" }]);
  });

  it("shows the list only once the three commands answered", () => {
    expect(seriesOutcome()).toEqual({ kind: "list", prs: ROWS });
  });

  it("ignores an answer the series does not wait for, and any answer when no series runs", () => {
    const series = logic.startSeries();
    expect(logic.step(series, result("inbox"))).toEqual({ series, run: null, outcome: { kind: "ignore" } });
    expect(logic.step(null, result("login"))).toEqual({ series: null, run: null, outcome: { kind: "ignore" } });
  });

  it("ends the series on the first failure, whichever command failed", () => {
    for (const [commandId, runs] of [
      ["login", [null]],
      ["review", ["review", null]],
      ["inbox", ["review", "inbox", null]],
    ] as const) {
      const steps = runSeries({ [commandId]: "offline" });
      expect(steps.map((step) => step.run), commandId).toEqual(runs);
      expect(steps[steps.length - 1], commandId).toEqual({ series: null, run: null, outcome: { kind: "error", error: { kind: "offline" } } });
    }
  });

  it("keeps the series waiting on a run already waiting, and ignores anything else", () => {
    const series = logic.startSeries();
    for (const message of [
      refusedRun("already-running"),
      { type: "refused", request: "open", code: "address-outside-link", reason: "outside" },
      { type: "theme", theme: {} },
      null,
      "result",
    ]) {
      expect(logic.step(series, message)).toEqual({ series, run: null, outcome: { kind: "ignore" } });
    }
  });
});

describe("GitHub inbox widget: the merged list", () => {
  it("lists a pull request found by both searches once, as a review request", () => {
    const urls = ROWS.map((row) => row.url);
    expect(new Set(urls).size).toBe(urls.length);
    expect(ROWS.filter((row) => row.url.endsWith("/tools/pull/7"))).toEqual([ROWS[0]]);
  });

  it("gives each reason: review requested, then author, then assigned, else involved", () => {
    const pr = (number: number, author: string | null, assignees: string[]): SearchedPr => ({
      number,
      title: `pr ${String(number)}`,
      repository: "example/repo",
      url: `https://github.com/example/repo/pull/${String(number)}`,
      author,
      assignees,
    });
    const reviewed = pr(1, "octo", ["octo"]);
    const rows = logic.mergePrs([reviewed], [reviewed, pr(2, "octo", ["octo"]), pr(3, "someone", ["octo"]), pr(4, null, ["other"])], "octo");
    expect(rows.map((row) => row.reason)).toEqual(["review", "author", "assigned", "involved"]);
  });

  it("puts the review requests first, then the others in the order gh gave them", () => {
    const pr = (number: number): SearchedPr => ({
      number,
      title: "t",
      repository: "example/repo",
      url: `https://github.com/example/repo/pull/${String(number)}`,
      author: "someone",
      assignees: [],
    });
    expect(logic.mergePrs([pr(9), pr(8)], [pr(1), pr(8), pr(2)], "octo").map((row) => row.number)).toEqual([9, 8, 1, 2]);
  });

  it("writes each reason", () => {
    expect((["review", "author", "assigned", "involved"] as const).map((reason) => logic.reasonText(reason))).toEqual([
      "review requested",
      "author",
      "assigned",
      "involved",
    ]);
  });

  it("reads the repository as owner/name, and leaves out an entry without a number, a title or an address", () => {
    expect(logic.parseSearch(fixtures.review.stdout)).toEqual([
      {
        number: 7,
        title: "feat: add a parser",
        repository: "example/tools",
        url: "https://github.com/example/tools/pull/7",
        author: "someone",
        assignees: [],
      },
    ]);
    const stdout = JSON.stringify([{ number: 1, title: "a" }, { title: "b", url: "https://github.com/example/repo/pull/2" }]);
    expect(logic.parseSearch(stdout)).toEqual([]);
    expect(logic.parseSearch("not json")).toBeNull();
    expect(logic.parseSearch("{}")).toBeNull();
  });
});

describe("GitHub inbox widget: hidden and errors", () => {
  it("hides when no pull request waits on the user", () => {
    expect(seriesOutcome({ review: "empty", inbox: "empty" })).toEqual({ kind: "hidden" });
  });

  it("hides when gh is signed out", () => {
    expect(seriesOutcome({ login: "signedOut" })).toEqual({ kind: "hidden" });
  });

  it("hides when gh is not installed or no project is given, and ends the series", () => {
    for (const code of ["program-not-found", "no-project"]) {
      expect(logic.step(logic.startSeries(), refusedRun(code)), code).toEqual({ series: null, run: null, outcome: { kind: "hidden" } });
    }
  });

  it("tells offline, expired session and rate limit apart, from recorded outputs", () => {
    expect(seriesOutcome({ inbox: "offline" })).toEqual({ kind: "error", error: { kind: "offline" } });
    expect(seriesOutcome({ review: "expired" })).toEqual({ kind: "error", error: { kind: "expired" } });
    expect(seriesOutcome({ inbox: "rateLimit" })).toEqual({
      kind: "error",
      error: { kind: "rate-limit", resetAt: "2026-12-09 18:00:00 UTC" },
    });
  });

  it("reads a command stopped for taking too long", () => {
    expect(logic.step(logic.startSeries(), refusedRun("timed-out")).outcome).toEqual({ kind: "error", error: { kind: "timed-out" } });
  });

  it("gives any other failure with the first line of stderr, or the reason of the refusal", () => {
    const series = logic.startSeries();
    expect(logic.step(series, { type: "result", commandId: "login", exitCode: 2, stdout: "", stderr: "\nsomething broke\n" }).outcome).toEqual({
      kind: "error",
      error: { kind: "other", detail: "something broke" },
    });
    expect(logic.step(series, refusedRun("program-not-exe", "the program is not an executable\ndetail")).outcome).toEqual({
      kind: "error",
      error: { kind: "other", detail: "the program is not an executable" },
    });
  });

  it("fails on an empty login or a search that is not a list", () => {
    const series = logic.startSeries();
    expect(logic.step(series, { type: "result", commandId: "login", exitCode: 0, stdout: "\n", stderr: "" }).outcome).toMatchObject({
      kind: "error",
      error: { kind: "other" },
    });
    const afterLogin = logic.step(series, result("login")).series;
    expect(logic.step(afterLogin, { type: "result", commandId: "review", exitCode: 0, stdout: "{}", stderr: "" }).outcome).toMatchObject({
      kind: "error",
      error: { kind: "other" },
    });
  });
});

describe("GitHub inbox widget: what it shows", () => {
  const listed = logic.nextView(logic.INITIAL_VIEW, seriesOutcome());

  it("keeps the last list under an error and clears the error with the next list", () => {
    const failing = logic.nextView(listed, seriesOutcome({ inbox: "offline" }));
    expect(failing).toEqual({ hidden: false, prs: ROWS, error: { kind: "offline" } });
    expect(logic.nextView(failing, seriesOutcome())).toEqual(listed);
  });

  it("says what to do for each error, the command to run for an expired session", () => {
    expect(logic.describeError({ kind: "expired" }).command).toBe("gh auth login");
    expect(logic.describeError({ kind: "offline" }).hint).toMatch(/connection/);
    expect(logic.describeError({ kind: "rate-limit", resetAt: null }).hint).toBe("Wait a while, then refresh.");
    expect(logic.describeError({ kind: "timed-out" }).title).toMatch(/too long/);
    expect(logic.describeError({ kind: "other", detail: "something broke" }).hint).toBe("something broke");
  });
});
