# AGENTS.md — Engineering guide for `opencode-providers-proxy`

This file is normative for AI agents editing, testing, or extending this repository. Read it fully before making changes. Also read `docs/research.md` before proposing alternative routing mechanisms — several tempting approaches were measured and **proved broken** on OpenCode V2.

## 1. What this plugin does (product contract)

`opencode-providers-proxy` is an **OpenCode V2 server plugin** (`Plugin.define` from `@opencode/plugin`, Promise `setup(ctx)` API) that routes traffic of **only the configured provider IDs** through per-provider forward proxies.

Non-negotiable product invariants:

1. **Explicit `kind` in every proxy rule.** Each entry in `options.proxies` is an object `{ "kind": "http" | "socks", "url": "..." }` (aliases `socks5`, `socks4`, and `{ "kind": "direct" }` are also supported). **Never infer `kind` from the URL scheme** and never accept bare string rules. If `kind` is missing or the URL scheme contradicts `kind`, throw during `setup` (fail closed).
2. **By default, proxy EVERYTHING server-side that belongs to a proxied provider.** Model traffic (primary, title, compaction, generate) **and** OAuth traffic (device-code start and polling, code exchange, refresh, revoke, JWKS) go through the provider's proxy by default. Do **not** reintroduce an opt-in OAuth flag that is off by default. `oauthHosts` exists only to customize the exact OAuth host list per provider (`openai` defaults to `["auth.openai.com"]`).
3. **Unconfigured providers are never touched.** Other providers, `models.dev`, `webfetch`, plugin downloads, and loopback client/server traffic keep their normal direct behavior. `default` fallback applies only when explicitly configured by the user. `kind: "direct"` explicitly overrides `default`.
4. **Fail closed, never fail open.** Never silently fall back to a direct connection because of invalid options, unknown `baseURL`, proxy connection failure, proxy rejection, or `NO_PROXY`. A misconfigured plugin must fail loudly at load; a failed proxy must surface a proxy error to OpenCode (which retries the same proxied route).
5. **Zero runtime dependencies and zero build step.** The package exports raw TypeScript (`src/index.ts` via `exports["."]` and `exports["./server"]`). Do not add runtime npm dependencies or require `tsc`/`bun build` before OpenCode can load the plugin. OpenCode's host runtime supplies `@opencode/plugin` (and `effect` if ever needed). Dev dependencies (`typescript`, `@types/bun`, `@opencode/plugin` for types) are for local typechecking/tests only.
6. **Never log secrets.** Proxy passwords/userinfo must never appear in logs, error messages, `endpointKey`, or `redactedEndpoint`. Upstream proxy credentials (`Proxy-Authorization`) are sent **only** on the `CONNECT` handshake to the proxy and must be stripped from headers forwarded to the origin.

## 2. Repository layout

| Path | Responsibility |
| --- | --- |
| `src/config.ts` | Parses and validates `options` (`parseOptions`, `parseProxyRule`), `ProxyEndpoint` (`protocol`: `http`/`https` for HTTP proxies over plain/TLS connection, `socks5`/`socks4`), `proxyForProvider` (explicit map + `direct` opt-out + `fallback`), `oauthHosts` defaults and host validation. Throws on any invalid input. |
| `src/tunnel.ts` | Pure `node:net`/`node:tls`/`node:http`/`node:https` tunnel dialers: HTTP `CONNECT` (with Basic auth from userinfo), HTTPS proxy (`https.request` CONNECT with `servername`), SOCKS5 (user/pass auth, `ATYP=0x03` domain for hostnames → remote DNS), SOCKS4 (local `dns.lookup`), `wrapTls` (SNI = upstream host, `ALPNProtocols: ["http/1.1"]`). All handshakes have hard timeouts and destroy sockets on failure. |
| `src/router.ts` | `LoopbackRouter`: raw HTTP/1.1 TCP relay bound strictly to `127.0.0.1:0`. Maps opaque route tokens to immutable `{ providerID, targetBase, proxy, connectTimeoutMs }` routes. Rewrites `Host` to upstream authority, strips hop-by-hop/proxy headers, preserves raw body bytes and `zstd`/`Transfer-Encoding`, tunnels `Upgrade` for WebSocket. Tracks sockets. `acquireSharedRouter()` provides process-wide singleton with refcount and graceful retirement. |
| `src/oauth-fetch.ts` | Process-wide, refcounted `globalThis.fetch` wrapper. Matches **exact `hostname`** in `oauthHosts` (fast `rawUrl.includes(host)` prefilter, then `URL.hostname` check). Rewrites matching URLs to `router.localBaseURL(...)` on loopback while preserving method/headers/body/`signal`. Ensures `NO_PROXY`/`no_proxy` includes loopback during the synchronous `fetch` dispatch window and restores env in `finally`. Restores original `globalThis.fetch` when last registration is disposed. |
| `src/index.ts` | Entry point `export default Plugin.define({ id: "opencode-providers-proxy", async setup(ctx) ... })`. Registers `model.request` hook (rewrites `event.baseURL`, guards against double-wrapping local URLs, throws on unknown `baseURL`), optional `forceHttpTransport` provider transform, and OAuth host registrations. Cleanup disposes OAuth registrations and releases router. |
| `test/config.test.ts` | Unit tests for `kind` validation, scheme conflicts, fail-closed config behavior, default fallback and `direct`. |
| `test/router.test.ts` | Real socket tests for `LoopbackRouter` via a local HTTP `CONNECT` proxy (body/header/SSE pass-through, no credential leak, fast 502 on dead proxy). |
| `test/plugin.test.ts` | Mock-context tests of `setup` lifecycle, fail-closed hook errors, multi-instance (`multi-location`) fetch wrapper refcounting, `forceHttpTransport`. |
| `test/e2e-opencode.ts` | Self-contained E2E harness spawning **real OpenCode binaries** in isolated `XDG_*` temp directories. |

## 3. Verified platform facts — do not relearn these by guessing

These were measured on OpenCode `2.2.2` and `2.6.6` (embedded Bun `1.4.4`) and/or verified in the tagged core sources (`v2.2.2`, `v2.6.6`):

### OpenCode V2 networking and hooks

- **Native V2 model traffic does NOT use `globalThis.fetch`.** Effect's `FetchHttpClient` captures `fetch` before plugin `setup` runs. Measured: a `globalThis.fetch` wrapper logged OAuth calls to `auth.openai.com` and **0 model requests**. Therefore:
  - patching `globalThis.fetch` alone cannot proxy model traffic in V2;
  - do not replace our `model.request` loopback-router approach with a global `fetch` wrapper.
- **`model.request` hook:** event has `{ sessionID, agent, model, kind, baseURL?, headers }` in **both** `2.2.2` and `2.6.6`. Modifying `event.baseURL` causes core to update the model route endpoint (`packages/core/src/session/model-request.ts`). Built-in `openai` plugin hooks run before external plugin hooks, so by the time our hook runs, `event.baseURL` for ChatGPT OAuth already reflects the ChatGPT backend (`https://chatgpt.com/backend-api/codex` for `chatgpt-browser`/`chatgpt-headless`, or `https://api.openai.com/v1` for `chatgpt-token-sharing`).
- **`http.request` short-circuit (`event.response`) is version-dependent.** Present in `2.6.6` (`if (before.response) ...`), **absent** from both the `SessionHttpRequest` type and execution pipeline in `2.2.2` (in `2.2.2` core always calls `handler(sent)`). A plugin relying on `event.response` without a version guard would send the request **twice** on `2.2.2`. That is why this plugin does not use `event.response` short-circuiting for model traffic.
- **WebSocket default on OpenAI:** built-in `openai.ts` sets `transport: provider.settings?.transport ?? "websocket"`. HTTP-only hooks miss WebSocket traffic. Our loopback relay forwards `Upgrade: websocket` raw over the proxy tunnel, so both WS and HTTP fallback stay proxied without forcing `transport: "http"`.
- **ChatGPT OAuth endpoints all live on `auth.openai.com` and use global `fetch`:**
  - legacy Codex (`openai.ts`, `chatgpt-browser` / `chatgpt-headless`): device-code start `POST /api/accounts/deviceauth/usercode`, poll `POST /api/accounts/deviceauth/token`, exchange & refresh `POST /oauth/token`; model base `https://chatgpt.com/backend-api/codex`.
  - modern token-sharing (`chatgpt.ts`, `chatgpt-token-sharing`): token `POST /api/accounts/oauth/token`, revoke `POST /api/accounts/oauth/revoke`, JWKS `https://auth.openai.com/.well-known/jwks.json`; model base `https://api.openai.com/v1` with `transport: "http"`.
  - All of these go through our `oauth-fetch.ts` wrapper because they match host `auth.openai.com`.
- **OAuth credential activation race in harnesses:** creating a credential via `POST /api/credential` immediately after `/api/info` returns 200 can race plugin `setup` / `ProviderRefresh.onSwitch` subscriptions. Poll `/api/plugin` until plugins are `active` and poll `/api/provider` until `settings.baseURL` reflects the expected provider transform (`chatgpt.com/backend-api/codex` or `api.openai.com/v1`) before asserting traffic. Never assert timing with a fixed short sleep alone.
- **Location scope:** plugins load per project location (`location[directory]`). `POST /api/integration/{id}/connect/oauth` fails with `OAuth method not found` if called before that location's plugins have registered methods, or if the location was not the one where plugins loaded. Poll `/api/integration?location[directory]=...` for required method IDs first. Remember `serve` logs details to files unless started with `--print-logs`.
- **`sourceConnection` / model discovery:** `chatgpt-token-sharing` lists models via core `HttpClient` outside session hooks; that list request is not proxied (core falls back to cached/`models.dev` models if unreachable). Document this if users ask about "100% of packets" rather than claiming model-list fetches go through us.

### Bun 1.4.4 `fetch({ proxy })` pitfalls (measured)

- `proxy` as a **string** works for HTTP and HTTPS (with `Proxy-Authorization` Basic from userinfo on `CONNECT`).
- `NO_PROXY`/`no_proxy` matching the target host **overrides an explicit `proxy` option** unless both env vars are synchronously suspended and restored around the synchronous `fetch(...)` call before the first `await` (or loopback is added to `NO_PROXY` when calling our own local router).
- `proxy` as an **object** (`{ url, headers, respectNoProxy }`) is inconsistent in Bun 1.4.4 across string vs `Request` inputs, methods, and presence of `headers` — measured cases went **direct (`viaProxy=0`)** silently. Do not rely on object-form `proxy`.
- Keeping model/OAuth proxying inside our TCP router avoids Bun's `fetch({ proxy })` behavior entirely.

## 4. Commands: typecheck, unit tests, E2E

Normal development (with Bun installed):

```bash
bun install --frozen-lockfile
bun x tsc --noEmit
bun test
```

### Environments without a standalone `bun` binary (`BUN_BE_BUN=1`)

OpenCode's binary is a Bun single-file executable. `BUN_BE_BUN=1 <opencode-binary> ...` runs it as Bun:

```bash
CLI=/path/to/opencode
BUN_BE_BUN=1 "$CLI" install --frozen-lockfile
BUN_BE_BUN=1 "$CLI" x tsc --noEmit
BUN_BE_BUN=1 "$CLI" test
BUN_BE_BUN=1 "$CLI" test/e2e-opencode.ts "$CLI" "label"
```

**CRITICAL SAFETY RULE:** never let `BUN_BE_BUN=1` leak into the environment of spawned OpenCode processes. If `BUN_BE_BUN=1` is set for a child OpenCode binary, it runs **Bun's `bun run`** instead of OpenCode (`bun run --model ... "ping"` tries to run a script or shell command named `ping`!). `test/e2e-opencode.ts` explicitly does `delete env.BUN_BE_BUN` for children — preserve that and do it in any new harness too.

### OpenCode CLI invocation quirks (measured on 2.6.6)

- One-word positional messages like `"ping"` to `opencode run` are treated as **shell commands** (`!` shorthand semantics in CLI parsing). Always use a multi-word prompt such as `"Reply OK"`.
- Pass `--model` and value cleanly (`--model`, `"provider/model"`). Do not pass args that look like local filenames as bare prompts.
- Private `opencode serve` enables HTTP Basic auth by default and prints `server listening on ...` and `server password <pw>` to output. Authenticate API calls with `Authorization: Basic base64("opencode:<pw>")` and set `OPENCODE_SERVER_PASSWORD=<pw>` for `opencode run --server <url>`.

## 5. Test isolation and process hygiene (mandatory)

1. **Never touch the user's real OpenCode state or shared service in tests.** Always set fresh `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` inside a `mkdtemp` directory under `os.tmpdir()`. Never edit `~/.config/opencode/opencode.json` during tests.
2. **Never use real user tokens or spend real subscription quota.** Use obviously fake tokens (`fake-refresh-token-...`, `fake-access-token-...`, `sk-dummy-...`). Real OpenAI endpoints will answer 401/403 — that is the intended proof that TLS+HTTP traversed the proxy tunnel to the real host without MITM.
3. **Verify isolation physically, not by headers alone.** The E2E harness runs two HTTPS servers with the same cert (SAN = LAN IP): `DIRECT_PORT` (P1) and `TUNNEL_PORT` (P2). Test proxies tunnel model `CONNECT` requests to P2. Any request bypassing the proxy lands on P1 and fails the test. Non-target control providers must produce P1/direct hits and zero proxy `CONNECT` events.
4. **Clean up everything.** Kill spawned server/client processes, destroy tracked sockets, close servers (`closeAllConnections` where applicable) in `finally`/cleanup, and remove temp dirs.
5. **Never kill processes by substring match that matches your own cleanup command.** Match exact `argv[0]` (executable path), exclude `process.pid`/`getpid()`, and check a unique temp-dir marker in `environ` or `cwd`.
6. Do not rely on `process.exit()` to hide leaked servers/sockets without killing spawned child processes first — children can outlive an exited parent.

## 6. Publishing & packaging checks

- Git repository: `https://github.com/StannisMod/opencode-providers-proxy`.
- `package.json` must keep:
  - `"type": "module"`,
  - `"exports": { ".": "./src/index.ts", "./server": "./src/index.ts" }`,
  - `"peerDependencies": { "@opencode/plugin": ">=2.2.0" }` and **no** runtime `"dependencies"`,
  - `"files": ["src"]`.
- Do not commit `node_modules`, `.env` files, logs, or real proxy URLs with credentials.
- After changing `package.json` structure or imports, run the **clean-copy load check**: copy `package.json`, `src/`, `LICENSE` to a fresh temp dir **without `node_modules`**, load it in isolated OpenCode `serve` via `plugins: [{ package: "<cleanDir>", options: { proxies: { openai: { kind: "http", url: "http://127.0.0.1:1" } } } }]`, and assert `/api/plugin` reports `opencode-providers-proxy` with `state.status === "active"`. Repeat for the OpenCode versions you claim to support.
- CI (`.github/workflows/ci.yml`) runs `tsc --noEmit` and `bun test` — keep both green. Also run E2E manually on real OpenCode when touching routing, tunnel, OAuth wrapper, config schema, or lifecycle code.

## 7. Documentation sync

Any user-visible change to `options` (`kind` values, defaults, OAuth behavior, `oauthHosts`, `forceHttpTransport`) or to OpenAI endpoint coverage must update **all** of these together in the same commit:

1. `README.md` (snippets, tables, coverage matrix).
2. `docs/agent-install.md` (install runbook for AI agents).
3. `test/config.test.ts` and `test/plugin.test.ts` (validation and default behavior).
4. `test/e2e-opencode.ts` (real-binary verification of changed defaults).
5. This `AGENTS.md` if any invariant or platform assumption changes.
