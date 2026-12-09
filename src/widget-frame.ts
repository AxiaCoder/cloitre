import { convertFileSrc } from "@tauri-apps/api/core";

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

/** The two ways the widget is served: with its CSP, or without it to measure Tauri's barrier alone. */
export type FrameVariant = "csp" | "csp-off";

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

/** The query that selects `variant` on the `widget` protocol. */
export function variantQuery(variant: FrameVariant): string {
  return variant === "csp-off" ? "?csp=off" : "";
}

/** The address of the widget page served as `variant`, in the form the current OS uses. */
function widgetUrl(variant: FrameVariant): string {
  return convertFileSrc("index.html", "widget") + variantQuery(variant);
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
 * A column of the panel: the sandboxed frame served as `variant`, and the table
 * of what it reported. The frame is greeted with a port on its first load only,
 * so a frame that navigates itself gets no second port, and only that port's
 * messages are read.
 */
function frameColumn(variant: FrameVariant): HTMLElement {
  const column = document.createElement("section");
  column.style.flex = "1";
  column.style.minWidth = "0";
  column.style.overflow = "auto";
  const title = document.createElement("h3");
  title.textContent = variant === "csp" ? "Served with its CSP" : "Served without CSP (?csp=off)";
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.style.width = "100%";
  frame.style.height = "180px";
  frame.style.border = "1px solid var(--line)";
  const status = document.createElement("p");
  status.textContent = "Loading";
  const table = document.createElement("table");
  table.style.fontFamily = "var(--font-mono)";
  table.style.fontSize = "12px";
  frame.addEventListener("load", () => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (event: MessageEvent<unknown>) => {
      const results = parseProbeReport(event.data);
      if (results === undefined) {
        return;
      }
      const leaks = results.filter((entry) => !entry.blocked).length;
      status.textContent = `${String(results.length)} probes, ${String(leaks)} leaks`;
      renderTable(table, results);
    };
    frame.contentWindow?.postMessage({ type: "hello" }, "*", [channel.port2]);
    status.textContent = "Waiting for the probes";
  }, { once: true });
  frame.src = widgetUrl(variant);
  column.append(title, frame, status, table);
  return column;
}

/** Opens the panel along the right half of the window, both frame variants one above the other, and a button that closes it. Does nothing while it is open. */
function openPanel(): void {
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
  close.addEventListener("click", () => {
    panel.remove();
  });
  const columns = document.createElement("div");
  columns.style.display = "flex";
  columns.style.flexDirection = "column";
  columns.style.gap = "var(--sp-5)";
  columns.style.flex = "1";
  columns.style.minHeight = "0";
  columns.append(frameColumn("csp"), frameColumn("csp-off"));
  panel.append(close, columns);
  document.body.append(panel);
}

/** Adds the « Widget test » button to developer toolbar `controls`. Development builds only. */
export function mountWidgetFrame(controls: HTMLElement): void {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Widget test";
  button.addEventListener("click", openPanel);
  controls.append(button);
}
