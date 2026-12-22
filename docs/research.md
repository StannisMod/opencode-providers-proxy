# Исследование: сетевой прокси per-provider в OpenCode V2 и ChatGPT (снимок на 2026-12-22)

Документ фиксирует, какие существующие плагины и механизмы были изучены и **измерены**, прежде чем выбрать архитектуру `opencode-providers-proxy`. Все числовые результаты ниже получены прогонами на тестовых стендах, а не предположениями.

## 1. Условия среды, на которой проводились измерения

- Хост Linux x86_64.
- В `PATH` первым находился `~/.opencode/bin/opencode` — OpenCode **`2.2.2`**.
- Реально запущенный общий сервис (`opencode api get /api/info`) — **`2.6.6`** (`opencode-cli serve --service`, запущен Rune Desktop). `/usr/bin/opencode` оказался не CLI, а лаунчером десктопного приложения Rune (`opencode-rune`).
- Встроенный в бинарники OpenCode Bun — **`1.4.4`** (проверено запуском с `BUN_BE_BUN=1 <binary> -e 'console.log(Bun.version)'`).
- Прямая доступность с хоста в момент проверки: `api.openai.com/v1/models` → 401, `chatgpt.com` → 200, `auth.openai.com` → 200 (без прокси).

## 2. Существующие плагины и почему они не закрывают задачу полностью

### 2.1. `opencode-proxy-v2` (Romera14, npm `3.0.0`, GitHub, MIT)

- Механизм: `model.request` переписывает `event.baseURL` на локальный TCP-релей на `127.0.0.1`, который туннелирует запросы через HTTP `CONNECT` / HTTPS / SOCKS5 / SOCKS4.
- **Измерения:**
  - Его штатный `test/run.sh` прогнан нами на OpenCode `2.6.6` и `2.2.2`: **19/19 passed** на обеих версиях (HTTP proxy, auth, HTTPS proxy, SOCKS5+auth, SOCKS4, default fallback, изоляция провайдера).
  - В нашем «двухпортовом» HTTPS-тесте с путём `/backend-api/codex` и `encoding: "zstd"` пропустил через прокси 100% модельных запросов (0 на прямом порту), включая WebSocket `Upgrade` при дефолтном транспорте OpenAI и запрос заголовка сессии (`title`). `NO_PROXY` его не обходит.
  - С фиктивным валидным по сроку OAuth-токеном (`chatgpt-browser`) реальные обращения к `chatgpt.com:443` прошли через его прокси и получили настоящий `401` от ChatGPT.
- **Чего не хватает для «проксировать только ChatGPT полностью»:**
  - OAuth (`auth.openai.com` refresh) **идёт напрямую мимо прокси** — измерено отдельным прогоном с просроченным фиктивным токеном: `proxy CONNECTs: []`, при этом реальный `auth.openai.com` вернул `401` на прямое соединение.
  - Правила читаются только из `~/.config/opencode/proxy.json` (не из `options` плагина).
  - При `event.baseURL === undefined` хук пишет в лог `cannot route ... has no baseURL` и **возвращается без переписи — запрос идёт напрямую (fail-open)**.
  - `package.json` заявляет `peerDependencies: "@opencode/plugin >=2.4.0"` (хотя фактически работает и на `2.2.2`).

### 2.2. `opencode-proxy-provider` (LystranG, npm `0.1.0`, GitHub, MIT)

- Механизм: V2-хук `http.request` с выставлением `event.response` (шорткат сети в ядре) + Bun `fetch(request.clone(), { proxy: { url, headers, respectNoProxy }, timeout: false })`, плюс принудительный `transport: "http"` через `provider.transform`. Peer: `@opencode/plugin >=2.5.0`.
- **Измерения на OpenCode `2.6.6`:**
  - На HTTP-цели: провайдер с прокси пошёл через прокси (включая второй запрос `title`), соседний провайдер — напрямую, `proxy_hits` у соседнего = 0.
  - На HTTPS-цели с `/backend-api/codex` и `zstd`: модельные POST ушли через прокси (0 прямых попаданий), `forceHttpTransport` переключил OpenAI с дефолтного WebSocket на HTTP. Несколько запросов переиспользовали один TCP-туннель (keep-alive Bun).
- **Риски:**
  - Не поддерживает SOCKS5.
  - Передаёт `proxy` **объектом** в Bun — см. раздел 3, такой вариант в ряде вызовов молча идёт напрямую (проверено на GET без `respectNoProxy`/`headers` в исходных экспериментах: `viaProxy: 0`, статус 401 от настоящего OpenAI напрямую).
  - На OpenCode `2.2.2` в ядре нет шортката `event.response` (проверено по исходникам тега `v2.2.2` и типам `SessionHttpRequest`): плагин выполнил бы свой `fetch` через прокси, а затем ядро выполнило бы оригинальный запрос **напрямую** (двойная отправка и утечка). На живом `2.2.2` этот плагин нами не запускался (предсказание по коду ядра).
  - OAuth вне сессии также идёт мимо прокси.

### 2.3. Остальные пакеты

| Пакет | Что выяснено при чтении кода / метаданных |
| --- | --- |
| `opencode-provider-proxy` (`0.1.0`, не путать с `opencode-proxy-provider`!) | Русскоязычный README, `options.proxies` + `options.providers`. Переписывает `settings.baseURL` на локальный gateway. Для HTTPS через прокси использует `openssl s_client` субпроцесс (по README), HTTPS через SOCKS5 не поддерживает. README говорит «не опубликован в npm» и содержит `github.com/<owner>/...`, хотя пакет опубликован в npm (GPL-3.0). |
| `opencode-proxy` (`2.0.5`, реальный репо `Chongyao/opencode-proxy`, в `package.json` repository — `yourusername`) | V1-плагин (`plugin` в конфиге, `@opencode-ai/plugin`). Патчит `globalThis.fetch`, ищет провайдера по подстроке в URL; для `openai` заданы только `api.openai.com` и `openai.azure.com` — **`chatgpt.com` не попадает**. На V2 модельный трафик не проходит через глобальный `fetch` вовсе. |
| `opencode-openai-oauth-proxy` (`0.2.1`, `alexandru/...`) | V1-плагин (`@opencode-ai/plugin` v1). Покрывает OAuth и Codex API, но `routeMap` переписывает префиксы URL `https://auth.openai.com/` и `https://chatgpt.com/backend-api/` на **URL зеркала/обратного прокси** (prefix-based reverse proxy), а не использует forward-прокси (`http://host:port`, `socks5://...`). |
| `opencode-fetch-proxy` (`1.0.25`) | Патчит `globalThis.fetch`; сам README пишет «Verified against @opencode-ai/plugin 1.18/1.19 (V1) and OpenCode 1.19 desktop sidecar which runs on Node». На V2/Bun модельный трафик минует его обёртку. |
| `@jaquesyang/opencode-model-proxy-router` (`0.0.2`) | V1-функция-плагин, оборачивает `globalThis.fetch` и матчит по `baseURL`/модели. Та же проблема V2: модельный трафик не идёт через глобальный `fetch`. |
| `@keeveeg/opencode-wireguard-proxy` (`0.2.2`) | Патчит `globalThis.fetch` по списку хостов и поднимает дочерний `wireproxy` для WireGuard/AmneziaWG. Не per-provider V2, зависит от внешнего бинарника. |
| `opencode-free-proxy-router` (`1.10.1`) | Аккуратный V2-плагин с loopback-мостом и Bun `proxy` строкой, но маршрутизирует **только `*-free` модели OpenCode Zen** (при 429 или в `alwaysOnProxy` режиме) — специализированная задача. |
| `@intisy-ai/opencode-proxy`, `opencode-llm-proxy`, `CLIProxyAPI`, `9router` и т.п. | Это LLM API-шлюзы/роутеры моделей (OpenAI/Anthropic-совместимые эндпоинты, fallback провайдеров), а не сетевые forward-прокси провайдеров. |

### 2.4. Штатный конфиг и апстрим

- Документация [Network](https://opencode.ai/docs/network/) описывает только глобальные для процесса `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` (и `settings.tls` для клиентских сертификатов). Штатного `settings.proxy` в `2.6.6` нет.
- PR [anomalyco/opencode#73390](https://github.com/anomalyco/opencode/pull/73390) (`feat(core): support per-provider proxy setting`, открыт, создан 2026-12-19) добавляет `settings.proxy` (`http(s)://`) в `Provider.Settings` + `CurrentProxy` для модельных запросов и gateway discovery. В описании PR прямо указано: **WebSocket-транспорт не использует эту настройку**, а `tls` + `proxy` вместе сбрасывают `proxy`. Помимо этого OAuth-запросы (`chatgpt.ts` / `openai.ts` через глобальный `fetch` и `jose`) в этот PR не входят.
- Issues: [#24981](https://github.com/anomalyco/opencode/issues/24981) (открыт — явный прокси в конфиге), [#70015](https://github.com/anomalyco/opencode/issues/70015) (открыт — разбор покрытия ChatGPT OAuth прокси: exchange/refresh/revoke идут через глобальный `fetch`, JWKS через `jose.createRemoteJWKSet`).

## 3. Измерения сетевого стека Bun 1.4.4

Все тесты ниже делались с локальным HTTP `CONNECT`-прокси, пишущим фактические `CONNECT authority` и заголовок `Proxy-Authorization`. Запросы шли к **настоящим** `api.openai.com` / `chatgpt.com` (ответ `401` от настоящего сервера означает, что TLS и HTTP прошли через туннель).

1. **Строковый `proxy` (`proxy: "http://..."`)** работает на HTTPS GET и POST, включая авторизацию: при `proxy: "http://alice:s3cr3t@127.0.0.1:..."` на прокси пришёл `CONNECT api.openai.com:443` с `Proxy-Authorization: Basic ...` (base64 от `alice:s3cr3t`). Ответ настоящего OpenAI `401`.
2. **`NO_PROXY` перебивает явный строковый `proxy`.** В свежем процессе с `NO_PROXY=api.openai.com` и `no_proxy=api.openai.com` запрос с `proxy: purl` ушёл **напрямую** (`viaProxy=0`, `STATUS=401`).
   - Синхронное удаление `process.env.NO_PROXY` и `process.env.no_proxy` перед синхронным вызовом `fetch(...)` с **немедленным восстановлением в `finally` (до первого `await`)** вернуло запрос в туннель (`viaProxy=1`, `STATUS=401`). Именно этот приём использует и PR #73390.
3. **Объектный `proxy` (`{ url, respectNoProxy, headers }`) нестабилен в Bun 1.4.4:**
   - в одних прогонах `{ url, respectNoProxy: false }` шёл через туннель (`viaProxy=1` даже при `NO_PROXY=target`),
   - в других (например `fetch(RequestGET.clone(), { proxy: { url, respectNoProxy: false } })` в том же скрипте, где POST с `zstd` шёл через прокси) запрос уходил напрямую (`viaProxy=0`). Для плагина, цель которого «не пускать трафик мимо прокси», такое поведение неприемлемо.
4. **Модельный трафик V2 минует обёртку `globalThis.fetch`.** В изолированном сервере `2.6.6` с плагином-логгером `globalThis.fetch` и `opencode-proxy-v2` для `openai`:
   - при валидном по сроку фиктивном OAuth-токене на прокси пришли `CONNECT chatgpt.com:443` (3 шт.), от реального ChatGPT получен `401`, а лог обёртки `globalThis.fetch` содержал **0** модельных вызовов (`[]` вне `opencode.ai`);
   - при истёкшем токене лог обёртки содержал `https://auth.openai.com/oauth/token` — то есть OAuth идёт через глобальный `fetch`, а модель — через отдельный Effect HTTP-клиент.

## 4. Почему выбрана итоговая архитектура

1. **Один транспорт для всего проксируемого трафика — локальный TCP-релей.** Он не вызывает Bun `fetch({ proxy })` для внешних запросов вообще, поэтому невосприимчив к багам объектного `proxy`, `NO_PROXY` и глобального `HTTP_PROXY` сервиса.
2. **Модели через `model.request` (`event.baseURL`).** Поле и механизм присутствуют и в `2.2.2`, и в `2.6.6` (проверено тестами `10/10` на обеих версиях). Побайтовая пересылка HTTP/1.1 и WebSocket `Upgrade` сохраняет `zstd` и SSE без перепаковки, а сжатые/бинарные ответы проходят вместе с исходными `content-encoding` заголовками (не нужна ручная очистка заголовков, как при проксировании через `fetch` с авто-декомпрессией).
3. **Fail-closed.** Мы убрали тихий возврат `return` при неизвестном `baseURL` (в отличие от `opencode-proxy-v2`) и делаем невалидные правила фатальными для загрузки плагина. Негативный контроль показал: когда прокси отклоняет `CONNECT chatgpt.com:443`, OpenCode повторяет попытки через прокси и ни разу не получает ответ напрямую от `chatgpt.com`.
4. **OAuth по умолчанию, одним правилом с `kind`.** Опытные прогоны подтвердили, что при истёкшем токене OAuth уходит напрямую мимо модельных плагинов, а обёртка `globalThis.fetch` с матчингом точного хоста `auth.openai.com` закрывает и refresh, и device-code логин (получен настоящий HTTP 200 от `auth.openai.com` с выдачей кода устройства через прокси).
