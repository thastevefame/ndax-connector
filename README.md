# NDAX Trading Connector — MarketPulse® (Fame Software)

Small Node.js service that lets MarketPulse trade crypto on **NDAX**
(Canadian exchange, CAD markets). Plain Node, no framework, no
dependencies — it uses the built-in `fetch` and `node:crypto`.

> **SIMULATION (PAPER) BY DEFAULT — NO LIVE TRADING, NO REAL MONEY.**
> NDAX has **no sandbox / test environment**, so paper mode does NOT talk
> to a remote paper host the way the Alpaca connector does. Paper mode runs
> on a **local in-memory ledger** (`src/paper.js`) and makes **zero
> network calls**. A live order can only leave this process if the live
> path is explicitly unlocked — which requires BOTH a code change
> (`LIVE_UNLOCK_IN_CODE = true` in `src/config.js`) **and**
> `NDAX_ALLOW_LIVE=true`. An env flag alone can never enable live.
> It can never happen by default, by typo, or by a missing env var.
>
> **TOUT MANUEL par défaut — mode auto ENCLENCHABLE (décision de Steve,
> 27 nov. 2026).** Auto trading (OMEGA AI) exists but it is **désactivé
> par défaut** : le serveur démarre toujours avec l'auto sur OFF, et on
> l'allume / l'éteint à tout moment avec les endpoints `POST /auto/enable`
> et `POST /auto/disable` (ou le futur interrupteur dans l'app
> MarketPulse). Éteindre prend effet immédiatement : aucun nouvel ordre
> auto après l'extinction, et une évaluation en cours est annulée avant
> tout appel au courtier. Les ordres manuels ne sont jamais affectés par
> l'interrupteur (seul le `KILL_SWITCH` les bloque).

## What it does

| Area | Details |
|---|---|
| Balances | Simulated ledger in paper mode (`GET /account`); live `GetAccountPositions` in live mode — the harmless first live proof |
| Positions | Simulated holdings in paper mode (`GET /positions`); live positions in live mode |
| Orders | Paper orders recorded in the local ledger; live orders via NDAX `SendOrder` (double-locked) |
| Modes | **Manual** (default) and **Auto** (OMEGA AI, switchable — OFF by default, toggled via `POST /auto/enable` / `POST /auto/disable`) |
| Guardrails | Min. confidence 75, max 10% of portfolio per symbol, daily-loss kill at −2%, global `KILL_SWITCH` (same policy as the Alpaca connector) |
| Logging | Every order decision logged to stdout as one JSON line (symbol, side, qty, confidence, allowed/block reason, executionMode). **Credentials are never logged.** |

MarketPulse assets covered: crypto quoted in CAD (`BTC` → `BTCCAD`,
`ETH` → `ETHCAD`, …). NDAX is crypto-only; stocks are a separate
track (IBKR, not this connector).

## NDAX API facts (verified 28 nov. 2026)

Source: official reference v3.3 (AlphaPoint), https://apidoc.ndax.io/,
plus CCXT's `ndax` implementation (verified Sept 2026, CCXT v4.5.94).

| Fact | Value |
|---|---|
| REST gateway | `POST https://api.ndax.io:8443/AP/<FunctionName>` |
| WebSocket | `wss://api.ndax.io/WSGateway/` (frames `{m,i,n,o}`, payload doubly encoded, client sequence numbers even from 2) |
| Auth (REST, per request) | Headers `Nonce` / `APIKey` / `Signature` / `UserId` |
| Signature | `HMAC-SHA256(secret, nonce + userId + apiKey)`, hex |
| AuthenticateUser | `{APIKey, Signature, UserId, Nonce}` (strings) → `{user: {accountId, omsId, ...}, authenticated, requires2FA, ...}`; session token valid 1h after last activity, same IP |
| Balances | `GetAccountPositions {AccountId, OMSId}` → `[{productSymbol, amount, hold, ...}]` |
| Order | `SendOrder {InstrumentId, OMSId, AccountId, TimeInForce (1=GTC), ClientOrderId, Side (0=Buy, 1=Sell), quantity, OrderType (1=Market, 2=Limit), LimitPrice}` → `{status: "Accepted"\|"Rejected", OrderId}` |
| Instruments | `GetInstruments {OMSId}` → instrument ids (not in the docs — resolved live) |
| Market data | `GetLevel1 {OMSId, InstrumentId}` → `{bestBid, bestOffer, lastTradedPx, ...}` |
| Rate limits | REST 50 req/min — WS 10 subscriptions / connection |
| Sandbox | **None.** Every live call touches the real account. |
| Trading fee | Flat 0.20% per trade (NDAX fee page) |

## Setup

```bash
cd ~/workspace/relais/ndax-connector
npm install   # no dependencies — only verifies package.json
npm test      # 305 tests, offline, mocked fetch — must be 100% green
npm start     # paper mode: starts with NO credentials
```

### Environment variables

| Variable | Required | Default | Notes |
|---|---|---|---|
| `NDAX_API_KEY` | live only | — | API key (NDAX Profil → API Keys) — **never commit, never share, never log** |
| `NDAX_API_SECRET` | live only | — | API secret — same rule |
| `NDAX_USER_ID` | live only | — | Numeric NDAX user id, as a string |
| `NDAX_API_PASSPHRASE` | live only* | — | Passphrase set when creating the API key — see "Points ambigus" |
| `NDAX_LOGIN` | live only* | — | NDAX login (username) — see "Points ambigus" |
| `NDAX_OMS_ID` | no | `1` | OMS id (default 1 = every example in the reference; the value from `AuthenticateUser` is authoritative) |
| `NDAX_ACCOUNT_ID` | no | — | Account id override; when unset, the id from `AuthenticateUser` is used |
| `NDAX_PAPER_STARTING_CAD` | no | `10000` | Simulated starting cash (paper ledger only — play money) |
| `PORT` | no | `3002` | HTTP port |
| `NDAX_TIMEOUT_MS` | no | `15000` | Per-request timeout (ms); a timeout rejects with 504 and is never retried |
| `NDAX_ALLOW_LIVE` | no | `false` | Must be exactly `true` **and** `LIVE_UNLOCK_IN_CODE = true` in `src/config.js` to use live — an env flag alone never enables live |
| `AUTO_TRADING_ENABLED` | no | `false` | **Consent for restart restore only.** If `true` AND the persisted state file says ON, auto restores ON at startup. Otherwise the server always starts OFF. Toggling at runtime via `/auto/enable` / `/auto/disable` does not need this flag |
| `KILL_SWITCH` | no | `false` | `true` blocks ALL orders (manual and auto) immediately |
| `OMEGA_MIN_CONFIDENCE` | no | `75` | Auto only: minimum OMEGA AI confidence (0–100) |
| `OMEGA_MAX_POSITION_PCT` | no | `10` | Auto only: max % of portfolio per symbol |
| `OMEGA_DAILY_LOSS_KILL_PCT` | no | `2` | Auto only: stop auto trading if day P&L < −2% |

\* `NDAX_API_PASSPHRASE` and `NDAX_LOGIN` are part of NDAX's 5-field
credential set, but the documented API-key auth path
(`AuthenticateUser`) only uses key / signature / user id / nonce. Their
exact role is not documented in the reference — see "Points ambigus".
The connector accepts and stores them, and never sends them anywhere
until their role is proven at the first live read.

Keys come **only** from the environment. They are never hardcoded, never
written to a file, and never appear in logs or error messages.

**Hardening:** JSON request bodies are capped at 1 MB (`413 body_too_large`
above that); every JSON response carries `X-Content-Type-Options: nosniff`,
`X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
`Cache-Control: no-store`; each client IP is limited to 120 requests/min
(`429 rate_limited` + `Retry-After`); the live client retries **once**
(~300 ms backoff) only for read-only calls on 429/502/503/504 —
`SendOrder` / `CancelOrder` / `CancelAllOrders` are never retried;
`/signals/evaluate` fetches account + positions in parallel
(`Promise.all`).

## How the API key will be provided (later)

Steve creates the API key **himself**, in his NDAX account
(Profil → API Keys), with permissions **read + trade only** and
**withdrawals OFF**. He then passes the 5 fields to Rio through the
**secure form** (Secure Vault) — **never in chat, never by email**.
Rio puts them in the server environment only. No key exists today
(28 nov. 2026), so no live call has been made or can be made.

## First harmless live proof (once the key exists)

When the key is provided AND Steve gives the explicit go, the first
live call is a **read-only balances read** — it moves no money:

```bash
# 1. Unlock live (code change + env flag) — only on Steve's explicit go.
#    In src/config.js: LIVE_UNLOCK_IN_CODE = true
# 2. Start with the credentials from the environment:
NDAX_ALLOW_LIVE=true \
NDAX_API_KEY=<key> \
NDAX_API_SECRET=<secret> \
NDAX_USER_ID=<user id> \
npm start
# 3. Read the balances (live GetAccountPositions):
curl http://localhost:3002/account
# -> { currency: "CAD", mode: "live", cash, portfolio_value, positions: [...] }
#    Expected for Steve's account today: ~0.70 CAD in BTC, nothing else.
#    If AuthenticateUser rejects the signature, STOP: the HMAC formula
#    (see "Points ambigus") is wrong and no order is ever attempted.
# 4. Verify the OMS id / account id / instrument ids the server used
#    (they come from AuthenticateUser + GetInstruments, not from guesses).
```

Until that proof succeeds, the connector stays in paper mode and every
live attempt is refused with `live_not_unlocked`.

## HTTP API (all JSON)

| Method & path | What it does |
|---|---|
| `GET /health` | Status: `paperOnly`, `executionMode`, `isLive`, `autoTradingEnabled`, `killSwitch`, guardrail settings |
| `GET /account` | Cash, buying power, portfolio value (paper ledger, or live positions) |
| `GET /positions` | Open positions (paper holdings, or live positions) |
| `GET /orders` | Open orders (paper, or live `GetOpenOrders`) |
| `POST /orders` | **Manual order** — `{ symbol, qty, side: "buy"\|"sell", type: "market"\|"limit", limit_price?, time_in_force?: "gtc"\|"ioc"\|"fok", priceHint?, execution_mode?: "paper"\|"live" }` — `execution_mode: "live"` is refused with 403 while the live lock is closed |
| `DELETE /orders/:id` | Cancel one order |
| `DELETE /orders` | Cancel all orders |
| `GET /auto/status` | Auto switch state — `{ autoTradingEnabled, since, toggledBy }` (never exposes any credential) |
| `POST /auto/enable` | Turn auto trading **ON** — body may include `{ "toggledBy": "figma-ui" }` |
| `POST /auto/disable` | Turn auto trading **OFF** immediately — body may include `{ "toggledBy": "figma-ui" }` |
| `POST /signals/evaluate` | OMEGA AI auto signal — **returns `503 auto_trading_disabled` unless the runtime switch is ON** |

### Paper-order semantics

- **Market orders** fill immediately at `priceHint` (the last known
  market price, supplied by MarketPulse). No `priceHint` → the order is
  refused (`price_required`) — a fill price is never guessed.
- **Limit orders** are recorded as open and are **never auto-filled**:
  paper mode has no market-data feed to trigger a fill. Cancel them
  with `DELETE /orders/:id`.
- Buys need enough simulated cash, sells need enough simulated holdings.
  Shortfalls are refused (fail closed), never partially filled.
- The ledger is **in-memory only**: restarting the server resets the
  simulation to `NDAX_PAPER_STARTING_CAD`. History lives in the stdout
  decision logs.

### Toggling auto mode (the switch)

Auto is **OFF by default** on every server start. Turn it on and off at
runtime — no restart, no env change:

```bash
# Check the switch
curl http://localhost:3002/auto/status
# -> {"autoTradingEnabled":false,"since":null,"toggledBy":null}

# Turn auto ON (OMEGA AI may now place orders, guardrails enforced)
curl -X POST http://localhost:3002/auto/enable \
  -H 'Content-Type: application/json' \
  -d '{"toggledBy":"steve"}'

# Turn auto OFF — takes effect immediately
curl -X POST http://localhost:3002/auto/disable \
  -H 'Content-Type: application/json' \
  -d '{"toggledBy":"steve"}'
```

Every toggle is logged to stdout as one JSON line.

**Startup / restart rule (fail-safe).** The switch state is kept in
memory and persisted to `state/auto-mode.json` (created at runtime; it
holds only the boolean + timestamps — never a credential — and is
ignored by git). On restart, auto restores ON **only if BOTH** the
persisted state is ON **and** `AUTO_TRADING_ENABLED=true` in the
environment. In every other case (no state file, persisted OFF, missing
env consent, corrupt file) the server starts with auto **OFF**. Manual
orders are never affected by the switch.

**Figma MarketPulse UI (later).** The app's auto on/off switch will call
these same endpoints: `GET /auto/status` to show the current state,
`POST /auto/enable` / `POST /auto/disable` when Steve flips the switch
(send `"toggledBy": "marketpulse-ui"` in the body). The Figma app must
never hold the NDAX keys — it only talks to this connector service,
which is the only component that calls NDAX.

Manual examples (paper):

```bash
# Check the simulated account
curl http://localhost:3002/account

# Manual market buy: 0.01 BTC at a $100,000 hint (paper — no real money)
curl -X POST http://localhost:3002/orders \
  -H 'Content-Type: application/json' \
  -d '{"symbol":"BTC","qty":0.01,"side":"buy","type":"market","priceHint":100000}'

# Manual limit sell: 0.01 BTC at $95,000 (paper — recorded open, never filled)
curl -X POST http://localhost:3002/orders \
  -H 'Content-Type: application/json' \
  -d '{"symbol":"BTC","qty":0.01,"side":"sell","type":"limit","limit_price":95000}'

# A live order in paper mode is refused:
curl -X POST http://localhost:3002/orders \
  -H 'Content-Type: application/json' \
  -d '{"symbol":"BTC","qty":0.01,"side":"buy","type":"market","priceHint":100000,"execution_mode":"live"}'
# -> 403 {"allowed":false,"blockReason":"live_not_unlocked",...}

# Cancel an order
curl -X DELETE http://localhost:3002/orders/<order-id>

# Emergency stop (also works via env: KILL_SWITCH=true)
# — set KILL_SWITCH=true and restart; every order is then refused.
```

## Guardrails (auto mode — enforced whenever the switch is ON)

When (and only when) the runtime switch is ON, every auto order must pass,
in order:

1. **Execution mode** — a `live` request in paper mode is refused first.
2. **Auto enabled** — the master switch itself.
3. **Global kill switch** — blocks everything, manual included.
4. **Confidence** — OMEGA AI score ≥ `OMEGA_MIN_CONFIDENCE` (default 75).
5. **Position size** — position after the order ≤ `OMEGA_MAX_POSITION_PCT`
   (default 10%) of the portfolio.
6. **Daily loss** — stops auto trading if today's P&L < −`OMEGA_DAILY_LOSS_KILL_PCT`
   (default −2%).

Unknown values fail **closed** (the order is blocked). Manual orders skip
rules 4–6 but **never** rule 3.

Every decision is logged as one JSON line, e.g.:

```json
{"ts":"2026-11-28T18:09:17.874Z","mode":"manual","symbol":"BTC","side":"buy","qty":0.01,"orderType":"market","confidence":null,"allowed":true,"blockReason":null,"detail":"order placed","orderId":"paper-1","executionMode":"paper"}
```

## Tests (no network, no real keys)

```bash
npm test        # node test/run-tests.js — 305 tests
npm run check   # node --check on every source file
```

The tests use dummy env values and a mocked `fetch` that throws if any code
tries to reach a real host. They cover: paper-only default, live double
lock, HMAC signature (format, determinism, sensitivity), WS frame format
(doubly-encoded payload, even sequence numbers), `SendOrder` body mapping
(Side / OrderType / TimeInForce enums), the live client (auth flow, 2FA
refusal, positions, instrument resolution + caching, order accept/reject,
no retry on orders, timeout), the paper ledger (fills, insufficient funds
/ holdings, limit orders never filled, cancels), every guardrail
(including fail-closed), the Trader (manual + auto, kill switch, live
refusal, mid-flight disable abort), the runtime auto switch (enable/
disable, restart restore rules, corrupt state fails safe), and the HTTP
server (health, orders, auto endpoints, evaluate, 404, 413 body cap,
per-IP rate limit, error redaction) — all without any network call.

## Limitations (known, by design)

- **Paper only, until the double unlock.** No live trading path is live.
- **Paper ledger is in-memory.** Restarting resets the simulation.
- **Paper limit orders never fill.** There is no market-data feed in
  paper mode.
- **No backend persistence.** Order/decision history lives in stdout logs.
- **Crypto symbols** use NDAX pairs quoted in CAD (`BTCCAD`, `ETHCAD`).
- **Market data is not included.** Prices (`priceHint`) come from MarketPulse;
  the connector only executes and guards.
- **Day P&L is 0 in both modes.** Neither the paper ledger nor the NDAX
  positions feed exposes today's P&L, so the daily-loss guardrail cannot
  trigger from live P&L (kill switch, confidence and size guards still
  apply). If a P&L feed is added later, wire it into the snapshot.
- Auto trading is present in code but **OFF by default** — it cannot
  place an order until the runtime switch is turned ON
  (`POST /auto/enable`). Disabling (`POST /auto/disable`) aborts any
  in-flight auto evaluation before the broker call.

## Points ambigus (doc NDAX — notés, pas devinés)

1. **Formule de signature.** La doc officielle dit seulement que la
   signature est « générée par AlphaPoint en utilisant l'APIKey et le
   Nonce » — elle n'épelle ni l'ordre de concaténation ni le hash. La
   formule implémentée (`HMAC-SHA256(secret, nonce + userId + apiKey)`)
   est celle de CCXT `ndax`, vérifiée sept. 2026 contre CCXT v4.5.94, et
   c'est le chemin que le centre d'aide NDAX recommande. **À valider au
   premier appel live** (`GET /account`) : si `AuthenticateUser` rejette
   la signature, la formule est fausse et aucun ordre n'est tenté.
2. **Rôle de `login` et de la `passphrase`.** Ce sont 2 des 5 champs du
   jeu d'identifiants NDAX (CCXT `ndax`), mais le chemin d'auth par clé
   API documenté n'utilise que clé / signature / user id / nonce. Leur
   rôle exact (flux `sign_in` login+mot de passe ? passphrase de
   chiffrement de la clé ?) n'est pas documenté dans apidoc.ndax.io.
   Le connecteur les accepte et les stocke, ne les envoie nulle part, et
   leur usage sera décidé au premier appel live.
3. **Chemin REST.** La doc est centrée WebSocket ; le chemin
   `POST https://api.ndax.io:8443/AP/<FunctionName>` est la convention
   AlphaPoint reprise par CCXT et Hummingbot, pas une ligne de la doc
   officielle. À valider au premier appel live.
4. **OMS id.** Les exemples de la doc utilisent `OMSId: 1`. Le
   connecteur prend l'`omsId` de la réponse `AuthenticateUser` quand il
   est disponible (prioritaire sur la valeur par défaut).
5. **Instrument ids.** Les ids numériques des paires (`BTCCAD`, …) ne
   sont pas dans la doc : ils sont résolus en live via `GetInstruments`.
   En mode papier, aucun id n'est nécessaire.
6. **2FA.** Si le compte exige la 2FA, `AuthenticateUser` répond
   `requires2FA: true` et le connecteur refuse de continuer : le code
   2FA est une étape manuelle (`Authenticate2FA`), jamais automatisée.
7. **Hôtes « staging ».** Un fichier de constantes tiers liste
   `ndaxmarginstaging.cdnhop.net` comme URL de test — ce n'est PAS un
   bac à sable public documenté par NDAX. Le connecteur ne l'utilise
   jamais.
8. **Frais.** 0,20 % flat par trade (page des frais NDAX) — non modélisé
   dans le grand livre papier (les montants simulés sont bruts de frais).
