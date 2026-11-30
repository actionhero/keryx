---
description: Built-in security features — rate limiting, security headers, cookie hardening, CORS, WebSocket protections, and OAuth validation.
---

# Security

Keryx ships with security defaults that are sensible for development and tightenable for production. Most features are configured via environment variables — no code changes needed to go from development to a hardened production deployment.

## Rate Limiting

Rate limiting uses a sliding window algorithm backed by Redis. It's implemented as action middleware, so you can apply it to specific actions or leave it off entirely.

### Setup

Add `RateLimitMiddleware` to any action:

```ts
import { RateLimitMiddleware } from "keryx";

export class UserCreate implements Action {
  name = "user:create";
  middleware = [RateLimitMiddleware];
  // ...
}
```

The middleware identifies clients by user ID (if authenticated) or IP address (if not), and applies different limits to each. Behind a load balancer or reverse proxy, set `WEB_SERVER_TRUST_PROXY` so the IP is the visitor's, not the proxy's. Otherwise every anonymous visitor shares one bucket. See [Client IP Behind a Proxy](#client-ip-behind-a-proxy).

| Config Key             | Env Var                   | Default       | Description                          |
| ---------------------- | ------------------------- | ------------- | ------------------------------------ |
| `enabled`              | `RATE_LIMIT_ENABLED`      | `true`        | Master toggle (disabled in test)     |
| `windowMs`             | `RATE_LIMIT_WINDOW_MS`    | `60000`       | Sliding window size (ms)             |
| `unauthenticatedLimit` | `RATE_LIMIT_UNAUTH_LIMIT` | `20`          | Max requests per window (no session) |
| `authenticatedLimit`   | `RATE_LIMIT_AUTH_LIMIT`   | `200`         | Max requests per window (logged in)  |
| `keyPrefix`            | `RATE_LIMIT_KEY_PREFIX`   | `"ratelimit"` | Redis key prefix                     |

When a client exceeds the limit, the action returns a `429` with a message indicating how many seconds until the window resets. Rate limit info is also included in response headers (`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`).

### Custom Limits

The `checkRateLimit()` function is exported for use outside of action middleware — for example, the OAuth registration endpoint uses it with a stricter limit:

```ts
import { checkRateLimit } from "keryx";

const info = await checkRateLimit(`oauth-register:${ip}`, false, {
  limit: config.rateLimit.oauthRegisterLimit, // default: 5
  windowMs: config.rateLimit.oauthRegisterWindowMs, // default: 1 hour
});
```

## Security Headers

Every HTTP response includes security headers by default. Each is configurable via environment variable:

| Header                      | Env Var                             | Default                                                                                                                                                                                                                                       |
| --------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Content-Security-Policy`   | `WEB_SECURITY_CSP`                  | `default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; font-src 'self' https://cdn.jsdelivr.net data:; img-src 'self' data: blob:; connect-src 'self'; worker-src blob:` |
| `X-Content-Type-Options`    | `WEB_SECURITY_CONTENT_TYPE_OPTIONS` | `nosniff`                                                                                                                                                                                                                                     |
| `X-Frame-Options`           | `WEB_SECURITY_FRAME_OPTIONS`        | `DENY`                                                                                                                                                                                                                                        |
| `Strict-Transport-Security` | `WEB_SECURITY_HSTS`                 | `max-age=31536000; includeSubDomains`                                                                                                                                                                                                         |
| `Referrer-Policy`           | `WEB_SECURITY_REFERRER_POLICY`      | `strict-origin-when-cross-origin`                                                                                                                                                                                                             |

These defaults are production-ready. The CSP allows loading scripts, styles, and fonts from `cdn.jsdelivr.net` (used by the built-in Swagger UI and OAuth pages). Tighten or adjust via `WEB_SECURITY_CSP` for your needs.

## Cookie Security

Session cookies are configured with security flags:

| Config Key       | Env Var                    | Default    | Description                                  |
| ---------------- | -------------------------- | ---------- | -------------------------------------------- |
| `cookieHttpOnly` | `SESSION_COOKIE_HTTP_ONLY` | `true`     | Prevents JavaScript access to the cookie     |
| `cookieSecure`   | `SESSION_COOKIE_SECURE`    | `false`    | Only send cookie over HTTPS                  |
| `cookieSameSite` | `SESSION_COOKIE_SAME_SITE` | `"Strict"` | CSRF protection (`Strict`, `Lax`, or `None`) |

For production, set `SESSION_COOKIE_SECURE=true` so cookies are only transmitted over HTTPS. The `SameSite=Strict` default prevents CSRF attacks by ensuring cookies aren't sent on cross-origin requests.

## CORS

Cross-origin request handling is configured on the web server:

| Config Key       | Env Var                      | Default                                          |
| ---------------- | ---------------------------- | ------------------------------------------------ |
| `allowedOrigins` | `WEB_SERVER_ALLOWED_ORIGINS` | `"*"`                                            |
| `allowedMethods` | `WEB_SERVER_ALLOWED_METHODS` | `"HEAD, GET, POST, PUT, PATCH, DELETE, OPTIONS"` |
| `allowedHeaders` | `WEB_SERVER_ALLOWED_HEADERS` | `"Content-Type"`                                 |

**Important:** When `allowedOrigins` is `"*"` (the default), the server will not send `Access-Control-Allow-Credentials: true` — this follows the browser spec that forbids wildcard origins with credentials. For production, set `WEB_SERVER_ALLOWED_ORIGINS` to your specific domain(s) so that credentialed requests (cookies, auth headers) work correctly.

## Request Body Size Limits

HTTP request bodies are limited to prevent memory exhaustion from oversized payloads. The limit is enforced in two layers:

1. **Pre-flight check** — if the request includes a `Content-Length` header larger than the limit, the server rejects it immediately with `413 Payload Too Large` before reading any body data
2. **Read-time check** — when parsing the body (JSON, form data, or multipart), the raw byte size is verified before parsing begins, catching chunked requests that omit `Content-Length`

| Config Key    | Env Var            | Default              | Description                           |
| ------------- | ------------------ | -------------------- | ------------------------------------- |
| `maxBodySize` | `WEB_MAX_BODY_SIZE` | `10485760` (10 MB)  | Max request body size in bytes        |

Set `WEB_MAX_BODY_SIZE=0` to disable the limit entirely (not recommended for production).

The WebSocket transport has its own payload limit via `websocket.maxPayloadSize` (default 64 KB) — see [WebSocket Protections](#websocket-protections) below.

## WebSocket Protections

WebSocket connections have several layers of protection:

### Origin Validation

Before upgrading an HTTP connection to WebSocket, the server validates the `Origin` header against `config.server.web.allowedOrigins`. If the origin doesn't match, the upgrade is rejected. This prevents Cross-Site WebSocket Hijacking (CSWSH) attacks.

### Message Limits

| Config Key                       | Env Var                      | Default | Description                        |
| -------------------------------- | ---------------------------- | ------- | ---------------------------------- |
| `websocket.maxPayloadSize`       | `WS_MAX_PAYLOAD_SIZE`        | `65536` | Max message size in bytes (64 KB)  |
| `websocket.maxMessagesPerSecond` | `WS_MAX_MESSAGES_PER_SECOND` | `20`    | Per-connection rate limit          |
| `websocket.maxSubscriptions`     | `WS_MAX_SUBSCRIPTIONS`       | `100`   | Max channel subscriptions per conn |

Messages exceeding the payload size are rejected. Clients sending more than the per-second limit are disconnected. These protect against resource exhaustion from misbehaving or malicious clients.

### Channel Validation

- **Channel names** must match the pattern `/^[a-zA-Z0-9:._-]{1,200}$/` — alphanumeric characters plus `:`, `.`, `_`, `-`, max 200 characters
- **Undefined channels** are rejected — if no registered channel matches the requested name, the subscription is denied with a `CONNECTION_CHANNEL_AUTHORIZATION` error

## OAuth Security

The MCP server's OAuth 2.1 implementation includes several hardening measures:

### Redirect URI Validation

When clients register via `/oauth/register`, redirect URIs are validated:

- Must be a valid URL
- Must not contain a fragment (`#`)
- Must not contain userinfo (username/password in the URL)
- Must use HTTPS for non-localhost URIs

When authorizing or exchanging authorization codes, the redirect URI must match a registered URI using exact string comparison (per RFC 6749 §3.1.2.3), with one exception: for `http:` loopback URIs (`localhost`, `127.0.0.1`, `[::1]`) the port is ignored, as [RFC 8252 §7.3](https://datatracker.ietf.org/doc/html/rfc8252#section-7.3) requires — a CLI or native client takes an ephemeral port from the OS when it starts its callback listener, so it cannot register the port ahead of time. Scheme, host, path, query, and fragment stay byte-exact, and `localhost` still does not match `127.0.0.1`.

### Client ID Metadata Documents

A client may identify itself with an HTTPS URL as its `client_id` instead of registering ([MCP 2026-07-28 / SEP-991](/guide/mcp#client-id-metadata-documents)). Because that makes the authorization server fetch a URL an untrusted caller chose, the fetch is constrained:

- **SSRF guard** — the host must resolve to a publicly routable address. Loopback, private (RFC 1918), link-local (including `169.254.169.254`, the cloud instance-metadata endpoint), CGNAT, benchmarking, documentation, multicast, and reserved ranges are refused, for IPv4 and IPv6 alike (including IPv4-mapped, NAT64, and Teredo forms). Set `MCP_OAUTH_CIMD_ALLOW_PRIVATE_HOSTS=true` **only** in local development. The check runs before the request, so a hostname whose DNS records change between the lookup and the fetch could still be re-pointed; egress-filter the process if you need a hard guarantee.
- **No redirects** — a `3xx` is rejected rather than followed, so a redirect cannot hop past the host check to a private address.
- **Bounded reads** — the response must be HTTP 200, served as JSON, within `MCP_OAUTH_CIMD_FETCH_TIMEOUT_MS`, and no larger than `MCP_OAUTH_CIMD_MAX_BYTES` (streamed and aborted once the cap is passed, whether or not `Content-Length` is honest).
- **Self-consistency** — the document's `client_id` must exactly equal the URL it was served from, so a document cannot claim an identity it is not hosted at.
- **Exact redirect URI match** — the request's `redirect_uri` must appear verbatim in the document, apart from the loopback port exception above, and each `redirect_uris` entry is validated by the rules above. That exception is what lets a CLI client declare `http://localhost/callback` in its document and authorize on whatever port it ends up binding.
- **Consent transparency** — the authorization page names the client and always displays the host the authorization is redirected to, with an added warning for loopback callbacks, which a metadata document cannot attest to.

Only successful lookups are cached; a rejected document is refetched on the next attempt rather than remembered.

Set `MCP_OAUTH_CIMD_ENABLED=false` to turn the mechanism off entirely — the authorization server then stops advertising `client_id_metadata_document_supported` and clients fall back to `POST /oauth/register`.

### Registration Rate Limiting

OAuth client registration (`POST /oauth/register`) has a separate, stricter rate limit to prevent abuse:

| Config Key              | Env Var                               | Default   | Description                  |
| ----------------------- | ------------------------------------- | --------- | ---------------------------- |
| `oauthRegisterLimit`    | `RATE_LIMIT_OAUTH_REGISTER_LIMIT`     | `5`       | Max registrations per window |
| `oauthRegisterWindowMs` | `RATE_LIMIT_OAUTH_REGISTER_WINDOW_MS` | `3600000` | Window size (1 hour)         |

### Anonymous MCP Sessions

With `MCP_AUTH_MODE=optional`, clients without a token can open MCP sessions and call actions marked `mcp.public`. Every anonymous MCP request counts against the unauthenticated per-IP limit, and opening a session also counts against a stricter one. Anonymous sessions also expire sooner (`MCP_ANONYMOUS_SESSION_TTL`, default 1 hour). See [Public (Anonymous) Access](/guide/mcp#public-anonymous-access).

| Config Key                 | Env Var                              | Default | Description                              |
| -------------------------- | ------------------------------------ | ------- | ---------------------------------------- |
| `mcpAnonymousInitLimit`    | `RATE_LIMIT_MCP_ANON_INIT_LIMIT`     | `10`    | Max new anonymous sessions per window    |
| `mcpAnonymousInitWindowMs` | `RATE_LIMIT_MCP_ANON_INIT_WINDOW_MS` | `60000` | Window size (1 minute)                   |

## Error Stack Traces

By default, error responses include stack traces in development but omit them in production:

| Config Key | Env Var                              | Default                      |
| ---------- | ------------------------------------ | ---------------------------- |
| Web server | `WEB_SERVER_INCLUDE_STACK_IN_ERRORS` | `true` (dev), `false` (prod) |
| CLI        | `CLI_INCLUDE_STACK_IN_ERRORS`        | `true`                       |

The web server default is based on `NODE_ENV` — when `NODE_ENV=production`, stack traces are automatically hidden from HTTP responses to avoid leaking internal implementation details.

If the server boots with `includeStackInErrors=true` and binds to a non-localhost address, a warning is logged at startup. Stack traces in error responses leak deployment paths, package structure, and file/line numbers. To suppress them on a non-production host that is publicly reachable, set `WEB_SERVER_INCLUDE_STACK_IN_ERRORS=false` (or `NODE_ENV=production`).

## Reverse Proxy & Forwarded Headers

The server can derive its external-facing origin (used in OAuth metadata, MCP `WWW-Authenticate` URLs, and protected-resource metadata) from `X-Forwarded-Proto` and `X-Forwarded-Host` headers. Because any client can spoof these headers when the server is reachable directly, trusting them unconditionally would let an attacker poison OAuth discovery responses and redirect MCP clients to attacker-controlled hosts.

By default, `oauthTrustProxy` is `false` and forwarded headers are ignored — origin resolution falls back to `applicationUrl` (when set) or the request URL. Enable it only when the server is behind a reverse proxy that strips client-supplied `X-Forwarded-*` headers and sets them itself.

| Key               | Env Var                 | Default | Description                                                  |
| ----------------- | ----------------------- | ------- | ------------------------------------------------------------ |
| `oauthTrustProxy` | `MCP_OAUTH_TRUST_PROXY` | `false` | Honor `X-Forwarded-Proto` / `X-Forwarded-Host` (and `Host`). |

For most production deployments, set `APPLICATION_URL` to your canonical external URL — it takes precedence over any forwarded headers and is the safest configuration regardless of `oauthTrustProxy`.

## Client IP Behind a Proxy

By default, the client IP (`connection.identifier`, the `ip` passed to request hooks, IP-keyed rate limits, and log lines) is the address of the TCP peer. Behind a load balancer or reverse proxy (nginx, Render, Fly, Heroku, Cloudflare), that peer is the proxy, so every visitor looks like the same client.

Set `trustProxy` to read the client IP from `X-Forwarded-For` instead. Each proxy appends the address it received the request from to the right of that header, so anything to the left of your own proxies may have been written by the client. Keryx only reads as far left as you tell it to trust:

| Value                   | Env Var example                         | Client IP                                                                                                                                                              |
| ----------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `false` (default)       | `WEB_SERVER_TRUST_PROXY=false`          | The TCP peer address; `X-Forwarded-For` is ignored                                                                                                                     |
| `true`                  | `WEB_SERVER_TRUST_PROXY=true`           | The right-most `X-Forwarded-For` entry (one proxy in front of the server)                                                                                              |
| a hop count `n`         | `WEB_SERVER_TRUST_PROXY=2`              | The `n`th `X-Forwarded-For` entry from the right (`n` proxies in a chain, such as a CDN plus a load balancer)                                                          |
| a list of IPs and CIDRs | `WEB_SERVER_TRUST_PROXY=10.0.0.0/8,::1` | Walks right to left, skipping addresses in these ranges; the first address outside them is the client. `X-Forwarded-For` is ignored unless the TCP peer is in the list |

If the header is missing or the selected entry isn't a valid IP address, Keryx falls back to the TCP peer address. Ports (`203.0.113.5:4711`, `[2001:db8::1]:443`) are stripped.

With `true`, a client that sends `X-Forwarded-For: 1.1.1.1` through your proxy arrives as `1.1.1.1, <real IP>`, and Keryx still picks the real IP. Set the hop count to the number of proxies you run: a count that's too high lets clients choose their own IP. Only enable this when the server can't be reached except through those proxies.

| Config Key   | Env Var                  | Default | Description                                                     |
| ------------ | ------------------------ | ------- | --------------------------------------------------------------- |
| `trustProxy` | `WEB_SERVER_TRUST_PROXY` | `false` | How far to trust `X-Forwarded-For` when resolving the client IP |

## Correlation IDs

When a reverse proxy or load balancer sets a correlation ID header (e.g. `X-Request-Id`), the server can propagate it through the stack for distributed tracing. Enable this by setting `trustProxy` to `true` — the server will read the configured header from the incoming request and echo it back in the response. If the header is not present on a request, no correlation ID is set.

| Config Key   | Env Var                          | Default          | Description                                                   |
| ------------ | -------------------------------- | ---------------- | ------------------------------------------------------------- |
| `header`     | `WEB_CORRELATION_ID_HEADER`      | `"X-Request-Id"` | Header name to read/echo (empty string to disable)            |
| `trustProxy` | `WEB_CORRELATION_ID_TRUST_PROXY` | `false`          | Read and echo the incoming correlation ID header from proxies |

Correlation IDs appear in action log lines as `[cor:<id>]`:

```
[ACTION:WEB:OK] status (3ms) [GET] 127.0.0.1(http://localhost:8080/api/status) [cor:a1b2c3d4-...] {}
```

For fan-out tasks, you can propagate the parent's correlation ID to child jobs via `correlationId` in the fan-out options:

```ts
const result = await api.actions.fanOut("child:action", inputsArray, "worker", {
  correlationId: connection.correlationId,
});
```

## Static File Path Traversal

Static file serving validates requested paths to prevent directory traversal attacks. Requests containing `..` segments that would escape the configured static files directory are rejected with a `403`.

## Production Checklist

When deploying to production, review these environment variables:

```bash
# Cookie security — require HTTPS
SESSION_COOKIE_SECURE=true

# External origin — set to your canonical URL (used for OAuth/MCP metadata)
APPLICATION_URL=https://yourapp.com

# Trust proxy — only enable behind a reverse proxy that strips client X-Forwarded-* headers
# MCP_OAUTH_TRUST_PROXY=true

# Client IP — read X-Forwarded-For when behind a load balancer (hop count or CIDR list)
# WEB_SERVER_TRUST_PROXY=1

# CORS — restrict to your domain
WEB_SERVER_ALLOWED_ORIGINS=https://yourapp.com

# Request body size — tune for your payload needs (default 10 MB)
WEB_MAX_BODY_SIZE=10485760

# Rate limiting — tune for your traffic
RATE_LIMIT_ENABLED=true
RATE_LIMIT_UNAUTH_LIMIT=20
RATE_LIMIT_AUTH_LIMIT=200

# Error responses — hide internals
NODE_ENV=production
# (stack traces auto-disabled when NODE_ENV=production)

# Security headers — defaults are good, customize CSP if needed
WEB_SECURITY_CSP="default-src 'self'; script-src 'self'"
```
