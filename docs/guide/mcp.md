---
description: MCP server configuration — how actions become tools, controlling tool exposure, McpActionConfig options, elicitation, response formats, tasks, resources, and prompts.
---

# MCP Server

The [Model Context Protocol](https://modelcontextprotocol.io) (MCP) is an open standard for connecting AI agents to external tools and data sources. In Keryx, MCP is a natural extension of the transport-agnostic action model — just like an action can serve HTTP, WebSocket, CLI, and background tasks, it can also be exposed as an MCP tool for AI agents.

## Protocol Versions

Keryx builds on the official [`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk) and negotiates the wire protocol at `initialize`. The supported revisions, newest first:

`2025-11-25` · `2025-06-18` · `2025-03-26` · `2024-11-05` · `2024-10-07`

A client asking for something newer than `2025-11-25` is answered with `2025-11-25`; a client that sends no version is treated as `2025-03-26`. After `initialize`, every request must carry the negotiated version in an `MCP-Protocol-Version` header — a mismatch is rejected with `400`. The header is CORS-allowlisted so browser-based clients can send it.

Some sections below cite MCP `2026-07-28` (the CIMD, `iss`, and `application_type` requirements). Those are **authorization** rules backported from a later specification revision; they don't change the wire protocol version list above.

## Enabling the MCP Server

The MCP server is disabled by default. Enable it with an environment variable:

```bash
MCP_SERVER_ENABLED=true
```

Or set it directly in `backend/config/server/mcp.ts`:

```ts
export const configServerMcp = {
  enabled: true,
  route: "/mcp",
  // ...
};
```

Once enabled, the server listens at `http://localhost:8080/mcp` (or your configured `applicationUrl` + `route`).

## How Actions Become Tools

MCP tools are **opt-in**. An action is exposed as a tool only when it sets `mcp = { tool: true }` (or declares an [MCP App](./mcp-apps.md) via `mcp.ui`). Actions with no `mcp` config — including internal, destructive, or maintenance actions — are never reachable over MCP, so nothing is published to AI clients by accident.

```ts
export class Status implements Action {
  name = "status";
  description = "Server health and runtime information";
  mcp = { tool: true }; // opt in to expose as an MCP tool
  // ...
}
```

For each opted-in action:

1. **Name** — The action name is converted to a valid MCP tool name by replacing `:` with `-` (e.g., `user:create` → `user-create`)
2. **Description** — The action's `description` property becomes the tool description
3. **Input schema** — The action's Zod `inputs` schema is converted to JSON Schema for tool parameter definitions
4. **Title and annotations** — `mcp.title` and `mcp.annotations`, when set, become the tool's `title` and `annotations` (see [Tool Annotations](#tool-annotations))

```ts
// This action...
export class UserView implements Action {
  name = "user:view";
  description = "View a user's profile";
  inputs = z.object({ userId: z.string() });
  // ...
}

// ...becomes MCP tool "user-view" with:
// - description: "View a user's profile"
// - inputSchema: { type: "object", properties: { userId: { type: "string" } } }
```

## Controlling Exposure

Tools are opt-in, so actions stay private until you explicitly publish them. To expose an action as a tool:

```ts
export class PublicAction implements Action {
  name = "reports:list";
  mcp = { tool: true };
  // ...
}
```

An internal action omits `mcp` (or sets `mcp = { tool: false }`) and is never registered:

```ts
export class InternalAction implements Action {
  name = "internal:cleanup";
  // no mcp config → not an MCP tool
}
```

The full `mcp` property is of type `McpActionConfig`:

| Property         | Type                  | Default | Description                                                                        |
| ---------------- | --------------------- | ------- | ---------------------------------------------------------------------------------- |
| `tool`           | `boolean`             | `false` | Opt in to expose this action as an MCP tool (tools are opt-in)                     |
| `public`         | `boolean`             | `false` | Let anonymous clients use this action when `MCP_AUTH_MODE=optional` (see [Public (Anonymous) Access](#public-anonymous-access)) |
| `isLoginAction`  | `boolean`             | —       | Tag as the login action for the OAuth flow                                         |
| `isSignupAction` | `boolean`             | —       | Tag as the signup action for the OAuth flow                                        |
| `isSessionAction` | `boolean`            | —       | Tag as the action that reports who is signed in to the browser, so the OAuth flow can ask for consent instead of a password (see [Signing In With an Existing Session](#signing-in-with-an-existing-session)) |
| `title`          | `string`              | —       | The tool's human-readable title in `tools/list`                                    |
| `annotations`    | `McpToolAnnotations`  | —       | Tool annotations (`readOnlyHint`, `destructiveHint`, …; see [Tool Annotations](#tool-annotations)) |
| `resource`       | `object`              | —       | Expose this action as an MCP resource (see [Resources](#resources) below)          |
| `prompt`         | `object`              | —       | Expose this action as an MCP prompt (see [Prompts](#prompts) below)                |
| `ui`             | `McpUiConfig`         | —       | Render the tool's result as an interactive UI (see [MCP Apps](./mcp-apps.md))      |
| `responseFormat` | `MCP_RESPONSE_FORMAT` | `JSON`  | Response format for MCP tool calls (see [Response Format](#response-format) below) |
| `task`           | `McpTaskConfig`       | —       | Let clients start the tool and check on it later (see [Tasks](#tasks) below)        |

The `isLoginAction` and `isSignupAction` markers tell the OAuth system which actions to invoke when users authenticate through the MCP authorization page. These actions must return `OAuthActionResponse` (`{ user: { id: string | number; name?: string } }`). The id can be a serial number or a string such as a UUID or a prefixed id (`usr_…`); it comes back to your actions as `userId` in the MCP connection's session.

## Tool Annotations

Annotations are hints that tell a client what a tool does, so it can label the tool or decide whether to ask the user before calling it. Set them on the action:

```ts
export class GameFinish implements Action {
  name = "game:finish";
  mcp = {
    tool: true,
    title: "Finish the game",
    annotations: { destructiveHint: true, idempotentHint: false },
  };
  // ...
}
```

| Annotation        | Meaning                                                               |
| ----------------- | --------------------------------------------------------------------- |
| `readOnlyHint`    | The tool doesn't change anything                                      |
| `destructiveHint` | The tool may make changes that can't be undone (ignored when read-only) |
| `idempotentHint`  | Calling it again with the same arguments has no further effect        |
| `openWorldHint`   | The tool reaches things outside your app, such as the web             |

They're hints, not permissions. A client is free to ignore them, and a malicious one will, so keep the real checks in middleware.

## Elicitation

A tool can pause mid-call and ask the user for more information through the MCP client. That is **elicitation**, not a second HTTP form and not an [MCP App](./mcp-apps.md). Keryx exposes it on the current [`Connection`](/reference/classes#connection): `elicitForm`, `elicitUrl`, and `completeElicitation`. Those methods throw a `TypedError` with `ErrorType.CONNECTION_MCP_ELICITATION` on any transport that is not MCP.

Do not request passwords, API keys, access tokens, or payment details with form mode. Use URL mode for secrets so the values never cross the MCP client.

### Client capabilities

Keryx checks the client's `initialize` capabilities **before** sending `elicitation/create`. There is no automatic fallback to extra tool inputs.

| Client declared                      | `elicitForm`        | `elicitUrl` |
| ------------------------------------ | ------------------- | ----------- |
| no `elicitation`                     | throws              | throws      |
| `elicitation: {}`                    | allowed (form only) | throws      |
| `elicitation: { form: {}, url: {} }` | allowed             | allowed     |

A missing capability becomes a normal failed tool result (`isError: true`) with a structured `{ error, type }` payload (the same object is in `structuredContent`). Catch it in the action if you want a softer message.

The in-flight action timeout still applies. Elicitation is aborted when that timeout fires.

### Form mode

This is an MCP-only tool. There is no web route.

```ts
export class ConfirmDisplayName implements Action {
  name = "user:confirm-display-name";
  description = "Ask the user for a display name, then return it";
  inputs = z.object({});
  mcp = { tool: true };

  async run(_params: ActionParams<ConfirmDisplayName>, connection: Connection) {
    const elicited = await connection.elicitForm({
      message: "What display name should we show other people?",
      schema: z.object({
        displayName: z.string().min(1).max(40).describe("Public display name"),
      }),
    });

    if (elicited.action !== "accept") {
      return { saved: false, reason: elicited.action }; // "decline" | "cancel"
    }

    return { saved: true, displayName: elicited.content.displayName };
  }
}
```

`schema` must be a flat Zod object of primitives (strings, numbers, booleans, string enums). Nested objects are rejected up front.

### URL mode

`elicitUrl` waits only for **consent to open the URL**. `accept` does not mean the other page finished. Your app detects completion (Redis, a database row, a webhook), then calls `completeElicitation` so the client can close its prompt.

```ts
const ELICIT_KEY = (id: string) => `mcp:elicit:${id}`;

export class LinkApiKey implements Action {
  name = "secrets:link-api-key";
  inputs = z.object({});
  mcp = { tool: true };

  async run(
    _params: ActionParams<LinkApiKey>,
    connection: Connection,
    abortSignal?: AbortSignal,
  ) {
    const elicitationId = crypto.randomUUID();
    const url = new URL(
      `${config.server.web.apiRoute}/secrets/api-key`,
      config.server.web.applicationUrl,
    );
    url.searchParams.set("elicitationId", elicitationId);

    const elicited = await connection.elicitUrl({
      message: "Open this page to store an API key.",
      url,
      elicitationId,
    });
    if (elicited.action !== "accept") {
      return { linked: false, reason: elicited.action };
    }

    while (!abortSignal?.aborted) {
      const raw = await api.redis.redis.get(ELICIT_KEY(elicitationId));
      if (raw) {
        await connection.completeElicitation(elicitationId);
        return { linked: true };
      }
      await Bun.sleep(50);
    }

    throw new TypedError({
      message: "Timed out waiting for API key page",
      type: ErrorType.CONNECTION_ACTION_TIMEOUT,
    });
  }
}
```

The destination page is a **separate** HTTP action, not a web route on the tool. It writes the Redis key when the user submits. If that HTTP request lands on another process, Redis still bridges the wait.

Keryx does not ship a generic waiter — completion is app-specific.

### URL required, then retry

When the current tool call cannot stay open, throw `McpUrlElicitationRequiredError` with one or more URL elicitations. Keryx maps that to MCP JSON-RPC `-32042`. The client completes the URL flow and retries the original request.

## Response Format

By default, MCP tool responses are JSON-serialized. You can configure actions to return human-readable markdown instead, which is more token-efficient for LLM consumers that don't need structured data.

Set `mcp.responseFormat` on an action to change its format:

```ts
import { Action, MCP_RESPONSE_FORMAT } from "keryx";

export class StatusAction implements Action {
  name = "status";
  mcp = { tool: true, responseFormat: MCP_RESPONSE_FORMAT.MARKDOWN };
  // ...
}
```

### Markdown rendering rules

The automatic markdown serializer converts action return values based on their shape:

| Data shape               | Rendered as             |
| ------------------------ | ----------------------- |
| Flat object              | Bulleted key-value list |
| Nested object            | Headings + recursion    |
| Array of uniform objects | Markdown table          |
| Array of primitives      | Bulleted list           |
| Beyond depth limit       | JSON code block         |

The depth limit controls how many levels of nesting are rendered as markdown before falling back to a JSON code block. Configure it with `MCP_MARKDOWN_DEPTH_LIMIT` (default: `5`).

::: tip
Error responses always use JSON regardless of the requested format, so agents can reliably parse error details programmatically.
:::

## Tasks

A tool call normally holds one request open until the action returns. For work that takes minutes or hours, that is the wrong shape: the client's request times out, the session ends, or the node restarts. [MCP Tasks](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks) (spec `2025-11-25`) let a client start the tool, get a task id back straight away, and then check on it:

| Request        | What it does                                                    |
| -------------- | --------------------------------------------------------------- |
| `tasks/get`    | The task's current status, with an optional `statusMessage`      |
| `tasks/result` | Waits until the task is finished, then returns its tool result   |
| `tasks/list`   | The caller's tasks, newest first, 50 per page                    |
| `tasks/cancel` | Stops the task (see [Cancelling](#cancelling))                   |

A task's status is `working`, `input_required`, `completed`, `failed`, or `cancelled`. The last three are terminal, and a terminal task never changes again.

Set `mcp.task` to make a tool task-capable:

```ts
export class ReportBuild implements Action {
  name = "report:build";
  description = "Build the quarterly report";
  inputs = z.object({ quarter: z.string() });
  mcp = { tool: true, task: { support: "optional" } };

  async run(params: { quarter: string }) {
    return { report: await buildReport(params.quarter) }; // slow
  }
}
```

`support` decides who gets a task:

- **`"optional"`.** A plain `tools/call` still runs the action and returns its response in the same request, exactly as it would without `mcp.task`. Only a call that sends `task: { ttl }` gets a task. Adding `mcp.task` to an existing tool changes nothing for clients that don't use tasks.
- **`"required"`.** The tool can only be called as a task. A plain call gets a tool error.

Keryx advertises the `tasks` capability, and lists each tool's `execution.taskSupport`, only when at least one tool sets `mcp.task`.

### Managed and durable tasks

There are two kinds of task, depending on where the work lives.

**Managed tasks** are the example above, with no `status` callback. Keryx runs the action in the background on the node that received the call, and the task ends when `run()` does. A thrown error makes the task `failed`, with the error as its result. Use a managed task for an action that is merely slow. If that node stops while the action is still running, the task stays `working` until its TTL expires. On a clean shutdown, Keryx waits for background runs to record their results first.

**Durable tasks** set `status`. `run()` starts work that is stored somewhere you own, such as a job row or a workflow execution, and returns a handle to it. The task then stays open until `status` says it has finished:

```ts
import type { Connection, McpTaskState } from "keryx";

export class WorkflowStart implements Action {
  name = "workflow:start";
  inputs = z.object({ workflowId: z.number() });
  mcp = {
    tool: true,
    task: {
      support: "optional",
      pollInterval: 5000,
      // Called on tasks/get while the task is not yet terminal.
      status: async (
        started: { execution: { id: number } },
        connection: Connection,
      ): Promise<McpTaskState> => {
        const { response, error } = await connection.act("workflow:view", {
          executionId: started.execution.id,
        });
        if (error) throw error; // logged; the task keeps its last state
        const { execution } = response as { execution: { status: string } };
        switch (execution.status) {
          case "succeeded":
            return { status: "completed", result: response };
          case "failed":
            return { status: "failed", result: response };
          case "cancelled":
            return { status: "cancelled" };
          default:
            return { status: "working", statusMessage: execution.status };
        }
      },
      // Called on tasks/cancel. Throw to refuse.
      cancel: async (started, connection) => {
        const { error } = await connection.act("workflow:cancel", {
          executionId: started.execution.id,
        });
        if (error) throw error;
      },
    },
  };

  async run(params: { workflowId: number }) {
    return { execution: await startExecution(params.workflowId) };
  }
}
```

- **The handle** is whatever `run()` returned. It is stored with the task, so it must be JSON-serializable. If `run()` fails, the task is `failed` immediately.
- **`status(handle, connection)`** runs on every `tasks/get`, and while `tasks/result` waits, until it reports a terminal status. After that it is never called again. `connection` is authenticated as the task's owner, so `connection.act(...)` runs the target action's middleware as that user. A `status` callback that throws is logged, and the task keeps its last known state, so a database blip does not end it.
- **`result`** on a terminal state is what `tasks/result` returns. It is rendered like any action response and honors `responseFormat`. A `failed` result is flagged `isError`. If you leave `result` out, the client gets the handle.

Because a durable task's state lives in your storage, any node can answer for it, and so can a later session.

### Cancelling

`tasks/cancel` on a durable task calls `cancel(handle, connection)` and then marks the task `cancelled`. If `cancel` throws, the client gets an error and the task carries on. Without a `cancel` callback, cancelling a durable task only stops tracking it; the work itself continues.

A managed task's background run is not interrupted. The task is marked `cancelled` and the run's result is discarded when it arrives. A task that is already terminal cannot be cancelled.

### Who can see a task

Tasks are stored in Redis (`mcp:task:<id>`), so every node in a cluster can serve them. Each task belongs to the OAuth client **and** the user that created it, not to the MCP session:

- The owner sees the task from any later session, on any node, for example after reconnecting.
- Another user, or the same user on a different OAuth client, gets exactly the error an unknown task id gets, and the task is left out of their `tasks/list`.
- An anonymous session (`MCP_AUTH_MODE=optional`, a `public` tool) has no user, so its tasks belong to that session alone. If the session later signs in, those tasks are not carried over.

### Lifetime

A client may ask for a `ttl` (in milliseconds) when it starts a task. Keryx uses `MCP_TASK_TTL` (1 hour) when the client asks for none, and caps any request at `MCP_TASK_MAX_TTL` (24 hours). The granted value is returned as the task's `ttl`. When it runs out, the task is forgotten, whatever its status. Tracking stops, but a durable task's own work is unaffected.

`tasks/list` returns each task's last recorded status. Call `tasks/get` to refresh a durable task. `pollInterval` (from `mcp.task.pollInterval`, otherwise `MCP_TASK_POLL_INTERVAL`, 1 second) tells clients how often to poll. It is also how often a waiting `tasks/result` checks again.

### Calling a task from a client

With the SDK client:

```ts
import {
  CallToolResultSchema,
  CreateTaskResultSchema,
} from "@modelcontextprotocol/sdk/types.js";

const { task } = await client.request(
  {
    method: "tools/call",
    params: { name: "workflow-start", arguments: { workflowId: 7 }, task: {} },
  },
  CreateTaskResultSchema,
);

await client.experimental.tasks.getTask(task.taskId); // { status: "working", … }
const result = await client.request(
  { method: "tasks/result", params: { taskId: task.taskId } },
  CallToolResultSchema,
); // waits until the task is finished
```

## Resources

MCP resources are URI-addressed, read-only data that AI clients can fetch for context. An action becomes an MCP resource by setting `mcp.resource`:

```ts
export class StatusResource implements Action {
  name = "status:resource";
  description = "Server status as an MCP resource";
  mcp = {
    tool: false, // don't also expose as a tool
    resource: { uri: "keryx://status", mimeType: "application/json" },
  };

  async run() {
    return {
      text: JSON.stringify({
        ok: true,
        uptime: new Date().getTime() - api.bootTime,
      }),
      mimeType: "application/json",
    };
  }
}
```

The action's `run()` must return either `{ text: string; mimeType?: string }` or `{ blob: string; mimeType?: string }` (base64-encoded binary).

### Resource Templates

Use `uriTemplate` instead of `uri` to expose a parameterized resource. Variables in the template (e.g., `{userId}`) are passed as action params:

```ts
export class UserResource implements Action {
  name = "user:resource";
  description = "Fetch a user by ID as an MCP resource";
  inputs = z.object({ userId: z.string() });
  mcp = {
    tool: false,
    resource: {
      uriTemplate: "keryx://users/{userId}",
      mimeType: "application/json",
    },
  };

  async run(params: ActionParams<UserResource>) {
    const user = await fetchUser(params.userId);
    return { text: JSON.stringify(user), mimeType: "application/json" };
  }
}
```

An action can be registered as both a tool and a resource by also setting `tool: true`.

## Prompts

MCP prompts are named templates that AI clients surface to users (e.g., as slash commands). An action becomes an MCP prompt by setting `mcp.prompt`. The action's `inputs` schema becomes the prompt's argument schema, and `run()` must return `{ description?: string; messages: PromptMessage[] }`:

```ts
export class GreetingPrompt implements Action {
  name = "greeting:prompt";
  description = "A greeting prompt";
  inputs = z.object({ name: z.string().optional() });
  mcp = {
    tool: false,
    prompt: { title: "Greeting" },
  };

  async run(params: ActionParams<GreetingPrompt>) {
    return {
      description: "A personalized greeting",
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Hello, ${params.name ?? "world"}!`,
          },
        },
      ],
    };
  }
}
```

## Server Instructions

The MCP server includes an `instructions` string that AI clients display to help users understand what the server provides. By default this is the package description from `package.json`, but you can override it:

```bash
MCP_SERVER_INSTRUCTIONS="This server provides access to the Acme API..."
```

## Schema Sanitization

The MCP SDK's internal JSON Schema converter (`zod/v4-mini`'s `toJSONSchema`) doesn't support all Zod types (e.g., `z.date()`). The MCP initializer tests each field individually and replaces incompatible fields with `z.string()` as a fallback, so your tools always register successfully even if some input types need coercion.

## OAuth 2.1 Authentication

MCP clients authenticate using OAuth 2.1 with PKCE (Proof Key for Code Exchange). The flow is:

1. MCP client connects to `/mcp` and receives a `401` response
2. Client fetches `/.well-known/oauth-protected-resource` to discover the authorization server
3. Client fetches `/.well-known/oauth-authorization-server` for endpoints
4. Client identifies itself — either with a [Client ID Metadata Document](#client-id-metadata-documents) URL (preferred) or by registering dynamically via `POST /oauth/register`
5. Client opens a browser to `/oauth/authorize` with PKCE challenge
6. User logs in or signs up on the authorization page — or, with a [session action](#signing-in-with-an-existing-session), approves the request on a consent screen as the user already signed in
7. Server issues an authorization code and redirects back
8. Client exchanges the code for an access token and a refresh token at `POST /oauth/token`
9. Client includes `Authorization: Bearer <token>` on subsequent MCP requests
10. When the access token expires, the client exchanges its refresh token for a new pair

### OAuth Endpoints

| Endpoint                                  | Method | Description                                    |
| ----------------------------------------- | ------ | ---------------------------------------------- |
| `/.well-known/oauth-protected-resource`   | GET    | Resource metadata (RFC 9728)                   |
| `/.well-known/oauth-authorization-server` | GET    | Authorization server metadata (RFC 8414)       |
| `/oauth/register`                         | POST   | Dynamic client registration                    |
| `/oauth/authorize`                        | GET    | Authorization page (login/signup form or consent screen) |
| `/oauth/authorize`                        | POST   | Process the login/signup form or the consent decision |
| `/oauth/token`                            | POST   | Exchange authorization code or refresh token   |
| `/oauth/introspect`                       | POST   | Token introspection (RFC 7662)                 |
| `/oauth/revoke`                           | POST   | Token revocation (RFC 7009)                    |

All six are advertised in the authorization server metadata document, so a conforming client discovers them without hardcoding paths. None require client authentication — `token_endpoint_auth_methods_supported` is `["none"]`, since public clients using PKCE hold no secret.

### Signing In With an Existing Session

A login form built from one action works when your users sign in with a password. It doesn't when they sign in with a magic link, a one-time code, or Google: none of those fit in a single synchronous form post. If your app already has a sign-in flow, reuse it. Tag one action with `mcp.isSessionAction`, and `/oauth/authorize` asks *it* who is signed in:

```ts
export class SessionCurrent implements Action {
  name = "session:current";
  mcp = { isSessionAction: true };
  middleware = [SessionMiddleware]; // your own session check

  async run(_params: {}, connection: Connection<SessionImpl>) {
    const user = await loadUser(connection.session!.data.userId);
    return { user: { id: user.id, name: user.name } };
  }
}
```

The action runs over HTTP with the browser's session cookie, so your session middleware applies as it does for any request. It takes no inputs and returns an `OAuthActionResponse`. Throwing (or returning no `user`) means nobody is signed in. A request without a session cookie, or with one for a session that doesn't exist, never reaches the action and never creates a session.

With a session action, `GET /oauth/authorize`:

1. **Validates the request first.** The client must resolve, the `redirect_uri` must be one it registered, `response_type` must be `code`, and PKCE must use S256 with a challenge. An invalid request gets the error page, never a redirect to an unvalidated URI.
2. **Signed in:** renders the consent screen (`oauth-consent.html`): "*client* wants to use your account as *name*", with Allow and Deny.
3. **Signed out:** redirects to `config.server.mcp.oauthSignInUrl` (`MCP_OAUTH_SIGN_IN_URL`) with the full authorize URL in the `return` query parameter. Sign the user in, then send the browser back to `return`, and they land on the consent screen. Without a sign-in URL, the login and signup form is shown as before.

The consent form posts `mode=consent` and `decision=approve` or `deny` with a single-use consent token. The token is stored in Redis for `oauthCodeTtl` seconds, and a decision only counts when the browser posting it holds the same session and posts the same client, redirect URI, code challenge, and state the screen was rendered for. The session action runs again, so signing out in another tab ends the request. Allow issues the authorization code; Deny redirects to the client with `error=access_denied`.

Mind your cookie's `SameSite` setting. With the default `Strict`, the browser leaves the session cookie off when the user arrives from the MCP client's site, so they're sent to your sign-in page even when signed in. Your sign-in page sees the session (it's same-site), sends them straight back to `return`, and the consent screen appears. With `Lax`, they skip that hop.

The sign-in page is yours, so check `return` before you follow it: accept only your own authorize URL (`https://api.example.com/oauth/authorize?…`), or the sign-in page becomes an open redirect.

Every page `/oauth/authorize` renders is sent with `Cache-Control: no-store`, `X-Frame-Options: DENY`, and `Content-Security-Policy: frame-ancestors 'none'`. A consent screen that can be framed can be clickjacked into approving.

### Who Is Calling

An authenticated MCP connection's session carries who the token was issued to and through which client, so an action can attribute what it does ("added via Claude"):

| Session key       | Value                                                                  |
| ----------------- | ---------------------------------------------------------------------- |
| `userId`          | The user the access token was issued to (`user.id` from the login, signup, or session action) |
| `oauthClientId`   | The OAuth `client_id` the token was issued to                          |
| `oauthClientName` | That client's `client_name`, from registration or its metadata document, when it gave one |
| `mcpClientName`   | The `clientInfo.name` the client sent in `initialize`                  |

Keys with no value are left out. The client name is copied onto the access token when the code is exchanged and carried through every refresh. Both names are self-asserted by the client: use them for display, never for authorization.

```ts
async run(params: ActionParams<NoteCreate>, connection: Connection) {
  const { oauthClientName, mcpClientName } = connection.session?.data ?? {};
  const via = oauthClientName ?? mcpClientName; // e.g. "Claude"
  // ...
}
```

### Refresh Tokens

`POST /oauth/token` accepts `grant_type=refresh_token` as well as `grant_type=authorization_code`; both are advertised in `grant_types_supported`. Refresh tokens rotate on every use: the server deletes the old access/refresh pair **before** writing the new one, so a replayed refresh token fails closed rather than minting a second live session.

Access tokens and refresh tokens have separate lifetimes:

| Token   | TTL source                       | Environment variable    | Default |
| ------- | -------------------------------- | ----------------------- | ------- |
| Access  | `config.session.ttl`             | `SESSION_TTL`           | 1 day   |
| Refresh | `config.server.mcp.oauthRefreshTtl` | `MCP_OAUTH_REFRESH_TTL` | 30 days |

Note that the access-token lifetime is the **session** TTL, not an `MCP_OAUTH_*` key. Shortening `SESSION_TTL` to tighten browser cookie expiry also shortens every agent's bearer token — see [Authentication](/guide/authentication#session-configuration).

To log an agent out, `POST /oauth/revoke` with the token. Revoking either half of a pair cascades to both.

### Client ID Metadata Documents

MCP 2026-07-28 ([SEP-991](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration#client-id-metadata-documents)) deprecates Dynamic Client Registration in favor of **Client ID Metadata Documents (CIMD)**: a client uses an HTTPS URL as its `client_id`, and the authorization server fetches its metadata from that URL. There is no registration round trip, and the resulting client ID is portable across authorization servers.

Keryx supports this out of the box — `/.well-known/oauth-authorization-server` advertises `client_id_metadata_document_supported: true`. To use it, host a document like this at an HTTPS URL with a path component:

```json
{
  "client_id": "https://app.example.com/oauth/client.json",
  "client_name": "Example MCP Client",
  "redirect_uris": ["http://localhost:3000/callback"],
  "grant_types": ["authorization_code"],
  "response_types": ["code"],
  "token_endpoint_auth_method": "none"
}
```

Then pass that URL as `client_id` on the authorization and token requests. `POST /oauth/register` still works for clients that predate CIMD.

A document is accepted only when all of the following hold:

- The `client_id` URL uses `https:`, has a path component, and carries no fragment.
- The URL resolves to a publicly routable address. Loopback, private, link-local (including cloud instance-metadata endpoints such as `169.254.169.254`), CGNAT, and multicast targets are refused, and redirects are not followed — this is the SSRF guard required by the [CIMD security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations#client-id-metadata-document-security).
- The response is HTTP 200, served as JSON, and no larger than `MCP_OAUTH_CIMD_MAX_BYTES`.
- The document's `client_id` matches the URL it was fetched from exactly, and it declares a `client_name` and at least one `redirect_uris` entry. Redirect URIs are validated by the same rules as `/oauth/register`.
- The `redirect_uri` on the authorization request matches one in the document exactly — except for the port on `http:` loopback URIs, which is ignored per [RFC 8252 §7.3](https://datatracker.ietf.org/doc/html/rfc8252#section-7.3). A CLI client can therefore declare `http://localhost/callback` and authorize with `http://localhost:49152/callback`.

Successful lookups are cached in Redis honoring the origin's `Cache-Control` (`no-store` / `no-cache` disables it), capped at `MCP_OAUTH_CIMD_CACHE_TTL`. Rejected documents are never cached.

The authorization page names the requesting client and always shows the host the authorization will be redirected to, with an extra warning for loopback callbacks — a metadata document cannot prove that a `localhost` callback belongs to the app it names.

| Config                       | Env Var                               | Default | Description                                                                       |
| ---------------------------- | ------------------------------------- | ------- | --------------------------------------------------------------------------------- |
| `oauthCimdEnabled`           | `MCP_OAUTH_CIMD_ENABLED`              | `true`  | Accept URL-formatted client IDs, and advertise support                            |
| `oauthCimdCacheTtl`          | `MCP_OAUTH_CIMD_CACHE_TTL`            | `3600`  | Ceiling on how long a document is cached (seconds)                                |
| `oauthCimdFetchTimeoutMs`    | `MCP_OAUTH_CIMD_FETCH_TIMEOUT_MS`     | `5000`  | Fetch timeout (milliseconds)                                                      |
| `oauthCimdMaxBytes`          | `MCP_OAUTH_CIMD_MAX_BYTES`            | `65536` | Maximum document size                                                             |
| `oauthCimdAllowPrivateHosts` | `MCP_OAUTH_CIMD_ALLOW_PRIVATE_HOSTS`  | `false` | Allow documents on loopback/private hosts and over `http:`. Development only — this disables the SSRF guard |

### Security

The OAuth implementation includes several hardening measures:

- **Redirect URI validation** — URIs registered via `/oauth/register` must not contain fragments or userinfo. HTTPS is accepted for any host (remote web callbacks); plain `http` is accepted only for loopback addresses (`localhost`, `127.0.0.1`, `[::1]`); and private-use / custom URI schemes (e.g. `vscode://`, `cursor://`) are accepted for native apps per [RFC 8252 §7.1](https://datatracker.ietf.org/doc/html/rfc8252#section-7.1). The `javascript:`, `data:`, `vbscript:`, and `file:` schemes are always rejected. On the authorization request, the `redirect_uri` must match a registered URI exactly, except that the port of an `http:` loopback URI is ignored per [RFC 8252 §7.3](https://datatracker.ietf.org/doc/html/rfc8252#section-7.3), since a native app binds an ephemeral port at request time. When exchanging an authorization code, the `redirect_uri` must equal the one carried on the authorization request, in full.
- **Issuer identification (`iss`)** — the authorization response redirect includes an `iss` parameter identifying this authorization server, and `/.well-known/oauth-authorization-server` advertises `authorization_response_iss_parameter_supported: true`. Clients validate `iss` to defend against mix-up attacks ([RFC 9207](https://datatracker.ietf.org/doc/html/rfc9207), MCP 2026-07-28 / SEP-2468).
- **Client ID Metadata Document fetching** — resolving a URL-formatted `client_id` is guarded against SSRF: the host must be publicly routable, redirects are not followed, and the body is size- and time-capped. See [Client ID Metadata Documents](#client-id-metadata-documents) above and the [Security guide](/guide/security#client-id-metadata-documents).
- **Client `application_type`** — `POST /oauth/register` accepts an `application_type` of `"web"` (the default) or `"native"`, stored on the client record so native/CLI clients are not misclassified as web clients (MCP 2026-07-28 / SEP-837). Any other value is rejected with `invalid_client_metadata`.
- **Registration rate limiting** — `POST /oauth/register` has a separate, stricter rate limit (default: 5 requests per hour per IP) to prevent abuse. See `RATE_LIMIT_OAUTH_REGISTER_LIMIT` and `RATE_LIMIT_OAUTH_REGISTER_WINDOW_MS` in [Configuration](/guide/config).
- **CORS** — OAuth and MCP endpoints respect the `allowedOrigins` configuration. When `allowedOrigins` is `"*"`, credentials headers are not sent, per the browser spec. Set a specific origin in production for credentialed requests to work.
- **Browser MCP clients** — The MCP endpoint admits browser requests whose `Origin` is in `MCP_ALLOWED_ORIGINS` (comma-separated), in addition to `APPLICATION_URL` and `WEB_SERVER_ALLOWED_ORIGINS`. It defaults to the popular browser-based connectors (`https://claude.ai`, `https://claude.com`, `https://chatgpt.com`, `https://vscode.dev`, `https://github.dev`), so web connectors work out of the box even when `WEB_SERVER_ALLOWED_ORIGINS` is locked down. Requests with no `Origin` (CLI and other non-browser clients) always pass — the OAuth bearer token is the security boundary. The origin gate and the `Access-Control-Allow-Origin` response share one allowlist, so they never disagree.

## Public (Anonymous) Access

Authorization is optional in the MCP specification, so a server can also be public. Set `MCP_AUTH_MODE=optional` to let clients without an OAuth token connect, and mark the actions they may use with `mcp.public`:

```ts
export class Status implements Action {
  name = "status";
  mcp = { tool: true, public: true };
  // ...
}
```

The two modes:

| `MCP_AUTH_MODE`        | Request without a token                          | Request with a valid token | Request with an invalid or expired token |
| ---------------------- | ------------------------------------------------ | -------------------------- | ---------------------------------------- |
| `required` (default)   | `401` challenge                                  | Full access                | `401` challenge                          |
| `optional`             | Anonymous session, limited to `mcp.public` actions | Full access              | `401` challenge                          |

A bad token is never downgraded to anonymous access. The spec requires an invalid or expired token to get a `401`, so the client refreshes or re-authorizes.

### What anonymous sessions can do

- **See and use only what's public.** `tools/list`, `resources/list`, `resources/templates/list`, and `prompts/list` return only entries whose action sets `mcp.public`; an authenticated client sees everything. A `tools/call`, `prompts/get`, or `resources/read` aimed at an action without `mcp.public` is refused.
- **Run as a guest.** The action runs on a connection with no user in its session, exactly like an anonymous HTTP request, so `SessionMiddleware` and similar checks still reject it. `mcp.public` only opens the MCP gate; the action's own middleware still decides what a guest may do.
- **Receive only public broadcasts.** PubSub notifications reach an anonymous session only for channels whose [authorization](/guide/channels) admits a subscriber with no user.

`mcp.public` has no effect on HTTP, WebSocket, CLI, or background task access, and no effect at all while `MCP_AUTH_MODE` is `required`.

### Signing in mid-session (step-up)

Protected tools don't appear in an anonymous session's lists, but a client can still call one by name, for example a tool it remembers from an earlier signed-in session. When an anonymous client calls a protected tool, Keryx answers the HTTP request with the same `401` and `WWW-Authenticate: Bearer resource_metadata="…", scope="mcp"` challenge a tokenless client gets in `required` mode. MCP clients must handle a `401` on any request: they run the [OAuth flow](#oauth-2-1-authentication) and retry with the new token. A batch is challenged if any message in it targets a protected action.

The retried request carries the token on the **same** `mcp-session-id`, and that upgrades the session: the shared registry record is rebound to the token's OAuth client and switches to the authenticated TTL. The session's hidden tools, resources, and prompts are enabled at the same moment, and the client is sent `notifications/tools/list_changed` (and the resource and prompt equivalents) so it can refresh its lists. From then on the usual ownership rules apply: a different client's token gets `403`, and dropping the token gets `401` (a session never downgrades back to anonymous).

Clients differ in how well they handle a `401` that arrives mid-session. Some hosted connectors only decide whether to sign in when they first connect, and stay anonymous afterwards. Those clients report the `401` as a failed tool call, and the user has to reconnect with sign-in. (Independently of the HTTP challenge, every tool, resource, and prompt handler checks access itself, so a protected action never runs for an anonymous session.) If most of your tools need a user, `required` mode gives the more predictable experience: since anonymous sessions can't list protected tools, users who need them should connect with sign-in from the start.

### Abuse protection

Anonymous sessions cost memory and a Redis record, so they're more tightly limited than authenticated ones:

- **Shorter idle TTL.** Anonymous sessions expire after `MCP_ANONYMOUS_SESSION_TTL` (default 1 hour) instead of `MCP_SESSION_TTL` (24 hours).
- **Per-IP rate limits.** When rate limiting is enabled, every anonymous MCP request counts against `RATE_LIMIT_UNAUTH_LIMIT`. Opening a new anonymous session also counts against `RATE_LIMIT_MCP_ANON_INIT_LIMIT` (default 10 per minute). Requests over a limit get `429` with a `Retry-After` header.

Put `RateLimitMiddleware` on public actions that are expensive to run, just as you would for a public HTTP endpoint.

## Session Management

Each MCP connection, authenticated or anonymous, creates its own `McpServer` instance. Sessions are tracked via the `mcp-session-id` header — the MCP SDK generates a UUID per session at `initialize` and the client includes it on every subsequent request.

### Cluster-wide sessions (multi-node)

Sessions are recorded in a **shared Redis registry** (`mcp:session:<id>`) — in-process when `REDIS_URL="memory://"`, which limits you to a single node — so any node in a cluster can serve any session — the same way keryx already scales WebSocket clients using the shared session store and Redis PubSub. When you run more than one keryx process behind a load balancer:

- **Source of truth is Redis, not local memory.** Every request validates the `mcp-session-id` against the registry. The live transport/`McpServer` objects stay node-local (like a WebSocket socket — they can't move), but they're a cache, not the authority.
- **Lazy adoption.** If a request lands on a node that doesn't hold the transport (the load balancer routed it elsewhere), that node re-materializes the session locally from the shared record and serves the request. No sticky-session configuration is required.
- **Idle TTL.** The registry entry has a TTL (`MCP_SESSION_TTL`, default 24h) that is refreshed on every request, so idle sessions are reclaimed automatically.
- **`DELETE` is cluster-wide.** An HTTP `DELETE` to the MCP route removes the shared record, so every node then returns `404` for that session id.
- **The standalone `GET` SSE stream** is held by whichever node the client's `GET` lands on; because PubSub notifications already fan out across the cluster, notifications reach that node regardless of where the session was created.

### Error semantics (per the Streamable HTTP spec)

- **Unknown or expired `mcp-session-id` → `404 Not Found`** (JSON, no SSE stream is opened). This is the client's cue to re-`initialize` and recover automatically — for example after the session's TTL lapses or a `DELETE`.
- **A non-`initialize` `POST` with no `mcp-session-id` → `400 Bad Request`.** Only `initialize` may open a new session.
- **A session id owned by a different OAuth client → `403 Forbidden`.**
- **An anonymous request (`MCP_AUTH_MODE=optional`) that targets a protected tool, prompt, or resource, or that uses a session owned by an authenticated client → `401 Unauthorized`** with a `WWW-Authenticate` challenge. See [Public (Anonymous) Access](#public-anonymous-access).
- **An anonymous request over the per-IP rate limit → `429 Too Many Requests`** with `Retry-After`.
- **A `POST` body that isn't JSON → `400 Bad Request`** with a JSON-RPC error response: `-32700 Parse error`, `id: null`.
- **A `POST` body that is JSON but not a valid JSON-RPC message → `400 Bad Request`** with `-32600 Invalid Request`, `id: null`. JSON-RPC 2.0 reserves `-32700` for input that can't be parsed at all, so Keryx validates the envelope itself rather than letting the SDK transport report both cases as a parse error.
- **A non-`initialize` request whose `MCP-Protocol-Version` header doesn't match the negotiated version → `400 Bad Request`.** See [Protocol Versions](#protocol-versions).

### Lifecycle hooks in a cluster

- `onConnect` fires **once**, on the node that runs the real `initialize` handshake. Adopting a session on another node does not re-fire it.
- `onDisconnect` fires **once cluster-wide**, on the node whose explicit client `DELETE` removes the shared record. A node shutting down does **not** fire it — the session may still be live and adoptable elsewhere.
- A session that lapses via `MCP_SESSION_TTL` rather than a `DELETE` **never fires `onDisconnect`**. There is no reaper watching for expiry; the record simply ages out of Redis and subsequent requests get a `404`. Don't rely on `onDisconnect` for cleanup that must always run — clients that vanish without a `DELETE` are the common case.
- `onMessage` fires per inbound request, on whichever node handles it.

> **Tip:** sticky sessions (session affinity) are still a useful optimization — they keep a client on the node that already holds its transport and avoid re-adoption — but they are not required for correctness.

## OAuth Templates

The authorization page (login/signup form) is rendered from [Mustache](https://mustache.github.io/) templates in your project's `templates/` directory:

| File                   | Purpose                              |
| ---------------------- | ------------------------------------ |
| `oauth-authorize.html` | Login/signup form with tab switching |
| `oauth-consent.html`   | Consent screen for a signed-in user ([session action](#signing-in-with-an-existing-session)) |
| `oauth-common.css`     | Shared styles for the page           |
| `lion.svg`             | Decorative SVG included in the page  |

These files are scaffolded into your project by `keryx new` and kept in sync by `keryx upgrade`.

### Dynamic Form Fields

Form fields on the login and signup tabs are **generated automatically** from the Zod `inputs` schema of your `isLoginAction` and `isSignupAction` actions. If you add, remove, or rename fields in those actions, the OAuth page updates to match — no template edits required.

The framework uses your schema to determine:

- **Field names** — from the keys of your `z.object({})` shape
- **Labels** — from `.describe()` on each field, or the capitalized field name as a fallback
- **Input types** — fields wrapped in `secret()` render as `type="password"`, fields with "email" in the name render as `type="email"`, everything else is `type="text"`
- **Validation** — `minlength` and `maxlength` attributes are set from Zod `.min()` / `.max()` constraints

### Mustache Variables

The `oauth-authorize.html` template receives these variables:

| Variable       | Type      | Description                                         |
| -------------- | --------- | --------------------------------------------------- |
| `signinFields` | `Array`   | Form field objects for the login action             |
| `signupFields` | `Array`   | Form field objects for the signup action            |
| `hasSignin`    | `boolean` | Whether a login action is configured                |
| `hasSignup`    | `boolean` | Whether a signup action is configured               |
| `errorHtml`    | `string`  | Pre-rendered error message HTML (empty if no error) |
| `hiddenFields` | `string`  | Pre-rendered hidden inputs for OAuth state          |

Each field object in `signinFields` / `signupFields` has: `name`, `label`, `type`, `required`, and optional `minlength` / `maxlength`.

The `oauth-consent.html` template receives:

| Variable         | Type     | Description                                                          |
| ---------------- | -------- | -------------------------------------------------------------------- |
| `clientLabel`    | `string` | The client's `client_name`, or the redirect host when it gave none   |
| `userName`       | `string` | The signed-in user's `name` from the session action (may be empty)   |
| `errorHtml`      | `string` | Pre-rendered error message HTML (empty if no error)                  |
| `clientInfoHtml` | `string` | Pre-rendered redirect host, plus a warning for loopback redirects    |
| `hiddenFields`   | `string` | Pre-rendered hidden inputs: `mode`, `consent_token`, and the OAuth parameters |

Both templates get the `defaultThemeCss`, `commonCss`, `themeCss`, and `lionSvg` partials. Keep the two submit buttons named `decision` with values `approve` and `deny`.

### Customization

To customize the look and feel, edit the template files in your project's `templates/` directory. The Mustache loops and hidden OAuth fields must be preserved for the flow to work — but you can change all styling, layout, and field rendering.

### Shared Theme

For branding, prefer a shared **theme** over cloning the template files. Set [`config.server.web.theme`](./config.md#web-server) to a `.css` file (or a `.ts`/`.js` entrypoint that default-exports a CSS string), and Keryx inlines it into both the OAuth page **and** your [MCP App shells](./mcp-apps.md) — one source of truth for palette and fonts.

Keryx ships a **default theme**: a shared set of `--keryx-*` design tokens that both the OAuth page and MCP App shells inline as their baseline, so the two surfaces already agree before you configure anything. The OAuth page styles itself entirely from these tokens, so a theme only needs to redeclare the subset it wants — your theme is inlined **after** the default tokens, so its `:root` declarations win by cascade order:

```css
/* your theme.css */
:root {
  --keryx-color-primary: #6b46c1;
  --keryx-color-primary-hover: #553c9a;
  --keryx-color-accent: #ec4899;
  --keryx-font-family: "Inter", system-ui, sans-serif;
}
```

| Variable                      | Controls                                              |
| ----------------------------- | ---------------------------------------------------- |
| `--keryx-font-family`         | Page font stack                                      |
| `--keryx-color-primary`       | Headings, buttons, focus rings, active tab, gradient |
| `--keryx-color-primary-hover` | Button hover, gradient midpoint                      |
| `--keryx-color-accent`        | Gradient endpoint                                    |
| `--keryx-bg`                  | Page background (a gradient of the colors above)     |
| `--keryx-surface`             | Card background                                       |
| `--keryx-color-text`          | Form label text                                      |
| `--keryx-color-text-muted`    | Secondary/muted text                                 |
| `--keryx-color-border`        | Input borders                                        |
| `--keryx-radius`              | Card corner radius                                   |

## PubSub Notifications

When messages are broadcast through the PubSub system (e.g., chat messages sent via Redis PubSub), they are forwarded to connected MCP clients as MCP logging messages. This allows AI agents to receive real-time notifications about events happening in your application.

Delivery is authorized per channel, not broadcast to everyone. Each MCP session is checked against the same channel [authorization](/guide/channels) that governs WebSocket subscribers, so an agent only receives broadcasts for channels its authenticated user could join. The check fails closed: a session with no captured auth receives nothing.

## Configuration Reference

| Key                  | Env Var                    | Default             | Description                              |
| -------------------- | -------------------------- | ------------------- | ---------------------------------------- |
| `enabled`            | `MCP_SERVER_ENABLED`       | `false`             | Enable the MCP server                    |
| `route`              | `MCP_SERVER_ROUTE`         | `"/mcp"`            | URL path for the MCP endpoint            |
| `allowedOrigins`     | `MCP_ALLOWED_ORIGINS`      | Claude/ChatGPT/VS Code Web | Browser origins allowed to reach the MCP endpoint |
| `instructions`       | `MCP_SERVER_INSTRUCTIONS`  | package description | Instructions shown to MCP clients        |
| `oauthClientTtl`     | `MCP_OAUTH_CLIENT_TTL`     | `2592000`           | OAuth client registration TTL (seconds)  |
| `oauthCodeTtl`       | `MCP_OAUTH_CODE_TTL`       | `300`               | Authorization code TTL (seconds)         |
| `oauthCimdEnabled`   | `MCP_OAUTH_CIMD_ENABLED`   | `true`              | Accept [Client ID Metadata Documents](#client-id-metadata-documents) |
| `oauthSignInUrl`     | `MCP_OAUTH_SIGN_IN_URL`    | `""`                | Where a signed-out browser is sent, with `return`, when a [session action](#signing-in-with-an-existing-session) is set |
| `authMode`           | `MCP_AUTH_MODE`            | `"required"`        | `"optional"` admits anonymous clients for `mcp.public` actions |
| `sessionTtl`         | `MCP_SESSION_TTL`          | `86400`             | Shared MCP session registry TTL, refreshed on activity (seconds) |
| `anonymousSessionTtl` | `MCP_ANONYMOUS_SESSION_TTL` | `3600`           | Idle TTL for anonymous sessions (seconds)  |
| `markdownDepthLimit` | `MCP_MARKDOWN_DEPTH_LIMIT` | `5`                 | Max nesting depth for markdown rendering |
| `taskTtl`            | `MCP_TASK_TTL`             | `3600`              | [Task](#tasks) lifetime when the client requests no `ttl` (seconds) |
| `taskMaxTtl`         | `MCP_TASK_MAX_TTL`         | `86400`             | Longest task `ttl` a client may request (seconds) |
| `taskPollInterval`   | `MCP_TASK_POLL_INTERVAL`   | `1000`              | Suggested gap between `tasks/get` polls, unless `mcp.task.pollInterval` is set (ms) |

## Testing

You can test MCP actions using the `@modelcontextprotocol/sdk` client:

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const transport = new StreamableHTTPClientTransport(
  new URL("http://localhost:8080/mcp"),
  {
    requestInit: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  },
);

const client = new Client({ name: "test-client", version: "1.0.0" });
await client.connect(transport);

const tools = await client.listTools();
const result = await client.callTool({
  name: "status",
  arguments: {},
});
```

The `accessToken` above has to come from somewhere. In tests, drive the same OAuth flow a real client would — see `example/backend/__tests__/initializers/mcp.test.ts` for a worked end-to-end example that registers a client, completes the authorization code exchange, and calls a tool with the resulting bearer token.

## Debugging

The MCP endpoint always requires authentication — there is no anonymous mode — so the first response to an unauthenticated request is a `401`. That's expected, not a misconfiguration. The `WWW-Authenticate` header on that response tells you where discovery starts:

```
WWW-Authenticate: Bearer resource_metadata="https://your-host/.well-known/oauth-protected-resource/mcp", scope="mcp"
```

A few things worth checking when a client won't connect:

- **`listTools` returns nothing.** Tools are opt-in. Confirm at least one action sets `mcp = { tool: true }` — see [Controlling Exposure](#controlling-exposure). A fresh `keryx new` app has no tools until you add one.
- **`400` on every request after `initialize`.** The client isn't echoing the negotiated `MCP-Protocol-Version` header. See [Protocol Versions](#protocol-versions).
- **`404` mid-session.** The session id expired or was never created on this node; the client should re-`initialize`. See [Error semantics](#error-semantics-per-the-streamable-http-spec).
- **`403` mid-session.** The session id belongs to a different OAuth client.
- **CIMD fails against `localhost`.** The SSRF guard refuses private and loopback addresses by default. Set `MCP_OAUTH_CIMD_ALLOW_PRIVATE_HOSTS=true` for local development only — never in production.

The [MCP Inspector](https://github.com/modelcontextprotocol/inspector) is the fastest way to exercise the server by hand. It walks the OAuth flow interactively and shows the raw JSON-RPC traffic, which makes protocol-level problems much easier to see than reading server logs:

```bash
bunx @modelcontextprotocol/inspector
```

Point it at `http://localhost:8080/mcp` with transport type "Streamable HTTP".
