# Research: per-provider network proxies in OpenCode V2 and ChatGPT (snapshot: 2026-12-22)

This document records which existing plugins and mechanisms were inspected and **measured** before choosing `opencode-providers-proxy`'s architecture. All numeric results below come from executed test runs, not assumptions.

## 1. Test environment

- Linux x86_64 host.
- First binary on `PATH`: `~/.opencode/bin/opencode` — OpenCode **`2.2.2`**.
- Actually running shared background server (`opencode api get /api/info`): **`2.6.6`** (`opencode-cli serve --service`, launched by Rune Desktop). `/usr/bin/opencode` turned out not to be the CLI, but the Rune desktop launcher (`opencode-rune`).
- Embedded Bun version inside the OpenCode binaries: **`1.4.4`** (checked by running `BUN_BE_BUN=1 <binary> -e 'console.log(Bun.version)'`).
- Direct reachability from the host at test time: `api.openai.com/v1/models` → 401, `chatgpt.com` → 200, `auth.openai.com` → 200 (without a proxy).

## 2. Existing plugins and why none fully covered the requirement

### 2.1. `opencode-proxy-v2` (Romera14, npm `3.0.0`, GitHub, MIT)

- Mechanism: `model.request` rewrites `event.baseURL` to a local TCP relay on `127.0.0.1` that tunnels requests over HTTP `CONNECT` / HTTPS / SOCKS5 / SOCKS4.
- **Measured results:**
  - Its official `test/run.sh` harness was run against OpenCode `2.6.6` and `2.2.2`: **19/19 passed** on both versions (HTTP proxy, auth, HTTPS proxy, SOCKS5+auth, SOCKS4, default fallback, provider isolation).
  - In our two-port HTTPS harness with path `/backend-api/codex` and `encoding: "zstd"`, it routed 100% of model requests through the proxy (0 hits on the direct port), including WebSocket `Upgrade` at OpenAI's default transport and the session `title` request. `NO_PROXY` did not bypass it.
  - With a non-expired fake OAuth token (`chatgpt-browser`), real requests to `chatgpt.com:443` went through its proxy and received real `401` responses from ChatGPT.
- **Gaps for "proxy only ChatGPT, and all of it":**
  - OAuth (`auth.openai.com` refresh) **went direct, bypassing the proxy** — measured in a dedicated run with an expired fake token: `proxy CONNECTs: []`, while real `auth.openai.com` returned `401` on the direct connection.
  - Rules are read only from `~/.config/opencode/proxy.json` (not plugin `options`).
  - When `event.baseURL === undefined`, the hook logs `cannot route ... has no baseURL` and **returns without rewriting — letting the request go direct (fail-open)**.
  - `package.json` declares `peerDependencies: "@opencode/plugin >=2.4.0"` (although it worked on `2.2.2` in our runs).

### 2.2. `opencode-proxy-provider` (LystranG, npm `0.1.0`, GitHub, MIT)

- Mechanism: V2 `http.request` hook setting `event.response` (core short-circuit) + Bun `fetch(request.clone(), { proxy: { url, headers, respectNoProxy }, timeout: false })`, plus forced `transport: "http"` via `provider.transform`. Peer: `@opencode/plugin >=2.5.0`.
- **Measured on OpenCode `2.6.6`:**
  - On an HTTP target: the proxied provider's traffic went through the proxy (including a second `title` request), while the sibling provider went direct (`proxy_hits` for sibling = 0).
  - On an HTTPS target with `/backend-api/codex` and `zstd`: model POSTs went through the proxy (0 direct hits), and `forceHttpTransport` switched OpenAI from default WebSocket to HTTP. Several requests reused a single TCP tunnel (Bun keep-alive).
- **Risks:**
  - No SOCKS5 support.
  - Passes `proxy` to Bun as an **object** — see section 3: object-form `proxy` silently went direct in several measured combinations (e.g. GET with `{ url, respectNoProxy: false }` via a cloned `Request` in our runs gave `viaProxy: 0` and a direct `401` from real OpenAI).
  - On OpenCode `2.2.2`, core has no `event.response` short-circuit (verified in the `v2.2.2` tag sources and `SessionHttpRequest` types): the plugin would run its own proxied `fetch` and core would then send the original request **directly** (double send and leak). We did not run this plugin on a live `2.2.2` binary — that conclusion is from reading core's execution code at tag `v2.2.2`.
  - Out-of-session OAuth also bypasses the proxy.

### 2.3. Other packages

| Package | Findings from source/metadata inspection |
| --- | --- |
| `opencode-provider-proxy` (`0.1.0` — not to be confused with `opencode-proxy-provider`!) | Russian-language README, `options.proxies` + `options.providers`. Rewrites `settings.baseURL` to a local gateway. Per its README, HTTPS through a proxy uses an `openssl s_client` child process per tunnel, and HTTPS through SOCKS5 is unsupported. README says "not published on npm" (translated from Russian) and uses a placeholder `github.com/<owner>/...` URL, even though the package **is** published on npm (GPL-3.0). |
| `opencode-proxy` (`2.0.5`, actual repo `Chongyao/opencode-proxy`, `package.json` repository says `yourusername`) | V1 plugin (`plugin` config key, `@opencode-ai/plugin`). Patches `globalThis.fetch`, matches providers by URL substring; for `openai` it only lists `api.openai.com` and `openai.azure.com` — **`chatgpt.com` is missing**. On V2, model traffic does not pass through global `fetch` at all. |
| `opencode-openai-oauth-proxy` (`0.2.1`, `alexandru/...`) | V1 plugin (`@opencode-ai/plugin` v1). Covers OAuth and Codex API, but `routeMap` rewrites URL prefixes `https://auth.openai.com/` and `https://chatgpt.com/backend-api/` to **mirror/reverse-proxy URL prefixes** (prefix-based reverse proxy), rather than using forward proxies (`http://host:port`, `socks5://...`). |
| `opencode-fetch-proxy` (`1.0.25`) | Patches `globalThis.fetch`; its own README states it was verified against `@opencode-ai/plugin` 1.18/1.19 (V1) and OpenCode 1.19 desktop on Node. On V2/Bun, model traffic bypasses its wrapper. |
| `@jaquesyang/opencode-model-proxy-router` (`0.0.2`) | V1 function-style plugin wrapping `globalThis.fetch` and matching by `baseURL`/model. Same V2 issue: model traffic does not pass through global `fetch`. |
| `@keeveeg/opencode-wireguard-proxy` (`0.2.2`) | Patches `globalThis.fetch` for a list of hostnames and spawns `wireproxy` for WireGuard/AmneziaWG. Not per-provider V2 and depends on an external binary. |
| `opencode-free-proxy-router` (`1.10.1`) | Well-built V2 plugin with a loopback bridge and string-form Bun `proxy`, but routes **only `*-free` OpenCode Zen models** (on 429 or in `alwaysOnProxy` mode) — a specialized use case. |
| `@intisy-ai/opencode-proxy`, `opencode-llm-proxy`, `CLIProxyAPI`, `9router`, etc. | These are LLM API gateways / model routers (OpenAI/Anthropic-compatible endpoints, provider fallback), not per-provider network forward proxies. |

### 2.4. Built-in config and upstream work

- The [Network docs](https://opencode.ai/docs/network/) describe only process-wide `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` (plus `settings.tls` for client certificates). There is no `settings.proxy` in `2.6.6`.
- PR [anomalyco/opencode#73390](https://github.com/anomalyco/opencode/pull/73390) (`feat(core): support per-provider proxy setting`, open, created 2026-12-19) adds `settings.proxy` (`http(s)://`) in `Provider.Settings` plus `CurrentProxy` for model requests and gateway discovery. The PR description explicitly notes: **WebSocket transport does not use it**, and setting both `tls` and `proxy` drops `proxy`. In addition, OAuth requests (`chatgpt.ts` / `openai.ts` via global `fetch` and `jose`) are not covered by that PR.
- Issues: [#24981](https://github.com/anomalyco/opencode/issues/24981) (open — explicit proxy config in `opencode.json`), [#70015](https://github.com/anomalyco/opencode/issues/70015) (open — ChatGPT OAuth proxy coverage analysis: exchange/refresh/revoke use global `fetch`, JWKS uses `jose.createRemoteJWKSet`).

## 3. Bun 1.4.4 network stack measurements

All tests below used a local HTTP `CONNECT` proxy logging actual `CONNECT authority` values and `Proxy-Authorization` headers. Requests targeted **real** `api.openai.com` / `chatgpt.com` (a `401` response from the real server proves TLS and HTTP completed through the tunnel).

1. **String `proxy` (`proxy: "http://..."`)** works for HTTPS GET and POST, including authentication: with `proxy: "http://alice:s3cr3t@127.0.0.1:..."` the proxy received `CONNECT api.openai.com:443` with `Proxy-Authorization: Basic ...` (base64 of `alice:s3cr3t`). Real OpenAI returned `401`.
2. **`NO_PROXY` overrides an explicit string `proxy`.** In a fresh process with `NO_PROXY=api.openai.com` and `no_proxy=api.openai.com`, a request with `proxy: purl` went **direct** (`viaProxy=0`, `STATUS=401`).
   - Synchronously deleting `process.env.NO_PROXY` and `process.env.no_proxy` around the synchronous `fetch(...)` call with **immediate restoration in `finally` (before the first `await`)** restored proxy routing (`viaProxy=1`, `STATUS=401`). PR #73390 uses this exact technique.
3. **Object-form `proxy` (`{ url, respectNoProxy, headers }`) is inconsistent in Bun 1.4.4:**
   - in some runs `{ url, respectNoProxy: false }` went through the tunnel (`viaProxy=1` even with `NO_PROXY=target`);
   - in others (for example `fetch(RequestGET.clone(), { proxy: { url, respectNoProxy: false } })` within the same script where a `zstd` POST did use the proxy) the request went **direct** (`viaProxy=0`). For a plugin whose contract is "never leak provider traffic past the proxy", this behavior is unacceptable.
4. **V2 model traffic bypasses a `globalThis.fetch` wrapper.** On an isolated `2.6.6` server with a `globalThis.fetch` logging plugin and `opencode-proxy-v2` configured for `openai`:
   - with a non-expired fake OAuth token, the proxy saw `CONNECT chatgpt.com:443` (3 times) and real ChatGPT returned `401`, while the `globalThis.fetch` wrapper log recorded **0** model calls (`[]` outside `opencode.ai`);
   - with an expired token, the wrapper log recorded `https://auth.openai.com/oauth/token` — proving OAuth uses global `fetch` while model calls use a separate Effect HTTP client.

## 4. Why this architecture was chosen

1. **One transport for all proxied traffic — a local TCP relay.** It never calls Bun `fetch({ proxy })` for upstream requests, making it immune to object-form `proxy` bugs, `NO_PROXY`, and a process-wide `HTTP_PROXY` on the service.
2. **Models via `model.request` (`event.baseURL`).** The field and rewrite mechanism exist in both `2.2.2` and `2.6.6` (verified by `10/10` E2E runs on both versions). Byte-for-byte HTTP/1.1 and WebSocket `Upgrade` forwarding preserves `zstd` and SSE without re-encoding, and compressed/binary responses pass through with their original `content-encoding` headers intact (no manual header stripping needed, unlike forwarding through an auto-decompressing `fetch`).
3. **Fail-closed.** We removed the silent `return` on unknown `baseURL` (unlike `opencode-proxy-v2`) and made invalid rules fail plugin loading. Negative control testing confirmed: when the proxy rejects `CONNECT chatgpt.com:443`, OpenCode retries through the proxy and never receives a direct response from `chatgpt.com`.
4. **OAuth on by default, unified with `kind` rules.** Experiments confirmed that with an expired token OAuth otherwise goes direct past model plugins, whereas a `globalThis.fetch` wrapper matching exact host `auth.openai.com` covers both token refresh and device-code login (we received a real HTTP 200 from `auth.openai.com` issuing a device user code through the proxy).
