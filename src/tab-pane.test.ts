import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => {
  interface Size {
    cols: number;
    rows: number;
  }

  /** Stand-in for an xterm.js addon: keeps the terminal it was loaded in. */
  class FakeAddon {
    terminal: FakeTerminal | undefined;
    /** Keeps the terminal, as xterm.js does when loading an addon. */
    activate(terminal: FakeTerminal): void {
      this.terminal = terminal;
    }
    /** Does nothing: there is nothing to free. */
    dispose(): void {
      return undefined;
    }
    /** Ignores the listener: the WebGL context is never lost here. */
    onContextLoss(): void {
      return undefined;
    }
  }

  /** Stand-in for the fit addon: resizes the grid to the container size, as xterm.js does. */
  class FakeFitAddon extends FakeAddon {
    /** Counts one fit and resizes the grid to the current container size. */
    fit(): void {
      state.fits += 1;
      this.terminal?.resizeTo(state.containerSize);
    }
  }

  /** Stand-in for the xterm.js terminal: records what it writes and lets the test type. */
  class FakeTerminal {
    cols = 80;
    rows = 24;
    unicode = { activeVersion: "6" };
    written: Uint8Array[] = [];
    pasted: string[] = [];
    resets = 0;
    disposed = false;
    dataListener: (data: string) => void = () => undefined;
    resizeListener: (size: Size) => void = () => undefined;
    titleListener: (title: string) => void = () => undefined;
    keyHandler: (event: KeyboardEvent) => boolean = () => true;
    selected = false;
    /** Registers the terminal, with its `options`, so the test can reach it. */
    constructor(readonly options: { disableStdin?: boolean } = {}) {
      state.terminals.push(this);
    }
    /** Activates `addon` on this terminal. */
    loadAddon(addon: FakeAddon): void {
      addon.activate(this);
    }
    /** Does nothing: there is no screen to attach to. */
    open(): void {
      return undefined;
    }
    /** Keeps the input listener. */
    onData(listener: (data: string) => void): void {
      this.dataListener = listener;
    }
    /** Keeps the resize listener. */
    onResize(listener: (size: Size) => void): void {
      this.resizeListener = listener;
    }
    /** Keeps the title listener. */
    onTitleChange(listener: (title: string) => void): void {
      this.titleListener = listener;
    }
    /** Returns whether the test has set a selection on this terminal. */
    hasSelection(): boolean {
      return this.selected;
    }
    /** Drops the selection. */
    clearSelection(): void {
      this.selected = false;
    }
    /** Keeps the key handler. */
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void {
      this.keyHandler = handler;
    }
    /** Records the bytes written to the screen. */
    write(bytes: Uint8Array): void {
      this.written.push(bytes);
    }
    /** Records the text pasted into the terminal. */
    paste(text: string): void {
      this.pasted.push(text);
    }
    /** Hands `data` to the input listener, as xterm.js does for input it did not type itself. */
    input(data: string): void {
      this.dataListener(data);
    }
    /** Counts one reset. */
    reset(): void {
      this.resets += 1;
    }
    /** Does nothing: there is no screen to redraw. */
    refresh(): void {
      return undefined;
    }
    /** Records the disposal. */
    dispose(): void {
      this.disposed = true;
    }
    /** Changes the grid size and tells the resize listener, only when it changed. */
    resizeTo(size: Size): void {
      if (size.cols === this.cols && size.rows === this.rows) {
        return;
      }
      this.cols = size.cols;
      this.rows = size.rows;
      this.resizeListener({ ...size });
    }
  }

  const state = {
    terminals: [] as FakeTerminal[],
    fits: 0,
    containerSize: { cols: 100, rows: 30 },
  };
  return { FakeAddon, FakeFitAddon, FakeTerminal, state };
});

const tauri = vi.hoisted(() => {
  /** Stand-in for the Tauri IPC channel: the test pushes messages through `onmessage`. */
  class FakeChannel {
    onmessage: (payload: never) => void = () => undefined;
  }
  return { FakeChannel, invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>() };
});

vi.mock("@xterm/xterm", () => ({ Terminal: fakes.FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: fakes.FakeFitAddon }));
vi.mock("@xterm/addon-unicode-graphemes", () => ({ UnicodeGraphemesAddon: fakes.FakeAddon }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: fakes.FakeAddon }));
vi.mock("@tauri-apps/api/core", () => ({ Channel: tauri.FakeChannel, invoke: tauri.invoke }));

import type { PasteContent } from "./keys";
import { ReplayPane, TabPane, type TabPaneHandlers } from "./tab-pane";

/** Stand-in for a paste event: carries the clipboard and records whether it was stopped. */
class FakePasteEvent {
  defaultPrevented = false;
  propagationStopped = false;
  /** Creates a paste of `clipboardData`, or of no clipboard at all. */
  constructor(readonly clipboardData: PasteContent | undefined) {}
  /** Records that the browser paste was cancelled. */
  preventDefault(): void {
    this.defaultPrevented = true;
  }
  /** Records that the event no longer reaches xterm.js. */
  stopPropagation(): void {
    this.propagationStopped = true;
  }
}

/** A paste event holding `text` as plain text and items of the given kinds and types. */
function pasteEvent(text: string, items: { kind: string; type: string }[]): FakePasteEvent {
  return new FakePasteEvent({ getData: (format) => (format === "text/plain" ? text : ""), items });
}

const PNG = { kind: "file", type: "image/png" };

/** Stand-in for a DOM element: keeps its children, attributes, and click and paste listeners. */
class FakeElement {
  className = "";
  hidden = false;
  textContent = "";
  type = "";
  parent: FakeElement | undefined;
  children: FakeElement[] = [];
  attributes: Record<string, string> = {};
  private readonly clickListeners: (() => void)[] = [];
  readonly pasteListeners: { listener: (event: FakePasteEvent) => void; capture: boolean }[] = [];
  /** Creates an element of tag `tagName`. */
  constructor(readonly tagName: string) {}
  /** Appends `nodes` as children. */
  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  /** Removes the element from its parent. */
  remove(): void {
    if (this.parent) {
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = undefined;
    }
  }
  /** Keeps a click or paste listener, with whether it listens in the capture phase. */
  addEventListener(
    type: string,
    listener: (event: FakePasteEvent) => void,
    options?: { capture?: boolean },
  ): void {
    if (type === "click") {
      this.clickListeners.push(listener as () => void);
    } else if (type === "paste") {
      this.pasteListeners.push({ listener, capture: options?.capture === true });
    }
  }
  /** Fires the paste listeners with `event`. */
  dispatchPaste(event: FakePasteEvent): void {
    for (const { listener } of this.pasteListeners) {
      listener(event);
    }
  }
  /** Sets attribute `name`. */
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  /** Fires the click listeners. */
  click(): void {
    for (const listener of this.clickListeners) {
      listener();
    }
  }
}

interface SpawnArgs {
  mode: string;
  tabId: number;
  cols: number;
  rows: number;
  onOutput: { onmessage: (payload: number[]) => void };
  onExit: { onmessage: (code: number) => void };
}

/** The project folder every test session starts in. */
const FOLDER = "C:\\Projects\\example";

let nextId: number;
let spawns: SpawnArgs[];
let observers: (() => void)[];
let parent: FakeElement;

/** The arguments of every `invoke` call of `command` made so far. */
function calls(command: string): unknown[] {
  return tauri.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
}

/** Handlers that record what the pane tells the page. */
function recorder() {
  const events: string[] = [];
  const handlers: TabPaneHandlers = {
    onExit: (code) => events.push(`exit ${String(code)}`),
    onError: (error) => events.push(`error ${String(error)}`),
    onMarkKey: () => events.push("mark"),
    onRestart: () => events.push("restart"),
    onResume: () => events.push("resume"),
    onClose: () => events.push("close"),
    onRetry: (mode) => events.push(`retry ${mode}`),
    onAnswer: () => events.push("answer"),
    onInterrupt: () => events.push("interrupt"),
    onInput: () => undefined,
    onTitle: (title) => events.push(`title ${title}`),
  };
  return { events, handlers };
}

/** The pane's container, as the fake element it is. */
function containerOf(pane: TabPane | ReplayPane): FakeElement {
  return pane.container as unknown as FakeElement;
}

/** The end notice of `pane`, with its text and its Restart and Close buttons. */
function endNoticeOf(pane: TabPane) {
  const notice = containerOf(pane).children.find((child) => child.className === "end-notice");
  if (!notice) {
    throw new Error("no end notice");
  }
  const [text, restart, close] = notice.children;
  return { notice, text, restart, close };
}

/** The start notice of `pane`, with its text and its Resume and New session buttons. */
function startNoticeOf(pane: TabPane) {
  const notice = containerOf(pane).children.find((child) => child.className === "start-notice");
  if (!notice) {
    throw new Error("no start notice");
  }
  const [text, resume, newSession] = notice.children;
  return { notice, text, resume, newSession };
}

/** The card of `pane` with class `name`, with its title and the rest of its children. */
function cardOf(pane: TabPane, name: "starting-card" | "failure-card") {
  const card = containerOf(pane).children.find((child) => child.className === `pane-card ${name}`);
  if (!card) {
    throw new Error(`no ${name}`);
  }
  const [title, ...rest] = card.children;
  return { card, title, rest };
}

/** The failure card of `pane`, with its title, its error text and its Try again, New session and Close buttons. */
function failureCardOf(pane: TabPane) {
  const { card, title, rest } = cardOf(pane, "failure-card");
  const [error, actions] = rest;
  const [tryAgain, newSession, close] = actions.children;
  return { card, title, error, tryAgain, newSession, close };
}

/** Makes Rust refuse every spawn with `refusal`. */
function refuseSpawns(refusal: Error): void {
  tauri.invoke.mockImplementation((command) =>
    command === "pty_spawn" ? Promise.reject(refusal) : Promise.resolve(),
  );
}

/** The terminal the pane drew. */
function terminalOf(pane: TabPane | ReplayPane): InstanceType<typeof fakes.FakeTerminal> {
  return pane.view.terminal as unknown as InstanceType<typeof fakes.FakeTerminal>;
}

/** Opens a session tab `tabId` in the fake parent. */
function openPane(tabId: number, handlers: TabPaneHandlers): TabPane {
  return new TabPane(parent as unknown as HTMLElement, tabId, handlers);
}

/** Lets pending promise callbacks run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  fakes.state.terminals = [];
  fakes.state.fits = 0;
  fakes.state.containerSize = { cols: 100, rows: 30 };
  nextId = 1;
  spawns = [];
  observers = [];
  parent = new FakeElement("main");
  tauri.invoke.mockReset();
  tauri.invoke.mockImplementation((command, args) => {
    if (command === "pty_spawn") {
      spawns.push(args as SpawnArgs);
      return Promise.resolve(nextId++);
    }
    if (command === "clipboard_file_paths") {
      return Promise.resolve([]);
    }
    return Promise.resolve();
  });
  vi.stubGlobal("document", { createElement: (tagName: string) => new FakeElement(tagName) });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      /** Registers the observer so the test can fire it. */
      constructor(callback: () => void) {
        observers.push(callback);
      }
      /** Does nothing: the test fires the observer by hand. */
      observe(): void {
        return undefined;
      }
      /** Does nothing: nothing is observed for real. */
      disconnect(): void {
        return undefined;
      }
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TabPane.start", () => {
  it("spawns claude for its tab id on a cleared screen fitted to its container", async () => {
    const pane = openPane(7, recorder().handlers);
    expect(await pane.start("new", FOLDER)).toBe(true);
    expect(terminalOf(pane).resets).toBe(1);
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({ tabId: 7, mode: "new", cols: 100, rows: 30 });
    expect(containerOf(pane).parent).toBe(parent);
  });

  it("writes the session output to its own terminal", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    spawns[0].onOutput.onmessage([104, 105]);
    expect(terminalOf(pane).written.map((bytes) => [...bytes])).toEqual([[104, 105]]);
  });

  it("keeps writing output while hidden", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    pane.hide();
    spawns[0].onOutput.onmessage([65]);
    expect(containerOf(pane).hidden).toBe(true);
    expect(terminalOf(pane).written).toHaveLength(1);
  });
});

describe("TabPane, when claude ends", () => {
  it("shows the end notice with the exit code and tells the page", async () => {
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    await pane.start("new", FOLDER);
    expect(endNoticeOf(pane).notice.hidden).toBe(true);
    spawns[0].onExit.onmessage(3);
    const { notice, text } = endNoticeOf(pane);
    expect(notice.hidden).toBe(false);
    expect(text.textContent).toBe("Claude Code ended (code 3)");
    expect(events).toEqual(["exit 3"]);
  });

  it("asks the page to restart or to close from the notice buttons", async () => {
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    await pane.start("new", FOLDER);
    spawns[0].onExit.onmessage(0);
    const { restart, close } = endNoticeOf(pane);
    expect(restart.textContent).toBe("Restart");
    expect(close.textContent).toBe("Close");
    restart.click();
    close.click();
    expect(events).toEqual(["exit 0", "restart", "close"]);
  });

  it("restarts in the same tab with the same tab id and hides the notice", async () => {
    const pane = openPane(4, recorder().handlers);
    await pane.start("new", FOLDER);
    spawns[0].onExit.onmessage(1);
    await settle();
    expect(await pane.start("new", FOLDER)).toBe(true);
    expect(spawns.map((spawn) => spawn.tabId)).toEqual([4, 4]);
    expect(endNoticeOf(pane).notice.hidden).toBe(true);
    expect(pane.slot.current).toEqual({ id: 2 });
  });

  it("shows the failure card, not the previous end notice, when Rust refuses the restart", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    spawns[0].onExit.onmessage(2);
    refuseSpawns(new Error("folder refused"));
    await expect(pane.start("new", FOLDER)).rejects.toThrow("folder refused");
    expect(endNoticeOf(pane).notice.hidden).toBe(true);
    expect(failureCardOf(pane).card.hidden).toBe(false);
  });

  it("shows no end notice when the first start is refused", async () => {
    refuseSpawns(new Error("folder refused"));
    const pane = openPane(1, recorder().handlers);
    await expect(pane.start("new", FOLDER)).rejects.toThrow("folder refused");
    expect(endNoticeOf(pane).notice.hidden).toBe(true);
  });
});

describe("TabPane start notice", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts hidden", () => {
    const pane = openPane(1, recorder().handlers);
    expect(startNoticeOf(pane).notice.hidden).toBe(true);
  });

  it("offers Resume and New session on a restored tab, and tells the page which one", () => {
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    pane.showOffer("resume");
    const { notice, text, resume, newSession } = startNoticeOf(pane);
    expect(notice.hidden).toBe(false);
    expect(text.textContent).toBe("Resume the previous conversation, or start a new session.");
    expect(resume.hidden).toBe(false);
    expect(resume.textContent).toBe("Resume");
    expect(newSession.textContent).toBe("New session");
    resume.click();
    newSession.click();
    expect(events).toEqual(["resume", "restart"]);
  });

  it("resumes for its tab id and hides the notice", async () => {
    const pane = openPane(3, recorder().handlers);
    pane.showOffer("resume");
    expect(await pane.start("resume", FOLDER)).toBe(true);
    expect(spawns[0]).toMatchObject({ tabId: 3, mode: "resume" });
    expect(startNoticeOf(pane).notice.hidden).toBe(true);
  });

  it("gives the exit code and offers Resume and New session when the resume fails right away", async () => {
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    pane.showOffer("resume");
    await pane.start("resume", FOLDER);
    spawns[0].onExit.onmessage(1);
    const { notice, text, resume, newSession } = startNoticeOf(pane);
    expect(notice.hidden).toBe(false);
    expect(text.textContent).toBe(
      "Claude Code exited with code 1 while resuming. The previous conversation may no longer exist.",
    );
    expect(resume.hidden).toBe(false);
    expect(endNoticeOf(pane).notice.hidden).toBe(true);
    resume.click();
    newSession.click();
    expect(events).toEqual(["exit 1", "resume", "restart"]);
  });

  it("says how long a session stopped for idleness stayed idle, and offers Resume and New session", () => {
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    pane.showOffer({ idleFor: 60 });
    const { notice, text, resume, newSession } = startNoticeOf(pane);
    expect(notice.hidden).toBe(false);
    expect(text.textContent).toBe("Stopped after 1 hour without activity.");
    resume.click();
    newSession.click();
    expect(events).toEqual(["resume", "restart"]);
  });

  it("shows the end notice when a resumed session ends after the failure window", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const pane = openPane(1, recorder().handlers);
    await pane.start("resume", FOLDER);
    now.mockReturnValue(1_000 + 60_000);
    spawns[0].onExit.onmessage(1);
    expect(startNoticeOf(pane).notice.hidden).toBe(true);
    expect(endNoticeOf(pane).notice.hidden).toBe(false);
  });

  it("shows the end notice when a new session fails right away", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    spawns[0].onExit.onmessage(1);
    expect(startNoticeOf(pane).notice.hidden).toBe(true);
    expect(endNoticeOf(pane).notice.hidden).toBe(false);
  });

  it("shows the failure card in place of the start notice when Rust refuses the resume", async () => {
    refuseSpawns(new Error("no tab with id 1"));
    const pane = openPane(1, recorder().handlers);
    pane.showOffer("resume");
    await expect(pane.start("resume", FOLDER)).rejects.toThrow("no tab with id 1");
    expect(startNoticeOf(pane).notice.hidden).toBe(true);
    expect(endNoticeOf(pane).notice.hidden).toBe(true);
    expect(failureCardOf(pane).error.textContent).toBe("no tab with id 1");
  });
});

describe("TabPane starting card", () => {
  it("starts hidden", () => {
    const pane = openPane(1, recorder().handlers);
    expect(cardOf(pane, "starting-card").card.hidden).toBe(true);
  });

  it("says Claude Code is starting in the project folder until the session runs", async () => {
    let spawned: (id: number) => void = () => undefined;
    tauri.invoke.mockImplementation((command, args) => {
      if (command === "pty_spawn") {
        spawns.push(args as SpawnArgs);
        return new Promise((resolve) => {
          spawned = resolve;
        });
      }
      return Promise.resolve();
    });
    const pane = openPane(1, recorder().handlers);
    const starting = pane.start("new", FOLDER);
    await settle();
    const { card, title, rest } = cardOf(pane, "starting-card");
    const [spinner, folder] = rest;
    expect(card.hidden).toBe(false);
    expect(title.textContent).toBe("Starting Claude Code");
    expect(spinner.className).toBe("spinner");
    expect(spinner.children).toHaveLength(3);
    expect(folder.textContent).toBe(`Folder: ${FOLDER}`);
    spawned(1);
    expect(await starting).toBe(true);
    expect(card.hidden).toBe(true);
  });

  it("gives way to the failure card when Rust refuses the start", async () => {
    refuseSpawns(new Error("folder refused"));
    const pane = openPane(1, recorder().handlers);
    await expect(pane.start("new", FOLDER)).rejects.toThrow("folder refused");
    expect(cardOf(pane, "starting-card").card.hidden).toBe(true);
    expect(failureCardOf(pane).card.hidden).toBe(false);
  });
});

describe("TabPane start failure card", () => {
  const notFound =
    "claude was not found: looked on the PATH, then in C:\\Users\\example\\.local\\bin, " +
    "C:\\Users\\example\\AppData\\Roaming\\npm and C:\\Program Files\\nodejs. " +
    "Install Claude Code or add its folder to the PATH, then try again.";

  it("starts hidden", () => {
    const pane = openPane(1, recorder().handlers);
    expect(failureCardOf(pane).card.hidden).toBe(true);
  });

  it("holds the full refusal Rust gave, however long", async () => {
    refuseSpawns(new Error(notFound));
    const pane = openPane(1, recorder().handlers);
    await expect(pane.start("new", FOLDER)).rejects.toThrow(notFound);
    const { card, title, error } = failureCardOf(pane);
    expect(card.hidden).toBe(false);
    expect(card.attributes.role).toBe("alert");
    expect(title.textContent).toBe("Claude Code could not start");
    expect(error.className).toBe("error");
    expect(error.textContent).toBe(notFound);
  });

  it("shows a refusal that is not an Error as text", async () => {
    tauri.invoke.mockImplementation((command) =>
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Tauri rejects with the Rust error string
      command === "pty_spawn" ? Promise.reject("folder not registered") : Promise.resolve(),
    );
    const pane = openPane(1, recorder().handlers);
    await expect(pane.start("new", FOLDER)).rejects.toBe("folder not registered");
    expect(failureCardOf(pane).error.textContent).toBe("folder not registered");
  });

  it("offers Try again, New session and Close after a refused resume", async () => {
    refuseSpawns(new Error("refused"));
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    pane.showOffer("resume");
    await expect(pane.start("resume", FOLDER)).rejects.toThrow("refused");
    const { tryAgain, newSession, close } = failureCardOf(pane);
    expect(tryAgain.textContent).toBe("Try again");
    expect(tryAgain.className).toBe("primary");
    expect(newSession.textContent).toBe("New session");
    expect(newSession.hidden).toBe(false);
    expect(close.textContent).toBe("Close");
    tryAgain.click();
    newSession.click();
    close.click();
    expect(events).toEqual(["retry resume", "restart", "close"]);
  });

  it("offers only Try again and Close after a refused new session", async () => {
    refuseSpawns(new Error("refused"));
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    await expect(pane.start("new", FOLDER)).rejects.toThrow("refused");
    const { tryAgain, newSession, close } = failureCardOf(pane);
    expect(newSession.hidden).toBe(true);
    tryAgain.click();
    close.click();
    expect(events).toEqual(["retry new", "close"]);
  });

  it("hides when the next start begins", async () => {
    refuseSpawns(new Error("refused"));
    const pane = openPane(1, recorder().handlers);
    await expect(pane.start("new", FOLDER)).rejects.toThrow("refused");
    tauri.invoke.mockImplementation((command) =>
      command === "pty_spawn" ? Promise.resolve(nextId++) : Promise.resolve(),
    );
    expect(await pane.start("new", FOLDER)).toBe(true);
    expect(failureCardOf(pane).card.hidden).toBe(true);
  });
});

describe("TabPane.close", () => {
  it("kills its session, disposes of the terminal and removes the container", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    await pane.close();
    expect(calls("pty_kill")).toEqual([{ id: 1 }]);
    expect(pane.slot.current).toBeUndefined();
    expect(terminalOf(pane).disposed).toBe(true);
    expect(parent.children).toEqual([]);
  });

  it("leaves the other tabs' sessions running", async () => {
    const first = openPane(1, recorder().handlers);
    const second = openPane(2, recorder().handlers);
    await first.start("new", FOLDER);
    await second.start("new", FOLDER);
    await first.close();
    expect(calls("pty_kill")).toEqual([{ id: 1 }]);
    expect(second.slot.current).toEqual({ id: 2 });
    expect(parent.children).toEqual([containerOf(second)]);
  });
});

describe("TabPane, hidden and shown", () => {
  it("does not refit while hidden, and sends the new size to its session once shown", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    pane.hide();
    const fitsWhileShown = fakes.state.fits;
    fakes.state.containerSize = { cols: 140, rows: 50 };
    for (const fire of observers) {
      fire();
    }
    expect(fakes.state.fits).toBe(fitsWhileShown);
    expect(calls("pty_resize")).toEqual([]);
    pane.show("dom", () => undefined);
    await settle();
    expect(containerOf(pane).hidden).toBe(false);
    expect(calls("pty_resize")).toEqual([{ id: 1, cols: 140, rows: 50 }]);
  });

  it("is shown on the renderer it is asked for", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    pane.hide();
    expect(pane.show("webgl", () => undefined)).toBe("webgl");
    pane.hide();
    expect(pane.show("dom", () => undefined)).toBe("dom");
  });

  it("resizes its session when its container changes size while shown", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    fakes.state.containerSize = { cols: 120, rows: 40 };
    for (const fire of observers) {
      fire();
    }
    await settle();
    expect(calls("pty_resize")).toEqual([{ id: 1, cols: 120, rows: 40 }]);
  });
});

describe("TabPane title", () => {
  it("tells the page each title its session sets, as received", () => {
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    terminalOf(pane).titleListener("Fix the parser");
    terminalOf(pane).titleListener("\u2733 Fix the parser");
    expect(events).toEqual(["title Fix the parser", "title \u2733 Fix the parser"]);
  });
});

describe("TabPane input", () => {
  it("sends what the user types to its own session", async () => {
    const first = openPane(1, recorder().handlers);
    const second = openPane(2, recorder().handlers);
    await first.start("new", FOLDER);
    await second.start("new", FOLDER);
    terminalOf(second).dataListener("ls");
    await settle();
    expect(calls("pty_write")).toEqual([{ id: 2, data: "ls" }]);
  });

  it("tells the page about every input it sends", async () => {
    const { handlers } = recorder();
    const inputs: string[] = [];
    const pane = openPane(1, { ...handlers, onInput: () => inputs.push("input") });
    await pane.start("new", FOLDER);
    for (const data of ["a", "\r", "\x03"]) {
      terminalOf(pane).dataListener(data);
      await settle();
    }
    expect(inputs).toEqual(["input", "input", "input"]);
  });

  it("tells the page about input that may answer or interrupt, and still sends it", async () => {
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    await pane.start("new", FOLDER);
    for (const data of ["a", "\x1b[A", "\r", "\x1b", "\x03"]) {
      terminalOf(pane).dataListener(data);
      await settle();
    }
    expect(events).toEqual(["answer", "answer", "interrupt", "interrupt"]);
    expect(calls("pty_write")).toEqual([
      { id: 1, data: "a" },
      { id: 1, data: "\x1b[A" },
      { id: 1, data: "\r" },
      { id: 1, data: "\x1b" },
      { id: 1, data: "\x03" },
    ]);
  });

  it("reports a failed write to the page", async () => {
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    await pane.start("new", FOLDER);
    tauri.invoke.mockImplementation((command) =>
      command === "pty_write" ? Promise.reject(new Error("gone")) : Promise.resolve(),
    );
    terminalOf(pane).dataListener("x");
    await settle();
    expect(events).toEqual(["error Error: gone"]);
  });

  it("tells the page about the marker key once per press and keeps it from the terminal", () => {
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    const key = (type: string, repeat: boolean) => {
      const event = {
        type,
        repeat,
        code: "F9",
        key: "F9",
        keyCode: 120,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: vi.fn(),
      };
      return { event, passed: terminalOf(pane).keyHandler(event as unknown as KeyboardEvent) };
    };
    const press = key("keydown", false);
    const held = key("keydown", true);
    const release = key("keyup", false);
    expect([press.passed, held.passed, release.passed]).toEqual([false, false, false]);
    expect(press.event.preventDefault).toHaveBeenCalled();
    expect(events).toEqual(["mark"]);
  });

  it("leaves Ctrl+C to the browser copy with a selection, and sends it to the session without", () => {
    const { handlers } = recorder();
    const pane = openPane(1, handlers);
    const terminal = terminalOf(pane);
    const ctrlC = () => {
      const event = {
        type: "keydown",
        repeat: false,
        code: "KeyC",
        key: "c",
        keyCode: 67,
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: vi.fn(),
      };
      return { event, passed: terminal.keyHandler(event as unknown as KeyboardEvent) };
    };
    terminal.selected = true;
    const copied = ctrlC();
    terminal.selected = false;
    const interrupted = ctrlC();
    expect([copied.passed, interrupted.passed]).toEqual([false, true]);
    expect(copied.event.preventDefault).not.toHaveBeenCalled();
  });

  it("drops the selection after the browser copy, so the next Ctrl+C interrupts", () => {
    vi.useFakeTimers();
    try {
      const { handlers } = recorder();
      const terminal = terminalOf(openPane(1, handlers));
      terminal.selected = true;
      terminal.keyHandler({
        type: "keydown",
        repeat: false,
        code: "KeyC",
        key: "c",
        keyCode: 67,
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent);
      const selectedDuringCopy = terminal.selected;
      vi.runAllTimers();
      expect([selectedDuringCopy, terminal.selected]).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("Enter keys", () => {
    const enterKey = (pane: TabPane, type: string, modifiers: { shiftKey?: boolean; ctrlKey?: boolean } = {}) => {
      const event = {
        type,
        repeat: false,
        code: "Enter",
        key: "Enter",
        keyCode: 13,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        ...modifiers,
        preventDefault: vi.fn(),
      };
      return { event, passed: terminalOf(pane).keyHandler(event as unknown as KeyboardEvent) };
    };

    it("sends Shift+Enter to the session as a line break, once per press, and keeps it from the terminal", async () => {
      const { handlers } = recorder();
      const inputs: string[] = [];
      const pane = openPane(1, { ...handlers, onInput: () => inputs.push("input") });
      await pane.start("new", FOLDER);
      const strokes = ["keydown", "keypress", "keyup"].map((type) => enterKey(pane, type, { shiftKey: true }));
      await settle();
      expect(strokes.map((stroke) => stroke.passed)).toEqual([false, false, false]);
      for (const stroke of strokes) {
        expect(stroke.event.preventDefault).toHaveBeenCalled();
      }
      expect(calls("pty_write")).toEqual([{ id: 1, data: "\x1b\r" }]);
      expect(inputs).toEqual(["input"]);
    });

    it("leaves a plain Enter and Ctrl+Shift+Enter to the terminal", async () => {
      const { handlers } = recorder();
      const pane = openPane(1, handlers);
      await pane.start("new", FOLDER);
      const plain = enterKey(pane, "keydown");
      const ctrlShift = enterKey(pane, "keydown", { shiftKey: true, ctrlKey: true });
      await settle();
      expect([plain.passed, ctrlShift.passed]).toEqual([true, true]);
      expect(plain.event.preventDefault).not.toHaveBeenCalled();
      expect(calls("pty_write")).toEqual([]);
    });

    it("reports a failed Shift+Enter write to the page", async () => {
      const { events, handlers } = recorder();
      const pane = openPane(1, handlers);
      await pane.start("new", FOLDER);
      tauri.invoke.mockImplementation((command) =>
        command === "pty_write" ? Promise.reject(new Error("gone")) : Promise.resolve(),
      );
      enterKey(pane, "keydown", { shiftKey: true });
      await settle();
      expect(events).toEqual(["error Error: gone"]);
    });
  });
});

describe("TabPane.pasteText", () => {
  it("pastes the text into the terminal of a running session", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    pane.pasteText('"C:\\My Files\\a b.txt"');
    expect(terminalOf(pane).pasted).toEqual(['"C:\\My Files\\a b.txt"']);
  });

  it("pastes nothing for an empty text", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    pane.pasteText("");
    expect(terminalOf(pane).pasted).toEqual([]);
  });

  it("pastes nothing before the session has started", () => {
    const pane = openPane(1, recorder().handlers);
    pane.pasteText("/tmp/a.txt");
    expect(terminalOf(pane).pasted).toEqual([]);
  });

  it("pastes nothing once claude has ended", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    spawns[0].onExit.onmessage(0);
    await settle();
    pane.pasteText("/tmp/a.txt");
    expect(terminalOf(pane).pasted).toEqual([]);
  });

  it("pastes nothing when Rust refused the start", async () => {
    refuseSpawns(new Error("folder refused"));
    const pane = openPane(1, recorder().handlers);
    await expect(pane.start("new", FOLDER)).rejects.toThrow("folder refused");
    pane.pasteText("/tmp/a.txt");
    expect(terminalOf(pane).pasted).toEqual([]);
  });

  it("pastes into its own terminal only", async () => {
    const first = openPane(1, recorder().handlers);
    const second = openPane(2, recorder().handlers);
    await first.start("new", FOLDER);
    await second.start("new", FOLDER);
    second.pasteText("/tmp/a.txt");
    expect(terminalOf(first).pasted).toEqual([]);
    expect(terminalOf(second).pasted).toEqual(["/tmp/a.txt"]);
  });
});

describe("TabPane image paste", () => {
  /** Makes the webview report the browser of `platform`. */
  function runOn(platform: "Windows" | "Macintosh"): void {
    vi.stubGlobal("navigator", { userAgent: `Mozilla/5.0 (${platform}) AppleWebKit/537.36` });
  }

  it("listens to the paste in the capture phase, before xterm.js", () => {
    const pane = openPane(1, recorder().handlers);
    expect(containerOf(pane).pasteListeners.map(({ capture }) => capture)).toEqual([true]);
  });

  it("sends Alt+V to the session for an image without text under Windows, instead of the browser paste", async () => {
    runOn("Windows");
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    const event = pasteEvent("", [PNG]);
    containerOf(pane).dispatchPaste(event);
    await settle();
    expect(calls("pty_write")).toEqual([{ id: 1, data: "\x1bv" }]);
    expect(event.defaultPrevented).toBe(true);
    expect(event.propagationStopped).toBe(true);
  });

  it("sends Ctrl+V to the session for an image without text on macOS", async () => {
    runOn("Macintosh");
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    containerOf(pane).dispatchPaste(pasteEvent("", [PNG]));
    await settle();
    expect(calls("pty_write")).toEqual([{ id: 1, data: "\x16" }]);
  });

  it("leaves a paste with text to xterm.js, even with an image", async () => {
    runOn("Windows");
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    const event = pasteEvent("hello", [PNG]);
    containerOf(pane).dispatchPaste(event);
    await settle();
    expect(calls("pty_write")).toEqual([]);
    expect(event.defaultPrevented).toBe(false);
    expect(event.propagationStopped).toBe(false);
  });

  it("sends nothing for a paste with neither text, image nor copied file", async () => {
    runOn("Windows");
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    containerOf(pane).dispatchPaste(pasteEvent("", []));
    await settle();
    expect(calls("pty_write")).toEqual([]);
    expect(terminalOf(pane).pasted).toEqual([]);
  });

  it("leaves a paste with no clipboard to xterm.js", async () => {
    runOn("Windows");
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    const noClipboard = new FakePasteEvent(undefined);
    containerOf(pane).dispatchPaste(noClipboard);
    await settle();
    expect(calls("clipboard_file_paths")).toEqual([]);
    expect(noClipboard.defaultPrevented).toBe(false);
  });

  it("sends nothing before the session has started", async () => {
    runOn("Windows");
    const pane = openPane(1, recorder().handlers);
    const event = pasteEvent("", [PNG]);
    containerOf(pane).dispatchPaste(event);
    await settle();
    expect(calls("pty_write")).toEqual([]);
    expect(event.defaultPrevented).toBe(false);
  });

  it("sends nothing once claude has ended", async () => {
    runOn("Windows");
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    spawns[0].onExit.onmessage(0);
    await settle();
    containerOf(pane).dispatchPaste(pasteEvent("", [PNG]));
    await settle();
    expect(calls("pty_write")).toEqual([]);
  });

  it("sends the key to its own session only", async () => {
    runOn("Windows");
    const first = openPane(1, recorder().handlers);
    const second = openPane(2, recorder().handlers);
    await first.start("new", FOLDER);
    await second.start("new", FOLDER);
    containerOf(second).dispatchPaste(pasteEvent("", [PNG]));
    await settle();
    expect(calls("pty_write")).toEqual([{ id: 2, data: "\x1bv" }]);
  });
});

describe("TabPane copied files paste", () => {
  /** Makes Rust answer `clipboard_file_paths` with `answer`, and every other command as before. */
  function copiedFiles(answer: () => Promise<unknown>): void {
    const fallback = tauri.invoke.getMockImplementation();
    tauri.invoke.mockImplementation((command, args) =>
      command === "clipboard_file_paths" ? answer() : (fallback?.(command, args) ?? Promise.resolve()),
    );
  }

  beforeEach(() => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows) AppleWebKit/537.36" });
  });

  it("types the quoted paths of the copied files as a paste, not submitted", async () => {
    copiedFiles(() => Promise.resolve([String.raw`C:\Users\Example\a.txt`, String.raw`C:\Users\Example\my notes.md`]));
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    const event = pasteEvent("", []);
    containerOf(pane).dispatchPaste(event);
    await settle();
    expect(terminalOf(pane).pasted).toEqual([String.raw`C:\Users\Example\a.txt "C:\Users\Example\my notes.md"`]);
    expect(calls("pty_write")).toEqual([]);
    expect(event.defaultPrevented).toBe(true);
    expect(event.propagationStopped).toBe(true);
  });

  it("types the path of a copied image file instead of the image key", async () => {
    copiedFiles(() => Promise.resolve([String.raw`C:\Users\Example\photo.png`]));
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    containerOf(pane).dispatchPaste(pasteEvent("", [PNG]));
    await settle();
    expect(terminalOf(pane).pasted).toEqual([String.raw`C:\Users\Example\photo.png`]);
    expect(calls("pty_write")).toEqual([]);
  });

  it("does not ask for copied files when the paste holds text", async () => {
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    containerOf(pane).dispatchPaste(pasteEvent("hello", []));
    await settle();
    expect(calls("clipboard_file_paths")).toEqual([]);
  });

  it("reports a failed read and still sends the image key", async () => {
    copiedFiles(() => Promise.reject(new Error("refused")));
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    await pane.start("new", FOLDER);
    containerOf(pane).dispatchPaste(pasteEvent("", [PNG]));
    await settle();
    expect(events).toContain("error Error: refused");
    expect(calls("pty_write")).toEqual([{ id: 1, data: "\x1bv" }]);
  });

  it("reports a failed read and sends nothing without an image", async () => {
    copiedFiles(() => Promise.reject(new Error("refused")));
    const { events, handlers } = recorder();
    const pane = openPane(1, handlers);
    await pane.start("new", FOLDER);
    containerOf(pane).dispatchPaste(pasteEvent("", []));
    await settle();
    expect(events).toContain("error Error: refused");
    expect(calls("pty_write")).toEqual([]);
    expect(terminalOf(pane).pasted).toEqual([]);
  });

  it("sends the image key for a bitmap without copied file", async () => {
    copiedFiles(() => Promise.resolve([]));
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    containerOf(pane).dispatchPaste(pasteEvent("", [PNG]));
    await settle();
    expect(calls("pty_write")).toEqual([{ id: 1, data: "\x1bv" }]);
    expect(terminalOf(pane).pasted).toEqual([]);
  });

  it("types nothing when claude ends while the copied files are read", async () => {
    let answer: (paths: string[]) => void = () => undefined;
    copiedFiles(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    containerOf(pane).dispatchPaste(pasteEvent("", [PNG]));
    spawns[0].onExit.onmessage(0);
    await settle();
    answer([String.raw`C:\Users\Example\a.txt`]);
    await settle();
    expect(terminalOf(pane).pasted).toEqual([]);
    expect(calls("pty_write")).toEqual([]);
  });

  it("types only the accepted paths when some copied paths are refused", async () => {
    copiedFiles(() => Promise.resolve([String.raw`C:\Users\Example\a.txt`, 'C:\\bad"name.png']));
    const pane = openPane(1, recorder().handlers);
    await pane.start("new", FOLDER);
    containerOf(pane).dispatchPaste(pasteEvent("", []));
    await settle();
    expect(terminalOf(pane).pasted).toEqual([String.raw`C:\Users\Example\a.txt`]);
  });
});

describe("drop target marking", () => {
  it("marks a session tab's container with its tab id", () => {
    const pane = openPane(7, recorder().handlers);
    expect(containerOf(pane).attributes["data-tab"]).toBe("7");
  });

  it("leaves a replay's container unmarked", () => {
    const pane = new ReplayPane(parent as unknown as HTMLElement, 3);
    expect(containerOf(pane).attributes["data-tab"]).toBeUndefined();
  });
});

describe("ReplayPane", () => {
  it("opens a read-only terminal in its own container", () => {
    const pane = new ReplayPane(parent as unknown as HTMLElement, 3);
    expect(pane.tabId).toBe(3);
    expect(terminalOf(pane).options.disableStdin).toBe(true);
    expect(parent.children).toEqual([containerOf(pane)]);
  });

  it("disposes of its terminal and removes its container on close", () => {
    const pane = new ReplayPane(parent as unknown as HTMLElement, 3);
    pane.close();
    expect(terminalOf(pane).disposed).toBe(true);
    expect(parent.children).toEqual([]);
    expect(calls("pty_kill")).toEqual([]);
  });
});
