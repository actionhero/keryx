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
    return response;
  }

  return new Response(JSON.stringify(response, null, 2) + EOL, {
    status,
    headers: buildHeaders(connection, requestOrigin),
  });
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
