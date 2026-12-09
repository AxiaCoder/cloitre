import { convertFileSrc, invoke } from "@tauri-apps/api/core";

import { findProject } from "./project-selection";
import { listProjects, type ProjectList } from "./projects";
import {
  helloMessage,
  parseWidgetMessage,
  refused,
  type CloitreMessage,
  type RefusedMessage,
  type Theme,
} from "./widget-contract";

/** One probe of the test widget: what it tried, whether it was stopped, and the exact outcome. */
export interface ProbeResult {
  name: string;
  blocked: boolean;
  detail: string;
}

/** A row of the probe table, ready to show. */
export interface ProbeRow {
  name: string;
  verdict: "blocked" | "LEAK";
  detail: string;
  leaked: boolean;
}

/** The ids of the test widgets the panel shows, one column each. */
export const TEST_WIDGETS = ["probe-a", "probe-b"] as const;

/** The CSS custom properties of `:root` given to a widget as its theme. */
export const THEME_TOKENS = ["--ink-1", "--text", "--line", "--crit", "--font-mono"] as const;

/** When each widget last said it was alive, in milliseconds since the epoch, by widget id. */
export const lastAliveAt = new Map<string, number>();

/** How long a widget may stay silent after its `hello` or its last `alive`, in milliseconds, before it is declared frozen. */
export const FREEZE_TIMEOUT_MS = 5000;

/** How often the panel checks whether a widget is frozen, in milliseconds. */
const FREEZE_CHECK_INTERVAL_MS = 1000;

/** Watches the `alive` messages of one widget frame. */
export interface FreezeWatchdog {
  /** Starts watching from now: the frame has just been greeted with `hello`. Ends a freeze. */
  greeted: () => void;
  /** Notes an `alive` message received now. Ignored before the first `hello` and while frozen. */
  alive: () => void;
  /**
   * Whether the frame is declared frozen by this call: true once per freeze, when
   * the timeout has run out since the last `hello` or `alive`; false until the
   * next `greeted`.
   */
  check: () => boolean;
}

/**
 * A watchdog that declares a widget frame frozen when it stays silent for
 * `timeoutMs` milliseconds, as read on clock `now` (milliseconds). Nothing is
 * watched before the first `greeted`.
 */
export function freezeWatchdog(now: () => number, timeoutMs: number = FREEZE_TIMEOUT_MS): FreezeWatchdog {
  let lastSign: number | undefined;
  let frozen = false;
  return {
    greeted: () => {
      lastSign = now();
      frozen = false;
    },
    alive: () => {
      if (lastSign !== undefined && !frozen) {
        lastSign = now();
      }
    },
    check: () => {
      if (lastSign === undefined || frozen || now() - lastSign < timeoutMs) {
        return false;
      }
      frozen = true;
      return true;
    },
  };
}

/** Whether `value` is a probe result as the widget sends it. */
function isProbeResult(value: unknown): value is ProbeResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return typeof entry.name === "string" && typeof entry.blocked === "boolean" && typeof entry.detail === "string";
}

/**
 * The probe results carried by message data `data`, or `undefined` when the data
 * is not a `probes` report whose every entry is a well-formed result.
 */
export function parseProbeReport(data: unknown): ProbeResult[] | undefined {
  if (typeof data !== "object" || data === null) {
    return undefined;
  }
  const report = data as Record<string, unknown>;
  if (report.type !== "probes" || !Array.isArray(report.results)) {
    return undefined;
  }
  const results: unknown[] = report.results;
  return results.every(isProbeResult) ? results : undefined;
}

/** The table rows of `results`, in order; a probe that was not blocked is a leak. */
export function probeRows(results: readonly ProbeResult[]): ProbeRow[] {
  return results.map(({ name, blocked, detail }) => ({
    name,
    verdict: blocked ? "blocked" : "LEAK",
    detail,
    leaked: !blocked,
  }));
}

/**
 * The address of widget `widgetId`'s page under its own host, from `pageUrl`, the
 * address `convertFileSrc` gives for that page on the `widget` protocol:
 * `http://widget.localhost/…` on Windows becomes `http://widget.<id>.localhost/…`,
 * `widget://localhost/…` on macOS becomes `widget://<id>.localhost/…`.
 *
 * @throws {Error} when `pageUrl` has neither form.
 */
export function widgetUrl(widgetId: string, pageUrl: string): string {
  const match = /^(http:\/\/widget\.|widget:\/\/)localhost\//.exec(pageUrl);
  if (match === null) {
    throw new Error(`not a widget protocol address: ${pageUrl}`);
  }
  return `${match[1]}${widgetId}.localhost/${pageUrl.slice(match[0].length)}`;
}

/** The theme given to a widget: the value of each of `names` in `style`, trimmed. */
export function readTheme(
  style: Pick<CSSStyleDeclaration, "getPropertyValue">,
  names: readonly string[] = THEME_TOKENS,
): Theme {
  return Object.fromEntries(names.map((name) => [name, style.getPropertyValue(name).trim()]));
}

/** The folder of the project `list` selects, or an empty string when none is. */
export function selectedProjectPath(list: ProjectList): string {
  return findProject(list.projects, list.selected ?? undefined)?.path ?? "";
}

/**
 * What the panel does with a message received from a widget. `probes` is a
 * diagnostic of this test panel only, outside the widget contract: it is read
 * first. Any other message goes through the contract.
 */
export type RoutedMessage =
  | { kind: "probes"; results: ProbeResult[] }
  | { kind: "refused"; reply: RefusedMessage }
  | { kind: "request"; request: "run"; id: string }
  | { kind: "request"; request: "open"; id: string; url: string }
  | { kind: "alive" };

/** Decides what the panel does with message data `data` received from a widget. */
export function routeWidgetMessage(data: unknown): RoutedMessage {
  const results = parseProbeReport(data);
  if (results !== undefined) {
    return { kind: "probes", results };
  }
  const message = parseWidgetMessage(data);
  switch (message.type) {
    case "refused":
      return { kind: "refused", reply: message };
    case "run":
      return { kind: "request", request: "run", id: message.commandId };
    case "open":
      return { kind: "request", request: "open", id: message.linkId, url: message.url };
    case "alive":
      return { kind: "alive" };
  }
}

/** What handling a widget message may do. */
export interface WidgetMessageHandlers {
  /** Sends `message` back to the widget on its port. */
  reply: (message: CloitreMessage) => void;
  /** Asks Rust for request `request` of command or link `id`, with address `url` for `open`; rejects with the refusal reason. */
  request: (request: "run" | "open", id: string, url?: string) => Promise<unknown>;
  /** Shows the probe results of the test widget. */
  probes: (results: ProbeResult[]) => void;
  /** Notes that the widget is alive. */
  alive: () => void;
}

/**
 * Handles message data `data` received from a widget: shows probes, answers a
 * refused message with its refusal, forwards `run` and `open` to Rust and sends
 * its refusal back as `refused`, notes `alive`. Never rejects.
 */
export async function handleWidgetMessage(data: unknown, handlers: WidgetMessageHandlers): Promise<void> {
  const routed = routeWidgetMessage(data);
  switch (routed.kind) {
    case "probes":
      handlers.probes(routed.results);
      return;
    case "refused":
      handlers.reply(routed.reply);
      return;
    case "alive":
      handlers.alive();
      return;
    case "request":
      try {
        await (routed.request === "open"
          ? handlers.request(routed.request, routed.id, routed.url)
          : handlers.request(routed.request, routed.id));
      } catch (error: unknown) {
        handlers.reply(refused(routed.request, error instanceof Error ? error.message : String(error)));
      }
  }
}

/** Replaces the content of `table` with the rows of `results`, leaks in red. */
function renderTable(table: HTMLTableElement, results: readonly ProbeResult[]): void {
  table.replaceChildren();
  for (const row of probeRows(results)) {
    const line = table.insertRow();
    if (row.leaked) {
      line.style.color = "var(--crit)";
      line.style.background = "var(--crit-bg)";
    }
    for (const text of [row.name, row.verdict, row.detail]) {
      const cell = line.insertCell();
      cell.textContent = text;
      cell.style.padding = "var(--sp-1) var(--sp-3)";
      cell.style.verticalAlign = "top";
    }
  }
}

/**
 * A column of the panel: the sandboxed frame of widget `widgetId` under its own
 * host, when it was last alive, its freeze status and the table of what it
 * reported. Each frame is greeted with `hello` and a new port on its first load
 * only, so a frame that navigates itself gets no second port, and only that
 * port's messages are read. A frame silent for {@link FREEZE_TIMEOUT_MS} is
 * declared frozen: Rust terminates its renderer process, then the frame is
 * replaced by a new one. Watching stops when `signal` aborts.
 */
function frameColumn(widgetId: string, projectPath: string, signal: AbortSignal): HTMLElement {
  const column = document.createElement("section");
  column.style.flex = "1";
  column.style.minWidth = "0";
  column.style.overflow = "auto";
  const title = document.createElement("h3");
  title.textContent = `Widget ${widgetId}`;
  const status = document.createElement("p");
  const alive = document.createElement("p");
  alive.textContent = "Never alive";
  const health = document.createElement("p");
  health.textContent = "Not frozen";
  const table = document.createElement("table");
  table.style.fontFamily = "var(--font-mono)";
  table.style.fontSize = "12px";
  const watchdog = freezeWatchdog(() => Date.now());
  let frame: HTMLIFrameElement | undefined;
  let port: MessagePort | undefined;

  /** Shows a new frame of the widget in place of the current one, and greets it on its first load. */
  function loadFrame(): void {
    port?.close();
    port = undefined;
    const next = document.createElement("iframe");
    next.setAttribute("sandbox", "allow-scripts");
    next.style.width = "100%";
    next.style.height = "260px";
    next.style.border = "1px solid var(--line)";
    status.textContent = "Loading";
    next.addEventListener("load", () => {
      const channel = new MessageChannel();
      const handlers: WidgetMessageHandlers = {
        reply: (message) => {
          channel.port1.postMessage(message);
        },
        request: (request, id, url) => invoke("widget_request", { widgetId, kind: request, id, url }),
        probes: (results) => {
          const leaks = results.filter((entry) => !entry.blocked).length;
          status.textContent = `${String(results.length)} probes, ${String(leaks)} leaks`;
          renderTable(table, results);
        },
        alive: () => {
          const now = Date.now();
          watchdog.alive();
          lastAliveAt.set(widgetId, now);
          alive.textContent = `Last alive at ${new Date(now).toLocaleTimeString()}`;
        },
      };
      channel.port1.onmessage = (event: MessageEvent<unknown>) => {
        void handleWidgetMessage(event.data, handlers);
      };
      port = channel.port1;
      const theme = readTheme(getComputedStyle(document.documentElement));
      next.contentWindow?.postMessage(helloMessage(projectPath, theme), "*", [channel.port2]);
      watchdog.greeted();
      status.textContent = "Waiting for the probes";
    }, { once: true });
    next.src = widgetUrl(widgetId, convertFileSrc("index.html", "widget"));
    if (frame === undefined) {
      title.after(next);
    } else {
      frame.replaceWith(next);
    }
    frame = next;
  }

  /** Asks Rust to terminate the frozen widget's renderer process, shows the outcome, then reloads the frame. */
  async function recover(): Promise<void> {
    health.textContent = "Frozen, recovering";
    try {
      await invoke("widget_recover", { widgetId });
      health.textContent = `Recovered at ${new Date().toLocaleTimeString()}`;
    } catch (error: unknown) {
      health.textContent = `Recovery refused: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (!signal.aborted) {
      loadFrame();
    }
  }

  column.append(title, status, alive, health, table);
  loadFrame();
  const timer = setInterval(() => {
    if (watchdog.check()) {
      void recover();
    }
  }, FREEZE_CHECK_INTERVAL_MS);
  signal.addEventListener("abort", () => {
    clearInterval(timer);
    port?.close();
  }, { once: true });
  return column;
}

/** The folder of the project Rust selects, or an empty string when there is none or the list fails. */
async function loadProjectPath(): Promise<string> {
  try {
    return selectedProjectPath(await listProjects());
  } catch {
    return "";
  }
}

/** Opens the panel along the right half of the window, one test widget column per widget, and a button that closes it. Does nothing while it is open. */
async function openPanel(): Promise<void> {
  if (document.querySelector('[aria-label="Widget test"]') !== null) {
    return;
  }
  const panel = document.createElement("div");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Widget test");
  panel.style.position = "fixed";
  panel.style.top = "var(--sp-4)";
  panel.style.right = "var(--sp-4)";
  panel.style.bottom = "var(--sp-4)";
  panel.style.width = "50%";
  panel.style.overflow = "auto";
  panel.style.zIndex = "1000";
  panel.style.display = "flex";
  panel.style.flexDirection = "column";
  panel.style.gap = "var(--sp-4)";
  panel.style.padding = "var(--sp-5)";
  panel.style.background = "var(--ink-1)";
  panel.style.border = "1px solid var(--line)";
  panel.style.color = "var(--text)";
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "Close";
  close.style.alignSelf = "flex-end";
  const watching = new AbortController();
  close.addEventListener("click", () => {
    watching.abort();
    panel.remove();
  });
  const columns = document.createElement("div");
  columns.style.display = "flex";
  columns.style.flexDirection = "column";
  columns.style.gap = "var(--sp-5)";
  columns.style.flex = "1";
  columns.style.minHeight = "0";
  panel.append(close, columns);
  document.body.append(panel);
  const projectPath = await loadProjectPath();
  if (watching.signal.aborted) {
    return;
  }
  columns.append(...TEST_WIDGETS.map((widgetId) => frameColumn(widgetId, projectPath, watching.signal)));
}

/** Adds the « Widget test » button to developer toolbar `controls`. Development builds only. */
export function mountWidgetFrame(controls: HTMLElement): void {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Widget test";
  button.addEventListener("click", () => {
    void openPanel();
  });
  controls.append(button);
}
