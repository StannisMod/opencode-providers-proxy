// Scoped global fetch wrapper for non-session OAuth traffic (token exchange,
// refresh, revoke, JWKS). OpenCode's provider plugins call global `fetch` directly
// for `auth.openai.com`; session model hooks never see those requests.
//
// Matching hosts are rewritten to our loopback tunnel router, which opens the
// configured upstream proxy tunnel and speaks HTTPS with SNI + certificate
// verification to the real host. Non-matching URLs pass through untouched.

import type { ProxyEndpoint } from "./config.ts"
import type { LoopbackRouter } from "./router.ts"

type FetchFn = typeof globalThis.fetch

interface Registration {
  readonly token: symbol
  readonly proxy: ProxyEndpoint
}

interface SharedState {
  readonly originalFetch: FetchFn
  wrapper: FetchFn
  refs: number
  router: LoopbackRouter
  readonly connectTimeoutMsByToken: Map<symbol, number>
  readonly byHost: Map<string, Registration[]>
  readonly localBaseByHost: Map<string, string>
}

const SHARED_SYMBOL = Symbol.for("opencode-providers-proxy.oauth-fetch")

function getShared(router: LoopbackRouter): SharedState {
  const g = globalThis as Record<symbol, SharedState | undefined>
  let state = g[SHARED_SYMBOL]
  if (!state) {
    const originalFetch = globalThis.fetch
    const created: SharedState = {
      originalFetch,
      wrapper: originalFetch,
      refs: 0,
      router,
      connectTimeoutMsByToken: new Map(),
      byHost: new Map(),
      localBaseByHost: new Map(),
    }

    const computeLocalUrl = (rawUrl: string, entries: Registration[]): string => {
      const last = entries[entries.length - 1]!
      const u = new URL(rawUrl)
      const host = u.hostname.toLowerCase()
      // Local router routes are cached by target origin; router routes themselves are
      // immutable and keyed by (providerID, targetBase, proxy, password, timeout).
      const timeoutMs =
        created.connectTimeoutMsByToken.get(last.token) ?? 15_000
      const routeKey = `${host}|${JSON.stringify(last.proxy)}|${timeoutMs}`
      let localBase = created.localBaseByHost.get(routeKey)
      if (!localBase) {
        localBase = created.router.localBaseURL(`oauth:${host}`, `https://${host}`, last.proxy, timeoutMs)
        created.localBaseByHost.set(routeKey, localBase)
      }
      return `${localBase}${u.pathname}${u.search}`
    }

    // Ensure loopback bypasses any process-wide HTTP_PROXY/NO_PROXY combination during
    // the synchronous fetch dispatch window; restore env immediately afterwards.
    const callLocal = (localUrl: string, init: RequestInit): Promise<Response> => {
      const upper = process.env.NO_PROXY
      const lower = process.env.no_proxy
      const ensureLoopback = (val: string | undefined) =>
        val && val.length > 0 ? `127.0.0.1,localhost,${val}` : "127.0.0.1,localhost"
      process.env.NO_PROXY = ensureLoopback(upper)
      process.env.no_proxy = ensureLoopback(lower)
      try {
        return created.originalFetch(localUrl, { ...init, timeout: false } as RequestInit)
      } finally {
        if (upper === undefined) delete process.env.NO_PROXY
        else process.env.NO_PROXY = upper
        if (lower === undefined) delete process.env.no_proxy
        else process.env.no_proxy = lower
      }
    }

    const sendThroughLoopback = async (
      input: RequestInfo | URL,
      init: RequestInit | undefined,
      localUrl: string,
    ): Promise<Response> => {
      // Preserve method/headers/body/signal whether caller passed (url, init) or (Request, init).
      if (typeof Request !== "undefined" && input instanceof Request) {
        const headers = new Headers(input.headers)
        if (init?.headers) {
          new Headers(init.headers).forEach((value, key) => headers.set(key, value))
        }
        const method = init?.method ?? input.method
        let body: BodyInit | null | undefined = init?.body
        if (body === undefined && method !== "GET" && method !== "HEAD" && input.body) {
          body = await input.arrayBuffer()
        }
        return callLocal(localUrl, {
          method,
          headers,
          ...(body !== undefined && body !== null ? { body } : {}),
          signal: init?.signal ?? input.signal,
          redirect: init?.redirect ?? input.redirect,
        })
      }
      return callLocal(localUrl, init ?? {})
    }

    created.wrapper = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (created.byHost.size === 0) return created.originalFetch(input, init)
      // Fast pre-filter avoids URL parsing on non-matching traffic.
      let mightMatch = false
      for (const host of created.byHost.keys()) {
        if (rawUrl.includes(host)) {
          mightMatch = true
          break
        }
      }
      if (!mightMatch) return created.originalFetch(input, init)

      let host: string
      try {
        host = new URL(rawUrl).hostname.toLowerCase()
      } catch {
        return created.originalFetch(input, init)
      }
      const entries = created.byHost.get(host)
      if (!entries || entries.length === 0) return created.originalFetch(input, init)
      const localUrl = computeLocalUrl(rawUrl, entries)
      return sendThroughLoopback(input, init, localUrl)
    }) as FetchFn

    state = created
    g[SHARED_SYMBOL] = created
    globalThis.fetch = created.wrapper
  }
  // Keep router reference current if router was re-created after all locations unloaded.
  state.router = router
  return state
}

export function registerOAuthProxy(options: {
  router: LoopbackRouter
  connectTimeoutMs: number
  routes: ReadonlyArray<{ readonly host: string; readonly proxy: ProxyEndpoint }>
}): () => void {
  const state = getShared(options.router)
  const token = Symbol("oauth-registration")
  const hosts = new Set<string>()

  for (const { host, proxy } of options.routes) {
    const normalized = host.toLowerCase()
    hosts.add(normalized)
    const list = state.byHost.get(normalized) ?? []
    list.push({ token, proxy })
    state.byHost.set(normalized, list)
    state.connectTimeoutMsByToken.set(token, options.connectTimeoutMs)
  }
  state.refs += 1
  globalThis.fetch = state.wrapper

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const host of hosts) {
      const list = state.byHost.get(host)?.filter((entry) => entry.token !== token) ?? []
      if (list.length === 0) state.byHost.delete(host)
      else state.byHost.set(host, list)
    }
    state.connectTimeoutMsByToken.delete(token)
    state.refs = Math.max(0, state.refs - 1)
    if (state.refs === 0) {
      state.byHost.clear()
      state.localBaseByHost.clear()
      const g = globalThis as Record<symbol, SharedState | undefined>
      if (g[SHARED_SYMBOL] === state) {
        delete g[SHARED_SYMBOL]
        if (globalThis.fetch === state.wrapper) globalThis.fetch = state.originalFetch
      }
    }
  }
}
