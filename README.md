# opencode-providers-proxy

An **OpenCode V2** plugin that routes traffic from **only the providers you choose** through their own assigned proxies (HTTP/HTTPS proxies and SOCKS). All other providers and internal OpenCode requests keep connecting as usual.

- **By default, everything server-side belonging to a proxied provider goes through its proxy:** model requests **and** OAuth (device-code start and polling, authorization-code exchange, token refresh, revocation, and JWKS). There is no separate OAuth toggle to turn on.
- **Proxy type is always explicit** via a required `kind` field in each rule — the plugin never guesses the proxy type from the URL scheme.
- **Fail-closed:** invalid rules, an unknown `baseURL`, or an unreachable proxy never turn into a silent direct connection.
- **No build step and zero runtime dependencies:** OpenCode loads the TypeScript sources directly.

## Quick start (for ChatGPT)

Add the plugin to the **`plugins`** array (plural — OpenCode V2 format) in global `~/.config/opencode/opencode.json(c)` or in a project `opencode.json(c)`. **Keep your existing `plugins` entries** — simply append this plugin object to the array:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:StannisMod/opencode-providers-proxy",
      "options": {
        "proxies": {
          // Only ChatGPT / OpenAI goes through this proxy (models + OAuth):
          "openai": { "kind": "http", "url": "http://127.0.0.1:7890" }
        }
      }
    }
  ]
}
```

Saving the file reloads plugins live. To force a full reload, use `/reload` (restarting the app is normally not needed).

### `package` source options

OpenCode V2 accepts npm-compatible Git package specifications:

| `package` value | Update behavior (per [OpenCode docs](https://opencode.ai/docs/plugins/)) |
| --- | --- |
| `"github:StannisMod/opencode-providers-proxy"` | Uses the snapshot of the default branch at install time; does not self-update — run `opencode plugin update` manually. |
| `"github:StannisMod/opencode-providers-proxy#main"` | Follows the `main` branch: checks for updates at startup and every 24 hours and reloads the plugin (if the new version fails to load, the previous working version stays active). |
| `"github:StannisMod/opencode-providers-proxy#<tag>"` or `"…#<full commit sha>"` | Hard-pinned version (never self-updates). |
| `"/path/to/local/clone/opencode-providers-proxy"` | A local clone/directory (handy for development and local tweaks). |

You can also install the package with the official CLI:

```bash
opencode plugin add github:StannisMod/opencode-providers-proxy
```

**Important:** `opencode plugin add` writes a plain string entry (`"github:..."`) into `opencode.json` **without `options`**. Without `options.proxies` the plugin intentionally stays inactive (fail-safe, so it never reroutes traffic unexpectedly). After running `plugin add`, replace that string entry with the `{ "package": "github:StannisMod/opencode-providers-proxy", "options": { ... } }` object shown above.

## Keeping proxy passwords out of the config file (`{env:...}`)

OpenCode substitutes `{env:VAR}` into config strings, including plugin `options` (verified by running it). If your proxy URL contains a username and password, pass it through an environment variable instead of storing the secret in `opencode.json`:

```jsonc
"openai": { "kind": "http", "url": "{env:CHATGPT_PROXY_URL}" }
```

Set `CHATGPT_PROXY_URL='http://user:p%40ss@host:port'` in the environment of the **OpenCode server process**. If you use a shared background OpenCode service (managed service), shell environment variables do not affect an already running service — use the official managed environment mechanism:

```bash
opencode service set env CHATGPT_PROXY_URL 'http://user:p%40ss@host:port'
opencode service start
```

(Note that `service set env` restarts the background service. In `--standalone` mode, `export CHATGPT_PROXY_URL=...` in the same shell before launching OpenCode is enough.)

## Rule format (`kind` + `url`)

Each rule is an **object with a required `kind`**. Strings (`"openai": "http://..."`) are rejected. If `kind` is missing or the `url` scheme contradicts `kind`, the plugin fails to load with a clear error and **never falls back to a direct connection**.

| `kind` | Proxy protocol | Allowed `url` schemes (if specified) | Default scheme when `url` has no `://` |
| --- | --- | --- | --- |
| `"http"` | HTTP forward proxy (`CONNECT` tunneling; TLS to the target site is always end-to-end and verified) | `http://` or `https://` (`https://` means a TLS connection to the proxy itself) | `http://` |
| `"socks"` | **SOCKS5** (target hostname is sent to the proxy — remote DNS, no local DNS leak) | `socks5://` or `socks://` | `socks5://` |
| `"socks5"` | Alias for `kind: "socks"` (SOCKS5) | `socks5://` or `socks://` | `socks5://` |
| `"socks4"` | SOCKS4 (target is resolved locally — inherent to SOCKS4) | `socks4://` | `socks4://` |
| `"direct"` | Explicit direct connection without proxy (omit `url`); overrides `default` for this provider | — | — |

Examples of valid rules:

- `{ "kind": "http", "url": "127.0.0.1:7890" }` → expands to `http://`.
- `{ "kind": "socks", "url": "127.0.0.1:1080" }` → expands to `socks5://`.
- `{ "kind": "http", "url": "https://corp-proxy.example:8443" }` → TLS to the proxy, then `CONNECT`.
- Load-time errors: `{ "kind": "socks", "url": "http://127.0.0.1:7890" }`, `{ "kind": "http", "url": "socks5://127.0.0.1:1080" }`, `{ "url": "http://127.0.0.1:7890" }`.

Default ports when omitted in `url`: `80` (`http://`), `443` (`https://`), `1080` (SOCKS).

### Different providers, different proxies and types

```jsonc
{
  "plugins": [
    {
      "package": "github:StannisMod/opencode-providers-proxy",
      "options": {
        "proxies": {
          "openai": { "kind": "http", "url": "http://127.0.0.1:7890" },
          "anthropic": { "kind": "socks", "url": "socks5://user:pass@127.0.0.1:1080" },
          "google": { "kind": "direct" },
          // Optional fallback for all remaining providers (without it, others connect directly):
          // "default": { "kind": "http", "url": "http://127.0.0.1:7890" }
        }
      }
    }
  ]
}
```

The key in `proxies` is the **OpenCode `providerID`** (the prefix of `openai/...`, `anthropic/...`, or your custom key under `providers` in `opencode.json`), not the model family. If you use GPT models through OpenRouter, assign the proxy to `"openrouter"`, not `"openai"`.

## Top-level options (`options`)

| Option | Type / default | Description |
| --- | --- | --- |
| `proxies` (alias `providers`) | rule object, default `{}` | Map of `providerID -> { kind, url }` or `{ kind: "direct" }`. Supports `"default"` / `"*"` keys. Until at least one non-direct rule exists, the plugin is completely inactive. |
| `oauthHosts` | `{ "openai": ["auth.openai.com"] }` | **Only the list of OAuth hostnames**, not an on/off switch. OAuth proxying is always on by default. Change it only to customize the host list or pass an empty array `[]` to explicitly opt a provider out of OAuth proxying. |
| `forceHttpTransport` | `boolean`, default `false` | Forces `settings.transport = "http"` on proxied providers. Usually unnecessary: the tunnel carries both WebSocket and HTTP. |
| `connectTimeoutMs` | number, default `15000` | Timeout for TCP connect to the proxy, proxy handshake, and TLS to the upstream (100–300000 ms). |
| `debug` | `boolean`, default `false` | Writes routing decisions to the server log without passwords or tokens. |

## What goes through the proxy for ChatGPT

| Traffic | Via proxy? |
| --- | --- |
| Main model requests (`primary`), session title (`title`), compaction, `generate` | **Yes** (`providerID: "openai"`) |
| Both ChatGPT sign-in methods: Codex browser/device (`chatgpt.com/backend-api/codex`) and modern Sign in with ChatGPT (`chatgpt-token-sharing`, `api.openai.com/v1`) | **Yes** |
| OpenAI WebSocket transport and HTTP fallback | **Yes** (WS `Upgrade` travels inside the proxy tunnel) |
| `zstd` bodies and SSE streaming responses | **Yes**, byte-for-byte without re-encoding |
| Device-code login start, polling, code exchange, refresh, revoke, and JWKS on `auth.openai.com` | **Yes, by default** |
| The sign-in page opened in your browser (`https://auth.openai.com/...`) | No — depends on your browser's network/proxy |
| Background model list fetch `GET api.openai.com/v1/models` for `chatgpt-token-sharing` (via core's shared `HttpClient` before sessions) | **No** — if unreachable, core falls back to cached/`models.dev` model lists |
| Shared `models.dev` catalog, plugin downloads, `webfetch` | No — those are shared OpenCode calls, not provider traffic |
| Image generation (`gpt-image-*` via media APIs), realtime voice | **Not tested** — these paths may bypass the session `model.request` hook |

## How it works (in brief)

1. **Models:** `ctx.session.hook("model.request")` rewrites the standard `event.baseURL` field for configured `providerID`s to a local HTTP/1.1 relay bound to `127.0.0.1` (ephemeral port, random per-process route token prefix). The relay opens a tunnel through the configured proxy (HTTP `CONNECT`, TLS to proxy + `CONNECT`, SOCKS5, SOCKS4), establishes TLS over that tunnel to the real provider host with SNI and certificate verification, and forwards HTTP/1.1 (or WebSocket `Upgrade`) byte-for-byte.
2. **OAuth:** a scoped wrapper around `globalThis.fetch` matches **only exact hostnames** from `oauthHosts` (`auth.openai.com` for OpenAI) and rewrites matching request URLs to the same relay. Every other `globalThis.fetch` call is passed to the original function untouched.

Why not `fetch({ proxy })` or a simple global `fetch` patch — see measured results on Bun 1.4.4 and core source findings in [`docs/research.md`](./docs/research.md).

## Fail-closed and security properties

- **Invalid configuration = plugin fails to load** with a clear error, never a direct connection.
- **Unknown `baseURL` on a proxied provider:** the hook throws (except `openai`, which has a known default of `https://api.openai.com/v1`).
- **Proxy unreachable / rejecting requests:** the relay returns HTTP `502` (`type: "proxy_error"`). OpenCode's built-in retry logic retries the same proxied route — never direct.
- **`NO_PROXY` does not bypass routing** (tested with the target IP in `NO_PROXY` and with `auth.openai.com` in `NO_PROXY` for OAuth).
- **Proxy credentials never leak to the provider:** `Proxy-Authorization` is set only on the proxy `CONNECT` handshake and stripped from headers forwarded upstream. Passwords never appear in `debug` logs.
- **Multi-location and hot-reload safe:** the relay and `fetch` wrapper are shared per server process with refcounting (`Symbol.for` on `globalThis`). On plugin reload, old active streams get a grace period (up to 30 s) instead of being cut mid-response; `globalThis.fetch` is restored only after the last plugin instance unloads.
- **Compatibility:** tested on OpenCode **`2.2.2`** and **`2.6.6`** (server parts). The `opencode` binary on `PATH` and a running background server may be different versions — check the active server version with `opencode api get /api/info`.

## How to verify it locally

1. Temporarily set `"debug": true` in plugin `options`.
2. Send a message to a ChatGPT model (`openai/...`), then to any other model.
3. Check the server log (`~/.local/share/opencode/log/opencode.log`):
   - for `openai` you should see lines like `[opencode-providers-proxy] openai (primary) via ...` (and `(title)`);
   - no such lines should appear for other providers.
4. In your proxy's own log/dashboard, ChatGPT usage should show `chatgpt.com:443` (or `api.openai.com:443` for token-sharing) and `auth.openai.com:443`, while traffic to other providers should produce no entries.
5. To disable without deleting configuration, add `"-opencode-providers-proxy"` later in the `plugins` array (per [V2 plugin control rules](https://opencode.ai/docs/plugins/#control)).

## Documentation and development

- [`AGENTS.md`](./AGENTS.md) — rules and invariants for AI agents working on this repository (architecture, verified core/Bun facts, test commands, and test isolation rules).
- [`docs/agent-install.md`](./docs/agent-install.md) — step-by-step runbook for an AI agent installing and configuring the plugin for a user (merging config without losing other plugins, verification, rollback, error diagnostics).
- [`docs/research.md`](./docs/research.md) — findings from auditing existing plugins, the upstream `settings.proxy` PR, and the Bun/OpenCode experiments behind this architecture.

## Tests

```bash
bun install
bun run typecheck   # tsc --noEmit
bun test            # unit tests (no external LLM calls)
bun test/e2e-opencode.ts /path/to/opencode "label"   # E2E inside real OpenCode (requires openssl)
```

The E2E harness requires `openssl` and a network interface with a non-loopback IPv4 address (so bypassing a proxy physically lands on a different listener port). It creates isolated `XDG_*` temp directories under `os.tmpdir()`, uses only fake tokens, removes `BUN_BE_BUN` from child OpenCode environments, and cleans up spawned processes and temp files.

If `bun` is not installed standalone, you can use the Bun runtime embedded in an OpenCode binary via `BUN_BE_BUN=1`:

```bash
BUN_BE_BUN=1 opencode x tsc --noEmit
BUN_BE_BUN=1 opencode test
BUN_BE_BUN=1 opencode test/e2e-opencode.ts "$(command -v opencode)" local-opencode
```

## Credits and license

MIT ([`LICENSE`](./LICENSE)). The `baseURL` rewrite in `model.request` plus a local TCP relay pattern is also used by the MIT-licensed [`Romera14/opencode-proxy-v2`](https://github.com/Romera14/opencode-proxy-v2). This plugin extends that approach with explicit `kind` in `options`, fail-closed behavior, handshake timeouts, and default-on proxying of all server-side provider OAuth traffic.
