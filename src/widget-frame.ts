import { convertFileSrc, invoke } from "@tauri-apps/api/core";

import {
  helloMessage,
  parseWidgetMessage,
  refused,
  resultMessage,
  type CloitreMessage,
  type RefusedMessage,
  type Theme,
} from "./widget-contract";

/** The CSS custom properties of `:root` given to a widget as its theme. */
export const THEME_TOKENS = ["--ink-1", "--text", "--line", "--crit", "--font-mono"] as const;

/** How long a widget may stay silent after its frame starts loading, its `hello` or its last `alive`, in milliseconds, before it is declared frozen. */
export const FREEZE_TIMEOUT_MS = 5000;

/** How often the panel checks whether a widget is frozen, in milliseconds. */
const FREEZE_CHECK_INTERVAL_MS = 1000;

/** Watches the `alive` messages of one widget frame. */
export interface FreezeWatchdog {
  /** Starts watching from now: a frame has just started loading, or has just been greeted with `hello`. Ends a freeze. */
  greeted: () => void;
  /** Notes an `alive` message received now. Ignored before the first `greeted` and while frozen. */
  alive: () => void;
  /**
   * Starts counting the timeout again from now, without ending a freeze: the
   * silence before now does not count. Ignored before the first `greeted` and
   * while frozen.
   */
  resume: () => void;
  /**
   * Whether the frame is declared frozen by this call: true once per freeze, when
   * the timeout has run out since the last `greeted` or `alive`; false until the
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
  const restart = (): void => {
    if (lastSign !== undefined && !frozen) {
      lastSign = now();
    }
  };
  return {
    greeted: () => {
      lastSign = now();
      frozen = false;
    },
    alive: restart,
    resume: restart,
    check: () => {
      if (lastSign === undefined || frozen || now() - lastSign < timeoutMs) {
        return false;
      }
      frozen = true;
      return true;
    },
  };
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

/**
 * The address of file `path` of widget `widgetId` under the widget's own host,
 * each segment of `path` percent-encoded: `http://widget.<id>.localhost/<path>`
 * on Windows, `widget://<id>.localhost/<path>` on macOS.
 */
export function widgetFileUrl(widgetId: string, path: string): string {
  return widgetUrl(widgetId, convertFileSrc("", "widget")) + path.split("/").map(encodeURIComponent).join("/");
}

/** The theme given to a widget: the value of each of `names` in `style`, trimmed. */
export function readTheme(
  style: Pick<CSSStyleDeclaration, "getPropertyValue">,
  names: readonly string[] = THEME_TOKENS,
): Theme {
  return Object.fromEntries(names.map((name) => [name, style.getPropertyValue(name).trim()]));
}

/** What the panel does with a message received from a widget, as the contract reads it. */
export type RoutedMessage =
  | { kind: "refused"; reply: RefusedMessage }
  | { kind: "request"; request: "run"; id: string }
  | { kind: "request"; request: "open"; id: string; url: string }
  | { kind: "alive" }
  | { kind: "visibility"; hidden: boolean };

/** Decides what the panel does with message data `data` received from a widget. */
export function routeWidgetMessage(data: unknown): RoutedMessage {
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
    case "visibility":
      return { kind: "visibility", hidden: message.hidden };
  }
}

/** What handling a widget message may do. */
export interface WidgetMessageHandlers {
  /** Sends `message` back to the widget on its port. */
  reply: (message: CloitreMessage) => void;
  /** Asks Rust for request `request` of command or link `id`, with address `url` for `open`; resolves with the command outcome for `run`, rejects with the refusal reason. */
  request: (request: "run" | "open", id: string, url?: string) => Promise<unknown>;
  /** Notes that the widget is alive. */
  alive: () => void;
  /** Hides the widget's icon (`true`) or shows it again (`false`). */
  visibility: (hidden: boolean) => void;
}

/** The outcome of a command as Rust returns it. */
interface RunOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Tells whether `value` is the outcome of a command as Rust returns it. */
function isRunOutput(value: unknown): value is RunOutput {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const output = value as Record<string, unknown>;
  return typeof output.exitCode === "number" && typeof output.stdout === "string" && typeof output.stderr === "string";
}

/** Code of a refusal of Rust that carries no code of its own. */
export const GENERIC_REFUSAL_CODE = "refused";

/**
 * Reads the rejection `error` of `widget_request`: its `code` and `reason`
 * when it is an object carrying them as strings. A missing or non-string
 * `code` gives {@link GENERIC_REFUSAL_CODE}; a missing or non-string `reason`
 * gives the error's message or text.
 */
export function refusalOf(error: unknown): { code: string; reason: string } {
  const fields = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  return {
    code: typeof fields.code === "string" ? fields.code : GENERIC_REFUSAL_CODE,
    reason:
      typeof fields.reason === "string" ? fields.reason : error instanceof Error ? error.message : String(error),
  };
}

/**
 * Handles message data `data` received from a widget: answers a refused
 * message with its refusal, forwards `run` and `open` to Rust, answers an
 * accepted `run` with its `result` and sends a refusal back as `refused`,
 * notes `alive` and `visibility`. Never rejects.
 */
export async function handleWidgetMessage(data: unknown, handlers: WidgetMessageHandlers): Promise<void> {
  const routed = routeWidgetMessage(data);
  switch (routed.kind) {
    case "refused":
      handlers.reply(routed.reply);
      return;
    case "alive":
      handlers.alive();
      return;
    case "visibility":
      handlers.visibility(routed.hidden);
      return;
    case "request":
      try {
        if (routed.request === "open") {
          await handlers.request(routed.request, routed.id, routed.url);
          return;
        }
        const output = await handlers.request(routed.request, routed.id);
        handlers.reply(
          isRunOutput(output)
            ? resultMessage(routed.id, output.exitCode, output.stdout, output.stderr)
            : refused("run", "unreadable-result", "the command returned no readable result"),
        );
      } catch (error: unknown) {
        const refusal = refusalOf(error);
        handlers.reply(refused(routed.request, refusal.code, refusal.reason));
      }
  }
}


/** What a widget frame is doing, as the panel shows it. */
export type FrameStatus =
  | { kind: "starting" }
  | { kind: "running" }
  | { kind: "recovering" }
  | { kind: "failed"; reason: string };

/** What a widget frame tells the panel. */
export interface FrameEvents {
  /** The frame's status changed. */
  status: (status: FrameStatus) => void;
  /** The widget asked for its icon to be hidden (`true`) or shown (`false`). */
  visibility: (hidden: boolean) => void;
  /** A new page of the widget starts loading in place of the previous one, for any reason. */
  loading: () => void;
}

/** The sandboxed frame of one widget, kept in place for as long as the widget is known. */
export interface WidgetFrame {
  /** The element holding the frame; it must stay where it is put, since moving a frame reloads it. */
  readonly element: HTMLElement;
  /** Replaces the frame with a new one, greeted with `hello` for project folder `projectPath` (`undefined` for a global widget). */
  load: (projectPath: string | undefined) => void;
  /**
   * Sets the project folder the widget's requests carry from now on, without
   * reloading the frame nor changing its `hello`: a global widget follows the
   * shown project this way. The next {@link WidgetFrame.load} sets it again.
   */
  runIn: (projectPath: string | undefined) => void;
  /** Stops watching the widget, closes its port and removes the element. */
  dispose: () => void;
}

/**
 * The frame of widget `widgetId`, titled `name`, under the widget's own host,
 * empty until {@link WidgetFrame.load}. Each frame is greeted with `hello` and a
 * new port on its first load only, so a frame that navigates itself gets no
 * second port, and only the current port's messages are read. A frame silent
 * for {@link FREEZE_TIMEOUT_MS}, counted from the start of its load, even one
 * that never finishes loading, is declared frozen: Rust terminates its renderer
 * process, then the frame is replaced by a new one; when Rust refuses, the
 * frame is left as it is and its status is `failed` with the refusal. A
 * {@link WidgetFrame.load} made while Rust recovers the widget wins: the
 * recovery's outcome is then ignored. Nothing is checked while the app's
 * document is hidden; the timeout counts again from when it is shown.
 */
export function createWidgetFrame(widgetId: string, name: string, events: FrameEvents): WidgetFrame {
  const element = document.createElement("div");
  element.className = "widget-frame";
  const watchdog = freezeWatchdog(() => Date.now());
  let frame: HTMLIFrameElement | undefined;
  let port: MessagePort | undefined;
  let projectPath: string | undefined;
  let requestFolder: string | undefined;
  let recovering = false;
  let running = false;
  let disposed = false;
  let generation = 0;
  let paused = false;

  /** Shows a new frame of the widget in place of the current one, and greets it on its first load. */
  function loadFrame(): void {
    generation += 1;
    port?.close();
    port = undefined;
    running = false;
    events.loading();
    watchdog.greeted();
    events.status(recovering ? { kind: "recovering" } : { kind: "starting" });
    const next = document.createElement("iframe");
    next.setAttribute("sandbox", "allow-scripts");
    next.title = name;
    next.addEventListener("load", () => {
      const channel = new MessageChannel();
      const handlers: WidgetMessageHandlers = {
        reply: (message) => {
          channel.port1.postMessage(message);
        },
        request: (request, id, url) => invoke("widget_request", { widgetId, kind: request, id, url, projectPath: requestFolder }),
        alive: () => {
          if (port !== channel.port1) {
            return;
          }
          watchdog.alive();
          if (!running) {
            running = true;
            recovering = false;
            events.status({ kind: "running" });
          }
        },
        visibility: (hidden) => {
          if (port === channel.port1) {
            events.visibility(hidden);
          }
        },
      };
      channel.port1.onmessage = (event: MessageEvent<unknown>) => {
        void handleWidgetMessage(event.data, handlers);
      };
      port = channel.port1;
      const theme = readTheme(getComputedStyle(document.documentElement));
      next.contentWindow?.postMessage(helloMessage(projectPath, theme), "*", [channel.port2]);
      watchdog.greeted();
    }, { once: true });
    next.src = widgetUrl(widgetId, convertFileSrc("index.html", "widget"));
    if (frame === undefined) {
      element.append(next);
    } else {
      frame.replaceWith(next);
    }
    frame = next;
  }

  /** Asks Rust to terminate the frozen widget's renderer process, then reloads the frame, or reports the refusal. */
  async function recover(): Promise<void> {
    recovering = true;
    running = false;
    port?.close();
    port = undefined;
    events.status({ kind: "recovering" });
    const recovered = generation;
    try {
      await invoke("widget_recover", { widgetId });
    } catch (error: unknown) {
      if (!disposed && generation === recovered) {
        recovering = false;
        events.status({ kind: "failed", reason: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (!disposed && generation === recovered) {
      loadFrame();
    }
  }

  const timer = setInterval(() => {
    if (document.visibilityState === "hidden") {
      paused = true;
      return;
    }
    if (paused) {
      paused = false;
      watchdog.resume();
    }
    if (watchdog.check()) {
      void recover();
    }
  }, FREEZE_CHECK_INTERVAL_MS);

  return {
    element,
    load: (path) => {
      projectPath = path;
      requestFolder = path;
      recovering = false;
      loadFrame();
    },
    runIn: (path) => {
      requestFolder = path;
    },
    dispose: () => {
      disposed = true;
      clearInterval(timer);
      port?.close();
      port = undefined;
      element.remove();
    },
  };
}
