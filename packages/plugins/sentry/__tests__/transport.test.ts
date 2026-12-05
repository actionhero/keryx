import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { makeGzipFetchTransport } from "../transport";

type Envelope = Parameters<
  ReturnType<typeof makeGzipFetchTransport>["send"]
>[0];

describe("makeGzipFetchTransport", () => {
  const received: Array<{
    encoding: string | null;
    auth: string | null;
    raw: Uint8Array<ArrayBuffer>;
  }> = [];
  let server: ReturnType<typeof Bun.serve>;
  let status = 200;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        received.push({
          encoding: req.headers.get("content-encoding"),
          auth: req.headers.get("x-test-auth"),
          raw: new Uint8Array(await req.arrayBuffer()),
        });
        return new Response("{}", {
          status,
          headers: status === 429 ? { "Retry-After": "60" } : {},
        });
      },
    });
  });

  afterAll(() => server.stop(true));

  function transport() {
    return makeGzipFetchTransport({
      url: `http://localhost:${server.port}/api/1/envelope/`,
      headers: { "x-test-auth": "abc" },
      recordDroppedEvent: () => {},
    });
  }

  function envelope(spanCount: number): Envelope {
    const spans = Array.from({ length: spanCount }, (_, i) => ({
      span_id: i.toString(16).padStart(16, "0"),
      op: "db",
      description: `SELECT * FROM games WHERE slug = 'game-${i}'`,
    }));
    return [
      { event_id: "a".repeat(32), sent_at: new Date().toISOString() },
      [[{ type: "transaction" }, { transaction: "task:big", spans }]],
    ] as unknown as Envelope;
  }

  test("gzips the envelope and keeps the SDK's headers", async () => {
    received.length = 0;
    status = 200;
    const result = await transport().send(envelope(500));
    expect(result.statusCode).toBe(200);
    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request!.encoding).toBe("gzip");
    expect(request!.auth).toBe("abc");

    const body = new TextDecoder().decode(Bun.gunzipSync(request!.raw));
    const [header, itemHeader, item] = body.split("\n");
    expect(JSON.parse(header!).event_id).toBe("a".repeat(32));
    expect(JSON.parse(itemHeader!).type).toBe("transaction");
    expect(JSON.parse(item!).spans).toHaveLength(500);
    // Span JSON is repetitive, so the wire size is a fraction of the raw size.
    expect(request!.raw.length * 5).toBeLessThan(body.length);
  });

  test("reports Sentry's rate-limit headers back to the SDK", async () => {
    received.length = 0;
    status = 429;
    const t = transport();
    await t.send(envelope(1));
    // The SDK honors Retry-After by dropping envelopes until it passes.
    await t.send(envelope(1));
    expect(received).toHaveLength(1);
  });
});
