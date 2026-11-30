import type { ErrorType } from "../../classes/TypedError";
import { parseTrustProxy } from "../../util/clientIp";
import { loadFromEnvIfSet } from "../../util/config";

const port = await loadFromEnvIfSet("WEB_SERVER_PORT", 8080);
const host = await loadFromEnvIfSet("WEB_SERVER_HOST", "localhost");

export const configServerWeb = {
  enabled: await loadFromEnvIfSet("WEB_SERVER_ENABLED", true),
  port,
  host,
  applicationUrl: await loadFromEnvIfSet(
    "APPLICATION_URL",
    `http://${host}:${port}`,
  ),
  apiRoute: await loadFromEnvIfSet("WEB_SERVER_API_ROUTE", "/api"),
  // Trust `X-Forwarded-For` when resolving the client IP (`connection.identifier`,
  // rate-limit keys, logs). `false` (default) uses the socket address; `true` or a
  // hop count `n` takes the `n`th entry from the right; a comma-separated list of
  // IPs/CIDRs skips those proxies from the right. Only enable behind a proxy you control.
  trustProxy: parseTrustProxy(
    await loadFromEnvIfSet("WEB_SERVER_TRUST_PROXY", "false"),
  ),
  // Optional path (relative to the app's rootDir, or absolute) to a theme
  // stylesheet inlined into every framework-rendered HTML surface: the OAuth
  // authorization page and MCP App shells. Accepts a `.css` file or a
  // `.ts`/`.js` entrypoint that default-exports a CSS string. Empty = no theme.
  theme: await loadFromEnvIfSet("WEB_SERVER_THEME", ""),
  allowedOrigins: await loadFromEnvIfSet("WEB_SERVER_ALLOWED_ORIGINS", "*"),
  allowedMethods: await loadFromEnvIfSet(
    "WEB_SERVER_ALLOWED_METHODS",
    "HEAD, GET, POST, PUT, PATCH, DELETE, OPTIONS",
  ),
  allowedHeaders: await loadFromEnvIfSet(
    "WEB_SERVER_ALLOWED_HEADERS",
    "Content-Type",
  ),
  staticFiles: {
    enabled: await loadFromEnvIfSet("WEB_SERVER_STATIC_ENABLED", true),
    directory: await loadFromEnvIfSet("WEB_SERVER_STATIC_DIRECTORY", "assets"),
    route: await loadFromEnvIfSet("WEB_SERVER_STATIC_ROUTE", "/"),
    cacheControl: await loadFromEnvIfSet(
      "WEB_SERVER_STATIC_CACHE_CONTROL",
      "public, max-age=3600",
    ),
    etag: await loadFromEnvIfSet("WEB_SERVER_STATIC_ETAG", true),
  },
  websocket: {
    maxPayloadSize: await loadFromEnvIfSet("WS_MAX_PAYLOAD_SIZE", 65_536),
    maxMessagesPerSecond: await loadFromEnvIfSet(
      "WS_MAX_MESSAGES_PER_SECOND",
      20,
    ),
    maxSubscriptions: await loadFromEnvIfSet("WS_MAX_SUBSCRIPTIONS", 100),
    drainTimeout: await loadFromEnvIfSet("WS_DRAIN_TIMEOUT", 5000),
  },
  // HTTP status per `ErrorType`, merged over the framework's `ErrorStatusCodes`. Set
  // entries in your app's config, e.g. `{ CONNECTION_ACTION_PARAM_REQUIRED: 422 }` to
  // return 422 instead of 406 for invalid params. Empty = framework defaults.
  errorStatusCodes: {} as Partial<Record<ErrorType, number>>,
  includeStackInErrors: await loadFromEnvIfSet(
    "WEB_SERVER_INCLUDE_STACK_IN_ERRORS",
    (Bun.env.NODE_ENV ?? "development") !== "production",
  ),
  securityHeaders: {
    "Content-Security-Policy": await loadFromEnvIfSet(
      "WEB_SECURITY_CSP",
      "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; font-src 'self' https://cdn.jsdelivr.net data:; img-src 'self' data: blob:; connect-src 'self'; worker-src blob:",
    ),
    "X-Content-Type-Options": await loadFromEnvIfSet(
      "WEB_SECURITY_CONTENT_TYPE_OPTIONS",
      "nosniff",
    ),
    "X-Frame-Options": await loadFromEnvIfSet(
      "WEB_SECURITY_FRAME_OPTIONS",
      "DENY",
    ),
    "Strict-Transport-Security": await loadFromEnvIfSet(
      "WEB_SECURITY_HSTS",
      "max-age=31536000; includeSubDomains",
    ),
    "Referrer-Policy": await loadFromEnvIfSet(
      "WEB_SECURITY_REFERRER_POLICY",
      "strict-origin-when-cross-origin",
    ),
  } as Record<string, string>,
  maxBodySize: await loadFromEnvIfSet("WEB_MAX_BODY_SIZE", 10 * 1024 * 1024),
  compression: {
    enabled: await loadFromEnvIfSet("WEB_COMPRESSION_ENABLED", true),
    threshold: await loadFromEnvIfSet("WEB_COMPRESSION_THRESHOLD", 1024),
    encodings: ["gzip"] as "gzip"[],
  },
  correlationId: {
    header: await loadFromEnvIfSet("WEB_CORRELATION_ID_HEADER", "X-Request-Id"),
    trustProxy: await loadFromEnvIfSet("WEB_CORRELATION_ID_TRUST_PROXY", false),
  },
};
