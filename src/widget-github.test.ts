import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { describe, expect, it } from "vitest";
import fixtures from "../fixtures/gh-pr-list.json";

type Ci = "passed" | "failed" | "running" | "none";

interface Pr {
  number: number;
  title: string;
  author: string;
  url: string;
  ci: Ci;
}

interface WidgetError {
  kind: string;
  resetAt?: string | null;
  detail?: string;
}

type Outcome = { kind: "list"; prs: Pr[] } | { kind: "hidden" } | { kind: "ignore" } | { kind: "error"; error: WidgetError };

interface View {
  hidden: boolean;
  prs: Pr[] | null;
  error: WidgetError | null;
}

/** What the GitHub widget's `logic.js` defines as `GithubPrs`. */
interface GithubPrs {
  PRS_COMMAND: string;
  INITIAL_VIEW: View;
  ciState: (rollup: unknown) => Ci;
  ciText: (ci: Ci) => string;
  authorName: (author: unknown) => string;
  parsePrs: (stdout: string) => Pr[] | null;
  outcomeOf: (message: unknown) => Outcome;
  nextView: (view: View, outcome: Outcome) => View;
  describeError: (error: WidgetError) => { title: string; hint: string; command: string | null };
}

const source = readFileSync(new URL("../src-tauri/widget-github/logic.js", import.meta.url), "utf8");
const logic = runInThisContext(`(function () {\n${source}\nreturn GithubPrs;\n})()`) as GithubPrs;

/** The `result` of the `prs` command for fixture `name` of `fixtures/gh-pr-list.json`. */
function result(name: keyof typeof fixtures) {
  return { type: "result", commandId: "prs", ...fixtures[name] };
}

/** A `refused` answer to a `run` with `code`. */
function refusedRun(code: string, reason = "refused") {
  return { type: "refused", request: "run", code, reason };
}

/** A `result` of the `prs` command that failed with `stderr`. */
function failed(stderr: string, exitCode = 1) {
  return { type: "result", commandId: "prs", exitCode, stdout: "", stderr };
}

const PR: Pr = {
  number: 115,
  title: "chore(deps): Bump cross-spawn from 7.0.6 to 7.1.2",
  author: "dependabot",
  url: "https://github.com/example/repo/pull/115",
  ci: "passed",
};

describe("GitHub widget: reading gh pr list", () => {
  it("reads a recorded list, with the app prefix removed from the author", () => {
    expect(logic.outcomeOf(result("list"))).toEqual({ kind: "list", prs: [PR] });
  });

  it("hides on an empty list, no repository, no remote, no GitHub remote and when signed out", () => {
    for (const name of ["empty", "notARepository", "noRemote", "noGithubRemote", "signedOut"] as const) {
      expect(logic.outcomeOf(result(name)), name).toEqual({ kind: "hidden" });
    }
  });

  it("hides when gh is not installed", () => {
    expect(logic.outcomeOf(refusedRun("program-not-found"))).toEqual({ kind: "hidden" });
  });

  it("hides when no project is shown", () => {
    expect(logic.outcomeOf(refusedRun("no-project", "no project is shown\ndetail"))).toEqual({ kind: "hidden" });
  });

  it("tells offline and expired session apart, from recorded outputs", () => {
    expect(logic.outcomeOf(result("offline"))).toEqual({ kind: "error", error: { kind: "offline" } });
    expect(logic.outcomeOf(failed("error connecting to api.github.com\n"))).toEqual({ kind: "error", error: { kind: "offline" } });
    expect(logic.outcomeOf(result("expired"))).toEqual({ kind: "error", error: { kind: "expired" } });
  });

  it("reads a rate limit, with its reset time when stderr gives one", () => {
    expect(logic.outcomeOf(failed("GraphQL: API rate limit exceeded for user ID 1.\n"))).toEqual({
      kind: "error",
      error: { kind: "rate-limit", resetAt: null },
    });
    expect(logic.outcomeOf(failed("GraphQL: API rate limit already exceeded for user ID 1.\n"))).toEqual({
      kind: "error",
      error: { kind: "rate-limit", resetAt: null },
    });
    expect(logic.outcomeOf(failed("HTTP 403: API rate limit exceeded; resets at 2026-12-09 18:00:00 UTC\n"))).toEqual({
      kind: "error",
      error: { kind: "rate-limit", resetAt: "2026-12-09 18:00:00 UTC" },
    });
  });

  it("reads a command stopped for taking too long", () => {
    expect(logic.outcomeOf(refusedRun("timed-out"))).toEqual({ kind: "error", error: { kind: "timed-out" } });
  });

  it("gives any other failure with the first line of stderr, or the reason of the refusal", () => {
    expect(logic.outcomeOf(failed("\nsomething broke\nmore\n", 2))).toEqual({ kind: "error", error: { kind: "other", detail: "something broke" } });
    expect(logic.outcomeOf(failed("", 2))).toEqual({ kind: "error", error: { kind: "other", detail: "gh exited with code 2" } });
    expect(logic.outcomeOf(refusedRun("program-not-exe", "the program is not an executable\ndetail"))).toEqual({
      kind: "error",
      error: { kind: "other", detail: "the program is not an executable" },
    });
    expect(logic.outcomeOf({ type: "result", commandId: "prs", exitCode: 0, stdout: "{}", stderr: "" })).toMatchObject({
      kind: "error",
      error: { kind: "other" },
    });
  });

  it("ignores a run already waiting, another command, another refusal and anything else", () => {
    for (const message of [
      refusedRun("already-running"),
      { ...result("list"), commandId: "other" },
      { type: "refused", request: "open", code: "address-outside-link", reason: "outside" },
      { type: "theme", theme: {} },
      null,
      "result",
    ]) {
      expect(logic.outcomeOf(message)).toEqual({ kind: "ignore" });
    }
  });
});

describe("GitHub widget: checks and authors", () => {
  /** A completed check run with `conclusion`. */
  const run = (conclusion: string, status = "COMPLETED") => ({ __typename: "CheckRun", status, conclusion });
  /** A status context in `state`. */
  const context = (state: string) => ({ __typename: "StatusContext", state });

  it("has no checks without an entry", () => {
    expect(logic.ciState([])).toBe("none");
    expect(logic.ciState(null)).toBe("none");
  });

  it("passes when every entry passed", () => {
    expect(logic.ciState([run("SUCCESS"), run("SKIPPED"), context("SUCCESS")])).toBe("passed");
  });

  it("fails on any failing conclusion or state, before a running one", () => {
    for (const conclusion of ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]) {
      expect(logic.ciState([run("", "IN_PROGRESS"), run(conclusion)]), conclusion).toBe("failed");
    }
    for (const state of ["FAILURE", "ERROR"]) {
      expect(logic.ciState([context("PENDING"), context(state)]), state).toBe("failed");
    }
  });

  it("runs while a check run is not completed or a status is pending or expected", () => {
    expect(logic.ciState([run("SUCCESS"), run("", "QUEUED")])).toBe("running");
    expect(logic.ciState([run("SUCCESS"), context("PENDING")])).toBe("running");
    expect(logic.ciState([context("EXPECTED")])).toBe("running");
  });

  it("writes the checks of a row", () => {
    expect((["passed", "failed", "running", "none"] as const).map((ci) => logic.ciText(ci))).toEqual([
      "checks passed",
      "checks failed",
      "checks running",
      "no checks",
    ]);
  });

  it("removes only the app prefix of an author", () => {
    expect(logic.authorName({ login: "app/dependabot" })).toBe("dependabot");
    expect(logic.authorName({ login: "octo-app/x" })).toBe("octo-app/x");
    expect(logic.authorName({ login: "someone" })).toBe("someone");
    expect(logic.authorName(null)).toBe("ghost");
  });

  it("leaves out an entry without a number, a title or an address", () => {
    const stdout = JSON.stringify([{ number: 1, title: "a" }, { title: "b", url: "https://github.com/example/repo/pull/2" }]);
    expect(logic.parsePrs(stdout)).toEqual([]);
    expect(logic.parsePrs("not json")).toBeNull();
  });
});

describe("GitHub widget: what it shows", () => {
  const listed = logic.nextView(logic.INITIAL_VIEW, logic.outcomeOf(result("list")));

  it("starts shown, without a list nor an error", () => {
    expect(logic.INITIAL_VIEW).toEqual({ hidden: false, prs: null, error: null });
  });

  it("keeps the last list under an error and clears the error with the next list", () => {
    const failing = logic.nextView(listed, logic.outcomeOf(result("offline")));
    expect(failing).toEqual({ hidden: false, prs: [PR], error: { kind: "offline" } });
    expect(logic.nextView(failing, logic.outcomeOf(result("list")))).toEqual(listed);
  });

  it("hides without an error and shows again only when a list comes back", () => {
    const hidden = logic.nextView(listed, logic.outcomeOf(result("signedOut")));
    expect(hidden).toMatchObject({ hidden: true, error: null });
    expect(logic.nextView(hidden, logic.outcomeOf(result("expired")))).toMatchObject({ hidden: true });
    expect(logic.nextView(hidden, logic.outcomeOf(result("empty")))).toMatchObject({ hidden: true });
    expect(logic.nextView(hidden, logic.outcomeOf(result("list")))).toEqual(listed);
  });

  it("leaves the view as it is for an ignored message", () => {
    expect(logic.nextView(listed, { kind: "ignore" })).toBe(listed);
  });

  it("says what to do for each error, the command to run for an expired session", () => {
    expect(logic.describeError({ kind: "expired" }).command).toBe("gh auth login");
    expect(logic.describeError({ kind: "offline" }).hint).toMatch(/connection/);
    expect(logic.describeError({ kind: "rate-limit", resetAt: null }).hint).toBe("Wait a while, then refresh.");
    expect(logic.describeError({ kind: "rate-limit", resetAt: "18:00 UTC" }).hint).toContain("18:00 UTC");
    expect(logic.describeError({ kind: "timed-out" }).title).toMatch(/too long/);
    expect(logic.describeError({ kind: "other", detail: "something broke" }).hint).toBe("something broke");
  });
});
