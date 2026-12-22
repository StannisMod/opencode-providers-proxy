# Runbook for AI agents: installing and configuring `opencode-providers-proxy` for a user

This document is a step-by-step runbook for an AI agent (OpenCode, Claude Code, Codex, etc.) asked by a user to install this plugin. Its goal: **safely route only the requested providers through a proxy without breaking the user's existing plugins or configuration**.

Repository: `https://github.com/StannisMod/opencode-providers-proxy`.

---

## 0. Hard safety rules

1. **Never overwrite the whole `opencode.json` or its `plugins` array.** Read the current file first, and preserve every existing key and every existing `plugins` entry (`mcp`, `providers`, `permissions`, other plugins such as `opencode-wakelock`, etc.).
2. Use **`plugins`** (plural — OpenCode V2 format), not the retired V1 `plugin` field. If a config unexpectedly contains `plugin` (V1), tell the user and do not silently mix formats.
3. **Do not set global `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` on the OpenCode service environment** for this task — doing so would reroute the entire process (all providers, MCP, webfetch). Per-provider isolation is the whole point of this plugin.
4. **Never print proxy passwords in logs or replies.** If the proxy requires credentials, prefer passing the URL via `{env:VAR}` (section 3.2). Do not echo temporary server passwords or third-party tokens.
5. **Do not edit the global `opencode.json` without the user's explicit consent** for the target scope (global `~/.config/opencode/opencode.json(c)` vs project-local). If the user did not specify scope, ask whether they want it for all projects or only the current one.

---

## 1. Environment preflight (read-only)

1. Confirm the user is on **OpenCode V2**:
   ```bash
   opencode --version
   opencode api get /api/info
   ```
   - `opencode api get /api/info` returns the version of the **actually running background server** (`"version":"2.6.6"`, etc.).
   - `opencode --version` shows the version of the **binary on `PATH`**. They can differ (for example, an older `~/.opencode/bin/opencode` at `2.2.2` while the running server is `2.6.6`). This plugin is tested on both `2.2.2` and `2.6.6`.
   - On Linux, you can inspect running server processes without touching them via `ps -eo pid,args | grep 'opencode.*serve'` (do not kill anything).

2. Locate the active configuration file:
   - global: `$XDG_CONFIG_HOME/opencode/opencode.json(c)` (usually `~/.config/opencode/opencode.json` or `opencode.jsonc`);
   - project-local: `opencode.json(c)` or `.opencode/opencode.json(c)` in the project root.
   - Per OpenCode V2 docs, `plugins` arrays from applicable config files are merged (lowest to highest precedence), so putting the plugin in the global config is enough to cover all projects.

---

## 2. Collect proxy parameters from the user

Never invent a proxy address. If the user has not provided it, ask for:

1. **Provider(s):** which `providerID`s should use the proxy (`"openai"` for ChatGPT, `"anthropic"`, `"openrouter"`, etc.). The key is the OpenCode `providerID`, not a model name.
2. **Type (`kind`):**
   - `"http"` — HTTP proxy (`CONNECT` tunneling); also correct for HTTPS upstreams (including `https://chatgpt.com`).
   - `"socks"` — SOCKS5 proxy (recommended for SOCKS because target DNS resolution happens on the proxy side).
3. **Host and port** (or full URL). The `url` scheme must match `kind`:
   - `kind: "http"` → `http://...` or `https://...` (if the proxy itself uses TLS).
   - `kind: "socks"` → `socks5://...` or bare `host:port`.
   - Do not mix them: `{ "kind": "socks", "url": "http://..." }` is rejected on purpose.
4. **Proxy authentication:** if username/password are required, agree with the user whether to put credentials directly in `url` (percent-encode special characters, e.g. `@` → `%40`) or store the full URL in an environment variable (section 3.2).

---

## 3. Adding the entry to `opencode.json`

### 3.1. Basic variant (no proxy credentials)

Read the existing JSON/JSONC. Append **one** plugin object to `plugins` (if an entry for this same `package` already exists, update its `options` rather than adding a duplicate):

```jsonc
{
  "plugins": [
    // ...keep all of the user's existing plugins untouched...
    {
      "package": "github:StannisMod/opencode-providers-proxy",
      "options": {
        "proxies": {
          "openai": { "kind": "http", "url": "http://127.0.0.1:7890" }
        }
      }
    }
  ]
}
```

If the user wants automatic updates from `main`, use `"package": "github:StannisMod/opencode-providers-proxy#main"` (OpenCode checks branch updates at startup and every 24 hours). For reproducible setups, pin a tag or full commit SHA (`#<sha>`).

**Why an object with `options` is required:** running only `opencode plugin add github:StannisMod/opencode-providers-proxy` writes a string entry without `options` into `plugins`. With empty `proxies` the plugin is **inactive** (intentional fail-safe). If you used `plugin add`, replace that string entry with `{ "package": ..., "options": { ... } }` afterwards.

### 3.2. Proxies with credentials — via `{env:VAR}`

OpenCode expands `{env:VAR}` inside plugin `options` (verified). Write:

```jsonc
"openai": { "kind": "socks", "url": "{env:CHATGPT_PROXY_URL}" }
```

And set the variable in the **OpenCode server environment**:

- If the user runs a shared background service (Rune Desktop / managed service):
  ```bash
  opencode service set env CHATGPT_PROXY_URL 'socks5://user:percent%40encodedPass@host:1080'
  opencode service start
  ```
  Note: `service set env` stops the current service and `service start` starts it again — warn the user that active connections to this local service will reconnect.
- If the user runs OpenCode in the foreground (`--standalone` / `opencode serve`): `export CHATGPT_PROXY_URL=...` before launching the process is sufficient.

---

## 4. Post-save verification

Do not restart the service unless needed: OpenCode applies changes from watched config files live (or the user can run `/reload`). Verify that the plugin is active and routing only the intended provider:

1. Temporarily set `"debug": true` in plugin `options` (offer to remove it after verification).
2. Check active plugins through the read-only API (or ask the user to check `/plugins` or the log):
   ```bash
   opencode api get /api/plugin
   ```
   Find the item with `id == "opencode-providers-proxy"` and `state.status == "active"`. If `state.status == "failed"`, read the error in `state` and the server log (see the troubleshooting table below).
3. Ask the user to send a short prompt with the target provider's model (`openai/...`), then with a different provider's model, and inspect the server log (`~/.local/share/opencode/log/opencode.log` — do not print unrelated tokens from logs):
   - `[opencode-providers-proxy] openai (primary) via ...` lines confirm routing;
   - in the proxy's own log, ChatGPT traffic should show `CONNECT chatgpt.com:443` (or `api.openai.com:443` for token-sharing) and `auth.openai.com:443`, while other providers' hosts must not appear there.
4. To verify OAuth routing, start `/connect` → OpenAI (or let a scheduled token refresh happen): connections to `auth.openai.com:443` should also traverse the proxy by default. Remember that the browser sign-in page itself is opened by **the user's browser**, whose network depends on the browser's proxy settings.

---

## 5. Rollback

Either option (with the user's consent):

- **Disable temporarily while keeping settings:** append `"-opencode-providers-proxy"` to the `plugins` array (in V2, a `-` prefix disables the plugin with that ID).
- **Remove completely:** remove this plugin's entry from `plugins` (and optionally run `opencode plugin remove github:StannisMod/opencode-providers-proxy`).

---

## 6. Common errors and how to handle them

| Message / symptom | Cause | What the agent should do |
| --- | --- | --- |
| `rule for ... must be an object with explicit "kind"` | A string was passed in `proxies` instead of an object | Wrap it as `{ "kind": "http" \| "socks", "url": "..." }`. Strings are rejected on purpose. |
| `requires explicit "kind"` | `kind` is missing in the rule object | Add an explicit `kind` (`"http"` or `"socks"`). Do not bypass validation. |
| `conflicts with URL scheme` | `url` scheme does not match `kind` (e.g. `kind: "socks"` with `http://...`) | Fix the URL scheme to match `kind`, or agree on a different `kind` with the user. |
| Plugin `state.status` is `failed` right after save | `parseOptions` rejected an invalid configuration (fail-closed) | Read the error text in `state`/log and fix the rule. Never "work around" it by letting traffic go direct. |
| `Upstream proxy connect failed (...)` or HTTP 502 while OpenCode keeps retrying | Proxy is unreachable, port closed, wrong proxy username/password (proxy answers 407), or proxy refuses `CONNECT` | Test proxy reachability from the user's machine (`curl -x 'http://user:pass@host:port' -I https://api.openai.com/v1/models` — expect `401` from OpenAI when the tunnel works, `407` for bad proxy auth). Do not disable the plugin to "test" in the same session without asking the user. |
| `refusing direct fallback for provider ...` | Provider has no resolvable `baseURL` and is not `openai` | Configure `settings.baseURL` for that provider or check that the provider ID is spelled correctly. |
| Provider is not routed (no `debug` lines in log) | Wrong `providerID` key in `proxies` (e.g. `chatgpt` instead of `openai`), or plugin was configured only in another project's `opencode.json` while the session is in a different project | Check the exact `providerID` from the model reference (`providerID/model`), and move settings to global config or to the current project's config. |
| OAuth still goes direct | User set `oauthHosts: { "openai": [] }` or `{ kind: "direct" }` | Remove the `oauthHosts` override (by default `auth.openai.com` is proxied automatically). Also confirm the user isn't talking about the browser page. |
| Browser sign-in page to ChatGPT won't open without a proxy | Browser does not use the plugin's proxy | Configure a system/browser proxy for the sign-in window, or use `chatgpt-headless` (device code): server-side device-flow calls go through the plugin, and the user only needs a browser with access to OpenAI to enter the code. |
