// Side-effect imports: ensure module augmentation from all initializers is
// visible to tsc consumers. These only define classes and augment the API
// interface — no runtime side effects beyond module evaluation.
import "./initializers/actionts";
import "./initializers/channels";
import "./initializers/connections";
import "./initializers/db";
import "./initializers/hooks";
import "./initializers/mcp";
import "./initializers/oauth";
import "./initializers/observability";
import "./initializers/process";
import "./initializers/pubsub";
import "./initializers/redis";
import "./initializers/resque";
import "./initializers/servers";
import "./initializers/session";
import "./initializers/signals";
import "./initializers/swagger";

export * from "./api";
export type {
  ActionMiddleware,
  McpTaskConfig,
  McpTaskState,
  McpTaskStatus,
  McpUiConfig,
} from "./classes/Action";
export {
  HTTP_METHOD,
  MCP_APP_MIME_TYPE,
  MCP_RESPONSE_FORMAT,
} from "./classes/Action";
export type { ChannelMiddleware } from "./classes/Channel";
export { CHANNEL_NAME_PATTERN } from "./classes/Channel";
export type {
  ActContext,
  ActOutcome,
  AfterActHook,
  BeforeActHook,
} from "./classes/Connection";
export { CONNECTION_TYPE, Connection } from "./classes/Connection";
export { LogLevel } from "./classes/Logger";
export { McpUrlElicitationRequiredError } from "./classes/McpUrlElicitationRequiredError";
export type { KeryxPlugin, PluginGenerator } from "./classes/Plugin";
export { SSEResponse, StreamingResponse } from "./classes/StreamingResponse";
export {
  ErrorStatusCodes,
  ErrorType,
  TypedError,
  type TypedErrorArgs,
  type ValidationIssue,
} from "./classes/TypedError";
export { UIResponse } from "./classes/UIResponse";
export type { KeryxConfig } from "./config";
export type { OnEnqueueHook } from "./initializers/actionts";
export {
  type GenerateMigrationsOptions,
  MIGRATION_LOCK_KEY,
  migrateWithLock,
} from "./initializers/db";
export type {
  OnMcpConnectHook,
  OnMcpDisconnectHook,
  OnMcpMessageHook,
} from "./initializers/mcp";
export type {
  AfterJobHook,
  BeforeJobHook,
  JobContext,
  JobOutcome,
} from "./initializers/resque";
export type { SessionData } from "./initializers/session";
export { checkRateLimit, RateLimitMiddleware } from "./middleware/rateLimit";
export { TransactionMiddleware } from "./middleware/transaction";
export type {
  AfterRequestHook,
  BeforeRequestHook,
  OnConnectHook,
  OnDisconnectHook,
  OnMessageHook,
  RequestContext,
  RequestOutcome,
  WebServer,
} from "./servers/web";
export { buildProgram, type RunCliOptions, runCli } from "./util/cli";
export {
  parseTrustProxy,
  resolveClientIp,
  type TrustProxySetting,
} from "./util/clientIp";
export { deepMerge, deepMergeDefaults, loadFromEnvIfSet } from "./util/config";
export { getValidTypes } from "./util/generate";
export { globLoader, globModuleExports } from "./util/glob";
export type {
  McpElicitationAction,
  McpFormElicitationResult,
  McpUrlElicitationResult,
} from "./util/mcpElicitation";
export {
  type OpenApiSchemaConversion,
  type OpenApiSchemaObject,
  zodToOpenApiSchema,
} from "./util/openApiSchema";
export { type PaginatedResult, paginate } from "./util/pagination";
export { safeCompare } from "./util/safeCompare";
export type { JSONSchema } from "./util/swaggerSchemaGenerator";
export {
  computeActionsHash,
  generateSwaggerSchemas,
  loadCachedSchemas,
  writeSchemasCache,
} from "./util/swaggerSchemaGenerator";
export { toMarkdown } from "./util/toMarkdown";
export type { AfterCommitCallback, Transaction } from "./util/transaction";
export {
  afterCommit,
  assertDatabaseEnabled,
  withTransaction,
} from "./util/transaction";
export { errorStatus } from "./util/webResponse";
export {
  isSecret,
  isSecretPath,
  paginationInputs,
  secret,
  zBooleanFromString,
  zIdOrModel,
} from "./util/zodMixins";
