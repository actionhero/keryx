import { describe, expect, test } from "bun:test";
import { parseTrustProxy, resolveClientIp } from "../../util/clientIp";

describe("parseTrustProxy", () => {
  test("empty, false and 0 disable proxy trust", () => {
    expect(parseTrustProxy("")).toBe(false);
    expect(parseTrustProxy("false")).toBe(false);
    expect(parseTrustProxy(" FALSE ")).toBe(false);
    expect(parseTrustProxy("0")).toBe(false);
  });

  test("true trusts one hop", () => {
    expect(parseTrustProxy("true")).toBe(true);
    expect(parseTrustProxy("TRUE")).toBe(true);
  });

  test("an integer is a hop count", () => {
    expect(parseTrustProxy("2")).toBe(2);
  });

  test("anything else is a comma-separated list of IPs and CIDRs", () => {
    expect(parseTrustProxy("10.0.0.0/8, 172.16.0.0/12,::1, fd00::/8")).toEqual([
      "10.0.0.0/8",
      "172.16.0.0/12",
      "::1",
      "fd00::/8",
    ]);
  });

  test("rejects invalid list entries", () => {
    expect(() => parseTrustProxy("yes")).toThrow(/Invalid trusted proxy/);
    expect(() => parseTrustProxy("10.0.0.0/33")).toThrow(/Invalid trusted/);
    expect(() => parseTrustProxy("10.0.0.0/abc")).toThrow(/Invalid trusted/);
  });
});

describe("resolveClientIp", () => {
  test("false ignores X-Forwarded-For", () => {
    expect(resolveClientIp("10.0.0.1", "203.0.113.5", false)).toBe("10.0.0.1");
  });

  test("no header falls back to the socket address", () => {
    expect(resolveClientIp("10.0.0.1", null, true)).toBe("10.0.0.1");
    expect(resolveClientIp("10.0.0.1", " , ", true)).toBe("10.0.0.1");
  });

  test("true takes the right-most entry", () => {
    expect(resolveClientIp("10.0.0.1", "203.0.113.5", true)).toBe(
      "203.0.113.5",
    );
  });

  test("a client-supplied header can't spoof the IP with one trusted hop", () => {
    // The client sent `X-Forwarded-For: 1.1.1.1`; the proxy appended the real address.
    expect(resolveClientIp("10.0.0.1", "1.1.1.1, 203.0.113.5", true)).toBe(
      "203.0.113.5",
    );
  });

  test("a hop count takes the nth entry from the right", () => {
    const header = "1.1.1.1, 203.0.113.5, 10.0.0.2";
    expect(resolveClientIp("10.0.0.1", header, 1)).toBe("10.0.0.2");
    expect(resolveClientIp("10.0.0.1", header, 2)).toBe("203.0.113.5");
    expect(resolveClientIp("10.0.0.1", header, 3)).toBe("1.1.1.1");
  });

  test("a hop count beyond the header length uses the left-most entry", () => {
    expect(resolveClientIp("10.0.0.1", "203.0.113.5", 3)).toBe("203.0.113.5");
  });

  test("strips ports and brackets", () => {
    expect(resolveClientIp("10.0.0.1", "203.0.113.5:4711", true)).toBe(
      "203.0.113.5",
    );
    expect(resolveClientIp("10.0.0.1", "[2001:db8::1]:443", true)).toBe(
      "2001:db8::1",
    );
    expect(resolveClientIp("10.0.0.1", "2001:db8::1", true)).toBe(
      "2001:db8::1",
    );
  });

  test("an invalid entry falls back to the socket address", () => {
    expect(resolveClientIp("10.0.0.1", "not-an-ip", true)).toBe("10.0.0.1");
    expect(resolveClientIp("10.0.0.1", "<script>", 1)).toBe("10.0.0.1");
  });

  describe("trusted proxy ranges", () => {
    const ranges = ["10.0.0.0/8", "::1"];

    test("skips trusted proxies from the right", () => {
      expect(
        resolveClientIp("10.0.0.1", "1.1.1.1, 203.0.113.5, 10.0.0.2", ranges),
      ).toBe("203.0.113.5");
    });

    test("ignores the header when the socket peer isn't trusted", () => {
      expect(resolveClientIp("198.51.100.7", "203.0.113.5", ranges)).toBe(
        "198.51.100.7",
      );
    });

    test("matches IPv4-mapped IPv6 socket addresses", () => {
      expect(resolveClientIp("::ffff:10.0.0.1", "203.0.113.5", ranges)).toBe(
        "203.0.113.5",
      );
    });

    test("matches IPv6 ranges", () => {
      expect(resolveClientIp("::1", "203.0.113.5", ranges)).toBe("203.0.113.5");
    });

    test("uses the left-most entry when every hop is trusted", () => {
      expect(resolveClientIp("10.0.0.1", "10.0.0.3, 10.0.0.2", ranges)).toBe(
        "10.0.0.3",
      );
    });

    test("an empty list trusts nothing", () => {
      expect(resolveClientIp("10.0.0.1", "203.0.113.5", [])).toBe("10.0.0.1");
    });
  });
});
