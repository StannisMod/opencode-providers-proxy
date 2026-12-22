export type ProxyProtocol = "http" | "https" | "socks4" | "socks5"

export type ProxyKind = "http" | "socks" | "socks5" | "socks4" | "direct"

export interface ProxyEndpoint {
  readonly protocol: ProxyProtocol
  readonly host: string
  readonly port: number
  readonly username?: string
  readonly password?: string
}

export interface ParsedOptions {
  /** Explicit provider -> proxy endpoint. Value `null` means explicit `kind: "direct"`. */
  readonly proxies: ReadonlyMap<string, ProxyEndpoint | null>
  readonly fallback?: ProxyEndpoint
  /** OAuth hostnames per provider ID, always routed through that provider's resolved proxy. */
  readonly oauthHosts: ReadonlyMap<string, readonly string[]>
  readonly connectTimeoutMs: number
  readonly forceHttpTransport: boolean
  readonly debug: boolean
}

const DEFAULT_PORTS: Record<ProxyProtocol, number> = {
  http: 80,
  https: 443,
  socks5: 1080,
  socks4: 1080,
}

const DEFAULT_OAUTH_HOSTS: Record<string, readonly string[]> = {
  openai: ["auth.openai.com"],
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function decodeUserinfo(part: string, label: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    throw new Error(`opencode-providers-proxy: malformed percent-encoding in proxy credentials for ${label}`)
  }
}

/**
 * Parse an explicit proxy rule `{ kind, url }`. `kind` is mandatory and never inferred
 * from the URL scheme; a scheme that contradicts `kind` fails closed.
 */
export function parseProxyRule(raw: unknown, label: string): ProxyEndpoint | null {
  if (!isRecord(raw)) {
    throw new Error(
      `opencode-providers-proxy: rule for ${label} must be an object with explicit "kind" and "url", ` +
        `for example { "kind": "http", "url": "http://127.0.0.1:7890" } or { "kind": "socks", "url": "socks5://127.0.0.1:1080" }`,
    )
  }

  if (typeof raw.kind !== "string" || raw.kind.trim() === "") {
    throw new Error(
      `opencode-providers-proxy: rule for ${label} requires explicit "kind" ("http", "socks", "socks5", "socks4", or "direct")`,
    )
  }
  const kind = raw.kind.trim().toLowerCase()

  if (kind === "direct") {
    if (raw.url !== undefined) {
      throw new Error(`opencode-providers-proxy: kind "direct" for ${label} must not include "url"`)
    }
    return null
  }

  if (kind !== "http" && kind !== "socks" && kind !== "socks5" && kind !== "socks4") {
    throw new Error(`opencode-providers-proxy: unsupported kind "${raw.kind}" for ${label}`)
  }

  if (typeof raw.url !== "string" || raw.url.trim() === "") {
    throw new Error(`opencode-providers-proxy: rule for ${label} requires non-empty string "url"`)
  }
  const inputUrl = raw.url.trim()
  const defaultScheme = kind === "http" ? "http://" : kind === "socks4" ? "socks4://" : "socks5://"
  const withScheme = inputUrl.includes("://") ? inputUrl : defaultScheme + inputUrl

  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error(`opencode-providers-proxy: invalid proxy URL for ${label}`)
  }

  const scheme = url.protocol.toLowerCase()
  let protocol: ProxyProtocol
  if (kind === "http") {
    if (scheme !== "http:" && scheme !== "https:") {
      throw new Error(
        `opencode-providers-proxy: kind "http" for ${label} conflicts with URL scheme "${scheme}" ` +
          `(expected http:// or https:// to the proxy)`,
      )
    }
    protocol = scheme === "https:" ? "https" : "http"
  } else if (kind === "socks" || kind === "socks5") {
    if (scheme !== "socks5:" && scheme !== "socks:") {
      throw new Error(
        `opencode-providers-proxy: kind "${kind}" for ${label} conflicts with URL scheme "${scheme}" ` +
          `(expected socks5:// or host:port)`,
      )
    }
    protocol = "socks5"
  } else {
    if (scheme !== "socks4:") {
      throw new Error(
        `opencode-providers-proxy: kind "socks4" for ${label} conflicts with URL scheme "${scheme}" ` +
          `(expected socks4:// or host:port)`,
      )
    }
    protocol = "socks4"
  }

  const host = url.hostname.replace(/^\[|\]$/g, "")
  if (!host) throw new Error(`opencode-providers-proxy: missing proxy host for ${label}`)
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[protocol]
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`opencode-providers-proxy: invalid proxy port for ${label}`)
  }
  if (!url.username && url.password) {
    throw new Error(`opencode-providers-proxy: proxy password without username for ${label}`)
  }

  return {
    protocol,
    host,
    port,
    ...(url.username ? { username: decodeUserinfo(url.username, label) } : {}),
    ...(url.password ? { password: decodeUserinfo(url.password, label) } : {}),
  }
}

/** Safe identifier for keys; never contains password. */
export function endpointKey(endpoint: ProxyEndpoint): string {
  const auth = endpoint.username !== undefined ? `${endpoint.username}:` : ""
  return `${endpoint.protocol}://${auth}***@${endpoint.host}:${endpoint.port}`
}

export function redactedEndpoint(endpoint: ProxyEndpoint): string {
  return `${endpoint.protocol}://${endpoint.host}:${endpoint.port}`
}

function validateHost(host: unknown, label: string): string {
  if (typeof host !== "string" || !host.trim()) {
    throw new Error(`opencode-providers-proxy: invalid OAuth host for ${label}`)
  }
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "")
  if (!/^[a-z0-9.-]+$/.test(normalized) || normalized.includes("..")) {
    throw new Error(`opencode-providers-proxy: invalid OAuth hostname "${host}" for ${label}`)
  }
  return normalized
}

export function parseOptions(raw: unknown): ParsedOptions {
  const obj = raw === undefined || raw === null ? {} : raw
  if (!isRecord(obj)) {
    throw new Error("opencode-providers-proxy: plugin options must be an object")
  }

  const rawProxies = obj.proxies ?? obj.providers
  if (rawProxies !== undefined && !isRecord(rawProxies)) {
    throw new Error(
      'opencode-providers-proxy: options.proxies must be an object mapping provider IDs to { kind, url } rules',
    )
  }

  const proxies = new Map<string, ProxyEndpoint | null>()
  let fallback: ProxyEndpoint | undefined

  for (const [key, value] of Object.entries(rawProxies ?? {})) {
    const endpoint = parseProxyRule(value, `provider "${key}"`)
    if (key === "default" || key === "*") fallback = endpoint ?? undefined
    else proxies.set(key, endpoint)
  }

  const oauthHosts = new Map<string, readonly string[]>()
  for (const [providerID, hosts] of Object.entries(DEFAULT_OAUTH_HOSTS)) {
    oauthHosts.set(providerID, hosts)
  }
  if (obj.oauthHosts !== undefined) {
    if (!isRecord(obj.oauthHosts)) {
      throw new Error("opencode-providers-proxy: options.oauthHosts must be an object of string arrays")
    }
    for (const [providerID, hosts] of Object.entries(obj.oauthHosts)) {
      if (!Array.isArray(hosts)) {
        throw new Error(`opencode-providers-proxy: oauthHosts["${providerID}"] must be an array of hostnames`)
      }
      oauthHosts.set(
        providerID,
        hosts.map((h) => validateHost(h, `provider "${providerID}"`)),
      )
    }
  }

  const connectTimeoutMs = obj.connectTimeoutMs === undefined ? 15_000 : Number(obj.connectTimeoutMs)
  if (!Number.isFinite(connectTimeoutMs) || connectTimeoutMs < 100 || connectTimeoutMs > 300_000) {
    throw new Error("opencode-providers-proxy: options.connectTimeoutMs must be between 100 and 300000 ms")
  }

  const forceHttpTransport = obj.forceHttpTransport === undefined ? false : obj.forceHttpTransport
  if (typeof forceHttpTransport !== "boolean") {
    throw new Error("opencode-providers-proxy: options.forceHttpTransport must be a boolean")
  }

  return {
    proxies,
    fallback,
    oauthHosts,
    connectTimeoutMs,
    forceHttpTransport,
    debug: obj.debug === true,
  }
}

export function proxyForProvider(options: ParsedOptions, providerID: string): ProxyEndpoint | undefined {
  if (options.proxies.has(providerID)) {
    return options.proxies.get(providerID) ?? undefined
  }
  return options.fallback
}
