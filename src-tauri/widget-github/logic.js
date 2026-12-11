"use strict";

/**
 * The pure logic of the GitHub widget: reads what `gh pr list` answered and
 * decides what the widget shows. No DOM, no port. A classic script: it defines
 * the global `GithubPrs`, read by `widget.js` loaded after it.
 */
const GithubPrs = (() => {
  /** The command id of `gh pr list` in the manifest. */
  const PRS_COMMAND = "prs";

  /** Check run conclusions that make a pull request's checks fail. */
  const FAILING_CONCLUSIONS = ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];

  /** Status context states that make a pull request's checks fail. */
  const FAILING_STATES = ["FAILURE", "ERROR"];

  /** Status context states of checks still running. */
  const RUNNING_STATES = ["PENDING", "EXPECTED"];

  /**
   * The checks state of a pull request from its `statusCheckRollup`: `failed`
   * when one entry fails, else `running` when one still runs, else `passed`;
   * `none` when there is no entry. An entry is a `CheckRun` (`status`,
   * `conclusion`) or a `StatusContext` (`state`).
   */
  function ciState(rollup) {
    if (!Array.isArray(rollup) || rollup.length === 0) {
      return "none";
    }
    let running = false;
    for (const entry of rollup) {
      if (entry === null || typeof entry !== "object") {
        continue;
      }
      if (entry.__typename === "StatusContext") {
        if (FAILING_STATES.includes(entry.state)) {
          return "failed";
        }
        running ||= RUNNING_STATES.includes(entry.state);
      } else {
        if (FAILING_CONCLUSIONS.includes(entry.conclusion)) {
          return "failed";
        }
        running ||= entry.status !== "COMPLETED";
      }
    }
    return running ? "running" : "passed";
  }

  /** The text shown for checks state `ci`. */
  function ciText(ci) {
    return ci === "none" ? "no checks" : `checks ${ci}`;
  }

  /** The login of `author` without the `app/` prefix of a GitHub App; `ghost` when there is none. */
  function authorName(author) {
    const login = author !== null && typeof author === "object" ? author.login : undefined;
    if (typeof login !== "string" || login === "") {
      return "ghost";
    }
    return login.startsWith("app/") ? login.slice("app/".length) : login;
  }

  /**
   * The pull requests of the JSON `stdout` of `gh pr list`, each
   * `{ number, title, author, url, ci }`; entries without a number, a title or
   * an address are left out. `null` when `stdout` is not a JSON array.
   */
  function parsePrs(stdout) {
    let entries;
    try {
      entries = JSON.parse(stdout);
    } catch {
      return null;
    }
    if (!Array.isArray(entries)) {
      return null;
    }
    const prs = [];
    for (const entry of entries) {
      if (
        entry === null ||
        typeof entry !== "object" ||
        typeof entry.number !== "number" ||
        typeof entry.title !== "string" ||
        typeof entry.url !== "string"
      ) {
        continue;
      }
      prs.push({
        number: entry.number,
        title: entry.title,
        author: authorName(entry.author),
        url: entry.url,
        ci: ciState(entry.statusCheckRollup),
      });
    }
    return prs;
  }

  /** The first non-blank line of `text`, trimmed; `""` when there is none. */
  function firstLine(text) {
    return (
      String(text)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line !== "") ?? ""
    );
  }

  /** Whether `stderr` says the folder has no GitHub remote: no repository, no remote, or none on GitHub. */
  function hasNoGithubRemote(stderr) {
    return (
      stderr.includes("not a git repository") ||
      stderr.includes("no git remotes found") ||
      stderr.includes("point to a known GitHub host")
    );
  }

  /** The reset time `stderr` gives for a rate limit, or `null` when it gives none. */
  function rateLimitReset(stderr) {
    const match = /resets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z| ?UTC)?)/i.exec(stderr);
    return match === null ? null : match[1];
  }

  /** The error, or the hidden outcome, of a `gh pr list` that exited with `exitCode` and `stderr`. */
  function failureOutcome(exitCode, stderr) {
    if (hasNoGithubRemote(stderr)) {
      return { kind: "hidden" };
    }
    if (stderr.includes("error connecting to api.github.com") || stderr.includes("dial tcp") || stderr.includes("connectex")) {
      return { kind: "error", error: { kind: "offline" } };
    }
    if (stderr.includes("HTTP 401") || stderr.includes("Bad credentials")) {
      return { kind: "error", error: { kind: "expired" } };
    }
    if (exitCode === 4 || stderr.includes("To get started with GitHub CLI")) {
      return { kind: "hidden" };
    }
    if (/rate limit (already )?exceeded/i.test(stderr)) {
      return { kind: "error", error: { kind: "rate-limit", resetAt: rateLimitReset(stderr) } };
    }
    return { kind: "error", error: { kind: "other", detail: firstLine(stderr) || `gh exited with code ${String(exitCode)}` } };
  }

  /**
   * What a message received on the port means for the list: `{ kind: "list", prs }`
   * for a non-empty list, `{ kind: "hidden" }` when the widget has nothing to
   * show (no `gh`, no project shown, no GitHub remote, signed out, no open pull request),
   * `{ kind: "error", error }` for a failure to show, `{ kind: "ignore" }` for
   * anything else (another command, a refusal of another request, a run
   * already waiting).
   */
  function outcomeOf(message) {
    if (message === null || typeof message !== "object") {
      return { kind: "ignore" };
    }
    if (message.type === "result" && message.commandId === PRS_COMMAND) {
      const stderr = String(message.stderr ?? "");
      if (message.exitCode !== 0) {
        return failureOutcome(message.exitCode, stderr);
      }
      const prs = parsePrs(message.stdout);
      if (prs === null) {
        return { kind: "error", error: { kind: "other", detail: "gh answered something that is not a list of pull requests" } };
      }
      return prs.length === 0 ? { kind: "hidden" } : { kind: "list", prs };
    }
    if (message.type === "refused" && message.request === "run") {
      switch (message.code) {
        case "already-running":
          return { kind: "ignore" };
        case "program-not-found":
        case "no-project":
          return { kind: "hidden" };
        case "timed-out":
          return { kind: "error", error: { kind: "timed-out" } };
        default:
          return { kind: "error", error: { kind: "other", detail: firstLine(message.reason) || message.code } };
      }
    }
    return { kind: "ignore" };
  }

  /** The view before any answer: shown, no list yet, no error. */
  const INITIAL_VIEW = Object.freeze({ hidden: false, prs: null, error: null });

  /**
   * The view after `outcome`, from view `view` (`{ hidden, prs, error }`). A
   * list replaces the last one, clears the error and shows the widget; hidden
   * hides it and clears the error; an error is shown above the last list,
   * which is kept. A hidden widget stays hidden until a list comes back.
   */
  function nextView(view, outcome) {
    switch (outcome.kind) {
      case "list":
        return { hidden: false, prs: outcome.prs, error: null };
      case "hidden":
        return { hidden: true, prs: view.prs, error: null };
      case "error":
        return { hidden: view.hidden, prs: view.prs, error: outcome.error };
      default:
        return view;
    }
  }

  /**
   * What the widget says about `error`: a `title`, a `hint` saying what to do,
   * and a `command` to run in a terminal, or `null`.
   */
  function describeError(error) {
    switch (error.kind) {
      case "offline":
        return { title: "GitHub is out of reach", hint: "Check your connection, then refresh.", command: null };
      case "expired":
        return { title: "Your GitHub session has expired", hint: "Sign in again by running this in a terminal:", command: "gh auth login" };
      case "rate-limit":
        return {
          title: "GitHub API rate limit reached",
          hint: error.resetAt === null ? "Wait a while, then refresh." : `Wait until ${error.resetAt}, then refresh.`,
          command: null,
        };
      case "timed-out":
        return { title: "GitHub took too long to answer", hint: "Refresh to try again.", command: null };
      default:
        return { title: "Could not load the pull requests", hint: error.detail, command: null };
    }
  }

  return Object.freeze({ PRS_COMMAND, INITIAL_VIEW, ciState, ciText, authorName, parsePrs, outcomeOf, nextView, describeError });
})();
