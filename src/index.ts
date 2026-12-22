import { Plugin } from "@opencode/plugin"
import { parseOptions, proxyForProvider, redactedEndpoint, type ProxyEndpoint } from "./config.ts"
import { acquireSharedRouter } from "./router.ts"
import { registerOAuthProxy } from "./oauth-fetch.ts"

const FALLBACK_BASE_URL: Record<string, string> = {
  openai: "https://api.openai.com/v1",
}

export default Plugin.define({
  id: "opencode-providers-proxy",
  async setup(ctx) {
    // Fail closed on invalid options: a proxy plugin must never silently connect
    // a configured provider directly because of a typo in its proxy URL.
    const options = parseOptions(ctx.options)
    const hasProxy = options.fallback !== undefined || [...options.proxies.values()].some((p) => p !== null)

    if (!hasProxy) {
      if (options.debug) console.error("[opencode-providers-proxy] no proxies configured; inactive")
      return
    }

    const { router, release } = await acquireSharedRouter()

    if (options.forceHttpTransport) {
      await ctx.provider.transform((editor) => {
        for (const [providerID, endpoint] of options.proxies) {
          if (!endpoint) continue
          if (!editor.get(providerID)) continue
          editor.update(providerID, (provider) => {
            provider.settings = { ...provider.settings, transport: "http" }
          })
        }
      })
    }

    await ctx.session.hook("model.request", (event) => {
      const providerID = event.model.providerID
      const proxy: ProxyEndpoint | undefined = proxyForProvider(options, providerID)
      if (!proxy) return

      // Guard against wrapping twice if multiple plugin instances are active.
      if (event.baseURL && router.isLocalUrl(event.baseURL)) return

      const originalBase = event.baseURL ?? FALLBACK_BASE_URL[providerID]
      if (!originalBase) {
        throw new Error(
          `opencode-providers-proxy: refusing direct fallback for provider "${providerID}" ` +
            "because model baseURL is unknown",
        )
      }

      event.baseURL = router.localBaseURL(providerID, originalBase, proxy, options.connectTimeoutMs)
      if (options.debug) {
        console.error(
          `[opencode-providers-proxy] ${providerID} (${event.kind}) via ${redactedEndpoint(proxy)}`,
        )
      }
    })

    // By default EVERYTHING belonging to a proxied provider goes through its proxy:
    // both model traffic above and OAuth token/device-auth/revoke/JWKS requests below.
    // OAuth calls run outside session model hooks via global fetch, on the OAuth hosts
    // mapped for the provider (openai -> auth.openai.com). `kind: "direct"` or an empty
    // oauthHosts list opts a provider out explicitly.
    const oauthRoutes: Array<{ host: string; proxy: ProxyEndpoint }> = []
    for (const [providerID, hosts] of options.oauthHosts) {
      const proxy = proxyForProvider(options, providerID)
      if (!proxy) continue
      for (const host of hosts) oauthRoutes.push({ host, proxy })
    }

    const disposeOAuth =
      oauthRoutes.length > 0
        ? registerOAuthProxy({
            router,
            connectTimeoutMs: options.connectTimeoutMs,
            routes: oauthRoutes,
          })
        : undefined

    if (options.debug) {
      const configured = [...options.proxies.entries()]
        .filter(([, p]) => p !== null)
        .map(([id, p]) => `${id}=${redactedEndpoint(p as ProxyEndpoint)}`)
      console.error(
        `[opencode-providers-proxy] active on OpenCode ${ctx.app.version}: ${configured.join(", ")}` +
          (options.fallback ? ` (+ default ${redactedEndpoint(options.fallback)})` : "") +
              `, oauth_hosts=[${oauthRoutes.map((r) => r.host).join(",")}]`,
      )
    }

    return async () => {
      disposeOAuth?.()
      await release()
    }
  },
})
