import type { Connection } from "../classes/Connection";
import { StreamingResponse } from "../classes/StreamingResponse";
import { ErrorStatusCodes, type TypedError } from "../classes/TypedError";
import { config } from "../config";
import { buildCorsHeaders } from "../util/http";

export const EOL = "\r\n";

export function getSecurityHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(
    config.server.web.securityHeaders,
  )) {
    if (value) headers[key] = value;
  }
  return headers;
}

export const buildHeaders = (
  connection?: Connection,
  requestOrigin?: string,
) => {
  const headers: Record<string, string> = {};

  headers["Content-Type"] = "application/json";
  headers["X-SERVER-NAME"] = config.process.name;

  const cors = buildCorsHeaders(requestOrigin, {
    "Access-Control-Allow-Methods": config.server.web.allowedMethods,
    "Access-Control-Allow-Headers": config.server.web.allowedHeaders,
  });
  // Only attach credentials for a specific, allow-listed origin — never for the
  // wildcard "*". Browsers forbid combining "*" with credentials, and reflecting
  // an arbitrary origin alongside credentials would let any site read a victim's
  // authenticated responses (see buildCorsHeaders in util/http.ts).
  if (
    cors["Access-Control-Allow-Origin"] &&
    cors["Access-Control-Allow-Origin"] !== "*"
  ) {
    cors["Access-Control-Allow-Credentials"] = "true";
  }
  Object.assign(headers, cors);

  Object.assign(headers, getSecurityHeaders());

  if (connection) {
    const secure =
      config.session.cookieSecure ||
      config.server.web.applicationUrl.startsWith("https");
    const flags = [
      `${config.session.cookieName}=${connection.id}`,
      `Max-Age=${config.session.ttl}`,
      "Path=/",
      config.session.cookieHttpOnly ? "HttpOnly" : "",
      `SameSite=${config.session.cookieSameSite}`,
      secure ? "Secure" : "",
    ]
      .filter(Boolean)
      .join("; ");
    headers["Set-Cookie"] = flags;

    if (connection.rateLimitInfo) {
      const rateLimitInfo = connection.rateLimitInfo;
      headers["X-RateLimit-Limit"] = String(rateLimitInfo.limit);
      headers["X-RateLimit-Remaining"] = String(rateLimitInfo.remaining);
      headers["X-RateLimit-Reset"] = String(rateLimitInfo.resetAt);
      if (rateLimitInfo.retryAfter !== undefined) {
        headers["Retry-After"] = String(rateLimitInfo.retryAfter);
      }
    }

    if (config.server.web.correlationId.header && connection.correlationId) {
      headers[config.server.web.correlationId.header] =
        connection.correlationId;
    }
  }

  return headers;
};

export function buildResponse(
  connection: Connection,
  response: Object,
  status = 200,
  requestOrigin?: string,
) {
  if (response instanceof StreamingResponse) {
    return response.toResponse(buildHeaders(connection, requestOrigin));
  }

  if (response instanceof Response) {
    return mergeKeryxHeaders(response, buildHeaders(connection, requestOrigin));
  }

  return new Response(JSON.stringify(response, null, 2) + EOL, {
    status,
    headers: buildHeaders(connection, requestOrigin),
  });
}

/**
 * Whether a `Cache-Control` header lets shared caches (CDNs, proxies) store the response:
 * it has a `public` or `s-maxage` directive, and no directive that forbids shared caching.
 * Directive names are matched case-insensitively.
 *
 * `no-store` and an unqualified `private` win over `public`/`s-maxage`, since either one
 * forbids a shared cache from storing the response. A qualified `private="field"` only
 * marks those fields as private, so it doesn't count.
 *
 * @param cacheControl - The `Cache-Control` header value, or `null`/`undefined` if absent.
 * @returns `true` if a shared cache may store the response; `false` otherwise, including
 *   when the header is missing.
 */
export function isSharedCacheable(
  cacheControl: string | null | undefined,
): boolean {
  if (!cacheControl) return false;
  let shared = false;
  for (const directive of cacheControl.split(",")) {
    const [rawName, value] = directive.split("=", 2);
    const name = rawName.trim().toLowerCase();
    if (name === "no-store") return false;
    if (name === "private" && value === undefined) return false;
    if (name === "public" || name === "s-maxage") shared = true;
  }
  return shared;
}

/**
 * Add Keryx's standard headers (session cookie, CORS, security, rate-limit, correlation
 * ID) to a raw `Response` returned from an action, so a passthrough response behaves like
 * a JSON one. Headers the action set itself win: Keryx only fills in what is missing.
 *
 * - `Content-Type` is never added — the action's body decides it.
 * - `Set-Cookie` is appended rather than replaced, so the action's own cookies survive.
 *   The session cookie is skipped if the action already set a cookie with the session's
 *   name (`config.session.cookieName`), or if the response is cacheable by shared caches
 *   (`public` or `s-maxage` without `private` or `no-store`; see {@link isSharedCacheable}). A
 *   CDN won't cache a response that sets a cookie, and one that does would hand a
 *   visitor's session ID to everyone served the cached copy.
 *
 * The headers are changed in place, which keeps Bun's handling of bodies such as
 * `Bun.file()`. If the response's headers are immutable (e.g. a `Response` from
 * `fetch()` in some runtimes), a copy with the merged headers is returned instead.
 *
 * @param response - The `Response` the action returned.
 * @param keryxHeaders - The headers from {@link buildHeaders} for this connection.
 * @returns The response carrying the merged headers: the same object, or a copy.
 */
export function mergeKeryxHeaders(
  response: Response,
  keryxHeaders: Record<string, string>,
): Response {
  const apply = (headers: Headers) => {
    for (const [name, value] of Object.entries(keryxHeaders)) {
      const lower = name.toLowerCase();
      if (lower === "content-type") continue;
      if (lower === "set-cookie") {
        if (isSharedCacheable(headers.get("Cache-Control"))) continue;
        const sessionCookiePrefix = `${config.session.cookieName}=`;
        const alreadySet = headers
          .getSetCookie()
          .some((cookie) => cookie.trimStart().startsWith(sessionCookiePrefix));
        if (!alreadySet) headers.append(name, value);
      } else if (!headers.has(name)) {
        headers.set(name, value);
      }
    }
  };

  try {
    apply(response.headers);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    apply(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

export function buildError(
  connection: Connection | undefined,
  error: TypedError,
  status = 500,
  requestOrigin?: string,
) {
  return new Response(
    JSON.stringify({ error: buildErrorPayload(error) }, null, 2) + EOL,
    {
      status,
      headers: buildHeaders(connection, requestOrigin),
    },
  );
}

/**
 * The HTTP status to return for an error. In order of precedence: the error's own
 * `status`, then `config.server.web.errorStatusCodes[error.type]`, then the
 * framework default in `ErrorStatusCodes`, then 500.
 *
 * @param error - The error to resolve a status for.
 * @returns An HTTP status code.
 */
export function errorStatus(error: TypedError): number {
  return (
    error.status ??
    config.server.web.errorStatusCodes?.[error.type] ??
    ErrorStatusCodes[error.type] ??
    500
  );
}

/**
 * The JSON error body sent to HTTP and WebSocket clients: `message`, `type`, `timestamp`,
 * and, when set, `key`/`value` (the first invalid param), `details` (for validation
 * failures, `{ issues }` listing every invalid field), and `stack` (when
 * `config.server.web.includeStackInErrors` is on).
 *
 * @param error - The error to serialize.
 */
export function buildErrorPayload(error: TypedError) {
  return {
    message: error.message,
    type: error.type,
    timestamp: new Date().getTime(),
    key: error.key !== undefined ? error.key : undefined,
    value: error.value !== undefined ? error.value : undefined,
    ...(error.details !== undefined ? { details: error.details } : {}),
    ...(config.server.web.includeStackInErrors ? { stack: error.stack } : {}),
  };
}
