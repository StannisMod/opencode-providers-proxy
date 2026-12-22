import { describe, expect, test } from "bun:test"
import { endpointKey, parseOptions, parseProxyRule, proxyForProvider, redactedEndpoint } from "../src/config.ts"

describe("parseProxyRule with explicit kind", () => {
  test("parses http kind (http/https proxy endpoints and schemeless URL)", () => {
    expect(parseProxyRule({ kind: "http", url: "http://127.0.0.1:8080" }, "test")).toEqual({
      protocol: "http",
      host: "127.0.0.1",
      port: 8080,
    })
    expect(parseProxyRule({ kind: "http", url: "https://127.0.0.1:8443" }, "test")).toEqual({
      protocol: "https",
      host: "127.0.0.1",
      port: 8443,
    })
    expect(parseProxyRule({ kind: "http", url: "127.0.0.1:8080" }, "test")).toEqual({
      protocol: "http",
      host: "127.0.0.1",
      port: 8080,
    })
    expect(parseProxyRule({ kind: "http", url: "http://proxy.local" }, "test")?.port).toBe(80)
  })

  test("parses socks kind as SOCKS5 with credentials and remote DNS protocol", () => {
    expect(parseProxyRule({ kind: "socks", url: "socks5://user:p%40ss@127.0.0.1:1081" }, "test")).toEqual({
      protocol: "socks5",
      host: "127.0.0.1",
      port: 1081,
      username: "user",
      password: "p@ss",
    })
    expect(parseProxyRule({ kind: "socks", url: "127.0.0.1:1080" }, "test")).toEqual({
      protocol: "socks5",
      host: "127.0.0.1",
      port: 1080,
    })
    expect(parseProxyRule({ kind: "socks5", url: "socks://h:1080" }, "test")?.protocol).toBe("socks5")
    expect(parseProxyRule({ kind: "socks4", url: "h:1080" }, "test")?.protocol).toBe("socks4")
    expect(parseProxyRule({ kind: "socks", url: "proxy.local" }, "test")?.port).toBe(1080)
  })

  test("kind is mandatory and strings are rejected (never inferred from URL scheme)", () => {
    expect(() => parseProxyRule("http://127.0.0.1:8080", "test")).toThrow(/must be an object/)
    expect(() => parseProxyRule("socks5://127.0.0.1:1080", "test")).toThrow(/must be an object/)
    expect(() => parseProxyRule({ url: "socks5://127.0.0.1:1080" }, "test")).toThrow(/requires explicit "kind"/)
    expect(() => parseProxyRule({ kind: "", url: "http://127.0.0.1:8080" }, "test")).toThrow(/requires explicit "kind"/)
  })

  test("kind vs URL scheme conflicts fail closed", () => {
    expect(() => parseProxyRule({ kind: "socks", url: "http://127.0.0.1:8080" }, "test")).toThrow(
      /conflicts with URL scheme/,
    )
    expect(() => parseProxyRule({ kind: "http", url: "socks5://127.0.0.1:1080" }, "test")).toThrow(
      /conflicts with URL scheme/,
    )
    expect(() => parseProxyRule({ kind: "socks4", url: "socks5://127.0.0.1:1080" }, "test")).toThrow(
      /conflicts with URL scheme/,
    )
    expect(() => parseProxyRule({ kind: "ftp", url: "http://127.0.0.1:8080" }, "test")).toThrow(/unsupported kind/)
  })

  test("direct kind and malformed values", () => {
    expect(parseProxyRule({ kind: "direct" }, "test")).toBeNull()
    expect(() => parseProxyRule({ kind: "direct", url: "http://h:1" }, "test")).toThrow(/must not include "url"/)
    expect(() => parseProxyRule({ kind: "http", url: "not a url" }, "test")).toThrow(/invalid proxy URL/)
    expect(() => parseProxyRule({ kind: "http", url: "http://host:99999" }, "test")).toThrow(/invalid proxy/)
    expect(() => parseProxyRule({ kind: "http", url: "http://:secret@host:8080" }, "test")).toThrow(
      /password without username/,
    )
  })

  test("log helpers never include proxy passwords", () => {
    const ep = parseProxyRule({ kind: "http", url: "http://alice:supersecret@127.0.0.1:8080" }, "test")!
    expect(endpointKey(ep)).not.toContain("supersecret")
    expect(redactedEndpoint(ep)).toBe("http://127.0.0.1:8080")
  })
})

describe("parseOptions", () => {
  test("supports proxies map, default fallback and kind:direct opt-out", () => {
    const opts = parseOptions({
      proxies: {
        openai: { kind: "http", url: "http://127.0.0.1:8118" },
        google: { kind: "direct" },
        anthropic: { kind: "socks", url: "socks5://127.0.0.1:1080" },
      },
    })
    expect(proxyForProvider(opts, "openai")?.host).toBe("127.0.0.1")
    expect(proxyForProvider(opts, "google")).toBeUndefined()
    expect(proxyForProvider(opts, "unlisted")).toBeUndefined()

    const withDefault = parseOptions({
      proxies: {
        openai: { kind: "http", url: "http://127.0.0.1:8118" },
        google: { kind: "direct" },
        default: { kind: "http", url: "http://127.0.0.1:9999" },
      },
    })
    expect(proxyForProvider(withDefault, "other")?.port).toBe(9999)
    expect(proxyForProvider(withDefault, "google")).toBeUndefined()
  })

  test("OAuth hosts are always mapped by default (no proxyOAuth toggle)", () => {
    const opts = parseOptions({ proxies: { openai: { kind: "http", url: "http://127.0.0.1:8080" } } })
    expect("proxyOAuth" in opts).toBe(false)
    expect(opts.oauthHosts.get("openai")).toEqual(["auth.openai.com"])
    expect(() =>
      parseOptions({
        proxies: { openai: { kind: "http", url: "http://127.0.0.1:8080" } },
        oauthHosts: { openai: ["https://bad/path"] },
      }),
    ).toThrow(/invalid OAuth hostname/)
  })

  test("fails closed on invalid proxy rules and option shapes", () => {
    expect(() => parseOptions({ proxies: { openai: "http://127.0.0.1:8080" } })).toThrow(/must be an object/)
    expect(() => parseOptions({ proxies: { openai: 42 } })).toThrow(/must be an object/)
    expect(() => parseOptions({ proxies: [] })).toThrow()
    expect(() =>
      parseOptions({ proxies: { openai: { kind: "http", url: "http://127.0.0.1:1" } }, connectTimeoutMs: 5 }),
    ).toThrow()
  })
})
