---
description: Server class and the built-in transports — HTTP, WebSocket, CLI, and MCP via Bun.serve.
---

# Servers

Source: `packages/keryx/classes/Server.ts`, `packages/keryx/servers/web.ts`, `packages/keryx/initializers/mcp.ts`

Servers are the transport layer — they accept incoming connections and route them to actions. The framework ships with a web server (HTTP + WebSocket via `Bun.serve`), a CLI entry point, and an MCP server for AI agents. You could add others (gRPC, raw TCP, etc.) by extending the `Server` base class.

## Server Base Class

```ts
abstract class Server<T> {
  name: string;

  /** The underlying server object (e.g., Bun.Server) */
  server?: T;

  abstract initialize(): Promise<void>;
  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
}
```

Servers are auto-discovered from the `servers/` directory, just like actions and initializers.

## WebServer

The built-in web server uses `Bun.serve` to handle HTTP requests and WebSocket connections on the same port. It's configured via `config.server.web`.

If the server can't bind its port (for example, another process already holds it), `start()` logs the error and throws a `TypedError` with `ErrorType.SERVER_START`. `api.start()` rejects, and `keryx start` stops whatever had already started and exits with code 1. It doesn't retry.

### HTTP Request Flow

When an HTTP request comes in, the server:

1. Checks for a WebSocket upgrade — if the client is requesting a WebSocket connection, it upgrades transparently
2. Runs `beforeRequest` hooks — a hook that returns a `Response` answers the request here, skipping every step below it
3. Tries to serve a static file (if `staticFiles.enabled` is `true` and the path matches)
4. Matches the request path and method against registered action routes
5. Extracts params from path segments (`:param`), query string, and request body
6. Creates a `Connection`, calls `connection.act()` with the action name and params
7. Returns the JSON response with appropriate headers and status codes

Param loading order matters — later sources override earlier ones:

1. **Path params** (e.g., `/user/:id` → `{ id: "123" }`)
2. **Query params** (e.g., `?limit=10`)
3. **Body params** (JSON or FormData)

Body parsing keys off the base media type, so `application/json` and `application/json; charset=utf-8` are treated the same. Actions that declare [`web.rawBody`](/guide/actions#raw-request-bodies) skip step 5's body read entirely — they get path and query params only, and read the untouched body themselves via `connection.rawRequest`.

A body the server can't parse never reaches the action. That covers an empty or malformed JSON body, a JSON body that isn't an object, and a malformed multipart body. The server answers `400` with the usual `{ error: { message, type } }` envelope and CORS headers, and the error type is `CONNECTION_ACTION_PARAM_VALIDATION`. A body over `maxBodySize` gets `413` in the same envelope.

### WebSocket Message Flow

WebSocket connections are long-lived. After the initial HTTP upgrade, the client sends JSON messages with a `messageType` field:

| messageType     | What it does                                                  |
| --------------- | ------------------------------------------------------------- |
| `"action"`      | Execute an action — same validation and middleware as HTTP    |
| `"subscribe"`   | Subscribe to a PubSub channel (with middleware authorization) |
| `"unsubscribe"` | Unsubscribe from a channel                                    |

Action messages include `action`, `params`, and an optional `messageId` that's echoed back in the response so the client can correlate requests.

### Static Files

The web server can serve static files from a configured directory (default: `assets/`). This is useful for serving the frontend build output or other static assets alongside the API.

### HTTP Compression

The web server compresses responses using gzip when the client supports it (via `Accept-Encoding`). Compression is enabled by default for responses larger than 1024 bytes.

Streaming responses are never compressed: anything built from a `StreamingResponse`, any `text/event-stream` response, and any response from an action declaring `web.streaming`. They also get Bun's idle timeout disabled, so a stream that pauses between chunks isn't cut.

A response with no `Content-Length` has to be measured before the threshold can be applied. The server reads at most `threshold` bytes to decide, then either sends those bytes as-is or stream-compresses them plus the remainder — a large or slow body is never held in memory in full.

Configure via `config.server.web.compression`:

| Key         | Env Var                     | Default         | What it does                              |
| ----------- | --------------------------- | --------------- | ----------------------------------------- |
| `enabled`   | `WEB_COMPRESSION_ENABLED`   | `true`          | Enable/disable HTTP compression           |
| `threshold` | `WEB_COMPRESSION_THRESHOLD` | `1024`          | Minimum response size (bytes) to compress |
| `encodings` | —                           | `["gzip"]`      | Supported encodings (preference order)    |

### Static File Caching

When static file serving is enabled, the server supports ETag-based caching and `Cache-Control` headers. If a client sends `If-None-Match` with a matching ETag, the server returns `304 Not Modified` instead of the full file.

| Key                        | Env Var                           | Default                  | What it does                          |
| -------------------------- | --------------------------------- | ------------------------ | ------------------------------------- |
| `staticFiles.cacheControl` | `WEB_SERVER_STATIC_CACHE_CONTROL` | `"public, max-age=3600"` | Cache-Control header for static files |
| `staticFiles.etag`         | `WEB_SERVER_STATIC_ETAG`          | `true`                   | Enable ETag generation and 304s       |

### Client IP

`connection.identifier` (and the `ip` on `RequestContext`) is the TCP peer address unless `trustProxy` is set, in which case it's resolved from `X-Forwarded-For`. The OAuth registration limit, anonymous MCP limits, and `RateLimitMiddleware` all key on this IP. `resolveClientIp()` and `parseTrustProxy()` are exported from `keryx` if you need the same logic elsewhere.

| Key          | Env Var                  | Default | What it does                                                                                  |
| ------------ | ------------------------ | ------- | --------------------------------------------------------------------------------------------- |
| `trustProxy` | `WEB_SERVER_TRUST_PROXY` | `false` | `true`, a hop count, or a CIDR list; see [Security](/guide/security#client-ip-behind-a-proxy) |

### Correlation IDs

Every request is assigned a correlation ID (UUID) for distributed tracing. The ID is available on `connection.correlationId` and returned in the `X-Request-Id` response header. If a reverse proxy or upstream service sends an `X-Request-Id` header, the server can trust and propagate it instead of generating a new one.

| Key                        | Env Var                          | Default          | What it does                          |
| -------------------------- | -------------------------------- | ---------------- | ------------------------------------- |
| `correlationId.header`     | `WEB_CORRELATION_ID_HEADER`      | `"X-Request-Id"` | Header name for correlation IDs       |
| `correlationId.trustProxy` | `WEB_CORRELATION_ID_TRUST_PROXY` | `false`          | Trust incoming correlation ID headers |

### WebSocket Configuration

| Key                              | Env Var                      | Default | What it does                                    |
| -------------------------------- | ---------------------------- | ------- | ----------------------------------------------- |
| `websocket.maxPayloadSize`       | `WS_MAX_PAYLOAD_SIZE`        | `65536` | Max message size in bytes                       |
| `websocket.maxMessagesPerSecond` | `WS_MAX_MESSAGES_PER_SECOND` | `20`    | Rate limit per connection                       |
| `websocket.maxSubscriptions`     | `WS_MAX_SUBSCRIPTIONS`       | `100`   | Max channel subscriptions per connection        |
| `websocket.drainTimeout`         | `WS_DRAIN_TIMEOUT`           | `5000`  | Ms to wait for pending messages during shutdown |

### Configuration

All web server settings are in `config.server.web`:

| Key                     | Default       | What it does                  |
| ----------------------- | ------------- | ----------------------------- |
| `enabled`               | `true`        | Enable/disable the web server |
| `port`                  | `8080`        | Listen port                   |
| `host`                  | `"localhost"` | Bind address                  |
| `apiRoute`              | `"/api"`      | URL prefix for action routes  |
| `allowedOrigins`        | `"*"`         | CORS allowed origins          |
| `maxBodySize`           | `10485760`    | Max HTTP request body (bytes) |
| `staticFiles.enabled`   | `true`        | Serve static files            |
| `staticFiles.directory` | `"assets"`    | Directory for static files    |

## CLI "Server"

The CLI isn't technically a server — it's a separate entry point (`keryx.ts`) that uses [Commander](https://github.com/tj/commander.js) to register every action as a CLI command. But it goes through the same `Connection → act()` pipeline as HTTP and WebSocket.

The server boots in `RUN_MODE.CLI`, which tells initializers to skip transport-specific setup (like binding to a port). After the action executes, the process exits with the appropriate exit code.

```bash
# List all available actions
./keryx.ts actions

# Run an action
./keryx.ts "user:create" --name Evan --email evan@example.com --password secret -q | jq

# Start the full server
./keryx.ts start
```

## MCP Server

Source: `packages/keryx/initializers/mcp.ts`, `packages/keryx/initializers/oauth.ts`

The [MCP (Model Context Protocol)](https://modelcontextprotocol.io) server exposes actions as tools for AI agents. Unlike the web server and CLI, MCP is implemented as an initializer rather than a `Server` subclass — but it follows the same pattern of accepting requests and routing them through `Connection → act()`.

When enabled (`MCP_SERVER_ENABLED=true`), the MCP initializer:

1. Registers every action (where `mcp.tool !== false`) as an MCP tool
2. Registers actions with `mcp.resource` as MCP resources (static URI or URI template)
3. Registers actions with `mcp.prompt` as MCP prompts
4. Converts action names from `:` to `-` format (e.g., `user:create` → `user-create`)
5. Converts Zod input schemas to JSON Schema for tool/prompt parameter definitions
6. Handles Streamable HTTP transport at the configured route (default `/mcp`)

Each authenticated client gets its own `McpServer` instance, tracked by the `mcp-session-id` header.

### Authentication

MCP uses OAuth 2.1 with PKCE for authentication. The OAuth initializer (`packages/keryx/initializers/oauth.ts`) provides the required endpoints:

| Endpoint                                  | Method | Purpose                           |
| ----------------------------------------- | ------ | --------------------------------- |
| `/.well-known/oauth-protected-resource`   | GET    | Resource metadata (RFC 9728)      |
| `/.well-known/oauth-authorization-server` | GET    | Authorization server metadata     |
| `/oauth/register`                         | POST   | Dynamic client registration       |
| `/oauth/authorize`                        | GET    | Authorization page (login/signup) |
| `/oauth/authorize`                        | POST   | Process login/signup              |
| `/oauth/token`                            | POST   | Exchange code for access token    |

Clients may also skip registration entirely and use an HTTPS URL as their `client_id`; see [Client ID Metadata Documents](/guide/mcp#client-id-metadata-documents).

The authorization page is rendered from Mustache templates in `packages/keryx/templates/`. Actions tagged with `mcp.isLoginAction` or `mcp.isSignupAction` handle the actual authentication during the OAuth flow.

### Configuration

| Key              | Env Var                   | Default             |
| ---------------- | ------------------------- | ------------------- |
| `enabled`        | `MCP_SERVER_ENABLED`      | `false`             |
| `route`          | `MCP_SERVER_ROUTE`        | `"/mcp"`            |
| `instructions`   | `MCP_SERVER_INSTRUCTIONS` | package description |
| `oauthClientTtl` | `MCP_OAUTH_CLIENT_TTL`    | `2592000`           |
| `oauthCodeTtl`   | `MCP_OAUTH_CODE_TTL`      | `300`               |
| `oauthCimdEnabled` | `MCP_OAUTH_CIMD_ENABLED` | `true`             |

### Request Flow

1. MCP client sends a POST to `/mcp` with `Authorization: Bearer <token>`
2. The initializer verifies the token against Redis (`oauth:token:{token}`)
3. A new `Connection` is created with type `"mcp"` and the authenticated user's session
4. Action params are extracted from the MCP tool call arguments
5. `connection.act()` executes the action through the standard middleware pipeline.\*
6. The result is returned as an MCP tool response

\* During `run()`, the action may send a nested `elicitation/create` request if the client advertised that mode. A `McpUrlElicitationRequiredError` is mapped to JSON-RPC `-32042` so the client can finish a URL flow and retry. See [Elicitation](/guide/mcp#elicitation).

See the [MCP guide](/guide/mcp) for full usage details.
