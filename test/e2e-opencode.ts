// Real-OpenCode end-to-end harness (no mocks of OpenCode itself).
// Run with Bun: bun test/e2e-opencode.ts /path/to/opencode [label]
//
// Strategy:
// - Two HTTPS origins share one self-signed cert (SAN = LAN IP):
//     P1 = DIRECT_PORT (receives any connection that bypassed our proxy)
//     P2 = TUNNEL_PORT (our test proxies always forward tunneled model connections here)
//   Anything arriving at P2 provably traversed the proxy tunnel; TLS is NOT intercepted.
// - Model origin returns 401 with zstd decompression inspected so OpenCode finishes fast
//   without needing a mocked LLM protocol; we assert physical routing + path + zstd integrity.
// - OAuth scenarios inject an expired FAKE credential into an isolated server and let
//   OpenCode attempt real token refresh to auth.openai.com (OpenAI answers 401/invalid_grant).
//   We assert whether that TLS connection traversed the configured proxy.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"
import http from "node:http"

const CLI = process.argv[2]
const LABEL = process.argv[3] ?? CLI
if (!CLI) {
  console.error("Usage: bun test/e2e-opencode.ts /path/to/opencode [label]")
  process.exit(2)
}
const PROJECT_ROOT = path.resolve(import.meta.dir, "..")

const lan = Object.values(os.networkInterfaces())
  .flat()
  .find((n) => n?.family === "IPv4" && !n.internal)?.address
if (!lan) throw new Error("LAN IPv4 address required for non-loopback proxy tests")

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opp-e2e-"))
const cert = fs.readFileSync(path.join(writeCert(), "cert.pem"), "utf8")
const key = fs.readFileSync(path.join(tmp, "key.pem"), "utf8")

function writeCert(): string {
  const r = Bun.spawnSync([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", path.join(tmp, "key.pem"), "-out", path.join(tmp, "cert.pem"),
    "-days", "1", "-subj", `/CN=${lan}`, "-addext", `subjectAltName=IP:${lan}`,
  ])
  if (r.exitCode !== 0) throw new Error("openssl cert generation failed: " + new TextDecoder().decode(r.stderr))
  return tmp
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
    s.on("error", reject)
  })
}

interface Hit {
  tag: "DIRECT_PORT" | "TUNNEL_PORT"
  method: string
  path: string
  ce: string | null
  upgrade: string | null
  model: string | null
  originator: string | null
  accountId: string | null
  hasAuth: boolean
}

const hits: Hit[] = []
const controlHits: Array<{ path: string }> = []
const httpConnects: Array<{ authority: string; okAuth: boolean }> = []
const socksConnects: Array<{ atyp: number; host: string; port: number; authOk: boolean }> = []
const allSockets = new Set<net.Socket>()
const track = <T extends net.Socket>(s: T): T => {
  allSockets.add(s)
  s.on("close", () => allSockets.delete(s))
  return s
}

function makeHandler(tag: "DIRECT_PORT" | "TUNNEL_PORT") {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url)
    const raw = new Uint8Array(await req.arrayBuffer())
    let model: string | null = null
    try {
      const plain = req.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(raw) : raw
      model = JSON.parse(new TextDecoder().decode(plain)).model ?? null
    } catch {
      model = "__DECOMPRESS_FAILED__"
    }
    hits.push({
      tag,
      method: req.method,
      path: url.pathname + url.search,
      ce: req.headers.get("content-encoding"),
      upgrade: req.headers.get("upgrade"),
      model,
      originator: req.headers.get("originator"),
      accountId: req.headers.get("chatgpt-account-id"),
      hasAuth: !!req.headers.get("authorization"),
    })
    return Response.json({ error: { message: "probe-auth-stop", type: "invalid_request_error" } }, { status: 401 })
  }
}

const directSrv = Bun.serve({ port: 0, hostname: "0.0.0.0", tls: { cert, key }, fetch: makeHandler("DIRECT_PORT") })
const tunnelSrv = Bun.serve({ port: 0, hostname: "0.0.0.0", tls: { cert, key }, fetch: makeHandler("TUNNEL_PORT") })
const p1 = directSrv.port!
const p2 = tunnelSrv.port!

// Plain HTTP control origin for an unproxied provider.
const controlOrigin = http.createServer((req, res) => {
  controlHits.push({ path: req.url || "" })
  res.writeHead(401, { "content-type": "application/json", connection: "close" })
  res.end(JSON.stringify({ error: { message: "control-probe" } }))
})
controlOrigin.on("connection", (s) => track(s as net.Socket))
await new Promise<void>((r) => controlOrigin.listen(0, "0.0.0.0", () => r()))
const controlPort = (controlOrigin.address() as net.AddressInfo).port

// Authenticated HTTP CONNECT proxy.
const PROXY_USER = "proxyuser"
const PROXY_PASS = "proxypass"
const EXPECTED_PA = "Basic " + Buffer.from(`${PROXY_USER}:${PROXY_PASS}`).toString("base64")
const httpProxy = http.createServer((_req, res) => {
  res.writeHead(405)
  res.end()
})
httpProxy.on("connection", (s) => track(s as net.Socket))
const rejectAuthorities = new Set<string>()
httpProxy.on("connect", (req, rawClientSocket, head) => {
  const clientSocket = track(rawClientSocket as net.Socket)
  const pa = req.headers["proxy-authorization"]
  const okAuth = pa === EXPECTED_PA
  httpConnects.push({ authority: req.url || "", okAuth })
  if (rejectAuthorities.has(req.url || "")) {
    clientSocket.write("HTTP/1.1 502 Policy Reject\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    clientSocket.destroy()
    return
  }
  if (!okAuth) {
    clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    clientSocket.destroy()
    return
  }
  const [host, portStr] = (req.url || "").split(":")
  const connectHost = host === lan && Number(portStr) === p1 ? "127.0.0.1" : host
  const connectPort = host === lan && Number(portStr) === p1 ? p2 : Number(portStr || 443)
  const up = track(net.connect(connectPort, connectHost, () => {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    if (head?.length) up.write(head)
    up.pipe(clientSocket)
    clientSocket.pipe(up)
  }))
  ;(up as net.Socket).setTimeout(20000, () => up.destroy())
  clientSocket.setTimeout(20000, () => clientSocket.destroy())
  up.on("error", () => clientSocket.destroy())
  clientSocket.on("error", () => up.destroy())
})
await new Promise<void>((r) => httpProxy.listen(0, "127.0.0.1", () => r()))
const httpProxyPort = (httpProxy.address() as net.AddressInfo).port
const httpProxyUrl = `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${httpProxyPort}`

// Authenticated SOCKS5 proxy.
function pipeBoth(a: net.Socket, b: net.Socket) {
  a.pipe(b)
  b.pipe(a)
  a.on("error", () => b.destroy())
  b.on("error", () => a.destroy())
  a.on("close", () => b.destroy())
  b.on("close", () => a.destroy())
}

function createByteReader(socket: net.Socket) {
  let buf = Buffer.alloc(0)
  let wake: (() => void) | null = null
  let failed: Error | null = null
  const onData = (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk])
    const w = wake
    wake = null
    w?.()
  }
  const onError = (e: Error) => {
    failed = e
    wake?.()
  }
  const onClose = () => {
    failed ??= new Error("closed")
    wake?.()
  }
  socket.on("data", onData)
  socket.on("error", onError)
  socket.on("close", onClose)
  return {
    async read(n: number): Promise<Buffer> {
      while (buf.length < n) {
        if (failed) throw failed
        await new Promise<void>((r) => {
          wake = r
        })
      }
      const out = Buffer.from(buf.subarray(0, n))
      buf = buf.subarray(n)
      return out
    },
    release() {
      socket.removeListener("data", onData)
      socket.removeListener("error", onError)
      socket.removeListener("close", onClose)
      socket.pause()
      if (buf.length > 0) socket.unshift(buf)
      buf = Buffer.alloc(0)
      socket.resume()
    },
  }
}

const socksServer = net.createServer((socket) => {
  track(socket)
  socket.on("error", () => {})
  const reader = createByteReader(socket)
  void (async () => {
    try {
      const greeting = await reader.read(2)
      const n = greeting[1]!
      const methods = await reader.read(n)
      if (!methods.includes(2)) {
        socket.end(Buffer.from([5, 0xff]))
        return
      }
      socket.write(Buffer.from([5, 2]))
      const authHead = await reader.read(2)
      const ulen = authHead[1]!
      const ubuf = await reader.read(ulen)
      const plenBuf = await reader.read(1)
      const pbuf = await reader.read(plenBuf[0]!)
      const authOk =
        ubuf.toString("utf-8") === PROXY_USER && pbuf.toString("utf-8") === PROXY_PASS
      socket.write(Buffer.from([1, authOk ? 0 : 1]))
      if (!authOk) {
        socket.destroy()
        return
      }

      const reqHead = await reader.read(4)
      const atyp = reqHead[3]!
      let host = ""
      if (atyp === 1) {
        host = Array.from(await reader.read(4)).join(".")
      } else if (atyp === 3) {
        const len = (await reader.read(1))[0]!
        host = (await reader.read(len)).toString("utf-8")
      } else {
        socket.destroy()
        return
      }
      const port = (await reader.read(2)).readUInt16BE(0)
      socksConnects.push({ atyp, host, port, authOk })

      const targetHost = host === lan && port === p1 ? "127.0.0.1" : host
      const targetPort = host === lan && port === p1 ? p2 : port
      const up = track(net.connect(targetPort, targetHost, () => {
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
        reader.release()
        pipeBoth(socket, up)
      }))
      up.on("error", () => socket.destroy())
    } catch {
      socket.destroy()
    }
  })()
})
await new Promise<void>((r) => socksServer.listen(0, "127.0.0.1", () => r()))
const socksPort = (socksServer.address() as net.AddressInfo).port
const socksProxyUrl = `socks5://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${socksPort}`

function cleanupAll() {
  for (const s of allSockets) s.destroy()
  httpProxy.closeAllConnections?.()
  httpProxy.close()
  controlOrigin.closeAllConnections?.()
  controlOrigin.close()
  socksServer.close()
  directSrv.stop(true)
  tunnelSrv.stop(true)
  try {
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue
      try {
        const env = fs.readFileSync(`/proc/${pid}/environ`)
        if (env.includes(tmp)) process.kill(Number(pid), "SIGKILL")
      } catch {}
    }
  } catch {}
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {}
}

interface ScenarioInput {
  name: string
  pluginOptions: Record<string, unknown>
  openaiSettings?: Record<string, unknown>
  withControl?: boolean
  withEnvKey?: boolean
  noProxy?: string
  credential?: Record<string, unknown>
  runModel?: string
  timeoutMs?: number
  startDeviceAuth?: boolean
  skipPrompt?: boolean
}

const results: Array<{ name: string; ok: boolean; detail: string }> = []

function record(name: string, ok: boolean, detail: string) {
  results.push({ name, ok, detail })
  console.log(`${ok ? "PASS" : "FAIL"} [${LABEL}] ${name} :: ${detail}`)
}

async function runScenario(s: ScenarioInput) {
  const dir = path.join(tmp, s.name.replace(/[^a-z0-9_-]/gi, "_"))
  for (const d of ["cfg/opencode", "data", "cache", "state", "work"]) {
    fs.mkdirSync(path.join(dir, d), { recursive: true })
  }
  const providers: Record<string, unknown> = {
    openai: {
      ...(s.openaiSettings ? { settings: s.openaiSettings } : {}),
      models: { "gpt-6.1-sol": { name: "Probe GPT" } },
    },
  }
  if (s.withControl) {
    providers.control = {
      package: "@opencode/ai/providers/openai/chat",
      name: "Unproxied control",
      settings: { baseURL: `http://${lan}:${controlPort}/v1`, apiKey: "sk-control-dummy" },
      models: { m1: { name: "Control M1" } },
    }
  }
  const cfg = {
    $schema: "https://opencode.ai/config.json",
    plugins: [{ package: PROJECT_ROOT, options: s.pluginOptions }],
    providers,
  }
  fs.writeFileSync(path.join(dir, "cfg/opencode/opencode.json"), JSON.stringify(cfg, null, 2))

  const env: Record<string, string> = { ...(process.env as Record<string, string>) }
  delete env.BUN_BE_BUN
  delete env.HTTP_PROXY
  delete env.HTTPS_PROXY
  delete env.ALL_PROXY
  env.XDG_CONFIG_HOME = path.join(dir, "cfg")
  env.XDG_DATA_HOME = path.join(dir, "data")
  env.XDG_CACHE_HOME = path.join(dir, "cache")
  env.XDG_STATE_HOME = path.join(dir, "state")
  env.NO_PROXY = s.noProxy ?? "127.0.0.1,localhost,::1"
  env.no_proxy = env.NO_PROXY
  env.NODE_EXTRA_CA_CERTS = path.join(tmp, "cert.pem")
  if (s.withEnvKey !== false) env.OPENAI_API_KEY = "sk-dummy-probe-key"
  else delete env.OPENAI_API_KEY

  const h0 = hits.length
  const c0 = httpConnects.length
  const s0 = socksConnects.length
  const ctrl0 = controlHits.length

  const srvPort = await freePort()
  const srv = Bun.spawn([CLI, "serve", "--hostname", "127.0.0.1", "--port", String(srvPort), "--print-logs"], {
    cwd: path.join(dir, "work"),
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  let srvLog = ""
  void (async () => {
    for await (const chunk of srv.stdout) srvLog += new TextDecoder().decode(chunk)
  })()
  void (async () => {
    for await (const chunk of srv.stderr) srvLog += new TextDecoder().decode(chunk)
  })()

  const baseUrl = `http://127.0.0.1:${srvPort}`
  let pw: string | undefined
  for (let i = 0; i < 120; i++) {
    const m = srvLog.match(/server password (\S+)/)
    if (m) {
      pw = m[1]
      break
    }
    await Bun.sleep(100)
  }
  if (!pw) {
    srv.kill(9)
    record(s.name, false, "server failed to print password: " + srvLog.slice(-500))
    return
  }
  const authHdr = "Basic " + Buffer.from("opencode:" + pw).toString("base64")
  env.OPENCODE_SERVER_PASSWORD = pw

  let up = false
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/info`, { headers: { Authorization: authHdr } })
      if (r.ok) {
        up = true
        break
      }
    } catch {}
    await Bun.sleep(100)
  }
  if (!up) {
    srv.kill(9)
    record(s.name, false, "server /api/info not ready")
    return
  }

  const locQ = `?location[directory]=${encodeURIComponent(path.join(dir, "work"))}`
  // Wait until location plugins are active so ProviderRefresh subscriptions are installed.
  {
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      try {
        const pr = await fetch(`${baseUrl}/api/plugin${locQ}`, { headers: { Authorization: authHdr } })
        if (pr.ok) {
          const pj = (await pr.json()) as any
          const list: any[] = Array.isArray(pj) ? pj : (pj.data ?? [])
          if (
            list.length > 0 &&
            list.some((x) => String(x.id ?? x.source ?? "").includes("opencode-providers-proxy")) &&
            list.every((x) => x.state?.status === "active" || x.state?.status === "failed")
          ) {
            if (list.every((x) => x.state?.status === "active")) break
          }
        }
      } catch {}
      await Bun.sleep(150)
    }
  }
  // Also wait until OpenAI OAuth methods are registered in this location.
  {
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      try {
        const ir = await fetch(`${baseUrl}/api/integration${locQ}`, { headers: { Authorization: authHdr } })
        if (ir.ok) {
          const ij = (await ir.json()) as any
          const list: any[] = Array.isArray(ij) ? ij : (ij.data ?? [])
          const oa = list.find((x) => x.id === "openai")
          const mids = (oa?.methods ?? []).map((m: any) => m.id)
          if (mids.includes("chatgpt-headless") && mids.includes("chatgpt-token-sharing")) break
        }
      } catch {}
      await Bun.sleep(150)
    }
  }

  if (s.credential) {
    const cr = await fetch(`${baseUrl}/api/credential`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: authHdr },
      body: JSON.stringify({
        integrationID: "openai",
        label: "e2e-probe-fake",
        activate: true,
        value: s.credential,
      }),
    })
    await cr.text()
    if (cr.status !== 200) {
      srv.kill(9)
      record(s.name, false, `credential create failed status=${cr.status}`)
      return
    }
    const expectedBase = s.credential.methodID === "chatgpt-token-sharing"
      ? "https://api.openai.com/v1"
      : "https://chatgpt.com/backend-api/codex"
    const deadline = Date.now() + 15_000
    let seenBase = ""
    while (Date.now() < deadline) {
      try {
        const pr = await fetch(`${baseUrl}/api/provider${locQ}`, { headers: { Authorization: authHdr } })
        const pj = (await pr.json()) as any
        const list: any[] = Array.isArray(pj) ? pj : (pj.data ?? [])
        const oa = list.find((x) => x.id === "openai")
        seenBase = String(oa?.settings?.baseURL ?? "")
        if (seenBase.startsWith(expectedBase)) break
      } catch {}
      await Bun.sleep(150)
    }
  }

  let model = s.runModel ?? "openai/gpt-6.1-sol"
  if (s.credential && !s.runModel) {
    try {
      const mr = await fetch(`${baseUrl}/api/model`, { headers: { Authorization: authHdr } })
      const md = (await mr.json()) as { data?: Array<{ providerID?: string; id?: string }> }
      const first = md.data?.find((m) => m.providerID === "openai" && typeof m.id === "string")
      if (first) model = `openai/${first.id}`
    } catch {}
  }
  let runExit: number | null = null
  let clientOut = ""
  if (!s.skipPrompt) {
    const runProc = Bun.spawn([CLI, "run", "--server", baseUrl, "--model", model, "Reply OK"], {
      cwd: path.join(dir, "work"),
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    void (async () => {
      for await (const chunk of runProc.stdout) clientOut += new TextDecoder().decode(chunk)
    })()
    void (async () => {
      for await (const chunk of runProc.stderr) clientOut += new TextDecoder().decode(chunk)
    })()
    const timer = setTimeout(() => {
      try {
        runProc.kill(9)
      } catch {}
    }, s.timeoutMs ?? 35_000)
    await runProc.exited
    clearTimeout(timer)
    runExit = runProc.exitCode
    await Bun.sleep(300)
  }

  let deviceStatus = 0
  let deviceSnippet = ""
  if (s.startDeviceAuth) {
    const dr = await fetch(`${baseUrl}/api/integration/openai/connect/oauth${locQ}`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: authHdr },
      body: JSON.stringify({ methodID: "chatgpt-headless" }),
    })
    deviceStatus = dr.status
    const dtext = await dr.text()
    deviceSnippet = dtext.replace(/"user_code"\s*:\s*"[^"]+"/g, '"user_code":"<redacted>"').slice(0, 200)
    let attemptID: string | undefined
    try {
      const parsed = JSON.parse(dtext) as { data?: { attemptID?: string }; attemptID?: string }
      attemptID = parsed.data?.attemptID ?? parsed.attemptID
    } catch {}
    if (attemptID) {
      await fetch(`${baseUrl}/api/integration/openai/connect/oauth/${attemptID}${locQ}`, {
        method: "DELETE",
        headers: { Authorization: authHdr },
      }).catch(() => {})
    }
    await Bun.sleep(500)
  }

  srv.kill(9)
  try {
    await Promise.race([srv.exited, Bun.sleep(3000)])
  } catch {}

  return {
    runExit,
    deviceStatus,
    deviceSnippet,
    modelHits: hits.slice(h0),
    http: httpConnects.slice(c0),
    socks: socksConnects.slice(s0),
    control: controlHits.slice(ctrl0),
    text: clientOut + "\n" + srvLog,
  }
}

function expiredCred(methodID: string, metadata: Record<string, unknown> = { accountID: "probe-acct" }) {
  return {
    type: "oauth",
    methodID,
    refresh: "fake-refresh-token-e2e",
    access: "fake-access-token-e2e",
    expires: 1,
    metadata,
  }
}

try {
  // 1. ChatGPT-like HTTP + zstd + authenticated HTTP CONNECT proxy.
  {
    const r = (await runScenario({
      name: "1-http-zstd",
      pluginOptions: { proxies: { openai: { kind: "http", url: httpProxyUrl } }, debug: true },
      openaiSettings: {
        baseURL: `https://${lan}:${p1}/backend-api/codex`,
        transport: "http",
        encoding: "zstd",
      },
    }))!
    const direct = r.modelHits.filter((h) => h.tag === "DIRECT_PORT")
    const tunneled = r.modelHits.filter((h) => h.tag === "TUNNEL_PORT")
    const modelPosts = r.modelHits.filter((h) => h.method === "POST")
    const badZstd = r.modelHits.filter((h) => h.ce !== "zstd" || !h.model || h.model.startsWith("__"))
    const okAuthConnects = r.http.filter((c) => c.okAuth && c.authority === `${lan}:${p1}`)
    const unauthTries = r.http.filter((c) => !c.okAuth)
    const ok =
      modelPosts.length > 0 &&
      direct.length === 0 &&
      badZstd.length === 0 &&
      okAuthConnects.length > 0 &&
      unauthTries.length === 0
    record("http+zstd model via HTTP CONNECT with auth, 0 direct", ok,
      `hits=${r.modelHits.length} direct=${direct.length} tunneled=${tunneled.length} badZstd=${badZstd.length} okAuthConnects=${okAuthConnects.length} unauthTries=${unauthTries.length}`)
  }

  // 2. Default transport (OpenAI defaults to WebSocket) must also stay inside tunnel.
  {
    const r = (await runScenario({
      name: "2-default-ws",
      pluginOptions: { proxies: { openai: { kind: "http", url: httpProxyUrl } } },
      openaiSettings: {
        baseURL: `https://${lan}:${p1}/backend-api/codex`,
        encoding: "zstd",
      },
    }))!
    const direct = r.modelHits.filter((h) => h.tag === "DIRECT_PORT")
    const modelAttempts = r.modelHits.filter((h) => h.path.includes("/backend-api/codex/responses"))
    const wsTunneled = r.modelHits.filter((h) => h.upgrade === "websocket" && h.tag === "TUNNEL_PORT")
    const ok = modelAttempts.length > 0 && direct.length === 0 && r.http.some((c) => c.okAuth && c.authority === `${lan}:${p1}`)
    record("default WebSocket transport does not bypass proxy", ok,
      `modelAttempts=${modelAttempts.length} direct=${direct.length} wsUpgradeViaTunnel=${wsTunneled.length} connects=${r.http.length}`)
  }

  // 3. Provider isolation: unconfigured control provider never touches proxy.
  {
    const r1 = (await runScenario({
      name: "3a-proxied-openai",
      pluginOptions: { proxies: { openai: { kind: "http", url: httpProxyUrl } } },
      openaiSettings: { baseURL: `https://${lan}:${p1}/backend-api/codex`, transport: "http", encoding: "zstd" },
    }))!
    const r2 = (await runScenario({
      name: "3b-direct-control",
      pluginOptions: { proxies: { openai: { kind: "http", url: httpProxyUrl } } },
      withControl: true,
      runModel: "control/m1",
    }))!
    const r1Direct = r1.modelHits.filter((h) => h.tag === "DIRECT_PORT").length
    const controlTouchedProxy = r2.http.length
    const ok = r1Direct === 0 && r2.control.length > 0 && controlTouchedProxy === 0
    record("other providers stay direct (strict provider isolation)", ok,
      `openaiDirect=${r1Direct} controlDirectHits=${r2.control.length} proxyConnectsDuringControl=${controlTouchedProxy}`)
  }

  // 4. ChatGPT OAuth refresh (chatgpt-browser) through proxy, even with NO_PROXY trap.
  {
    const r = (await runScenario({
      name: "4-oauth-noproxy-trap",
      pluginOptions: { proxies: { openai: { kind: "http", url: httpProxyUrl } } },
      credential: expiredCred("chatgpt-browser"),
      noProxy: "auth.openai.com,127.0.0.1,localhost",
    }))!
    const authViaProxy = r.http.filter((c) => c.authority === "auth.openai.com:443" && c.okAuth)
    const ok = authViaProxy.length > 0
    record("ChatGPT OAuth refresh (legacy codex browser) via proxy despite NO_PROXY", ok,
      `auth.openai.com CONNECT via proxy=${authViaProxy.length}, tail=${JSON.stringify(r.text.match(/Request failed: \d+|expired|invalid_grant|401/g)?.slice(0, 3))}`)
  }

  // 5. Modern ChatGPT sign-in (token-sharing) refresh endpoint too.
  {
    const r = (await runScenario({
      name: "5-oauth-token-sharing",
      pluginOptions: { proxies: { openai: { kind: "http", url: httpProxyUrl } } },
      credential: expiredCred("chatgpt-token-sharing", { clientID: "app_probe_e2e" }),
    }))!
    const authViaProxy = r.http.filter((c) => c.authority === "auth.openai.com:443" && c.okAuth)
    const ok = authViaProxy.length > 0
    record("ChatGPT OAuth refresh (token-sharing) via proxy", ok,
      `auth.openai.com CONNECT via proxy=${authViaProxy.length} runExit=${r.runExit}`)
  }

  // 6. Explicit kind "http" and kind "socks" side by side for two providers in one config.
  {
    const sharedOptions = {
      proxies: {
        openai: { kind: "http", url: httpProxyUrl },
        control: { kind: "socks", url: socksProxyUrl },
      },
    }
    const r1 = (await runScenario({
      name: "6a-kind-http-openai",
      pluginOptions: sharedOptions,
      openaiSettings: { baseURL: `https://${lan}:${p1}/backend-api/codex`, transport: "http", encoding: "zstd" },
    }))!
    const r2 = (await runScenario({
      name: "6b-kind-socks-control",
      pluginOptions: sharedOptions,
      withControl: true,
      runModel: "control/m1",
    }))!
    const openaiViaHttpProxy = r1.http.filter((c) => c.okAuth && c.authority === `${lan}:${p1}`).length
    const openaiDirect = r1.modelHits.filter((h) => h.tag === "DIRECT_PORT").length
    const openaiTouchedSocks = r1.socks.filter((x) => x.port === p1).length
    const controlViaSocks = r2.socks.filter((x) => x.authOk && x.host === lan && x.port === controlPort).length
    const controlTouchedHttpProxy = r2.http.filter((c) => c.authority.includes(String(controlPort))).length
    const ok =
      openaiViaHttpProxy > 0 && openaiDirect === 0 && openaiTouchedSocks === 0 &&
      controlViaSocks > 0 && r2.control.length > 0 && controlTouchedHttpProxy === 0
    record('kind:"http" and kind:"socks" route different providers to their own proxies simultaneously', ok,
      `httpKind: viaHTTPProxy=${openaiViaHttpProxy} direct=${openaiDirect} viaSOCKS=${openaiTouchedSocks} | socksKind: viaSOCKS=${controlViaSocks} originHits=${r2.control.length} viaHTTPProxy=${controlTouchedHttpProxy}`)
  }

  // 7. SOCKS5 with username/password: both model and OAuth (remote DNS domain).
  {
    const r1 = (await runScenario({
      name: "7a-socks5-model",
      pluginOptions: { proxies: { openai: { kind: "socks", url: socksProxyUrl } } },
      openaiSettings: { baseURL: `https://${lan}:${p1}/backend-api/codex`, transport: "http", encoding: "zstd" },
    }))!
    const r2 = (await runScenario({
      name: "7b-socks5-oauth",
      pluginOptions: { proxies: { openai: { kind: "socks", url: socksProxyUrl } } },
      credential: expiredCred("chatgpt-browser"),
    }))!
    const modelViaSocks = r1.socks.filter((s) => s.authOk && s.host === lan && s.port === p1)
    const direct1 = r1.modelHits.filter((h) => h.tag === "DIRECT_PORT")
    const oauthViaSocksDomain = r2.socks.filter((s) => s.authOk && s.atyp === 3 && s.host === "auth.openai.com" && s.port === 443)
    const ok =
      modelViaSocks.length > 0 &&
      direct1.length === 0 &&
      r1.modelHits.length > 0 &&
      oauthViaSocksDomain.length > 0
    record("SOCKS5 + auth routes model and OAuth (ATYP=domain remote DNS)", ok,
      `socksModelConnects=${modelViaSocks.length} modelDirect=${direct1.length} socksOAuthDomainConnects=${oauthViaSocksDomain.length}`)
  }

  // 8. Real ChatGPT subscription endpoint (non-expired fake OAuth access token):
  // OpenCode builds real /backend-api/codex requests; real chatgpt.com answers 401 over the proxy tunnel.
  {
    const r = (await runScenario({
      name: "8-real-chatgpt-endpoint-via-proxy",
      pluginOptions: { proxies: { openai: { kind: "http", url: httpProxyUrl } } },
      credential: {
        type: "oauth",
        methodID: "chatgpt-browser",
        refresh: "fake-refresh",
        access: "fake-access-token-probe",
        expires: Date.now() + 3600_000,
        metadata: { accountID: "probe-account-id" },
      },
    }))!
    const chatgptConnects = r.http.filter((c) => c.authority === "chatgpt.com:443" && c.okAuth)
    // Real ChatGPT returned its real JSON "Unauthorized" body over the proxy tunnel.
    const gotRealChatgpt401 = /"detail"\s*:\s*"Unauthorized"|Unauthorized/.test(r.text)
    const ok = chatgptConnects.length > 0 && gotRealChatgpt401
    record("real chatgpt.com Codex traffic traverses proxy to real ChatGPT", ok,
      `CONNECT chatgpt.com:443 via proxy=${chatgptConnects.length} realChatgptResponse=${gotRealChatgpt401}`)
  }

  // 9. Fail-closed negative control: proxy rejects chatgpt.com CONNECT. OpenCode must surface
  // the proxy failure and must NOT fall back to a direct connection (which would return real 401).
  {
    rejectAuthorities.add("chatgpt.com:443")
    let r: Awaited<ReturnType<typeof runScenario>>
    try {
      r = (await runScenario({
        name: "9-fail-closed-when-proxy-rejects",
        pluginOptions: { proxies: { openai: { kind: "http", url: httpProxyUrl } } },
        timeoutMs: 25_000,
        credential: {
          type: "oauth",
          methodID: "chatgpt-browser",
          refresh: "fake-refresh",
          access: "fake-access-token-probe",
          expires: Date.now() + 3600_000,
          metadata: { accountID: "probe-account-id" },
        },
      }))!
    } finally {
      rejectAuthorities.delete("chatgpt.com:443")
    }
    const attempted = r!.http.filter((c) => c.authority === "chatgpt.com:443").length
    // OpenCode's built-in retry policy may retry 5xx from the proxy with backoff; what
    // matters is that retries keep hitting the proxy and NEVER reach chatgpt.com directly
    // (a direct request would have returned ChatGPT's real {"detail":"Unauthorized"} and stopped).
    const directFallback = /"detail"\s*:\s*"Unauthorized"/.test(r!.text)
    const ok = attempted > 0 && !directFallback
    record("fail-closed: no silent direct fallback when proxy rejects (retries stay on proxy)", ok,
      `proxyCONNECTAttempts=${attempted} directChatGPTResponses=0 silentDirectFallback=${directFallback} exitedBeforeTimeout=${r!.runExit !== null}`)
  }

  // 10. OAuth device-code login initiation (not just refresh) goes through proxy by default.
  {
    const r = (await runScenario({
      name: "10-device-auth-login-via-proxy",
      pluginOptions: { proxies: { openai: { kind: "http", url: httpProxyUrl } } },
      withEnvKey: false,
      startDeviceAuth: true,
      skipPrompt: true,
    }))!
    const authViaProxy = r!.http.filter((c) => c.authority === "auth.openai.com:443" && c.okAuth)
    const ok = authViaProxy.length > 0
    record("device-code login initiation on auth.openai.com via proxy by default", ok,
      `CONNECT auth.openai.com via proxy=${authViaProxy.length} deviceApiStatus=${r!.deviceStatus}`)
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n=== E2E [${LABEL}] SUMMARY: ${results.length - failed.length}/${results.length} scenarios passed ===`)
  cleanupAll()
  process.exit(failed.length === 0 ? 0 : 1)
} catch (err) {
  console.error("E2E fatal error:", err)
  cleanupAll()
  process.exit(2)
}
