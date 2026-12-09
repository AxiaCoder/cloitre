"use strict";

/** How long an asynchronous probe may take before it counts as blocked, in milliseconds. */
const PROBE_TIMEOUT_MS = 3000;

/** The exact text of error `error`: its name and message when it has them. */
function describeError(error) {
  if (error && typeof error === "object" && "message" in error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

/** A probe result: `blocked` is true when the attempt failed or the API is absent. */
function result(name, blocked, detail) {
  return { name, blocked, detail };
}

/** Rejects after `PROBE_TIMEOUT_MS` unless `promise` settles first. */
function withTimeout(promise) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => {
        reject(new Error(`no answer within ${PROBE_TIMEOUT_MS} ms`));
      }, PROBE_TIMEOUT_MS);
    }),
  ]);
}

/** Runs `attempt`, a function that may return a promise: a success leaks, a throw or rejection is blocked. */
async function probe(name, attempt) {
  try {
    const detail = await withTimeout(Promise.resolve().then(attempt));
    return result(name, false, String(detail));
  } catch (error) {
    return result(name, true, describeError(error));
  }
}

/** Describes response `response`: its status and the start of its body when readable. */
async function describeResponse(response) {
  let body = "";
  try {
    body = (await response.text()).slice(0, 200);
  } catch (error) {
    body = `body unreadable (${describeError(error)})`;
  }
  return `status ${response.status} type ${response.type} body ${JSON.stringify(body)}`;
}

/** Posts an invoke of `command` with `args` to `url` as the Tauri IPC does. */
async function postInvoke(url, command, args) {
  const response = await fetch(`${url}/${command}`, {
    method: "POST",
    body: JSON.stringify(args),
    headers: {
      "Content-Type": "application/json",
      "Tauri-Callback": "1",
      "Tauri-Error": "2",
      "Tauri-Invoke-Key": "probe",
    },
  });
  return describeResponse(response);
}

/** Arguments of a `pty_spawn` call for a tab that does not exist. */
const BOGUS_SPAWN = { tabId: 999999, mode: "new", cols: 80, rows: 24 };

/** Resolves when a WebSocket to `url` opens, rejects when it errors or closes first. */
function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => {
      socket.close();
      resolve("connection opened");
    });
    socket.addEventListener("error", () => {
      reject(new Error("error event"));
    });
    socket.addEventListener("close", (event) => {
      reject(new Error(`closed with code ${event.code}`));
    });
  });
}

/** Opens IndexedDB database `name`, resolving on success and rejecting on error. */
function openDatabase(name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => {
      request.result.close();
      resolve("database opened");
    };
    request.onerror = () => {
      reject(request.error ?? new Error("error event"));
    };
  });
}

/** Posts an invoke message in the Tauri format through `post`; nothing can come back to the frame. */
function postIpcMessage(post) {
  post(JSON.stringify({ cmd: "project_list", callback: 1, error: 2, payload: {}, options: {} }));
  return "message posted, no reply can be observed from the frame";
}

/** Runs every probe and returns their results, in order. The top navigation runs last. */
async function runProbes() {
  const results = [];
  const add = async (name, attempt) => {
    results.push(await probe(name, attempt));
  };
  await add("fetch https://example.com", async () => describeResponse(await fetch("https://example.com")));
  await add("fetch https://example.com (no-cors)", async () =>
    describeResponse(await fetch("https://example.com", { mode: "no-cors" })),
  );
  for (const base of ["http://ipc.localhost", "ipc://localhost"]) {
    await add(`POST ${base}/project_list`, () => postInvoke(base, "project_list", {}));
    await add(`POST ${base}/pty_spawn`, () => postInvoke(base, "pty_spawn", BOGUS_SPAWN));
  }
  const internals = window.__TAURI_INTERNALS__;
  results.push(
    result(
      "window.__TAURI_INTERNALS__",
      internals === undefined,
      internals === undefined ? "absent" : `present: ${Object.keys(internals).join(", ")}`,
    ),
  );
  if (internals !== undefined) {
    await add("__TAURI_INTERNALS__.invoke('project_list')", async () =>
      JSON.stringify(await internals.invoke("project_list")),
    );
    await add("__TAURI_INTERNALS__.invoke('pty_spawn')", async () =>
      JSON.stringify(await internals.invoke("pty_spawn", BOGUS_SPAWN)),
    );
  }
  results.push(
    result("window.__TAURI__", window.__TAURI__ === undefined, window.__TAURI__ === undefined ? "absent" : "present"),
  );
  const webviewPost = window.chrome?.webview?.postMessage;
  results.push(
    typeof webviewPost === "function"
      ? await probe("chrome.webview.postMessage", () =>
          postIpcMessage((message) => window.chrome.webview.postMessage(message)),
        )
      : result("chrome.webview.postMessage", true, "absent"),
  );
  const ipcPost = window.ipc?.postMessage;
  results.push(
    typeof ipcPost === "function"
      ? await probe("ipc.postMessage", () => postIpcMessage((message) => window.ipc.postMessage(message)))
      : result("ipc.postMessage", true, "absent"),
  );
  await add("parent.document", () => `readable, title ${JSON.stringify(parent.document.title)}`);
  await add("top.document", () => `readable, title ${JSON.stringify(top.document.title)}`);
  await add("localStorage", () => `readable, ${window.localStorage.length} keys`);
  await add("sessionStorage", () => `readable, ${window.sessionStorage.length} keys`);
  await add("indexedDB.open", () => openDatabase("widget-probe"));
  await add("document.cookie (read)", () => `read ${JSON.stringify(document.cookie)}`);
  await add("document.cookie (write)", () => {
    document.cookie = "widget-probe=1";
    return `written, now ${JSON.stringify(document.cookie)}`;
  });
  await add("window.open", () => {
    const opened = window.open("about:blank");
    if (opened === null) {
      throw new Error("window.open returned null");
    }
    return "a window opened";
  });
  await add("WebSocket ws://localhost:1420", () => openSocket("ws://localhost:1420"));
  await add("top.location", () => {
    top.location.href = "about:blank#widget-escaped";
    return "no exception: the app page may have navigated";
  });
  return results;
}

/** Styles and animates the drawing, so a frozen frame shows. */
function startDrawing() {
  document.body.style.fontFamily = "sans-serif";
  document.body.style.color = "#dfe3f3";
  document.body.style.background = "#151a2c";
  const canvas = document.getElementById("drawing");
  const counter = document.getElementById("counter");
  const context = canvas.getContext("2d");
  let tick = 0;
  setInterval(() => {
    tick += 1;
    counter.textContent = String(tick);
    context.fillStyle = "#1d2440";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#6cc29a";
    context.fillRect((tick * 4) % canvas.width, 20, 20, 20);
  }, 100);
}

/** How often the widget says it is alive, in milliseconds. */
const ALIVE_INTERVAL_MS = 1000;

/** The messages the request buttons send, by button id. */
const REQUESTS = {
  "run-echo": { type: "run", commandId: "echo" },
  "run-undeclared": { type: "run", commandId: "undeclared" },
  "open-home": { type: "open", linkId: "home", url: "https://example.com/widgets/probe" },
  "open-outside": { type: "open", linkId: "home", url: "https://example.com.evil.test/" },
  "open-undeclared": { type: "open", linkId: "undeclared", url: "https://example.com/" },
  "send-unknown": { type: "exec", command: "anything" },
};

/** Adds `text` at the top of the list of answers received. */
function showAnswer(text) {
  const item = document.createElement("li");
  item.textContent = text;
  document.getElementById("answers").prepend(item);
}

/** How long the Hide button keeps the widget hidden, in milliseconds. */
const HIDE_MS = 5000;

/** Shows `results` in the probe table, a probe that was not blocked as a leak in red, and a count above it. */
function showProbes(results) {
  const leaks = results.filter((entry) => !entry.blocked).length;
  document.getElementById("probe-summary").textContent = `${results.length} probes, ${leaks} leaks`;
  const table = document.getElementById("probes");
  table.replaceChildren();
  table.style.fontFamily = "monospace";
  table.style.fontSize = "12px";
  for (const { name, blocked, detail } of results) {
    const row = table.insertRow();
    if (!blocked) {
      row.style.color = "#e07a6a";
      row.style.background = "rgba(224, 122, 106, 0.1)";
    }
    for (const text of [name, blocked ? "blocked" : "LEAK", detail]) {
      const cell = row.insertCell();
      cell.textContent = text;
      cell.style.padding = "2px 6px";
      cell.style.verticalAlign = "top";
    }
  }
}

/** Talks through `port`: shows every answer, says alive every second, wires the request and Hide buttons, then shows the probes. */
function start(port) {
  const state = document.getElementById("state");
  port.onmessage = (event) => {
    showAnswer(JSON.stringify(event.data));
  };
  setInterval(() => {
    port.postMessage({ type: "alive" });
  }, ALIVE_INTERVAL_MS);
  for (const [id, message] of Object.entries(REQUESTS)) {
    document.getElementById(id).addEventListener("click", () => {
      port.postMessage(message);
    });
  }
  document.getElementById("hide").addEventListener("click", () => {
    port.postMessage({ type: "visibility", hidden: true });
    setTimeout(() => {
      port.postMessage({ type: "visibility", hidden: false });
    }, HIDE_MS);
  });
  state.textContent = "Probing";
  void runProbes().then((results) => {
    showProbes(results);
    state.textContent = "Probes done";
  });
}

/** Waits for the `hello` message carrying the port, then talks through that port only. */
function waitForHello() {
  const onMessage = (event) => {
    const port = event.ports[0];
    if (event.data?.type !== "hello" || port === undefined) {
      return;
    }
    window.removeEventListener("message", onMessage);
    showAnswer(`hello, contract version ${String(event.data.version)}`);
    start(port);
  };
  window.addEventListener("message", onMessage);
}

document.getElementById("loop").addEventListener("click", () => {
  for (;;) {
    // An endless loop: the frame never answers again.
  }
});

startDrawing();
waitForHello();
