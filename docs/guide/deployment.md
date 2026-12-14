---
description: Deploying Keryx — Docker, production builds, reverse proxies, and scaling.
---

# Deployment

Keryx is a backend API server. The included Vite + React frontend is a demo app — in production you'll bring your own client. This guide focuses on deploying the backend.

## Build Step

Run `keryx build` at image build time. It is the one deploy step Keryx really wants you to have:

```bash
cd backend && bun keryx.ts build
```

The command analyzes every action's return type with [ts-morph](https://ts-morph.com) and writes the result to `.cache/swagger-schemas.json`. At startup the server looks for that file, and — if its hash still matches your action sources — loads the schemas and moves on.

**Without it, the server does the same analysis on every boot.** ts-morph loads the whole TypeScript program into memory, so peak RSS during that window scales with your action count: an app with ~100 actions peaks near 1.5 GB, roughly 18× its ~80 MB steady state, for about three seconds. On a 512 MB container the kernel kills the process before it finishes, and because the kill lands mid-analysis you get no application log at all — just the host's OOM notice. Container filesystems don't survive a restart, so a fresh container never has the cache and every deploy pays it.

Keryx now warns before it starts generating, so if you do hit this the log names the cause:

```
warning: no swagger schema cache found at .cache/swagger-schemas.json;
generating response schemas via ts-morph. This takes seconds and can peak
over 1 GB of RSS, which will OOM a memory-capped host. Run `keryx build`
at build time to pre-generate them and skip this step.
```

`keryx build` needs no database and no Redis, which is what makes it safe to run inside an image build:

```dockerfile
COPY . .
RUN cd backend && bun keryx.ts build
CMD ["bun", "keryx.ts", "start"]
```

If you can't add a build step, the fallbacks are to give the runtime host enough headroom to absorb the spike (~1.5 GB for a large app), or to bake the cache in some other way — a persistent volume mounted at `.cache/` also works, since the server rewrites the file whenever it does regenerate.

See [`keryx build`](/guide/cli#keryx-build) for the full command reference.

## Production Start

```bash
cd backend

# set NODE_ENV=production in .env, then start
NODE_ENV=production bun start
```

## Docker

There's a `docker-compose.yaml` to run the backend with PostgreSQL and Redis:

```bash
docker compose up
```

You probably won't use this exact setup in production, but it shows how the pieces fit together and gives you a working reference for your own deployment config. The backend `Dockerfile` runs `bun keryx.ts build` before its `CMD` — keep that line in whatever image you build.

## Deploying to Floo

[Floo](https://getfloo.com) runs web apps in production with managed Postgres, sign-in, scheduled jobs, file storage, secrets/env, and logs, all managed through its MCP server and API. That makes it a good fit for a Keryx backend you want an agent to deploy and operate: the agent creates the app and database, sets the environment variables below as secrets, and deploys the same Docker image described above (keep the `bun keryx.ts build` line in the backend `Dockerfile`, for the reasons in [Build Step](#build-step)).

Connect your agent to Floo's remote MCP server first:

```json
{
  "mcpServers": {
    "floo": {
      "url": "https://api.getfloo.com/mcp",
      "headers": {
        "Authorization": "Bearer ${FLOO_KEY}"
      }
    }
  }
}
```

`FLOO_KEY` is your Floo API key; OAuth sign-in is also supported. See the [Floo MCP guide](https://getfloo.com/docs/guides/mcp) for setup in specific clients.

Then deploy the backend (for example `example/backend`) as a Floo app with a managed Postgres database, and set the same environment variables the `render.yaml` blueprint sets for its backend service:

```bash
NODE_ENV=production
WEB_SERVER_HOST=0.0.0.0
WEB_SERVER_PORT=8080
WEB_SERVER_ALLOWED_ORIGINS=https://yourapp.com
DATABASE_URL=<connection string from your Floo managed Postgres>
DATABASE_AUTO_MIGRATE=true
APPLICATION_URL=https://api.example.com
SESSION_COOKIE_SECURE=true
```

Migrations apply on start as usual (see [Database Migrations](#database-migrations)), and the frontend, if you use the demo one, deploys as a second Floo app with `VITE_API_URL` pointing at the backend's URL.

Floo does not provide Redis, so pick one of the two modes from [Running Without Postgres or Redis](#running-without-postgres-or-redis) and [Scaling](#scaling): run a single backend instance with `REDIS_URL="memory://"`, accepting that sessions, queued jobs, and PubSub state reset on restart, or point `REDIS_URL` at an external Redis you run elsewhere if you need durable queues or more than one instance.

## Environment Variables

Set production config through environment variables. The config system (see [Configuration](/guide/config)) handles the rest:

```bash
NODE_ENV=production
DATABASE_URL=postgres://user:pass@host:5432/dbname
REDIS_URL=redis://host:6379/0
APPLICATION_URL=https://api.example.com
WEB_SERVER_PORT=8080
```

## Production Security

Keryx ships with secure defaults, but a few settings need adjustment for production. See the [Security guide](/guide/security) for full details.

```bash
# Cookies — require HTTPS transport
SESSION_COOKIE_SECURE=true

# CORS — restrict to your domain (wildcard blocks credentials)
WEB_SERVER_ALLOWED_ORIGINS=https://yourapp.com

# Rate limiting — enabled by default, tune thresholds as needed
RATE_LIMIT_UNAUTH_LIMIT=20
RATE_LIMIT_AUTH_LIMIT=200

# Error stack traces — auto-disabled when NODE_ENV=production
NODE_ENV=production

# Security headers — defaults are production-ready
# Customize CSP if your backend serves HTML with external resources:
# WEB_SECURITY_CSP="default-src 'self'; script-src 'self' https://cdn.example.com"

# WebSocket limits — adjust for your expected traffic
# WS_MAX_PAYLOAD_SIZE=65536
# WS_MAX_MESSAGES_PER_SECOND=20
```

## Database Migrations

Migrations auto-apply on server start when `DATABASE_AUTO_MIGRATE=true` (the default). If you'd rather run them explicitly before deploying:

```bash
cd backend && bun run migrations
```

This generates migration files from schema changes into `./drizzle/`. They'll be applied automatically the next time the server starts — or you can set `DATABASE_AUTO_MIGRATE=false` and handle it yourself.

Several processes can boot against the same database at once, such as an API service and a task worker deployed from the same image. Each one takes a Postgres advisory lock before migrating, so the first applies the pending migrations and the rest wait, find nothing left to do, and start. You don't need to pick one process to own migrations.

If you run migrations from your own script, `migrateWithLock(pool, { migrationsFolder })` from `keryx` takes the same lock.

Pass a name to get a readable file name instead of a random one:

```bash
bun run migrations add-media-table   # drizzle/0001_add-media-table.sql
```

The name goes to `drizzle-kit generate --name`, and can use letters, digits, `-` and `_`. From code, call `api.db.generateMigrations({ name: "add-media-table" })`.

Renaming a migration you've already applied is safe. Drizzle's migrator tracks applied migrations by the journal's `when` timestamp, not the file name, so rename the `.sql` file and its `tag` in `drizzle/meta/_journal.json` together.

## Reverse Proxy

In production, you'll typically put the backend behind a reverse proxy (nginx, Caddy, etc.) for TLS termination, compression, and load balancing. Here's a minimal nginx config:

```nginx
upstream keryx_backend {
    server 127.0.0.1:8080;
}

server {
    listen 443 ssl;
    server_name api.example.com;

    ssl_certificate /etc/ssl/certs/api.example.com.pem;
    ssl_certificate_key /etc/ssl/private/api.example.com.key;

    location / {
        proxy_pass http://keryx_backend;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # WebSocket support
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

With nginx in front, set `WEB_SERVER_TRUST_PROXY=1` so rate limits and logs see the visitor's IP from `X-Forwarded-For` rather than nginx's. See [Client IP Behind a Proxy](/guide/security#client-ip-behind-a-proxy).

Make sure to include the WebSocket upgrade headers — without them, WebSocket connections and MCP Streamable HTTP transport will fail.

## Scaling

Keryx backends can run as multiple instances behind a load balancer. Redis handles the shared state (which is why this requires a real Redis server, not `memory://`):

- **Sessions** are stored in Redis, so any instance can serve any request
- **PubSub** broadcasts go through Redis, so channel messages reach subscribers on all instances
- **Background tasks** use Resque with Redis, so workers on any instance can process jobs
- **Presence tracking** uses Redis, so `api.channels.members()` returns the global view across all instances

For horizontal scaling, the main consideration is that each instance runs its own Resque workers. Configure `TASK_PROCESSORS` per instance to control how many workers each one runs. Use `["*"]` for queues unless you need dedicated worker instances for specific queues.

Budget Redis connections per instance, not per app. Each server process opens two (commands and PubSub), plus one for the Resque scheduler and one per worker. So an instance with `TASK_PROCESSORS=4` holds seven connections, and ten of them hold seventy. The scheduler and the workers can't share one connection: the scheduler relies on `WATCH`, which belongs to a single connection, and a worker's `EXEC` on that same connection would cancel it.

## Running Without Postgres or Redis

Not every app needs a database and a Redis cluster. An internal MCP tool server, a webhook relay, a cron-style worker — these can run on Bun alone:

```bash
DATABASE_URL=""          # or "none" — no Postgres
REDIS_URL="memory://"    # in-process Redis
```

`bunx keryx new my-app --no-db --no-redis` scaffolds exactly this.

**What keeps working:** every transport (HTTP, WebSocket, CLI, background tasks, and MCP), the task scheduler and recurring tasks, `fanOut()`, PubSub and channel presence, sessions, OAuth, and rate limiting. Under the hood, `memory://` runs [ioredis-mock](https://github.com/stipsan/ioredis-mock) — a Redis implementation inside your process — so all of the Redis-backed code paths are the same ones you'd run in production.

**What you give up:**

- **The database.** No Drizzle models, no migrations. `api.db.enabled` is `false`, and database helpers throw if you call them. The [admin plugin](/plugins/admin) needs Postgres and refuses to serve without it.
- **Durability.** Everything in Redis — sessions, OAuth tokens, queued and delayed jobs, fan-out results — lives in process memory and is gone on restart. That includes every `bun dev` hot reload, so expect to be logged out when you save a file. Recurring tasks survive because the scheduler re-enqueues them at boot; one-off jobs queued before a restart do not.
- **More than one process.** The in-memory Redis is not shared, so you can't scale horizontally, split web and worker processes, or run more than one instance behind a load balancer. A `keryx` CLI action command runs in its own process with its own empty store — it can't enqueue work for your server or see its sessions.
- **Redis instrumentation.** The [tracing](/plugins/tracing) and [Sentry](/plugins/sentry) plugins don't emit Redis spans in memory mode.

When you outgrow it, set real URLs. `DATABASE_URL=postgres://…` and `REDIS_URL=redis://…` are the whole migration — your actions, tasks, and channels don't change.

## Process Management

In production, use a process manager to keep the backend running:

- **Docker** — use `restart: unless-stopped` in docker-compose
- **systemd** — create a service unit for the backend process
- **PM2** — `pm2 start "bun start" --name keryx-backend`

Keryx handles `SIGINT` and `SIGTERM` for graceful shutdown — it stops accepting new connections, finishes in-flight requests, and disconnects from Redis and Postgres (when configured) before exiting.

### WebSocket Drain

During shutdown, Keryx sends a close frame with code `1001` (Going Away) and reason `"Server shutting down"` to all connected WebSocket clients before terminating connections. This gives clients an opportunity to reconnect gracefully:

```javascript
ws.onclose = (event) => {
  if (event.code === 1001) {
    // Server shutting down — reconnect after a delay
    setTimeout(() => reconnect(), 5000);
  }
};
```

The drain period is configurable via `WS_DRAIN_TIMEOUT` (default: 5000 ms). After the timeout, any remaining connections are forcibly closed.

## Monitoring & Observability

Keryx includes built-in OpenTelemetry instrumentation. Enable it and point Prometheus at your instances:

```bash
OTEL_METRICS_ENABLED=true bun run start
```

Each Keryx process serves a `/metrics` endpoint in Prometheus exposition format. Add a scrape target to your `prometheus.yml`:

```yaml
scrape_configs:
  - job_name: "keryx"
    scrape_interval: 15s
    metrics_path: "/metrics"
    static_configs:
      - targets: ["localhost:8080"]
```

Because each process serves its own endpoint, **every node must be scraped individually** — metrics are not aggregated across instances. Use service discovery or list each target explicitly.

For production log aggregation, switch to structured JSON logging:

```bash
LOG_FORMAT=json bun run start
```

This outputs NDJSON with correlated fields (timestamp, level, correlation ID) that can be ingested by Elasticsearch, Datadog, Loki, or any structured log system.

See the [Observability guide](/guide/observability) for the full list of available metrics and custom exporter setup, the [Tracing plugin](/plugins/tracing) for OTLP distributed tracing, or the [Sentry plugin](/plugins/sentry) for error monitoring and traces in Sentry.
