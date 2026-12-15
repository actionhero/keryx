import { randomUUID } from "node:crypto";
import { parse } from "node:url";
import type { ServerWebSocket } from "bun";
import { api, logger } from "../api";
import { type HTTP_METHOD } from "../classes/Action";
import { CONNECTION_TYPE, Connection } from "../classes/Connection";
import { Server } from "../classes/Server";
import { StreamingResponse } from "../classes/StreamingResponse";
import { ErrorType, TypedError } from "../classes/TypedError";
import { config } from "../config";
import type { PubSubMessage } from "../initializers/pubsub";
import { ansi } from "../util/ansi";
import { resolveClientIp } from "../util/clientIp";
import { isOriginAllowed } from "../util/http";
import { verifyBasicAuth } from "../util/webBasicAuth";
import { compressResponse } from "../util/webCompression";
import {
  buildError,
  buildErrorPayload,
  buildResponse,
  errorStatus,
} from "../util/webResponse";
import {
  checkBodySize,
  determineActionName,
  parseRequestParams,
} from "../util/webRouting";
import {
  handleWebsocketAction,
  handleWebsocketSubscribe,
  handleWebsocketUnsubscribe,
} from "../util/webSocket";
import { shouldWarnStackLeak } from "../util/webStackLeakWarning";
import { handleStaticFile } from "../util/webStaticFiles";
import {
  isStreamingResponse,
  markStreamingResponse,
} from "../util/webStreaming";

/**
 * Per-request context passed to {@link BeforeRequestHook} and {@link AfterRequestHook}.
 * The same object instance is passed to both hooks for a given request, so `beforeRequest`
 * implementations can stash state (e.g. span refs, start time) in `metadata` for
 * `afterRequest` to pick up.
 */
export interface RequestContext {
  /**
   * Client IP address: the socket's peer address from `server.requestIP()` (or
   * `"unknown-IP"`), or the address resolved from `X-Forwarded-For` when
   * `config.server.web.trustProxy` is enabled.
   */
  ip: string;
  /** Session id from the session cookie, or a freshly minted UUID. */
  id: string;
  /** Mutable scratch space shared between `beforeRequest` and `afterRequest`. */
  metadata: Record<string, unknown>;
}

/**
 * Outcome payload passed to {@link AfterRequestHook} describing the routed request.
 * `actionName` is `undefined` for paths that don't resolve to an action (static files,
 * OAuth/MCP endpoints, `/metrics`, 404s).
 */
export interface RequestOutcome {
  /** HTTP method (uppercased). */
  method: string;
  /** Response status code. */
  status: number;
  /** Resolved action name, if the request routed to an action. */
  actionName?: string;
  /** End-to-end handling time in milliseconds (measured at hook-fire time). */
  durationMs: number;
}

/**
 * Runs at the start of every HTTP request, before any routing or static file handling.
 * WebSocket upgrades do not fire this hook. Throwing an error propagates out of the
 * request handler. Hooks run sequentially in registration order.
 *
 * Returning a `Response` **short-circuits** the request: no later `beforeRequest` hook
 * runs, routing (static files, OAuth, MCP, metrics, actions) is skipped, and the returned
 * response is what the client receives. `afterRequest` hooks still fire, with
 * `outcome.actionName` unset, and the response is still compressed. Return nothing — the
 * common case — to let the request continue down the pipeline.
 */
export type BeforeRequestHook = (
  req: Request,
  ctx: RequestContext,
) => Promise<Response | void> | Response | void;

/**
 * Runs after the `Response` is built and before compression. Receives the same `ctx`
 * object that was passed to the matching `beforeRequest`, plus a {@link RequestOutcome}
 * with the resolved routing decision (action name, status, duration). Hooks run
 * sequentially in registration order.
 */
export type AfterRequestHook = (
  req: Request,
  res: Response,
  ctx: RequestContext,
  outcome: RequestOutcome,
) => Promise<void> | void;

/**
 * Runs when a new WebSocket connection is accepted, after the {@link Connection}
 * has been constructed and registered. Register via `api.hooks.ws.onConnect(...)`.
 */
export type OnConnectHook = (connection: Connection) => Promise<void> | void;

/**
 * Runs for each inbound WebSocket message, after rate-limiting but before parsing.
 * Register via `api.hooks.ws.onMessage(...)`.
 */
export type OnMessageHook = (
  connection: Connection,
  message: string | Buffer,
) => Promise<void> | void;

/**
 * Runs when a WebSocket connection closes, before channel presence is cleaned up
 * and the connection is destroyed. Register via `api.hooks.ws.onDisconnect(...)`.
 */
export type OnDisconnectHook = (connection: Connection) => Promise<void> | void;

/**
 * HTTP + WebSocket server built on `Bun.serve`. Handles REST action routing (with path params),
 * static file serving (with ETag/304 caching), WebSocket connections (actions, PubSub subscribe/unsubscribe),
 * OAuth endpoints, and MCP SSE streams.
 *
 * Plugins register HTTP lifecycle hooks via `api.hooks.web.beforeRequest` /
 * `api.hooks.web.afterRequest`.
 */
export class WebServer extends Server<ReturnType<typeof Bun.serve>> {
  /** The actual port the server bound to (resolved after start, e.g. when config port is 0). */
  port: number = 0;
  /** The actual application URL (resolved after start). */
  url: string = "";
  /** Per-connection message rate tracking (keyed by connection id). */
  private wsRateMap = new Map<string, { count: number; windowStart: number }>();
  /**
   * Tail of each connection's queue of subscribe/unsubscribe frames (keyed by connection id).
   * Bun doesn't wait for one `message` callback to finish before calling the next, so channel
   * operations are chained here to apply in the order the client sent them. The stored
   * promise never rejects.
   */
  private wsChannelOpQueue = new Map<string, Promise<void>>();
  /** Set to true when the server is shutting down; rejects new WS upgrades. */
  private shuttingDown = false;

  constructor() {
    super("web");
  }

  async initialize() {}

  /**
   * Bind `Bun.serve()` to the configured host and port. No-ops when the web server is disabled.
   *
   * @throws {TypedError} With `ErrorType.SERVER_START` when the listener can't be created (for
   *   example `EADDRINUSE` because another process holds the port). The error is logged first, and
   *   `api.start()` rejects, so the process never reports a successful start without a listener.
   */
  async start() {
    if (config.server.web.enabled !== true) return;
    this.shuttingDown = false;

    let server: ReturnType<typeof Bun.serve>;
    try {
      server = Bun.serve({
        port: config.server.web.port,
        hostname: config.server.web.host,
        fetch: this.handleIncomingConnection.bind(this),
        websocket: {
          maxPayloadLength: config.server.web.websocket.maxPayloadSize,
          open: this.handleWebSocketConnectionOpen.bind(this),
          message: this.handleWebSocketConnectionMessage.bind(this),
          close: this.handleWebSocketConnectionClose.bind(this),
        },
      });
    } catch (e) {
      const address = `${config.server.web.host}:${config.server.web.port}`;
      const reason = e instanceof Error ? e.message : String(e);
      const message = `failed to start web server @ ${address}: ${reason}`;
      logger.error(message);
      throw new TypedError({
        message,
        type: ErrorType.SERVER_START,
        cause: e,
      });
    }

    this.server = server;
    this.port = server.port ?? config.server.web.port;
    this.url = `http://${config.server.web.host}:${this.port}`;
    const startMessage = `started server @ ${this.url}`;
    logger.info(logger.colorize ? ansi.bgBlue(startMessage) : startMessage);

    const stackLeakWarning = shouldWarnStackLeak(
      config.server.web.host,
      config.server.web.includeStackInErrors,
    );
    if (stackLeakWarning) logger.warn(stackLeakWarning);
  }

  async stop() {
    if (this.server) {
      this.shuttingDown = true;

      // Send close frame to all WebSocket connections
      const wsConnections: ServerWebSocket[] = [];
      for (const connection of api.connections.connections.values()) {
        if (
          connection.type === CONNECTION_TYPE.WEBSOCKET &&
          connection.rawConnection
        ) {
          wsConnections.push(connection.rawConnection);
        }
      }

      if (wsConnections.length > 0) {
        logger.info(
          `Draining ${wsConnections.length} WebSocket connection(s)...`,
        );

        for (const ws of wsConnections) {
          try {
            ws.close(1001, "Server shutting down");
          } catch (_e) {
            // Connection may already be closed
          }
        }

        // Wait for clients to disconnect gracefully, up to the drain timeout
        const drainTimeout = config.server.web.websocket.drainTimeout;
        const deadline = Date.now() + drainTimeout;
        while (Date.now() < deadline) {
          const remaining = [...api.connections.connections.values()].filter(
            (c) => c.type === CONNECTION_TYPE.WEBSOCKET,
          );
          if (remaining.length === 0) break;
          await Bun.sleep(50);
        }

        // Force-destroy any lingering WebSocket connections
        const lingering = [...api.connections.connections.values()].filter(
          (c) => c.type === CONNECTION_TYPE.WEBSOCKET,
        );
        for (const connection of lingering) {
          connection.destroy();
        }

        if (lingering.length > 0) {
          logger.info(
            `Force-closed ${lingering.length} lingering WebSocket connection(s)`,
          );
        }
      }

      this.server.stop(true);

      logger.info(
        `stopped app server @ ${config.server.web.host}:${config.server.web.port + 1}`,
      );
    }
  }

  /**
   * Main request handler passed to `Bun.serve({ fetch })`. Dispatches to WebSocket upgrade,
   * static files, OAuth, MCP, or REST action handling in that order. A `beforeRequest` hook
   * that returns a `Response` short-circuits everything after it.
   */
  async handleIncomingConnection(
    req: Request,
    server: ReturnType<typeof Bun.serve>,
  ) {
    const ip = resolveClientIp(
      server.requestIP(req)?.address || "unknown-IP",
      req.headers.get("x-forwarded-for"),
      config.server.web.trustProxy,
    );
    const headers = req.headers;
    const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
    const id = cookies.get(config.session.cookieName) || randomUUID();

    // Reject new WebSocket upgrades during shutdown
    if (
      this.shuttingDown &&
      req.headers.get("upgrade")?.toLowerCase() === "websocket"
    ) {
      return new Response("Server is shutting down", { status: 503 });
    }

    // Validate Origin header before WebSocket upgrade to prevent CSWSH
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const origin = req.headers.get("origin");
      if (origin && !isOriginAllowed(origin)) {
        return new Response("WebSocket origin not allowed", { status: 403 });
      }
    }

    if (
      server.upgrade(req, {
        data: { ip, id, wsConnectionId: randomUUID(), headers, cookies },
      })
    )
      return; // upgrade the request to a WebSocket

    const ctx: RequestContext = { ip, id, metadata: {} };
    const requestStart = Date.now();

    // A `beforeRequest` hook that returns a Response answers the request itself —
    // remaining hooks and all routing are skipped, but `afterRequest` still fires.
    let response: Response | undefined;
    let actionName: string | undefined;
    for (const hook of api.hooks.web.beforeRequestHooks) {
      const hookResponse = await hook(req, ctx);
      if (hookResponse instanceof Response) {
        response = hookResponse;
        break;
      }
    }

    if (!response) {
      const routed = await this.handleHttpRequest(req, server, ip, id);
      response = routed.response;
      actionName = routed.actionName;
    }

    const outcome: RequestOutcome = {
      method: req.method.toUpperCase(),
      status: response.status,
      actionName,
      durationMs: Date.now() - requestStart,
    };
    for (const hook of api.hooks.web.afterRequestHooks) {
      await hook(req, response, ctx, outcome);
    }

    // Streaming responses (SSE, chunked downloads, proxied bodies): disable the idle
    // timeout so a stream that goes quiet between chunks is not cut, and skip compression
    // so the body is passed through byte-for-byte as it is produced.
    if (isStreamingResponse(response)) {
      server.timeout(req, 0);
      return response;
    }

    return compressResponse(response, req);
  }

  /**
   * Routes an HTTP request to the appropriate handler (static files, OAuth, MCP, metrics, or actions).
   * Called after WebSocket upgrade handling; the returned Response is compressed by the caller.
   * Returns `actionName` alongside the response so `afterRequest` hooks can receive a
   * {@link RequestOutcome} without snooping on internal routing state.
   */
  private async handleHttpRequest(
    req: Request,
    server: ReturnType<typeof Bun.serve>,
    ip: string,
    id: string,
  ): Promise<{ response: Response; actionName?: string }> {
    const parsedUrl = parse(req.url!, true);

    // Handle static file serving
    if (config.server.web.staticFiles.enabled && req.method === "GET") {
      const staticResponse = await handleStaticFile(req, parsedUrl);
      if (staticResponse) return { response: staticResponse };
    }

    // OAuth route interception (must come before MCP route check)
    if (config.server.mcp.enabled && api.oauth?.handleRequest) {
      const oauthResponse = await api.oauth.handleRequest(req, ip);
      if (oauthResponse) return { response: oauthResponse };
    }

    // MCP route interception
    if (config.server.mcp.enabled) {
      if (
        parsedUrl.pathname === config.server.mcp.route &&
        api.mcp?.handleRequest
      ) {
        server.timeout(req, 0); // disable idle timeout for long-lived MCP SSE streams
        return { response: await api.mcp.handleRequest(req, ip) };
      }
    }

    // Metrics endpoint
    if (
      config.observability.enabled &&
      parsedUrl.pathname === config.observability.metricsRoute
    ) {
      if (
        !verifyBasicAuth(
          req,
          config.observability.metricsAuthUsername,
          config.observability.metricsAuthPassword,
        )
      ) {
        return {
          response: new Response("Unauthorized", {
            status: 401,
            headers: {
              "WWW-Authenticate": 'Basic realm="Metrics"',
              "Content-Type": "text/plain",
            },
          }),
        };
      }
      const body = await api.observability.collectMetrics();
      return {
        response: new Response(body || "", {
          status: 200,
          headers: {
            "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
          },
        }),
      };
    }

    // Don't route .well-known paths to actions (covers both root and
    // sub-path variants like /mcp/.well-known/openid-configuration)
    if (parsedUrl.pathname?.includes("/.well-known/")) {
      return { response: new Response(null, { status: 404 }) };
    }

    return this.handleWebAction(req, parsedUrl, ip, id);
  }

  /**
   * Called when a new WebSocket connection opens. Creates a `Connection` and wires up broadcast delivery.
   *
   * Never rejects: Bun exits the process when a WebSocket handler's promise rejects. If an
   * `onConnect` hook throws, the error is logged and this socket is closed with code 1011.
   *
   * @param ws - The Bun WebSocket that was just accepted. Its `data` carries the client IP and ids.
   */
  async handleWebSocketConnectionOpen(ws: ServerWebSocket) {
    //@ts-expect-error (ws.data is not defined in the bun types)
    const { ip, id, wsConnectionId } = ws.data;
    const connection = new Connection(
      CONNECTION_TYPE.WEBSOCKET,
      ip,
      wsConnectionId,
      ws,
      id,
    );
    connection.onBroadcastMessageReceived = function (payload: PubSubMessage) {
      ws.send(JSON.stringify({ message: payload }));
    };
    try {
      for (const hook of api.hooks.ws.onConnectHooks) {
        await hook(connection);
      }
    } catch (e) {
      logger.error(`Error in WebSocket onConnect hook: ${e}`);
      closeWebSocket(ws, 1011, "Internal error");
      return;
    }
    logger.info(
      `New websocket connection from ${connection.identifier} (${connection.id})`,
    );
  }

  /**
   * Called when a WebSocket message arrives. Parses JSON, enforces per-connection rate limiting,
   * and dispatches to action, subscribe, or unsubscribe handlers based on `messageType`.
   *
   * Bun invokes this for each frame without waiting for the previous call to settle, so frames
   * are ordered per connection: subscribe and unsubscribe frames run one at a time, in the order
   * they were sent. An action frame waits for the channel operations sent before it, but doesn't
   * hold up later frames, so actions (including long-running streams) still run concurrently.
   *
   * @param ws - The Bun WebSocket the frame arrived on. Its `data` identifies the {@link Connection}.
   * @param message - The raw frame. Expected to be a JSON object with a `messageType` of
   *   `"action"`, `"subscribe"`, or `"unsubscribe"`; anything else gets an error frame back.
   *
   * Never rejects: Bun exits the process when a WebSocket handler's promise rejects, so one
   * malformed frame or failing hook must not reach it. Errors, including a throwing `onMessage`
   * hook, are sent back to the client as an error frame. A frame for a socket with no registered
   * connection (for example one that arrives during shutdown) closes that socket.
   */
  async handleWebSocketConnectionMessage(
    ws: ServerWebSocket,
    message: string | Buffer,
  ) {
    const { connection } = api.connections.find(
      "websocket",
      //@ts-expect-error
      ws.data.ip,
      //@ts-expect-error
      ws.data.wsConnectionId,
    );

    if (!connection) {
      logger.warn("WebSocket message received for an unknown connection");
      closeWebSocket(ws, 1011, "No connection found");
      return;
    }

    // Per-connection message rate limiting
    const maxMps = config.server.web.websocket.maxMessagesPerSecond;
    if (maxMps > 0) {
      const now = Date.now();
      const entry = this.wsRateMap.get(connection.id);
      if (!entry || now - entry.windowStart >= 1000) {
        this.wsRateMap.set(connection.id, { count: 1, windowStart: now });
      } else {
        entry.count++;
        if (entry.count > maxMps) {
          ws.send(
            JSON.stringify({
              error: buildErrorPayload(
                new TypedError({
                  message: "WebSocket rate limit exceeded",
                  type: ErrorType.CONNECTION_RATE_LIMITED,
                }),
              ),
            }),
          );
          return;
        }
      }
    }

    // Parse up front (synchronously, in arrival order) so we know whether this frame
    // joins the connection's channel-op queue. Parse errors are reported after the hooks run.
    let parsedMessage: any;
    let parseError: unknown;
    try {
      parsedMessage = JSON.parse(message.toString());
    } catch (e) {
      parseError = e;
    }
    const messageType = parsedMessage?.["messageType"];
    const isChannelOp =
      messageType === "subscribe" || messageType === "unsubscribe";

    const previous = this.wsChannelOpQueue.get(connection.id);
    const handled = this.processWebSocketMessage(
      connection,
      ws,
      message,
      parsedMessage,
      parseError,
      previous,
    );
    if (isChannelOp) {
      this.wsChannelOpQueue.set(
        connection.id,
        handled.catch(() => {}),
      );
    }
    try {
      await handled;
    } catch (e) {
      // processWebSocketMessage reports its own errors; this only catches a failure to send that report
      logger.error(`Error handling WebSocket message: ${e}`);
    }
  }

  /**
   * Runs one inbound WebSocket frame after the connection's earlier channel operations settle:
   * the `onMessage` hooks, then the action / subscribe / unsubscribe handler.
   */
  private async processWebSocketMessage(
    connection: Connection,
    ws: ServerWebSocket,
    message: string | Buffer,
    parsedMessage: any,
    parseError: unknown,
    previous: Promise<void> | undefined,
  ) {
    if (previous) await previous;

    // Read the id before anything can throw, so every error frame can be matched to its request.
    // `parsedMessage` can be any JSON value (`null`, a number, an array...), not just an object.
    const messageId: unknown =
      parsedMessage !== null && typeof parsedMessage === "object"
        ? parsedMessage["messageId"]
        : undefined;
    try {
      for (const hook of api.hooks.ws.onMessageHooks) {
        await hook(connection, message);
      }

      if (parseError) throw parseError;
      const messageType = parsedMessage?.["messageType"];
      if (messageType === "action") {
        await handleWebsocketAction(connection, ws, parsedMessage);
      } else if (messageType === "subscribe") {
        await handleWebsocketSubscribe(connection, ws, parsedMessage);
      } else if (messageType === "unsubscribe") {
        await handleWebsocketUnsubscribe(connection, ws, parsedMessage);
      } else {
        throw new TypedError({
          message: `messageType either missing or unknown`,
          type: ErrorType.CONNECTION_TYPE_NOT_FOUND,
        });
      }
    } catch (e) {
      ws.send(
        JSON.stringify({
          messageId,
          error: buildErrorPayload(
            new TypedError({
              message: `${e}`,
              type: ErrorType.CONNECTION_ACTION_RUN,
            }),
          ),
        }),
      );
    }
  }

  /**
   * Called when a WebSocket connection closes. Removes presence from all channels and destroys the connection.
   *
   * Never rejects: Bun exits the process when a WebSocket handler's promise rejects. A throwing
   * `onDisconnect` hook is logged, and the remaining hooks and the cleanup still run.
   */
  async handleWebSocketConnectionClose(ws: ServerWebSocket) {
    const { connection } = api.connections.find(
      "websocket",
      //@ts-expect-error
      ws.data.ip,
      //@ts-expect-error
      ws.data.wsConnectionId,
    );
    if (!connection) return;

    // Let in-flight subscribe/unsubscribe frames finish so presence cleanup sees the final set
    const pendingChannelOps = this.wsChannelOpQueue.get(connection.id);
    if (pendingChannelOps) await pendingChannelOps;
    this.wsChannelOpQueue.delete(connection.id);

    for (const hook of api.hooks.ws.onDisconnectHooks) {
      try {
        await hook(connection);
      } catch (e) {
        // Keep going: the connection must still be cleaned up below
        logger.error(`Error in WebSocket onDisconnect hook: ${e}`);
      }
    }
    this.wsRateMap.delete(connection.id);

    try {
      // Remove presence from all subscribed channels before destroying
      for (const channel of connection.subscriptions) {
        try {
          await api.channels.removePresence(channel, connection);
        } catch (e) {
          logger.error(`Error removing presence on close: ${e}`);
        }
      }

      connection.destroy();
      logger.info(
        `websocket connection closed from ${connection.identifier} (${connection.id})`,
      );
    } catch (e) {
      logger.error(`Error destroying connection: ${e}`);
    }
  }

  /**
   * Turn off the session cookie on this request's response when another request rotated
   * the session ID away while this one was in flight (see `api.session.wasRotated`).
   * Otherwise a slow request carrying the old cookie, finishing after a sign-in, would
   * set the old, signed-out ID again and sign the client back out. A session ID that is
   * new or was rotated during this request differs from the request's cookie, so it is
   * always sent without a Redis lookup.
   *
   * @param connection - The request's connection.
   * @param req - The incoming request, for the cookie it arrived with.
   */
  private async guardSessionCookie(connection: Connection, req: Request) {
    const cookies = new Bun.CookieMap(req.headers.get("cookie") ?? "");
    const incoming = cookies.get(config.session.cookieName);
    if (!incoming || incoming !== connection.id) return;
    try {
      if (await api.session.wasRotated(incoming)) {
        connection.sendSessionCookie = false;
      }
    } catch (e) {
      // The client already holds this cookie, so leaving it out only skips the
      // Max-Age refresh. That beats risking a stale ID when Redis can't answer.
      connection.sendSessionCookie = false;
      logger.warn(`Could not check session rotation: ${e}`);
    }
  }

  async handleWebAction(
    req: Request,
    url: ReturnType<typeof parse>,
    ip: string,
    id: string,
  ): Promise<{ response: Response; actionName?: string }> {
    if (!this.server) {
      throw new TypedError({
        message: "Server server not started",
        type: ErrorType.SERVER_START,
      });
    }

    let errorStatusCode = 500;
    const httpMethod = req.method?.toUpperCase() as HTTP_METHOD;

    const connection = new Connection(CONNECTION_TYPE.WEB, ip, id);

    // Expose the underlying request so actions can read headers and — when the
    // action declares `web.rawBody` — the untouched body.
    connection.rawRequest = req;

    if (
      config.server.web.correlationId.header &&
      config.server.web.correlationId.trustProxy
    ) {
      const incomingId = req.headers.get(
        config.server.web.correlationId.header,
      );
      if (incomingId) connection.correlationId = incomingId;
    }

    const requestOrigin = req.headers.get("origin") ?? undefined;

    // Handle OPTIONS requests.
    // As we don't really know what action the client wants (HTTP Method is always OPTIONS), we just return a 200 response.
    if (httpMethod === "OPTIONS") {
      await this.guardSessionCookie(connection, req);
      return { response: buildResponse(connection, {}, 200, requestOrigin) };
    }

    // Reject oversized request bodies before reading them
    try {
      checkBodySize(req);
    } catch (e) {
      connection.destroy();
      if (e instanceof TypedError) {
        await this.guardSessionCookie(connection, req);
        return {
          response: buildError(connection, e, 413, requestOrigin),
        };
      }
      throw e;
    }

    const { actionName, pathParams } = await determineActionName(
      url,
      httpMethod,
    );
    if (!actionName) errorStatusCode = 404;

    // Actions that opt into `web.rawBody` read the body themselves off
    // `connection.rawRequest`, so param parsing must leave it unread.
    const rawBody =
      api.actions.actions.find((a) => a.name === actionName)?.web?.rawBody ===
      true;

    let params: Record<string, unknown>;
    try {
      params = await parseRequestParams(req, url, pathParams ?? undefined, {
        rawBody,
      });
    } catch (e) {
      // An oversized or unparseable body is the client's fault: answer it with
      // the JSON error envelope (and CORS headers) rather than letting it
      // escape to Bun's default 500 handler, and never leak the connection.
      connection.destroy();
      const error =
        e instanceof TypedError
          ? e
          : new TypedError({
              message: `cannot parse request body: ${e}`,
              type: ErrorType.CONNECTION_ACTION_PARAM_VALIDATION,
              cause: e,
            });
      const status = error.message.startsWith("Payload Too Large") ? 413 : 400;
      await this.guardSessionCookie(connection, req);
      return {
        response: buildError(connection, error, status, requestOrigin),
        actionName: actionName ?? undefined,
      };
    }

    const { response, error } = await connection.act(
      actionName!,
      params,
      httpMethod,
      req.url,
    );

    await this.guardSessionCookie(connection, req);

    // For streaming responses, defer connection cleanup until the stream closes
    if (response instanceof StreamingResponse) {
      response.onClose = () => {
        connection.destroy();
      };
      return {
        response: buildResponse(connection, response, 200, requestOrigin),
        actionName: actionName ?? undefined,
      };
    }

    connection.destroy();

    if (error) errorStatusCode = errorStatus(error);

    const builtResponse = error
      ? buildError(connection, error, errorStatusCode, requestOrigin)
      : buildResponse(connection, response, 200, requestOrigin);

    // An action that declares `web.streaming` can also hand back a raw `Response` wrapping a
    // stream (a proxied upstream, `Bun.file()`, an LLM relay). Treat the declaration as a
    // transport hint so those bodies get the same pass-through treatment as a
    // `StreamingResponse`. Errors are ordinary JSON, so they stay compressible.
    if (!error && actionName) {
      const action = api.actions.actions.find((a) => a.name === actionName);
      if (action?.web?.streaming) markStreamingResponse(builtResponse);
    }

    return {
      response: builtResponse,
      actionName: actionName ?? undefined,
    };
  }
}

/**
 * Close a WebSocket, ignoring errors from a socket that is already closed.
 *
 * @param ws - The socket to close.
 * @param code - WebSocket close code, e.g. 1011 for an unexpected server error.
 * @param reason - Short close reason sent to the client.
 */
function closeWebSocket(ws: ServerWebSocket, code: number, reason: string) {
  try {
    ws.close(code, reason);
  } catch (_e) {
    // Socket may already be closed
  }
}
