// Tunnel dialing over HTTP CONNECT, HTTPS proxy, SOCKS5, and SOCKS4 using only Node built-ins.
// Protocol logic informed by Romera14/opencode-proxy-v2 (MIT), hardened with handshake timeouts
// and fail-closed socket cleanup.

import * as net from "node:net"
import * as tls from "node:tls"
import * as http from "node:http"
import * as https from "node:https"
import * as dns from "node:dns/promises"
import type { ProxyEndpoint } from "./config.ts"

function formatHostPort(host: string, port: number): string {
  return net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`
}

function ipv6ToBuffer(ip: string): Buffer {
  const clean = ip.split("%")[0] ?? ""
  const halves = clean.split("::")
  const head = halves[0] ? halves[0].split(":") : []
  const tail = halves.length > 1 && halves[1] ? halves[1].split(":") : []
  const missing = Math.max(0, 8 - head.length - tail.length)
  const groups = [...head, ...Array<string | number>(missing).fill("0"), ...tail]
  const out = Buffer.alloc(16)
  for (let i = 0; i < 8; i++) out.writeUInt16BE(Number.parseInt(String(groups[i] ?? "0"), 16) || 0, i * 2)
  return out
}

async function connectTcp(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return await new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect({ host, port })
    let settled = false
    const cleanup = () => {
      socket.removeListener("error", onError)
      socket.removeListener("connect", onConnect)
      socket.setTimeout(0)
    }
    const onError = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(err)
    }
    const onConnect = () => {
      if (settled) return
      settled = true
      cleanup()
      socket.setNoDelay(true)
      resolve(socket)
    }
    socket.setTimeout(timeoutMs, () => onError(new Error(`TCP connect to proxy timed out after ${timeoutMs} ms`)))
    socket.once("error", onError)
    socket.once("connect", onConnect)
  })
}

class SocketReader {
  private buf: Buffer = Buffer.alloc(0)
  private error: Error | null = null
  private wake: (() => void) | null = null
  private readonly onData: (chunk: Buffer) => void
  private readonly onError: (err: Error) => void
  private readonly onClose: () => void

  constructor(private readonly socket: net.Socket) {
    this.onData = (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk])
      this.notify()
    }
    this.onError = (err: Error) => {
      if (!this.error) this.error = err
      this.notify()
    }
    this.onClose = () => {
      if (!this.error) this.error = new Error("Proxy connection closed during handshake")
      this.notify()
    }
    socket.on("data", this.onData)
    socket.on("error", this.onError)
    socket.on("close", this.onClose)
  }

  private notify(): void {
    const fn = this.wake
    if (fn) {
      this.wake = null
      fn()
    }
  }

  async read(length: number): Promise<Buffer> {
    while (this.buf.length < length) {
      if (this.error) throw this.error
      await new Promise<void>((resolve) => {
        this.wake = resolve
      })
    }
    const out = Buffer.from(this.buf.subarray(0, length))
    this.buf = this.buf.subarray(length)
    return out
  }

  release(): void {
    this.socket.removeListener("data", this.onData)
    this.socket.removeListener("error", this.onError)
    this.socket.removeListener("close", this.onClose)
    if (this.buf.length > 0) this.socket.unshift(this.buf)
    this.socket.pause()
  }
}

async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => void, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout()
          reject(new Error(`${label} timed out after ${timeoutMs} ms`))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function connectViaHttpProxy(
  proxy: ProxyEndpoint,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  const authority = formatHostPort(targetHost, targetPort)
  const headers: Record<string, string> = { Host: authority }
  if (proxy.username !== undefined) {
    const token = Buffer.from(`${proxy.username}:${proxy.password ?? ""}`, "utf-8").toString("base64")
    headers["Proxy-Authorization"] = `Basic ${token}`
  }

  return await new Promise<net.Socket>((resolve, reject) => {
    const transport = proxy.protocol === "https" ? https : http
    const req = transport.request({
      host: proxy.host,
      port: proxy.port,
      method: "CONNECT",
      path: authority,
      headers,
      agent: false,
      servername: net.isIP(proxy.host) ? undefined : proxy.host,
    })

    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      req.destroy()
      reject(err)
    }

    req.setTimeout(timeoutMs, () => fail(new Error(`Proxy CONNECT timed out after ${timeoutMs} ms`)))
    req.once("error", fail)
    req.once("response", (res: http.IncomingMessage) => {
      res.resume()
      fail(new Error(`Proxy CONNECT rejected: HTTP ${res.statusCode ?? 0}`))
    })
    req.once("connect", (res: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
      if (settled) {
        socket.destroy()
        return
      }
      if (res.statusCode !== 200) {
        settled = true
        socket.destroy()
        req.destroy()
        reject(new Error(`Proxy CONNECT rejected: HTTP ${res.statusCode ?? 0}`))
        return
      }
      settled = true
      req.removeListener("error", fail)
      socket.setTimeout(0)
      socket.setNoDelay(true)
      if (head && head.length > 0) socket.unshift(head)
      resolve(socket)
    })
    req.end()
  })
}

async function connectViaSocks5(
  proxy: ProxyEndpoint,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  const socket = await connectTcp(proxy.host, proxy.port, timeoutMs)
  const reader = new SocketReader(socket)

  const handshake = async (): Promise<net.Socket> => {
    const hasAuth = proxy.username !== undefined
    const methods = hasAuth ? [0x00, 0x02] : [0x00]
    socket.write(Buffer.from([0x05, methods.length, ...methods]))

    const greeting = await reader.read(2)
    if (greeting[0] !== 0x05) throw new Error("SOCKS5: invalid protocol version")
    const method = greeting[1]
    if (method === 0xff) throw new Error("SOCKS5: no acceptable authentication method")
    if (method === 0x00) {
      // no auth
    } else if (method === 0x02) {
      if (!hasAuth) throw new Error("SOCKS5: proxy requested username/password authentication")
      const user = Buffer.from(proxy.username ?? "", "utf-8")
      const pass = Buffer.from(proxy.password ?? "", "utf-8")
      if (user.length > 255 || pass.length > 255) throw new Error("SOCKS5: username/password too long")
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
      const reply = await reader.read(2)
      if (reply[0] !== 0x01 || reply[1] !== 0x00) throw new Error("SOCKS5: username/password authentication failed")
    } else {
      throw new Error(`SOCKS5: unsupported auth method 0x${method.toString(16)}`)
    }

    let address: Buffer
    const ipVersion = net.isIP(targetHost)
    if (ipVersion === 4) {
      address = Buffer.from([0x01, ...targetHost.split(".").map((p) => Number(p) & 0xff)])
    } else if (ipVersion === 6) {
      address = Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(targetHost)])
    } else {
      // ATYP 0x03: send domain name so the SOCKS5 proxy resolves DNS (no local DNS leak).
      const hostBuf = Buffer.from(targetHost, "utf-8")
      if (hostBuf.length > 255) throw new Error("SOCKS5: hostname too long")
      address = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf])
    }
    const portBuf = Buffer.alloc(2)
    portBuf.writeUInt16BE(targetPort, 0)
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBuf]))

    const replyHead = await reader.read(4)
    if (replyHead[0] !== 0x05) throw new Error("SOCKS5: invalid reply version")
    if (replyHead[1] !== 0x00) throw new Error(`SOCKS5: connect failed (reply code 0x${replyHead[1].toString(16)})`)
    const atyp = replyHead[3]
    let skip = 0
    if (atyp === 0x01) skip = 4
    else if (atyp === 0x04) skip = 16
    else if (atyp === 0x03) skip = (await reader.read(1))[0] ?? 0
    else throw new Error(`SOCKS5: invalid bound address type ${atyp}`)
    await reader.read(skip + 2)
    reader.release()
    socket.setTimeout(0)
    socket.setNoDelay(true)
    return socket
  }

  try {
    return await withDeadline(handshake(), timeoutMs, () => socket.destroy(), "SOCKS5 handshake")
  } catch (err) {
    socket.destroy()
    throw err
  }
}

async function connectViaSocks4(
  proxy: ProxyEndpoint,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  // SOCKS4 has no domain-name field; resolution happens locally by design (SOCKS4a not assumed).
  const ip = net.isIP(targetHost) === 4 ? targetHost : (await dns.lookup(targetHost, { family: 4 })).address
  const socket = await connectTcp(proxy.host, proxy.port, timeoutMs)

  const handshake = async (): Promise<net.Socket> => {
    const reader = new SocketReader(socket)
    const userId = Buffer.from(proxy.username ?? "", "utf-8")
    if (userId.length > 255) throw new Error("SOCKS4: user ID too long")
    const portBuf = Buffer.alloc(2)
    portBuf.writeUInt16BE(targetPort, 0)
    socket.write(
      Buffer.concat([
        Buffer.from([0x04, 0x01]),
        portBuf,
        Buffer.from(ip.split(".").map((p) => Number(p) & 0xff)),
        userId,
        Buffer.from([0x00]),
      ]),
    )
    const reply = await reader.read(8)
    if (reply[1] !== 0x5a) throw new Error(`SOCKS4: request rejected (code 0x${reply[1].toString(16)})`)
    reader.release()
    socket.setTimeout(0)
    socket.setNoDelay(true)
    return socket
  }

  try {
    return await withDeadline(handshake(), timeoutMs, () => socket.destroy(), "SOCKS4 handshake")
  } catch (err) {
    socket.destroy()
    throw err
  }
}

export async function openTunnel(
  proxy: ProxyEndpoint,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  switch (proxy.protocol) {
    case "http":
    case "https":
      return await connectViaHttpProxy(proxy, targetHost, targetPort, timeoutMs)
    case "socks5":
      return await connectViaSocks5(proxy, targetHost, targetPort, timeoutMs)
    case "socks4":
      return await connectViaSocks4(proxy, targetHost, targetPort, timeoutMs)
  }
}

export async function wrapTls(socket: net.Socket, host: string, timeoutMs: number): Promise<tls.TLSSocket> {
  return await new Promise<tls.TLSSocket>((resolve, reject) => {
    const servername = net.isIP(host) ? undefined : host
    const tlsSocket = tls.connect({
      socket,
      host,
      servername,
      ALPNProtocols: ["http/1.1"],
    })
    let settled = false
    const timer = setTimeout(() => {
      onError(new Error(`TLS handshake with upstream timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
      tlsSocket.removeListener("error", onError)
    }
    const onError = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      tlsSocket.destroy()
      socket.destroy()
      reject(err)
    }
    tlsSocket.once("error", onError)
    tlsSocket.once("secureConnect", () => {
      if (settled) return
      settled = true
      cleanup()
      tlsSocket.setNoDelay(true)
      resolve(tlsSocket)
    })
  })
}
