"use strict";

/** How often the widget says it is alive, in milliseconds. */
const ALIVE_INTERVAL_MS = 1000;

/** How often the list is refreshed on its own, in milliseconds. */
const REFRESH_INTERVAL_MS = 2 * 60 * 1000;

/** How long after a series ended without an answer from gh a new one is tried, in milliseconds. */
const SHORT_RETRY_MS = 5 * 1000;

/** The link id of GitHub in the manifest. */
const GITHUB_LINK = "github";

/** Sets each theme token of `theme` whose name is a CSS custom property on the root element. */
function applyTheme(theme) {
  if (theme === null || typeof theme !== "object") {
    return;
  }
  for (const [name, value] of Object.entries(theme)) {
    if (name.startsWith("--") && typeof value === "string") {
      document.documentElement.style.setProperty(name, value);
    }
  }
}

/** Builds the row of pull request `pr`: its title, then its repository, number and reason; a click asks to open it. */
function prRow(pr, port) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = `pr pr-${pr.reason}`;
  const title = document.createElement("span");
  title.className = "pr-title";
  title.textContent = pr.title;
  const meta = document.createElement("span");
  meta.className = "pr-meta";
  meta.textContent = `${pr.repository} #${String(pr.number)} · ${GithubInbox.reasonText(pr.reason)}`;
  const text = document.createElement("span");
  text.className = "pr-text";
  text.append(title, meta);
  row.append(text);
  row.addEventListener("click", () => {
    port.postMessage({ type: "open", linkId: GITHUB_LINK, url: pr.url });
  });
  return row;
}

/** Draws `view`: its error with what to do, then its list, or a waiting line before the first list. */
function render(view, port) {
  const error = document.getElementById("error");
  error.replaceChildren();
  error.hidden = view.error === null;
  if (view.error !== null) {
    const { title, hint, command } = GithubInbox.describeError(view.error);
    const heading = document.createElement("p");
    heading.className = "error-title";
    heading.textContent = title;
    const advice = document.createElement("p");
    advice.textContent = hint;
    error.append(heading, advice);
    if (command !== null) {
      const code = document.createElement("code");
      code.textContent = command;
      error.append(code);
    }
  }
  const list = document.getElementById("list");
  list.replaceChildren(...(view.prs ?? []).map((pr) => prRow(pr, port)));
  document.getElementById("waiting").hidden = view.prs !== null || view.error !== null;
}

/**
 * Talks through `port`: says alive every second, starts a series of commands
 * now, every 2 minutes and on Refresh unless one is under way, and 5 seconds
 * after one ended without an answer from gh (a run refused as already running
 * or with no project), asks for each command once the previous one answered,
 * and draws every outcome.
 */
function start(port) {
  let view = GithubInbox.INITIAL_VIEW;
  let series = null;
  const refresh = () => {
    if (series !== null) {
      return;
    }
    series = GithubInbox.startSeries();
    port.postMessage({ type: "run", commandId: GithubInbox.awaited(series) });
  };
  port.onmessage = (event) => {
    if (event.data?.type === "theme") {
      applyTheme(event.data.theme);
      return;
    }
    const { series: after, run, outcome } = GithubInbox.step(series, event.data);
    series = after;
    if (GithubInbox.retriesSoon(event.data)) {
      setTimeout(refresh, SHORT_RETRY_MS);
    }
    if (run !== null) {
      port.postMessage({ type: "run", commandId: run });
    }
    if (outcome.kind === "ignore") {
      return;
    }
    const next = GithubInbox.nextView(view, outcome);
    if (next.hidden !== view.hidden) {
      port.postMessage({ type: "visibility", hidden: next.hidden });
    }
    view = next;
    render(view, port);
  };
  setInterval(() => {
    port.postMessage({ type: "alive" });
  }, ALIVE_INTERVAL_MS);
  setInterval(refresh, REFRESH_INTERVAL_MS);
  document.getElementById("refresh").addEventListener("click", refresh);
  refresh();
}

/** Waits for the `hello` message carrying the port, then talks through that port only. */
function waitForHello() {
  const onMessage = (event) => {
    const port = event.ports[0];
    if (event.data?.type !== "hello" || port === undefined) {
      return;
    }
    window.removeEventListener("message", onMessage);
    applyTheme(event.data.theme);
    start(port);
  };
  window.addEventListener("message", onMessage);
}

waitForHello();
