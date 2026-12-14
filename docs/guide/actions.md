---
description: How to write actions — inputs, validation, web routes, task scheduling, middleware, MCP exposure, tracing opt-out, and type helpers.
---

# Actions

If there's one idea that defines Keryx, it's this: **actions are the universal controller**. In the original ActionHero, we had actions, tasks, and CLI commands as separate concepts. That always felt like unnecessary duplication — you'd write the same validation logic three times for three different entry points. So in this version, we've collapsed them all into one thing.

An action is a class with a `name`, a Zod schema for `inputs`, and a `run()` method that returns data. You add a `web` property to make it an HTTP endpoint. You add a `task` property to make it a background job. You add `mcp = { tool: true }` to make it an MCP tool. CLI support comes for free. Same validation, same error handling, same response shape — everywhere.

## A Simple Example

```ts
import { z } from "zod";
import { Action, api, HTTP_METHOD } from "keryx";

export class Status implements Action {
  name = "status";
  description = "Return the status of the server";
  inputs = z.object({});
  web = { route: "/status", method: HTTP_METHOD.GET };

  async run() {
    return {
      name: api.process.name,
      uptime: new Date().getTime() - api.bootTime,
    };
  }
}
```

That's a fully functioning HTTP endpoint, CLI command, and WebSocket handler. Hit `GET /api/status` from a browser, run `./keryx.ts status -q | jq` from the terminal, or send `{ action: "status" }` over a WebSocket — same action, same response.

The built-in `status` action also sets [`tracing = false`](#opting-out-of-tracing) so load-balancer health checks don't flood Sentry or Jaeger.

## Properties

| Property      | Type                    | What it does                                                                   |
| ------------- | ----------------------- | ------------------------------------------------------------------------------ |
| `name`        | `string`                | Unique identifier (e.g., `"user:create"`)                                      |
| `description` | `string`                | Human-readable description, shows up in CLI `--help` and Swagger               |
| `inputs`      | `z.ZodType`             | Zod schema — validation happens automatically                                  |
| `web`         | `{ route, method, … }`  | HTTP routing. Routes are strings with `:param` placeholders or RegExp patterns |
| `task`        | `{ queue, frequency? }` | Makes this action schedulable as a background job                              |
| `middleware`  | `ActionMiddleware[]`    | Runs before/after the action (auth, logging, etc.)                             |
| `mcp`         | `McpActionConfig`       | Controls MCP exposure: tool (optionally task-capable), resource, and/or prompt (tools are opt-in) |
| `timeout`     | `number`                | Per-action timeout in ms (overrides `config.actions.timeout`; `0` disables)    |
| `tracing`     | `boolean`               | Set `false` to [skip distributed tracing](#opting-out-of-tracing) for this action. Unset means traced. |

## Input Validation

Inputs use [Zod](https://zod.dev) schemas. If validation fails, the client gets a `406` with the validation errors — you don't need to write any error handling for bad inputs. (Want `422` instead? See [Choosing status codes](#choosing-status-codes).)

```ts
inputs = z.object({
  name: z.string().min(3).max(256),
  email: z
    .string()
    .email()
    .transform((val) => val.toLowerCase()),
  password: secret(z.string().min(8)),
});
```

### Validation Errors

Every invalid field is reported at once, so a form can show all of its errors after one submit and an agent can fix every bad argument in one retry. `message`, `key`, and `value` describe the first problem (as they always have), and `details.issues` lists all of them with their full path and Zod issue `code`:

```json
{
  "error": {
    "message": "Too small: expected string to have >=3 characters",
    "type": "CONNECTION_ACTION_PARAM_REQUIRED",
    "key": "name",
    "value": "ab",
    "details": {
      "issues": [
        { "path": "name", "code": "too_small", "message": "Too small: expected string to have >=3 characters" },
        { "path": "participants.2.name", "code": "too_small", "message": "Too small: expected string to have >=1 characters" },
        { "path": "password", "code": "too_small", "message": "Too small: expected string to have >=8 characters", "secret": true }
      ]
    }
  }
}
```

A missing field gets the message `Missing required param: <path>`. Branch on `code` (`too_small`, `invalid_type`, `invalid_format`, …), not on the message text, if you want to localize. The same `details` show up in WebSocket error messages and in MCP tool errors (as `structuredContent`).

### Secret Fields

You can mark sensitive fields with the `secret()` wrapper so they're redacted as `[[secret]]` in logs. Don't log passwords — use this:

```ts
import { secret } from "keryx";

inputs = z.object({
  password: secret(z.string().min(8)),
});
```

A secret field's value is never echoed back in a validation error either: `value` is left out, and its issue is marked `secret: true`.

### Type Helpers

Two type helpers make your life easier:

- `ActionParams<A>` infers the validated input type from an action's Zod schema
- `ActionResponse<A>` infers the return type of an action's `run()` method

```ts
async run(params: ActionParams<UserCreate>) {
  // params.name, params.email, params.password — all typed
}
```

The frontend uses `ActionResponse<A>` to get type-safe API responses without any code generation.

## Web Routes

Add a `web` property to expose an action as an HTTP endpoint:

```ts
web = { route: "/user/:id", method: HTTP_METHOD.GET };
```

Routes support `:param` path parameters (like Express) and can also be RegExp patterns. There's no separate `routes.ts` file — the route lives on the action itself, right next to the handler that serves it.

Path param values are percent-decoded before they reach your action, the same as query and body params: a request for `/user/caf%C3%A9` passes `id: "café"`. A value with a malformed escape sequence (like `%E4%B7`) is passed through as-is.

Available methods: `GET`, `POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS`.

## Raw Request Bodies

For HTTP connections, `connection.rawRequest` is the underlying `Request` — read headers, the URL, or the method straight off it:

```ts
async run(params: ActionParams<Webhook>, connection: Connection) {
  const signature = connection.rawRequest?.headers.get("x-signature");
}
```

The **body** is a different story. Keryx reads it to build `params`, so by the time `run()` is called it's already consumed. When you need the bytes exactly as they arrived — proxying a request upstream, verifying a webhook signature over the payload, accepting a binary upload — set `web.rawBody` and Keryx won't touch the body at all:

```ts
export class ProxyUpstream implements Action {
  name = "proxy";
  web = {
    route: "/proxy/:target",
    method: HTTP_METHOD.POST,
    rawBody: true,
  };
  inputs = z.object({ target: z.string() });

  async run(params: ActionParams<ProxyUpstream>, connection: Connection) {
    // The body is untouched — stream it upstream without buffering it here
    return fetch(`https://${params.target}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.UPSTREAM_KEY}` },
      body: connection.rawRequest!.body,
      // @ts-expect-error — Bun supports duplex streaming request bodies
      duplex: "half",
    });
  }
}
```

Three things follow from `rawBody: true`:

- **`params` come from path and query params only.** Nothing is merged in from the body, so a body key can't shadow a path param — which matters when that path segment is a routing target or a credential.
- **You own the body.** Read it once, with whatever's appropriate: `.text()`, `.json()`, `.arrayBuffer()`, `.formData()`, or `.body` for a `ReadableStream` you never buffer.
- **You own the size limit past the headers.** `config.server.web.maxBodySize` is still enforced against `Content-Length`, but Keryx isn't reading the stream, so it can't stop a chunked upload that lies about its size. Enforce that yourself if you accept chunked bodies.

Content types are matched on the base media type, so `application/json` and `application/json; charset=utf-8` behave identically — the charset doesn't change whether a body gets parsed into `params`.

`rawRequest` only exists for HTTP — it's `undefined` over WebSocket, CLI, background tasks, and MCP, where there's no request to speak of. An action built around raw bytes is an HTTP endpoint first; guard on `connection.rawRequest` if the same action can be reached another way.

During an MCP tool, resource, or prompt call, `connection.elicitForm()` and `connection.elicitUrl()` ask the MCP client for more input. They throw `ErrorType.CONNECTION_MCP_ELICITATION` on every other transport. See [Elicitation](/guide/mcp#elicitation).

Swagger documents a `rawBody` endpoint's request body as opaque bytes (`*/*`), and any Zod inputs that aren't path params as query params — because that's where they have to come from.

## Raw Response Passthrough

Sometimes you need full control over the HTTP response — file downloads, image serving, streaming, redirects. For those cases, return a `Response` object directly from `run()` and the framework sends your status and body as-is, skipping JSON serialization entirely.

```ts
export class FileDownload implements Action {
  name = "file:download";
  middleware = [SessionMiddleware];
  web = { route: "/file/:id/download", method: HTTP_METHOD.GET };
  inputs = z.object({ id: z.string() });

  async run(params: ActionParams<FileDownload>) {
    const file = await getFileContent(params.id);
    return new Response(file.buffer, {
      headers: {
        "Content-Type": file.mimeType,
        "Content-Disposition": `attachment; filename="${file.name}"`,
      },
    });
  }
}
```

Your action still benefits from Keryx's routing, [middleware](/guide/middleware), session handling, and observability — all of that runs before `run()` is called. The status and body are yours. Keryx adds its standard headers (session cookie, CORS, security headers, rate-limit headers, correlation ID), just as it does for a JSON response, but it never replaces a header you set yourself:

- **`Content-Type`** is never added. Your body decides it.
- **Any other header you set wins.** Set `X-Frame-Options` on your `Response` and Keryx leaves it alone.
- **`Set-Cookie` is appended.** Your own cookies sit alongside the session cookie. If you set a cookie with the session cookie's name (`config.session.cookieName`), Keryx doesn't add its own.

So an action that signs a user in and then redirects keeps the session:

```ts
export class OAuthCallback implements Action {
  name = "oauth:callback";
  web = { route: "/oauth/callback", method: HTTP_METHOD.GET };

  async run(_params: unknown, connection: Connection) {
    await connection.updateSession({ userId: 1 });
    // The 302 carries the session cookie, so the browser lands signed in.
    return new Response(null, { status: 302, headers: { Location: "/" } });
  }
}
```

### Publicly Cacheable Responses

If your `Response` has a `Cache-Control` header with `public` or `s-maxage`, Keryx leaves out the session cookie. CORS, security, rate-limit, and correlation ID headers are still added, and so are any cookies you set yourself. A response that shared caches may store shouldn't carry a session cookie, for two reasons:

- **CDNs won't cache it.** Most CDNs, Cloudflare included, skip caching a response that sets a cookie, so every request reaches your server.
- **A cache that does store it leaks the session.** It would send one visitor's session ID to everyone who gets the cached copy.

```ts
export class Avatar implements Action {
  name = "avatar:image";
  web = { route: "/avatar", method: HTTP_METHOD.GET };

  async run() {
    // No session cookie: a CDN can cache this for a day.
    return new Response(png, {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=86400, immutable",
      },
    });
  }
}
```

A `private` response, or one with no `Cache-Control`, still gets the session cookie. Don't change the session in an action that returns a publicly cacheable response: the browser never receives the cookie, so the change is lost for a visitor who has no session cookie yet.

This only applies to HTTP. WebSocket, CLI, and background task transports still expect JSON-serializable return values from `run()`.

## Streaming Responses

For Server-Sent Events (SSE), LLM streaming, or chunked binary transfers, return a `StreamingResponse` from `run()`. Like a raw `Response`, it gets Keryx's standard headers (CORS, security, session cookie).

```ts
import { Action, HTTP_METHOD, StreamingResponse } from "keryx";

export class ChatStream implements Action {
  name = "chat:stream";
  description = "Stream an LLM response via SSE";
  web = { route: "/chat/stream", method: HTTP_METHOD.POST, streaming: true };
  timeout = 0; // disable timeout for long-running streams

  async run(params: { prompt: string }) {
    const sse = StreamingResponse.sse();

    (async () => {
      try {
        for await (const token of callLLM(params.prompt)) {
          sse.send(token, { event: "token" });
        }
        sse.send({ done: true }, { event: "done" });
      } catch (e) {
        sse.sendError(String(e));
      } finally {
        sse.close();
      }
    })();

    return sse;
  }
}
```

Key points:

- **`StreamingResponse.sse()`** — SSE with `Content-Type: text/event-stream`, `Cache-Control: no-cache`. Use `send(data, { event?, id? })` to emit events and `close()` to end the stream.
- **`StreamingResponse.stream(readableStream, { contentType? })`** — raw binary/chunked streaming for file downloads or proxied responses.
- **`timeout = 0`** — streaming actions should disable the action timeout.
- **`web.streaming = true`** — documents the endpoint as `text/event-stream` in Swagger, and tells the web server to treat the response as a stream: no compression, no idle timeout. Only needed when you return a raw `Response` wrapping a stream; a `StreamingResponse` gets that treatment on its own.
- **Compression and the idle timeout are skipped** for streaming responses automatically — SSE and chunked binary alike.
- **Connection cleanup is deferred** until the stream closes, so sessions and middleware state remain valid during streaming.

### Transport Behavior

| Transport | Behavior                                                                            |
| --------- | ----------------------------------------------------------------------------------- |
| HTTP      | Native SSE / chunked streaming                                                      |
| WebSocket | Incremental messages with `{ streaming: true, chunk }`, then `{ streaming: false }` |
| MCP       | Chunks sent as logging messages; accumulated text returned as tool result           |

See the dedicated [Streaming guide](/guide/streaming) for detailed examples and patterns.

## CLI Commands

Every action is automatically available as a CLI command. No extra configuration needed:

```bash
./keryx.ts "user:create" --name evan --email "evan@example.com" --password secret -q | jq
```

The `-q` flag suppresses server logs so you can pipe the JSON output cleanly. Use `--help` on any action to see its parameters. See the [CLI guide](/guide/cli#action-commands) for full details on flags, quiet mode, and error output.

## MCP Tools

When the MCP server is enabled, actions can be exposed as [MCP](https://modelcontextprotocol.io) tools that AI agents discover and call through the Model Context Protocol. Tools are **opt-in**: set `mcp = { tool: true }` to publish an action. Actions with no `mcp` config are never exposed, so internal or destructive actions stay private by default.

Actions can also be registered as MCP resources or prompts via `mcp.resource` and `mcp.prompt`. See the [MCP guide](/guide/mcp) for full details.

## Task Scheduling

Add a `task` property to schedule an action as a recurring background job:

```ts
task = { queue: "default", frequency: 1000 * 60 * 60 }; // every hour
```

- `queue` — which Resque queue to use
- `frequency` — optional interval in ms for recurring execution

See [Tasks](/guide/tasks) for the full story on background processing and the fan-out pattern.

## Opting Out of Tracing

Health checks and other high-frequency endpoints will drown a trace backend if you sample them at the same rate as real work. Set `tracing = false` on the action:

```ts
export class Status implements Action {
  name = "status";
  tracing = false;
  web = { route: "/status", method: HTTP_METHOD.GET };
  // ...
}
```

[`@keryxjs/sentry`](/plugins/sentry) and [`@keryxjs/tracing`](/plugins/tracing) both honor this: no action span, and for HTTP and background tasks the whole request or job transaction is dropped. Nested `connection.act()` into an opted-out action skips that inner span but leaves the outer trace alone. Nested `connection.act()` *from* an opted-out action stays dark too — the outer request already opted out of the whole transaction. Error capture and metrics still run — you still hear about a failing health check, you just don't store a trace for every successful ping.

The built-in `status` action sets `tracing = false` already.

## Timeouts

Every action execution is wrapped with a timeout (default: 5 minutes). If an action exceeds its timeout, the framework aborts it and returns an HTTP `408` error with type `CONNECTION_ACTION_TIMEOUT`.

The global default is set in `config.actions.timeout` (env: `ACTION_TIMEOUT`). You can override it per-action:

```ts
export class SlowReport extends Action {
  name = "report:generate";
  timeout = 600_000; // 10 minutes for this action
  // ...
}
```

Set `timeout = 0` to disable the timeout for a specific action.

### AbortSignal

When timeouts are enabled, `run()` receives an `AbortSignal` as its third argument. Long-running actions should check the signal or pass it to cancellable APIs:

```ts
async run(params: ActionParams<SlowReport>, connection?: Connection, abortSignal?: AbortSignal) {
  const res = await fetch("https://slow-api.example.com/data", {
    signal: abortSignal,
  });
  // ...
}
```

If the action doesn't check the signal, the timeout still works — `Promise.race()` ensures the caller gets the timeout error immediately.

## Error Handling

Actions should throw `TypedError` for errors — not generic `Error`. Each error type maps to an HTTP status code:

```ts
import { ErrorType, TypedError } from "keryx";

throw new TypedError({
  message: "User not found",
  type: ErrorType.CONNECTION_ACTION_RUN, // → 500
});
```

Some common mappings: `CONNECTION_ACTION_PARAM_VALIDATION` → 406, `CONNECTION_SESSION_NOT_FOUND` → 401, `CONNECTION_ACTION_NOT_FOUND` → 404, `CONNECTION_RATE_LIMITED` → 429.

For the outcomes an action usually means, use the action-level types instead of borrowing a framework one:

| `ErrorType`  | Status | Use it when                                                     |
| ------------ | ------ | --------------------------------------------------------------- |
| `FORBIDDEN`  | 403    | The caller is signed in but isn't allowed to do this            |
| `CONFLICT`   | 409    | The request clashes with current state: a taken username, a stale version |
| `NOT_FOUND`  | 404    | The thing the action was asked about doesn't exist ("no such play") |

`CONNECTION_ACTION_NOT_FOUND` means "no such action". Don't reuse it for a missing record; your logs and clients will thank you.

Pass `details` to send structured data to the client alongside the message. It's returned as-is over HTTP, WebSocket, and MCP, so keep secrets out of it:

```ts
throw new TypedError({
  message: "That username is taken",
  type: ErrorType.CONFLICT,
  details: { field: "username" },
});
```

### Choosing Status Codes

The defaults live in `ErrorStatusCodes`. Override them per type in `config.server.web.errorStatusCodes`, which is merged over the defaults. For example, to answer invalid params with `422` instead of `406`:

```ts
// config/index.ts
import { ErrorType } from "keryx";

export default {
  server: {
    web: {
      errorStatusCodes: {
        [ErrorType.CONNECTION_ACTION_PARAM_REQUIRED]: 422,
        [ErrorType.CONNECTION_ACTION_PARAM_DEFAULT]: 422,
        [ErrorType.CONNECTION_ACTION_PARAM_VALIDATION]: 422,
        [ErrorType.CONNECTION_ACTION_PARAM_FORMATTING]: 422,
      },
    },
  },
};
```

For a one-off, give the error its own `status`. It wins over both the config and the defaults:

```ts
throw new TypedError({
  message: "Payment required",
  type: ErrorType.FORBIDDEN,
  status: 402,
});
```

`errorStatus(error)` returns the status Keryx will send for an error, if you need it in middleware or a plugin.

## Registration

New actions need to be re-exported from `backend/actions/.index.ts`. This is how the frontend gets type information about your API — it imports from that barrel file to power `ActionResponse<A>` on the client side.

## Reference

- [`Action` class reference](/reference/actions) — every property, type helper, and option in one place
- [Servers](/reference/servers) — how an action is routed over HTTP, WebSocket, CLI, and MCP
- [Sentry plugin](/plugins/sentry) — error monitoring and traces in Sentry, including per-action opt-out
- [Tracing plugin](/plugins/tracing) — OTLP distributed tracing, including per-action opt-out
