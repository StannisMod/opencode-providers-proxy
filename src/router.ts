import * as net from "node:net"
import { randomBytes } from "node:crypto"
import { endpointKey, redactedEndpoint, type ProxyEndpoint } from "./config.ts"
import { openTunnel, wrapTls } from "./tunnel.ts"

interface Route {
  readonly providerID: string
  readonly targetBase: URL
  readonly proxy: ProxyEndpoint
  readonly connectTimeoutMs: number
}

function errorResponse(status: number, message: string): Buffer {
  const body = Buffer.from(JSON.stringify({ error: { message, type: "proxy_error" } }), "utf-8")
  return Buffer.concat([
    Buffer.from(
      `HTTP/1.1 ${status} Proxy Error\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${body.length}\r\n` +
        `Connection: close\r\n\r\n`,
      "latin1",
    ),
    body,
  ])
}

function parseTarget(text: string): { pathname: string; search: string } | null {
  try {
    const url = new URL(text, "http://127.0.0.1")
    return { pathname: url.pathname, search: url.search }
  } catch {
    return null
  }
}

const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "upgrade",
])

/**
 * Loopback HTTP/1.1 relay. OpenCode's provider driver connects here over plain HTTP
 * (or WebSocket Upgrade), and we forward the raw HTTP/1.1 byte stream to the real
 * upstream through the configured forward proxy. TLS to the real provider is
 * terminated end-to-end between OpenCode's tunnel wrapper and the provider — our
 * upstream proxy only sees a CONNECT tunnel to the provider host.
 */
export class LoopbackRouter {
  private server: net.Server | null = null
  private starting: Promise<void> | null = null
  private closing = false
  private port = 0
  private counter = 0
  private readonly prefix = randomBytes(4).toString("hex")
  private readonly routesByKey = new Map<string, string>()
  private readonly routes = new Map<string, Route>()
  private readonly activeSockets = new Set<net.Socket>()
  private closeTimer: ReturnType<typeof setTimeout> | undefined

  get listeningPort(): number {
    return this.port
  }

  isLocalUrl(baseURL: string): boolean {
    try {
      const u = new URL(baseURL)
      return u.protocol === "http:" && u.hostname === "127.0.0.1" && Number(u.port) === this.port
    } catch {
      return false
    }
  }

  async start(): Promise<void> {
    if (this.server?.listening) return
    if (this.starting) return await this.starting
    this.closing = false
    this.starting = new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => this.handleClient(socket))
      this.server = server
      server.on("error", (err) => {
        if (!server.listening) reject(err)
      })
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        if (!address || typeof address === "string") {
          server.close()
          reject(new Error("opencode-providers-proxy: failed to bind loopback listener"))
          return
        }
        this.port = address.port
        resolve()
      })
    }).finally(() => {
      this.starting = null
    })
    return await this.starting
  }

  localBaseURL(providerID: string, baseURL: string, proxy: ProxyEndpoint, connectTimeoutMs: number): string {
    const targetBase = new URL(baseURL)
    if (targetBase.protocol !== "http:" && targetBase.protocol !== "https:") {
      throw new Error(
        `opencode-providers-proxy: provider "${providerID}" baseURL must be http(s), got ${targetBase.protocol}`,
      )
    }
    const key = JSON.stringify([providerID, targetBase.href, endpointKey(proxy), proxy.password ?? "", connectTimeoutMs])
    let token = this.routesByKey.get(key)
    if (!token) {
      this.counter += 1
      token = `${this.prefix}${this.counter.toString(36)}`
      this.routesByKey.set(key, token)
      this.routes.set(token, { providerID, targetBase, proxy, connectTimeoutMs })
    } else {
      // Keep immutable route parameters; timeout/proxy are part of `key`, so nothing to mutate.
    }
    return `http://127.0.0.1:${this.port}/${token}`
  }

  private track(socket: net.Socket): net.Socket {
    this.activeSockets.add(socket)
    socket.on("close", () => this.activeSockets.delete(socket))
    return socket
  }

  /**
   * Stops accepting new local connections and closes remaining streams after
   * `graceMs`, so in-flight responses are not cut mid-flight on config reload.
   */
  close(graceMs = 0): Promise<void> {
    if (this.closing) return Promise.resolve()
    this.closing = true
    const server = this.server
    this.server = null
    this.port = 0

    const closed = new Promise<void>((resolve) => {
      if (!server) resolve()
      else server.close(() => resolve())
    })

    const finishSockets = () => {
      if (this.closeTimer !== undefined) clearTimeout(this.closeTimer)
      for (const socket of this.activeSockets) socket.destroy()
      this.activeSockets.clear()
      this.routes.clear()
      this.routesByKey.clear()
    }

    if (graceMs <= 0) finishSockets()
    else {
      // If nothing is active after the server closes, finish right away.
      void closed.then(() => {
        if (this.activeSockets.size === 0 && this.closeTimer !== undefined) {
          clearTimeout(this.closeTimer)
          finishSockets()
        }
      })
      this.closeTimer = setTimeout(finishSockets, graceMs)
      this.closeTimer.unref?.()
    }
    return closed
  }

  private handleClient(rawClient: net.Socket): void {
    const client = this.track(rawClient)
    client.setNoDelay(true)
    client.on("error", () => {})

    let buffer = Buffer.alloc(0)
    let doneHeaders = false
    const headerTimer = setTimeout(() => {
      if (!doneHeaders && !client.destroyed) client.destroy()
    }, 30_000)

    const onData = (chunk: Buffer) => {
      if (doneHeaders) return
      buffer = Buffer.concat([buffer, chunk])
      const headerEnd = buffer.indexOf("\r\n\r\n")
      if (headerEnd < 0) {
        if (buffer.length > 1024 * 1024) client.destroy()
        return
      }
      doneHeaders = true
      clearTimeout(headerTimer)
      client.removeListener("data", onData)
      client.pause()
      const headText = buffer.subarray(0, headerEnd).toString("latin1")
      const rest = buffer.subarray(headerEnd + 4)
      void this.forward(client, headText, rest).catch(() => {
        if (!client.destroyed) {
          client.end(errorResponse(502, "Internal proxy routing error"))
        }
      })
    }

    client.on("data", onData)
    client.on("close", () => {
      clearTimeout(headerTimer)
      client.removeListener("data", onData)
    })
  }

  private async forward(client: net.Socket, headText: string, rest: Buffer): Promise<void> {
    const lines = headText.split("\r\n")
    const requestLine = lines[0] ?? ""
    const match = /^([A-Z]+)\s+(\S+)\s+(HTTP\/\d\.\d)$/.exec(requestLine)
    if (!match) {
      client.end(errorResponse(400, "Malformed HTTP request line"))
      return
    }
    const method = match[1]!
    const rawTarget = match[2]!
    const parsed = parseTarget(rawTarget)
    if (!parsed) {
      client.end(errorResponse(400, "Invalid request target"))
      return
    }

    const segments = parsed.pathname.split("/")
    const token = segments[1] ?? ""
    const route = this.routes.get(token)
    if (!route) {
      client.end(errorResponse(502, "Unknown proxy route token"))
      return
    }

    const remainder = parsed.pathname.slice(1 + token.length).replace(/^\/+/, "")
    const baseHref = route.targetBase.href.endsWith("/") ? route.targetBase.href : route.targetBase.href + "/"
    let upstreamURL: URL
    try {
      upstreamURL = new URL(remainder, baseHref)
      upstreamURL.search = parsed.search
    } catch {
      client.end(errorResponse(400, "Invalid upstream URL"))
      return
    }

    const rawHeaders = lines.slice(1)
    const upgradeLines = rawHeaders.filter((line) => /^upgrade\s*:/i.test(line))
    const isUpgrade = upgradeLines.length > 0
    const forwarded: string[] = []

    for (const line of rawHeaders) {
      if (!line) continue
      const colon = line.indexOf(":")
      if (colon <= 0) continue
      const name = line.slice(0, colon).trim().toLowerCase()
      if (HOP_BY_HOP.has(name)) continue
      forwarded.push(line)
    }
    forwarded.push(`Host: ${upstreamURL.host}`)
    if (isUpgrade) {
      forwarded.push("Connection: Upgrade", ...upgradeLines)
    } else {
      forwarded.push("Connection: close")
    }

    const targetHost = upstreamURL.hostname.replace(/^\[|\]$/g, "")
    const isTls = upstreamURL.protocol === "https:"
    const targetPort = Number(upstreamURL.port) || (isTls ? 443 : 80)

    let upstream: net.Socket
    try {
      const tunnel = await openTunnel(route.proxy, targetHost, targetPort, route.connectTimeoutMs)
      if (this.closing || client.destroyed) {
        tunnel.destroy()
        client.destroy()
        return
      }
      this.track(tunnel)
      upstream = isTls ? await wrapTls(tunnel, targetHost, route.connectTimeoutMs) : tunnel
      this.track(upstream)
      upstream.setTimeout(0)
    } catch (err) {
      if (!client.destroyed) {
        const msg = err instanceof Error ? err.message : String(err)
        // Never leak proxy credentials; messages from tunnel.ts never contain userinfo.
        client.end(errorResponse(502, `Upstream proxy connect failed (${redactedEndpoint(route.proxy)}): ${msg}`))
      }
      return
    }

    client.on("close", () => upstream.destroy())
    client.on("error", () => upstream.destroy())
    upstream.on("error", () => client.destroy())
    upstream.on("close", () => {
      if (!client.destroyed) client.end()
    })

    const upstreamHead = Buffer.from(
      `${method} ${upstreamURL.pathname}${upstreamURL.search} HTTP/1.1\r\n${forwarded.join("\r\n")}\r\n\r\n`,
      "latin1",
    )
    upstream.write(upstreamHead)
    if (rest.length > 0) upstream.write(rest)
    upstream.pipe(client)
    client.pipe(upstream)
  }
}

const SHARED_SYMBOL = Symbol.for("opencode-providers-proxy.router")

interface SharedRouterState {
  router: LoopbackRouter
  refs: number
  releaseTimer?: ReturnType<typeof setTimeout>
}

export async function acquireSharedRouter(): Promise<{
  router: LoopbackRouter
  release: () => Promise<void>
}> {
  const g = globalThis as Record<symbol, SharedRouterState | undefined>
  let state = g[SHARED_SYMBOL]
  if (!state || state.router.listeningPort === 0) {
    const router = new LoopbackRouter()
    await router.start()
    state = { router, refs: 0 }
    g[SHARED_SYMBOL] = state
  }
  if (state.releaseTimer !== undefined) {
    clearTimeout(state.releaseTimer)
    state.releaseTimer = undefined
  }
  state.refs += 1
  const acquired = state
  let released = false

  return {
    router: acquired.router,
    release: async () => {
      if (released) return
      released = true
      acquired.refs = Math.max(0, acquired.refs - 1)
      if (acquired.refs === 0 && g[SHARED_SYMBOL] === acquired) {
        // Grace period keeps an identical hot-reload from dropping active SSE streams.
        acquired.releaseTimer = setTimeout(() => {
          if (acquired.refs === 0 && g[SHARED_SYMBOL] === acquired) {
            delete g[SHARED_SYMBOL]
            void acquired.router.close(30_000)
          }
        }, 1_500)
        acquired.releaseTimer.unref?.()
      }
    },
  }
}
