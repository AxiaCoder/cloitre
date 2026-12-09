/** Version of the messages exchanged between Cloître and a widget over its port. */
export const CONTRACT_VERSION = 1;

/** Theme tokens given to a widget: CSS custom property name to value. */
export type Theme = Readonly<Record<string, string>>;

/** First message to a widget: the contract version, the project folder and the theme. */
export interface HelloMessage {
  type: "hello";
  version: number;
  projectPath: string;
  theme: Theme;
}

/** Sent to a widget when the theme changes. */
export interface ThemeMessage {
  type: "theme";
  theme: Theme;
}

/** Outcome of a command the widget asked to run. */
export interface ResultMessage {
  type: "result";
  commandId: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** The type of a widget message, or `unknown` when the message has no known type. */
export type RefusedRequest = WidgetMessage["type"] | "unknown";

/** Answer to a widget message that is malformed or not allowed. */
export interface RefusedMessage {
  type: "refused";
  request: RefusedRequest;
  reason: string;
}

/** Every message Cloître sends to a widget. */
export type CloitreMessage = HelloMessage | ThemeMessage | ResultMessage | RefusedMessage;

/** A widget asks to run a command declared in its manifest. */
export interface RunMessage {
  type: "run";
  commandId: string;
}

/** A widget asks to open address `url`, which must be under a link declared in its manifest. */
export interface OpenMessage {
  type: "open";
  linkId: string;
  url: string;
}

/** A widget says it is still responsive. */
export interface AliveMessage {
  type: "alive";
}

/** Every message a widget may send to Cloître. */
export type WidgetMessage = RunMessage | OpenMessage | AliveMessage;

/** The string fields each widget message carries besides `type`, in the order they are checked. */
const STRING_FIELDS: Readonly<Record<WidgetMessage["type"], readonly string[]>> = {
  run: ["commandId"],
  open: ["linkId", "url"],
  alive: [],
};

/** Whether `type` names a message a widget may send. */
function isWidgetMessageType(type: unknown): type is WidgetMessage["type"] {
  return type === "run" || type === "open" || type === "alive";
}

/**
 * Reads a message received from a widget.
 *
 * Returns the typed message, or the refusal to send back when `data` is not an
 * object, has no known `type`, misses one of its fields, carries one with the
 * wrong type, or has a field the contract does not define.
 */
export function parseWidgetMessage(data: unknown): WidgetMessage | RefusedMessage {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return refused("unknown", "the message is not an object");
  }
  const fields = data as Record<string, unknown>;
  const type = fields.type;
  if (!isWidgetMessageType(type)) {
    return refused("unknown", "unknown message type");
  }
  const expected = STRING_FIELDS[type];
  const unexpected = Object.keys(fields).find((key) => key !== "type" && !expected.includes(key));
  if (unexpected !== undefined) {
    return refused(type, `unexpected field ${unexpected}`);
  }
  const invalid = expected.find((field) => typeof fields[field] !== "string");
  if (invalid !== undefined) {
    return refused(type, `missing or invalid field ${invalid}`);
  }
  const text = (field: string): string => fields[field] as string;
  switch (type) {
    case "run":
      return { type, commandId: text("commandId") };
    case "open":
      return { type, linkId: text("linkId"), url: text("url") };
    case "alive":
      return { type };
  }
}

/** Builds the first message to a widget, with the current contract version. */
export function helloMessage(projectPath: string, theme: Theme): HelloMessage {
  return { type: "hello", version: CONTRACT_VERSION, projectPath, theme };
}

/** Builds the message that gives a widget the new theme. */
export function themeMessage(theme: Theme): ThemeMessage {
  return { type: "theme", theme };
}

/** Builds the outcome of command `commandId`; `exitCode` is the process exit code. */
export function resultMessage(commandId: string, exitCode: number, stdout: string, stderr: string): ResultMessage {
  return { type: "result", commandId, exitCode, stdout, stderr };
}

/** Builds the refusal of a widget message of type `request`, with a reason readable by the widget author. */
export function refused(request: RefusedRequest, reason: string): RefusedMessage {
  return { type: "refused", request, reason };
}
