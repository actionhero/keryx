/**
 * Categorizes all framework errors. Each type maps to an HTTP status code via `ErrorStatusCodes`,
 * which apps can override per type with `config.server.web.errorStatusCodes`.
 * Actions should always throw `TypedError` with one of these types.
 */
export enum ErrorType {
  // general
  SERVER_INITIALIZATION = "SERVER_INITIALIZATION",
  SERVER_START = "SERVER_START",
  SERVER_STOP = "SERVER_STOP",

  // init
  CONFIG_ERROR = "CONFIG_ERROR",
  INITIALIZER_VALIDATION = "INITIALIZER_VALIDATION",
  ACTION_VALIDATION = "ACTION_VALIDATION",
  TASK_VALIDATION = "TASK_VALIDATION",
  SERVER_VALIDATION = "SERVER_VALIDATION",

  // session
  CONNECTION_SESSION_NOT_FOUND = "CONNECTION_SESSION_NOT_FOUND",

  // actions
  CONNECTION_SERVER_ERROR = "CONNECTION_SERVER_ERROR",
  CONNECTION_ACTION_NOT_FOUND = "CONNECTION_ACTION_NOT_FOUND",
  CONNECTION_ACTION_PARAM_REQUIRED = "CONNECTION_ACTION_PARAM_REQUIRED",
  CONNECTION_ACTION_PARAM_DEFAULT = "CONNECTION_ACTION_PARAM_DEFAULT",
  CONNECTION_ACTION_PARAM_VALIDATION = "CONNECTION_ACTION_PARAM_VALIDATION",
  CONNECTION_ACTION_PARAM_FORMATTING = "CONNECTION_ACTION_PARAM_FORMATTING",
  CONNECTION_ACTION_RUN = "CONNECTION_ACTION_RUN",
  CONNECTION_TYPE_NOT_FOUND = "CONNECTION_TYPE_NOT_FOUND",
  CONNECTION_NOT_SUBSCRIBED = "CONNECTION_NOT_SUBSCRIBED",
  CONNECTION_CHANNEL_AUTHORIZATION = "CONNECTION_CHANNEL_AUTHORIZATION",
  CONNECTION_CHANNEL_VALIDATION = "CONNECTION_CHANNEL_VALIDATION",

  CONNECTION_ACTION_TIMEOUT = "CONNECTION_ACTION_TIMEOUT",
  CONNECTION_RATE_LIMITED = "CONNECTION_RATE_LIMITED",
  CONNECTION_MCP_ELICITATION = "CONNECTION_MCP_ELICITATION",

  CONNECTION_TASK_DEFINITION = "CONNECTION_TASK_DEFINITION",

  // action outcomes, for actions to throw from `run()`
  /** The caller is authenticated but isn't allowed to do this (403). */
  FORBIDDEN = "FORBIDDEN",
  /** The request conflicts with the resource's current state, e.g. a taken username (409). */
  CONFLICT = "CONFLICT",
  /** The resource the action was asked about doesn't exist (404). Not for unknown actions. */
  NOT_FOUND = "NOT_FOUND",
}

/**
 * The default HTTP status code for each `ErrorType`. Override entries per app with
 * `config.server.web.errorStatusCodes` (merged over this table), or per error with
 * `TypedError`'s `status`. Resolve the status for an error with `errorStatus()`.
 */
export const ErrorStatusCodes: Record<ErrorType, number> = {
  [ErrorType.SERVER_INITIALIZATION]: 500,
  [ErrorType.SERVER_START]: 500,
  [ErrorType.SERVER_STOP]: 500,

  [ErrorType.CONFIG_ERROR]: 500,

  [ErrorType.INITIALIZER_VALIDATION]: 500,
  [ErrorType.ACTION_VALIDATION]: 500,
  [ErrorType.TASK_VALIDATION]: 500,
  [ErrorType.SERVER_VALIDATION]: 500,

  [ErrorType.CONNECTION_SESSION_NOT_FOUND]: 401,
  [ErrorType.CONNECTION_SERVER_ERROR]: 500,
  [ErrorType.CONNECTION_ACTION_NOT_FOUND]: 404,
  [ErrorType.CONNECTION_ACTION_PARAM_REQUIRED]: 406,
  [ErrorType.CONNECTION_ACTION_PARAM_DEFAULT]: 406,
  [ErrorType.CONNECTION_ACTION_PARAM_VALIDATION]: 406,
  [ErrorType.CONNECTION_ACTION_PARAM_FORMATTING]: 406,
  [ErrorType.CONNECTION_ACTION_RUN]: 500,
  [ErrorType.CONNECTION_TYPE_NOT_FOUND]: 406,
  [ErrorType.CONNECTION_NOT_SUBSCRIBED]: 406,
  [ErrorType.CONNECTION_CHANNEL_AUTHORIZATION]: 403,
  [ErrorType.CONNECTION_CHANNEL_VALIDATION]: 400,
  [ErrorType.CONNECTION_ACTION_TIMEOUT]: 408,
  [ErrorType.CONNECTION_RATE_LIMITED]: 429,
  [ErrorType.CONNECTION_MCP_ELICITATION]: 406,

  [ErrorType.CONNECTION_TASK_DEFINITION]: 500,

  [ErrorType.FORBIDDEN]: 403,
  [ErrorType.CONFLICT]: 409,
  [ErrorType.NOT_FOUND]: 404,
};

/**
 * One problem found while validating an action's params. A failed validation reports
 * every issue in the thrown `TypedError`'s `details.issues`, not just the first.
 */
export type ValidationIssue = {
  /** Dot-joined path to the offending field, e.g. `"participants.2.name"`. Empty for the whole input. */
  path: string;
  /** The Zod issue code, e.g. `"too_small"`, `"invalid_type"`, `"invalid_format"`. */
  code: string;
  /** Human-readable description of the problem. */
  message: string;
  /** `true` when the field is declared with `secret()`; its value is never echoed back. */
  secret?: boolean;
};

export type TypedErrorArgs = {
  /** Human-readable error message returned to the client. */
  message: string;
  /** The error category, which determines the HTTP status code. */
  type: ErrorType;
  /**
   * The underlying error being wrapped. Exposed via the standard ES2022 `Error.cause`
   * field, so `console.error(err)` prints the full "Caused by:" chain natively.
   */
  cause?: unknown;
  /** The param key that caused the error (for validation errors). */
  key?: string;
  /** The param value that caused the error (for validation errors). */
  value?: any;
  /**
   * Structured, JSON-serializable data about the error, returned to the client in the
   * error payload (HTTP, WebSocket, and MCP). Param validation failures set
   * `{ issues: ValidationIssue[] }`. Don't put secrets here: it's sent as-is.
   */
  details?: Record<string, unknown>;
  /**
   * HTTP status for this one error, overriding both `ErrorStatusCodes` and
   * `config.server.web.errorStatusCodes`. Leave unset to use the type's status.
   */
  status?: number;
};

/**
 * Structured error class for action and framework failures. Extends `Error` with an
 * `ErrorType` that maps to an HTTP status code, optional `key`/`value` fields for
 * param validation errors, optional `details` returned to the client, and an
 * optional `status` that overrides the type's HTTP status. When `cause` is provided, it is forwarded to the base
 * `Error` constructor so the native ES2022 cause chain is preserved — tooling that
 * inspects errors (Node's default printer, debuggers) will walk both stacks.
 */
export class TypedError extends Error {
  /** The error category, used to determine the HTTP status code (see `errorStatus()`). */
  type: ErrorType;
  /** The param key that caused the error (for validation errors). */
  key?: string;
  /** The param value that caused the error (for validation errors). */
  value?: any;
  /** Structured data about the error, returned to the client. Validation errors set `{ issues }`. */
  details?: Record<string, unknown>;
  /** HTTP status override for this error. See `errorStatus()`. */
  status?: number;

  constructor(args: TypedErrorArgs) {
    super(
      args.message,
      args.cause !== undefined ? { cause: args.cause } : undefined,
    );
    this.type = args.type;
    this.key = args.key;
    this.value = args.value;
    this.details = args.details;
    this.status = args.status;
  }
}
