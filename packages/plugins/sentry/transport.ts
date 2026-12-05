import * as Sentry from "@sentry/bun";

type FetchTransportOptions = Parameters<typeof Sentry.makeFetchTransport>[0];

/**
 * The plugin's default Sentry transport: `@sentry/bun`'s fetch transport, but
 * every envelope is gzipped and sent with `Content-Encoding: gzip`.
 *
 * `@sentry/bun` sends envelopes uncompressed. Transactions are mostly
 * repetitive span JSON, so gzip shrinks them by roughly 10x, which matters
 * on hosts that bill outbound bandwidth: a background job with a few hundred
 * Postgres spans is about 450 KB raw and about 35 KB gzipped. Sentry's
 * ingestion accepts gzipped envelopes.
 *
 * Set `config.sentry.transport` to use a different transport.
 *
 * @param options - Transport options from `Sentry.init` (the DSN's envelope
 *   URL, extra headers, and buffer settings). `headers` are sent as-is beside
 *   `Content-Encoding`.
 */
export function makeGzipFetchTransport(options: FetchTransportOptions) {
  return Sentry.createTransport(options, (request) => {
    const body =
      typeof request.body === "string"
        ? new TextEncoder().encode(request.body)
        : new Uint8Array(request.body);
    try {
      return Sentry.suppressTracing(() =>
        fetch(options.url, {
          method: "POST",
          body: Bun.gzipSync(body),
          headers: { ...options.headers, "Content-Encoding": "gzip" },
        }).then((response) => ({
          statusCode: response.status,
          headers: {
            "x-sentry-rate-limits": response.headers.get(
              "X-Sentry-Rate-Limits",
            ),
            "retry-after": response.headers.get("Retry-After"),
          },
        })),
      );
    } catch (error) {
      return Promise.reject(error);
    }
  });
}
