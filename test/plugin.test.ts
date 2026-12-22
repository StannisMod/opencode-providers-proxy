import { describe, expect, test } from "bun:test"
import plugin from "../src/index.ts"

interface MockHook {
  name: string
  fn: (event: Record<string, unknown>) => unknown
}

function mockCtx(options: Record<string, unknown>, providers: Record<string, { settings: Record<string, unknown> }> = {}) {
  const hooks: MockHook[] = []
  const ctx = {
    app: { version: "test" },
    options,
    session: {
      hook(name: string, fn: (event: Record<string, unknown>) => unknown) {
        hooks.push({ name, fn })
        return Promise.resolve({ dispose: async () => {} })
      },
    },
    provider: {
      transform(cb: (editor: unknown) => void) {
        cb({
          get: (id: string) => (providers[id] ? { provider: { id, settings: providers[id]!.settings } } : undefined),
          update: (id: string, fn: (p: { settings: Record<string, unknown> }) => void) => {
            if (providers[id]) fn(providers[id]!)
          },
        })
        return Promise.resolve({ dispose: async () => {} })
      },
    },
  }
  return { ctx, hooks }
}

describe("plugin lifecycle and model.request hook", () => {
  test("stays completely inactive when no proxies are configured", async () => {
    const { ctx, hooks } = mockCtx({})
    const origFetch = globalThis.fetch
    const cleanup = await plugin.setup(ctx as never)
    expect(hooks.length).toBe(0)
    expect(globalThis.fetch).toBe(origFetch)
    if (typeof cleanup === "function") await cleanup()
  })

  test("stays inactive when the only configured rule is kind:direct", async () => {
    const { ctx, hooks } = mockCtx({ proxies: { openai: { kind: "direct" } } })
    const origFetch = globalThis.fetch
    const cleanup = await plugin.setup(ctx as never)
    expect(hooks.length).toBe(0)
    expect(globalThis.fetch).toBe(origFetch)
    if (typeof cleanup === "function") await cleanup()
  })

  test("proxies models and OAuth by default (no OAuth flag needed) and fails closed on unknown baseURL", async () => {
    const { ctx, hooks } = mockCtx({
      proxies: {
        openai: { kind: "http", url: "http://127.0.0.1:18080" },
        customUnknown: { kind: "socks", url: "socks5://127.0.0.1:18081" },
      },
    })
    const origFetch = globalThis.fetch
    const cleanup = await plugin.setup(ctx as never)
    expect(hooks.length).toBe(1)
    const hook = hooks[0]!.fn
    // OAuth fetch wrapper is active by default with zero extra flags.
    expect(globalThis.fetch).not.toBe(origFetch)

    const anthropicEvent: Record<string, unknown> = {
      model: { providerID: "anthropic", id: "claude" },
      kind: "primary",
      baseURL: "https://api.anthropic.com/v1",
    }
    await hook(anthropicEvent)
    expect(anthropicEvent.baseURL).toBe("https://api.anthropic.com/v1")

    const openaiEvent: Record<string, unknown> = {
      model: { providerID: "openai", id: "gpt" },
      kind: "primary",
      baseURL: "https://chatgpt.com/backend-api/codex",
    }
    await hook(openaiEvent)
    expect(String(openaiEvent.baseURL)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[a-z0-9]+$/)

    const once = openaiEvent.baseURL
    await hook(openaiEvent)
    expect(openaiEvent.baseURL).toBe(once)

    const missingBase: Record<string, unknown> = {
      model: { providerID: "customUnknown", id: "m" },
      kind: "primary",
      baseURL: undefined,
    }
    await expect(async () => {
      await hook(missingBase)
    }).toThrow(/refusing direct fallback/)

    if (typeof cleanup === "function") await cleanup()
    expect(globalThis.fetch).toBe(origFetch)
  })

  test("fails closed in setup on missing or mismatched kind", async () => {
    await expect(async () => {
      await plugin.setup(mockCtx({ proxies: { openai: { url: "http://127.0.0.1:1" } } }).ctx as never)
    }).toThrow(/requires explicit "kind"/)
    await expect(async () => {
      await plugin.setup(
        mockCtx({ proxies: { openai: { kind: "socks", url: "http://127.0.0.1:1" } } }).ctx as never,
      )
    }).toThrow(/conflicts with URL scheme/)
  })

  test("handles overlapping instances (multi-location) and restores fetch only after last cleanup", async () => {
    const a = mockCtx({ proxies: { openai: { kind: "http", url: "http://127.0.0.1:18082" } } })
    const b = mockCtx({ proxies: { openai: { kind: "http", url: "http://127.0.0.1:18083" } } })
    const origFetch = globalThis.fetch

    const cleanupA = await plugin.setup(a.ctx as never)
    const midFetch = globalThis.fetch
    expect(midFetch).not.toBe(origFetch)

    const cleanupB = await plugin.setup(b.ctx as never)
    expect(globalThis.fetch).toBe(midFetch)

    if (typeof cleanupA === "function") await cleanupA()
    expect(globalThis.fetch).toBe(midFetch)

    if (typeof cleanupB === "function") await cleanupB()
    expect(globalThis.fetch).toBe(origFetch)
  })

  test("forceHttpTransport updates only proxied providers", async () => {
    const providers = {
      openai: { settings: { transport: "websocket" } },
      anthropic: { settings: { transport: "websocket" } },
    }
    const { ctx } = mockCtx(
      {
        proxies: {
          openai: { kind: "http", url: "http://127.0.0.1:18084" },
          anthropic: { kind: "direct" },
        },
        forceHttpTransport: true,
      },
      providers,
    )
    const cleanup = await plugin.setup(ctx as never)
    expect(providers.openai.settings.transport).toBe("http")
    expect(providers.anthropic.settings.transport).toBe("websocket")
    if (typeof cleanup === "function") await cleanup()
  })
})
