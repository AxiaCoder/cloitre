import { clipboardFilePaths, clipboardPaste } from "./clipboard";
import { type PathStyle, pathStyleOf, TAB_ATTRIBUTE } from "./dropped-paths";
import { decideKey, imagePasteKey, NEWLINE_SEQUENCE } from "./keys";
import type { SpawnMode } from "./pty";
import { isFailedResume } from "./resume";
import { SessionSlot, type TerminalSize } from "./session";
import { isAnswerInput, isInterruptInput } from "./session-activity";
import { messages, texts } from "./strings";
import { type Renderer, TerminalView } from "./terminal-view";

/**
 * A terminal in a container of its own, for one tab. A hidden pane keeps
 * receiving output; its grid is refitted when shown again.
 */
abstract class Pane {
  readonly container: HTMLDivElement;
  readonly view: TerminalView;

  /** Opens a terminal for tab `tabId` in a new container appended to `parent`. */
  constructor(
    parent: HTMLElement,
    readonly tabId: number,
  ) {
    this.container = document.createElement("div");
    this.container.className = "terminal-pane";
    parent.append(this.container);
    this.view = new TerminalView(this.container);
  }

  /**
   * Shows the pane on `renderer` and, unless a replay holds the grid, fits it
   * once to its container; a size that changed while hidden then reaches the
   * session. Returns the renderer now in use, as {@link TerminalView.show} does.
   */
  show(renderer: Renderer, onFallback: () => void): Renderer {
    this.container.hidden = false;
    return this.view.show(renderer, onFallback);
  }

  /** Hides the pane and moves it to the DOM renderer; its terminal keeps writing what it receives. */
  hide(): void {
    this.container.hidden = true;
    this.view.hide();
  }

  /** Disposes of the terminal and removes the container. */
  protected dispose(): void {
    this.view.dispose();
    this.container.remove();
  }
}

/** What a {@link TabPane} tells the page around it. */
export interface TabPaneHandlers {
  /** The session ended with `code`; the end notice is already on screen. */
  onExit(code: number): void;
  /** Sending input or a size to the session, or reading the files copied to the clipboard, failed. */
  onError(error: unknown): void;
  /** The user pressed the marker key in this terminal. */
  onMarkKey(): void;
  /** The user asked, from the end notice, the start notice or the start failure card, for a new session in this tab. */
  onRestart(): void;
  /** The user asked, from the start notice, to resume this tab's previous conversation. */
  onResume(): void;
  /** The user asked, from the end notice or the start failure card, to close this tab. */
  onClose(): void;
  /** The user asked, from the start failure card, to start again in `mode`, the mode that failed. */
  onRetry(mode: SpawnMode): void;
  /** The user sent input that may answer what the session waits for (see {@link isAnswerInput}). */
  onAnswer(): void;
  /** The user sent input that interrupts the session (see {@link isInterruptInput}). */
  onInterrupt(): void;
  /** The user sent input to the session: typed, pasted or dropped. */
  onInput(): void;
  /** The session set the terminal title to `title`, as received, control characters included. */
  onTitle(title: string): void;
}

/**
 * Why the start notice offers Resume and New session: `"resume"` for a
 * restored tab, `{ failedWith }` after a resume that ended with exit code
 * `failedWith` within the failure window (see {@link isFailedResume}),
 * `{ idleFor }` after the session was stopped for `idleFor` minutes without
 * activity.
 */
export type StartOffer = "resume" | { readonly failedWith: number } | { readonly idleFor: number };

/** Returns the start notice text for `offer`. */
function offerText(offer: StartOffer): string {
  if (offer === "resume") {
    return texts.resumeOffer;
  }
  return "idleFor" in offer ? messages.idleStopped(offer.idleFor) : messages.resumeFailed(offer.failedWith);
}

/** Returns a new `<button>` of `className` showing `text`, that calls `onClick`. */
function button(text: string, className: string, onClick: () => void): HTMLButtonElement {
  const created = document.createElement("button");
  created.type = "button";
  created.className = className;
  created.textContent = text;
  created.addEventListener("click", onClick);
  return created;
}

/** Returns a new element of `tagName` with `className` and `text`. */
function textElement<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  className: string,
  text: string,
): HTMLElementTagNameMap[K] {
  const created = document.createElement(tagName);
  created.className = className;
  created.textContent = text;
  return created;
}

/** Returns the text of a start refusal: the message of an `Error`, else the value as text. */
function refusalText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The terminal and the `claude` session of one session tab. When the session
 * ends, a notice over the terminal gives its exit code and offers Restart and
 * Close; when a resume fails, a start notice gives its exit code and offers
 * Resume and New session. While a session starts, a card over the terminal
 * says so; when Rust refuses the start, a card gives the full refusal and
 * offers Try again and Close.
 */
export class TabPane extends Pane {
  readonly slot = new SessionSlot();
  /** The recording indicator text of this tab's session, or `undefined` when there is none. */
  recording: string | undefined;
  private readonly endNotice: HTMLDivElement;
  private readonly endText: HTMLSpanElement;
  private readonly startNotice: HTMLDivElement;
  private readonly startText: HTMLSpanElement;
  private readonly startingCard: HTMLDivElement;
  private readonly startingFolder: HTMLParagraphElement;
  private readonly failureCard: HTMLDivElement;
  private readonly failureText: HTMLParagraphElement;
  private readonly failureNewSession: HTMLButtonElement;
  private failedMode: SpawnMode = "new";
  private exitCode: number | undefined;

  /** Opens a terminal for session tab `tabId` in a new container appended to `parent`. */
  constructor(
    parent: HTMLElement,
    tabId: number,
    private readonly handlers: TabPaneHandlers,
  ) {
    super(parent, tabId);
    this.container.setAttribute(TAB_ATTRIBUTE, String(tabId));
    const terminal = this.view.terminal;
    terminal.onData((data) => {
      handlers.onInput();
      if (isAnswerInput(data)) {
        handlers.onAnswer();
      }
      if (isInterruptInput(data)) {
        handlers.onInterrupt();
      }
      this.slot.write(data).catch((error: unknown) => {
        handlers.onError(error);
      });
    });
    terminal.onResize((size) => {
      this.slot.resize(size).catch((error: unknown) => {
        handlers.onError(error);
      });
    });
    terminal.onTitleChange((title) => {
      handlers.onTitle(title);
    });
    terminal.attachCustomKeyEventHandler((event) => {
      const decision = decideKey(event, terminal.hasSelection());
      if (decision === "terminal") {
        return true;
      }
      if (decision === "copy" && event.type === "keydown") {
        setTimeout(() => {
          terminal.clearSelection();
        }, 0);
      }
      if (decision === "paste" || decision === "copy") {
        return false;
      }
      if (decision === "newline") {
        event.preventDefault();
        if (event.type === "keydown") {
          handlers.onInput();
          this.slot.write(NEWLINE_SEQUENCE).catch((error: unknown) => {
            handlers.onError(error);
          });
        }
        return false;
      }
      event.preventDefault();
      if (event.type === "keydown" && !event.repeat) {
        handlers.onMarkKey();
      }
      return false;
    });
    this.container.addEventListener(
      "paste",
      (event) => {
        const content = event.clipboardData;
        if (content?.getData("text/plain") !== "" || !this.slot.current) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        const style = pathStyleOf(navigator.userAgent);
        void this.pasteWithoutText(style, imagePasteKey(content, style));
      },
      { capture: true },
    );
    this.endText = document.createElement("span");
    this.endNotice = document.createElement("div");
    this.endNotice.className = "end-notice";
    this.endNotice.setAttribute("role", "status");
    this.endNotice.hidden = true;
    this.endNotice.append(
      this.endText,
      button(texts.restart, "primary", () => {
        handlers.onRestart();
      }),
      button(texts.close, "", () => {
        handlers.onClose();
      }),
    );
    this.startText = document.createElement("span");
    this.startNotice = document.createElement("div");
    this.startNotice.className = "start-notice";
    this.startNotice.setAttribute("role", "status");
    this.startNotice.hidden = true;
    this.startNotice.append(
      this.startText,
      button(texts.resume, "primary", () => {
        handlers.onResume();
      }),
      button(texts.newSession, "", () => {
        handlers.onRestart();
      }),
    );
    const spinner = document.createElement("span");
    spinner.className = "spinner";
    spinner.setAttribute("aria-hidden", "true");
    spinner.append(...[1, 2, 3].map(() => document.createElement("span")));
    this.startingFolder = textElement("p", "path", "");
    this.startingCard = document.createElement("div");
    this.startingCard.className = "pane-card starting-card";
    this.startingCard.setAttribute("role", "status");
    this.startingCard.hidden = true;
    this.startingCard.append(textElement("h2", "", texts.startingTitle), spinner, this.startingFolder);
    this.failureText = textElement("p", "error", "");
    this.failureNewSession = button(texts.newSession, "", () => {
      handlers.onRestart();
    });
    const actions = document.createElement("div");
    actions.className = "actions";
    actions.append(
      button(texts.tryAgain, "primary", () => {
        handlers.onRetry(this.failedMode);
      }),
      this.failureNewSession,
      button(texts.close, "", () => {
        handlers.onClose();
      }),
    );
    this.failureCard = document.createElement("div");
    this.failureCard.className = "pane-card failure-card";
    this.failureCard.setAttribute("role", "alert");
    this.failureCard.hidden = true;
    this.failureCard.append(textElement("h2", "", texts.startFailedTitle), this.failureText, actions);
    this.container.append(this.endNotice, this.startNotice, this.startingCard, this.failureCard);
  }

  /** Shows the start notice with `offer`, over the end notice, which it hides. */
  showOffer(offer: StartOffer): void {
    this.startText.textContent = offerText(offer);
    this.startNotice.hidden = false;
    this.endNotice.hidden = true;
  }

  /**
   * Starts `claude` for this tab in `mode` on a cleared, fitted screen, in
   * project folder `folder`. Hides both notices and any failure card, and
   * shows the starting card, naming `folder`, until the start settles. A start
   * Rust refuses shows the failure card with the full refusal; its Try again
   * asks for `mode` again, and a refused resume also offers New session. A resume that fails (see {@link isFailedResume})
   * shows the start notice with its exit code instead of the end notice.
   * Settles as {@link SessionSlot.start} does.
   */
  async start(mode: SpawnMode, folder: string): Promise<boolean> {
    this.hideOffer();
    this.endNotice.hidden = true;
    this.failureCard.hidden = true;
    this.startingFolder.textContent = messages.startingFolder(folder);
    this.startingCard.hidden = false;
    const startedAt = Date.now();
    try {
      return await this.slot.start(this.tabId, mode, () => this.prepareScreen(), {
        onOutput: (bytes) => {
          this.view.terminal.write(bytes);
        },
        onExit: (code) => {
          this.exitCode = code;
          if (isFailedResume(mode, code, Date.now() - startedAt)) {
            this.showOffer({ failedWith: code });
          } else {
            this.showEndNotice();
          }
          this.handlers.onExit(code);
        },
      });
    } catch (error) {
      this.failedMode = mode;
      this.failureNewSession.hidden = mode !== "resume";
      this.failureText.textContent = refusalText(error);
      this.failureCard.hidden = false;
      throw error;
    } finally {
      this.startingCard.hidden = true;
    }
  }

  /**
   * Types `text` into the session's input as a paste: bracketed when the
   * session asked for it, so it is not submitted. Does nothing when `text` is
   * empty or no session is running.
   */
  pasteText(text: string): void {
    if (text === "" || !this.slot.current) {
      return;
    }
    this.view.terminal.paste(text);
  }

  /** Stops the session, then disposes of the terminal and removes the container. Never rejects. */
  async close(): Promise<void> {
    this.hide();
    await this.slot.stop();
    this.dispose();
  }

  /**
   * Sends a paste without text to the session: the paths of the files copied
   * to the clipboard, typed as a paste in `style`, else `imageKey` when
   * defined (see {@link clipboardPaste}). When Rust cannot be asked for the
   * copied files, reports the error through `onError` and sends `imageKey`.
   * Sends nothing once the session has stopped. Never rejects.
   */
  private async pasteWithoutText(style: PathStyle, imageKey: string | undefined): Promise<void> {
    let paths: readonly string[] = [];
    try {
      paths = await clipboardFilePaths();
    } catch (error) {
      this.handlers.onError(error);
    }
    const paste = clipboardPaste(paths, imageKey, style);
    if (paste === undefined || !this.slot.current) {
      return;
    }
    if ("text" in paste) {
      this.pasteText(paste.text);
    } else {
      this.view.terminal.input(paste.key, true);
    }
  }

  /** Hides the start notice. */
  private hideOffer(): void {
    this.startNotice.hidden = true;
  }

  /** Shows the end notice of the last session that ended, if any. */
  private showEndNotice(): void {
    if (this.exitCode === undefined) {
      return;
    }
    this.endText.textContent = messages.sessionEnded(this.exitCode);
    this.endNotice.hidden = false;
  }

  /** Clears the screen, refits it and returns the size to start a session with. */
  private prepareScreen(): TerminalSize {
    this.view.terminal.reset();
    this.view.fit();
    return { cols: this.view.terminal.cols, rows: this.view.terminal.rows };
  }
}

/** The terminal of one replay tab: it draws a recording and takes no input. */
export class ReplayPane extends Pane {
  /** Opens a read-only terminal for replay tab `tabId` in a new container appended to `parent`. */
  constructor(parent: HTMLElement, tabId: number) {
    super(parent, tabId);
    this.view.terminal.options.disableStdin = true;
  }

  /** Disposes of the terminal and removes the container. The caller stops the replay first. */
  close(): void {
    this.hide();
    this.dispose();
  }
}
