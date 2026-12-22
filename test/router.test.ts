import { afterEach, describe, expect, test } from "bun:test"
import net from "node:net"
import http from "node:http"
import os from "node:os"
import { LoopbackRouter } from "../src/router.ts"
import { parseProxyRule } from "../src/config.ts"

const servers: Array<{ close: () => void }> = []
afterEach(() => {
  for (const s of servers.splice(0)) s.close()
})

function lanIp(): string {
  const ip = Object.values(os.networkInterfaces())
    .flat()
    .find((n) => n?.family === "IPv4" && !n.internal)?.address
  if (!ip) throw new Error("no LAN IPv4 for test")
  return ip
}

function listen(server: http.Server | net.Server, host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, host, () => resolve((server.address() as net.AddressInfo).port))
  })
}

function closeTracked(server: http.Server | net.Server, sockets: Set<net.Socket>) {
  return {
    close: () => {
      for (const s of sockets) s.destroy()
      if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
        server.closeAllConnections()
      }
      server.close()
    },
  }
}

describe("LoopbackRouter", () => {
  test("tunnels POST body and headers via HTTP CONNECT proxy and streams SSE back", async () => {
    const originSockets = new Set<net.Socket>()
    const connects: string[] = []
    let receivedBody = ""
    let receivedAuth = ""
    let receivedProxyAuthOnOrigin: string | undefined

    const origin = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      receivedBody = Buffer.concat(chunks).toString("utf-8")
      receivedAuth = String(req.headers.authorization)
      receivedProxyAuthOnOrigin = req.headers["proxy-authorization"] as string | undefined
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write('data: {"part":1}\n\n')
      setTimeout(() => res.end('data: [DONE]\n\n'), 30)
    })
    origin.on("connection", (s) => {
      originSockets.add(s as net.Socket)
      s.on("close", () => originSockets.delete(s))
    })
    const originPort = await listen(origin, "0.0.0.0")
    servers.push(closeTracked(origin, originSockets))

    const proxySockets = new Set<net.Socket>()
    const proxy = http.createServer()
    proxy.on("connection", (s) => {
      proxySockets.add(s as net.Socket)
      s.on("close", () => proxySockets.delete(s))
    })
    proxy.on("connect", (req, client, head) => {
      connects.push(req.url || "")
      const [host, portStr] = (req.url || "").split(":")
      const up = net.connect(Number(portStr), host, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head?.length) up.write(head)
        up.pipe(client)
        client.pipe(up)
      })
      up.on("error", () => client.destroy())
      client.on("error", () => up.destroy())
    })
    const proxyPort = await listen(proxy)
    servers.push(closeTracked(proxy, proxySockets))

    const router = new LoopbackRouter()
    await router.start()
    servers.push({ close: () => void router.close(0) })

    const proxyEndpoint = parseProxyRule(
      { kind: "http", url: `http://user:pass@127.0.0.1:${proxyPort}` },
      "unit-test",
    )!
    const localBase = router.localBaseURL("openai", `http://${lanIp()}:${originPort}/backend-api/codex`, proxyEndpoint, 5000)

    const resp = await fetch(`${localBase}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok", "proxy-authorization": "should-not-leak" },
      body: JSON.stringify({ hello: "world" }),
    })
    const text = await resp.text()

    expect(resp.status).toBe(200)
    expect(text).toBe('data: {"part":1}\n\ndata: [DONE]\n\n')
    expect(receivedBody).toBe(JSON.stringify({ hello: "world" }))
    expect(receivedAuth).toBe("Bearer tok")
    // Proxy credentials used on CONNECT must never leak into the origin HTTP request.
    expect(receivedProxyAuthOnOrigin).toBeUndefined()
    expect(connects.length).toBeGreaterThanOrEqual(1)
    expect(connects[0]).toBe(`${lanIp()}:${originPort}`)
  })

  test("returns fast 502 when upstream proxy is unreachable instead of hanging", async () => {
    // Reserve a port and close it so nothing listens there.
    const dead = net.createServer()
    const deadPort = await listen(dead)
    await new Promise<void>((r) => dead.close(() => r()))

    const router = new LoopbackRouter()
    await router.start()
    servers.push({ close: () => void router.close(0) })

    const localBase = router.localBaseURL(
      "openai",
      "https://example.com/v1",
      parseProxyRule({ kind: "http", url: `http://127.0.0.1:${deadPort}` }, "unit-test")!,
      1500,
    )
    const t0 = Date.now()
    const resp = await fetch(`${localBase}/responses`, { method: "POST", body: "{}" })
    const body = (await resp.json()) as { error?: { message?: string } }
    const dt = Date.now() - t0
    expect(resp.status).toBe(502)
    expect(dt).toBeLessThan(4000)
    expect(body.error?.message).toContain("proxy")
  })
})
