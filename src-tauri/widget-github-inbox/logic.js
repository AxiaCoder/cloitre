"use strict";

/**
 * The pure logic of the GitHub inbox widget: runs its three `gh` commands one
 * after the other, merges what they answered and decides what the widget
 * shows. No DOM, no port. A classic script: it defines the global
 * `GithubInbox`, read by `widget.js` loaded after it.
 */
const GithubInbox = (() => {
  /** The command id of `gh search prs --involves @me` in the manifest. */
  const INBOX_COMMAND = "inbox";

  /** The command id of `gh search prs --review-requested @me` in the manifest. */
  const REVIEW_COMMAND = "review";

  /** The command id of `gh api user --jq .login` in the manifest. */
  const LOGIN_COMMAND = "login";

  /** The commands of a series, in the order they run: one at a time, since Rust runs one command per widget. */
  const SERIES_COMMANDS = Object.freeze([LOGIN_COMMAND, REVIEW_COMMAND, INBOX_COMMAND]);

  /** The text shown for each reason. */
  const REASON_TEXTS = Object.freeze({
    review: "review requested",
    author: "author",
    assigned: "assigned",
    involved: "involved",
  });

  /** The text shown for reason `reason`. */
  function reasonText(reason) {
    return REASON_TEXTS[reason] ?? REASON_TEXTS.involved;
  }

  /** The logins of `users`, an array of `{ login }`; an empty array when it is not one. */
  function loginsOf(users) {
    if (!Array.isArray(users)) {
      return [];
    }
    return users.filter((user) => user !== null && typeof user === "object" && typeof user.login === "string").map((user) => user.login);
  }

  /**
   * The pull requests of the JSON `stdout` of `gh search prs`, each
   * `{ number, title, repository, url, author, assignees }`, `repository` being
   * `owner/name` and `author` a login or `null`; entries without a number, a
   * title or an address are left out. `null` when `stdout` is not a JSON array.
   */
  function parseSearch(stdout) {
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
      const repository = entry.repository !== null && typeof entry.repository === "object" ? entry.repository.nameWithOwner : undefined;
      const author = entry.author !== null && typeof entry.author === "object" ? entry.author.login : undefined;
      prs.push({
        number: entry.number,
        title: entry.title,
        repository: typeof repository === "string" ? repository : "",
        url: entry.url,
        author: typeof author === "string" ? author : null,
        assignees: loginsOf(entry.assignees),
      });
    }
    return prs;
  }

  /**
   * The rows of the widget from the pull requests waiting for the user's
   * review `review`, those involving the user `inbox` and the user's `login`:
   * one row `{ number, title, repository, url, reason }` per address, those
   * waiting for a review first, then the others in the order of `inbox`.
   */
  function mergePrs(review, inbox, login) {
    const rows = [];
    const seen = new Set();
    for (const pr of review) {
      if (!seen.has(pr.url)) {
        seen.add(pr.url);
        rows.push({ number: pr.number, title: pr.title, repository: pr.repository, url: pr.url, reason: "review" });
      }
    }
    for (const pr of inbox) {
      if (seen.has(pr.url)) {
        continue;
      }
      seen.add(pr.url);
      let reason = "involved";
      if (pr.author === login) {
        reason = "author";
      } else if (pr.assignees.includes(login)) {
        reason = "assigned";
      }
      rows.push({ number: pr.number, title: pr.title, repository: pr.repository, url: pr.url, reason });
    }
    return rows;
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

  /** The reset time `stderr` gives for a rate limit, or `null` when it gives none. */
  function rateLimitReset(stderr) {
    const match = /resets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z| ?UTC)?)/i.exec(stderr);
    return match === null ? null : match[1];
  }

  /** The error, or the hidden outcome, of a `gh` command that exited with `exitCode` and `stderr`. */
  function failureOutcome(exitCode, stderr) {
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

  /** The refusal codes of a `run` that end a series without an answer from `gh`, so a new one is tried again shortly. */
  const RETRIED_REFUSALS = Object.freeze(["already-running", "no-project"]);

  /** What a refusal of a `run` with `code` and `reason` means for the list. */
  function refusalOutcome(code, reason) {
    switch (code) {
      case "already-running":
        return { kind: "ignore" };
      case "program-not-found":
      case "no-project":
        return { kind: "hidden" };
      case "timed-out":
        return { kind: "error", error: { kind: "timed-out" } };
      default:
        return { kind: "error", error: { kind: "other", detail: firstLine(reason) || code } };
    }
  }

  /** The answer of a successful `commandId` read from `stdout`, or `null` when it cannot be read. */
  function readAnswer(commandId, stdout) {
    if (commandId === LOGIN_COMMAND) {
      const login = String(stdout ?? "").trim();
      return login === "" ? null : login;
    }
    return parseSearch(stdout);
  }

  /** The error of an answer of `commandId` that could not be read. */
  function unreadable(commandId) {
    const detail = commandId === LOGIN_COMMAND ? "gh did not give the signed-in login" : "gh answered something that is not a list of pull requests";
    return { kind: "error", error: { kind: "other", detail } };
  }

  /**
   * Whether message `message` received on the port ends a series without an
   * answer from `gh` (a `run` refused as `already-running` or `no-project`),
   * after which a new series is tried again shortly instead of in 2 minutes.
   */
  function retriesSoon(message) {
    return message !== null && typeof message === "object" && message.type === "refused" && message.request === "run" && RETRIED_REFUSALS.includes(message.code);
  }

  /** A new series: nothing answered yet, the first command to run. */
  function startSeries() {
    return { index: 0, answers: {} };
  }

  /** The command id series `series` waits for. */
  function awaited(series) {
    return SERIES_COMMANDS[series.index];
  }

  /**
   * What message `message` received on the port does to series `series`
   * (`null` when none runs): `{ series, run, outcome }`, `series` the series
   * after it (`null` once it ended), `run` the command id to ask for next or
   * `null`, `outcome` what it means for the list. The outcome is `list` with
   * the merged rows or `hidden` when no pull request waits, once the last
   * command answered; `hidden` or `error` as soon as one command fails, which
   * ends the series; `ignore` for an answer the series does not wait for and
   * anything else. A `run` refused as `already-running` ends the series with
   * `ignore`: the command running is not one this series asked for.
   */
  function step(series, message) {
    const unchanged = { series, run: null, outcome: { kind: "ignore" } };
    if (message === null || typeof message !== "object") {
      return unchanged;
    }
    if (message.type === "refused" && message.request === "run") {
      const outcome = refusalOutcome(message.code, String(message.reason ?? ""));
      return { series: null, run: null, outcome };
    }
    if (message.type !== "result" || series === null || message.commandId !== awaited(series)) {
      return unchanged;
    }
    if (message.exitCode !== 0) {
      return { series: null, run: null, outcome: failureOutcome(message.exitCode, String(message.stderr ?? "")) };
    }
    const answer = readAnswer(message.commandId, message.stdout);
    if (answer === null) {
      return { series: null, run: null, outcome: unreadable(message.commandId) };
    }
    const next = { index: series.index + 1, answers: { ...series.answers, [message.commandId]: answer } };
    if (next.index < SERIES_COMMANDS.length) {
      return { series: next, run: awaited(next), outcome: { kind: "ignore" } };
    }
    const prs = mergePrs(next.answers[REVIEW_COMMAND], next.answers[INBOX_COMMAND], next.answers[LOGIN_COMMAND]);
    return { series: null, run: null, outcome: prs.length === 0 ? { kind: "hidden" } : { kind: "list", prs } };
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

  return Object.freeze({
    INBOX_COMMAND,
    REVIEW_COMMAND,
    LOGIN_COMMAND,
    SERIES_COMMANDS,
    INITIAL_VIEW,
    reasonText,
    parseSearch,
    mergePrs,
    retriesSoon,
    startSeries,
    awaited,
    step,
    nextView,
    describeError,
  });
})();
