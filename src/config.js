// Configuration for the NDAX trading connector (MarketPulse / Fame Software).
//
// SIMULATION (PAPER) BY DEFAULT. NDAX has NO sandbox / test environment,
// so there is no remote paper host to talk to: paper mode runs on a LOCAL
// in-memory ledger (src/paper.js) and NEVER touches the network. No live
// order can ever leave this process unless the live path is explicitly
// unlocked — which requires BOTH a code change here (LIVE_UNLOCK_IN_CODE)
// AND the env flag NDAX_ALLOW_LIVE=true. An env flag alone can never
// enable live. This mirrors the Alpaca connector's double lock.
//
// Credentials come ONLY from environment variables. They are never
// hardcoded, never logged, and never written to any file.
//
// NDAX API reference (v3.3, AlphaPoint): https://apidoc.ndax.io/
//   REST gateway : https://api.ndax.io:8443/AP/
//   WebSocket    : wss://api.ndax.io/WSGateway/
//   Rate limits  : REST 50 req/min — WS 10 subscriptions / connection.
//   Signature    : HMAC-SHA256(secret, nonce + userId + apiKey), hex.
//                  (Formula verified via CCXT's ndax implementation —
//                  the official doc only says the signature is "generated
//                  by AlphaPoint by using the APIKey and Nonce". Validate
//                  at the first live read; see README "Points ambigus".)

export const NDAX_REST_BASE_URL = 'https://api.ndax.io:8443/AP';
export const NDAX_WS_URL = 'wss://api.ndax.io/WSGateway';

const LIVE_UNLOCK_IN_CODE = false; // <-- edit this file to enable live (also needs NDAX_ALLOW_LIVE=true)

function envInt(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function envFloat(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

function envBool(env, name, fallback = false) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw.trim().toLowerCase() === 'true';
}

export function loadConfig(env = process.env) {
  // Live is only reachable with BOTH an explicit code-level unlock
  // (LIVE_UNLOCK_IN_CODE) AND the env flag exactly "true".
  // Either one alone => paper (simulation, local ledger, no network).
  const allowLive = LIVE_UNLOCK_IN_CODE === true && env.NDAX_ALLOW_LIVE === 'true';

  return {
    // Credentials (never logged, never written to disk).
    // API key / secret / user id are the three fields the documented
    // API-key auth path needs (AuthenticateUser). Login + passphrase are
    // part of NDAX's 5-field credential set (CCXT `ndax`) and of the
    // key-creation flow; their exact role in request signing is NOT
    // documented in apidoc.ndax.io — see README "Points ambigus".
    apiKey: env.NDAX_API_KEY || '',
    apiSecret: env.NDAX_API_SECRET || '',
    apiPassphrase: env.NDAX_API_PASSPHRASE || '',
    login: env.NDAX_LOGIN || '',
    userId: env.NDAX_USER_ID || '',
    // Which mode we run in. Paper unless explicitly unlocked to live.
    executionMode: allowLive ? 'live' : 'paper',
    isLive: allowLive,
    paperOnly: !allowLive,
    // REST + WS endpoints (live only — paper mode never calls them).
    restBaseUrl: NDAX_REST_BASE_URL,
    wsUrl: NDAX_WS_URL,
    // OMS / account ids. NDAX returns both in the AuthenticateUser
    // response; these env values are optional overrides. Default OMS 1
    // matches every example in the API reference, but the value from the
    // live auth response is authoritative — confirm at first live read.
    omsId: envInt(env, 'NDAX_OMS_ID', 1),
    accountId: env.NDAX_ACCOUNT_ID ? Number(env.NDAX_ACCOUNT_ID) : null,
    // HTTP server port.
    port: envInt(env, 'PORT', 3002),
    // Per-request timeout (ms) for every NDAX API call. Must be a
    // positive integer; anything else falls back to 15 000 ms.
    timeoutMs: (() => {
      const t = envInt(env, 'NDAX_TIMEOUT_MS', 15000);
      return Number.isFinite(t) && t > 0 ? t : 15000;
    })(),
    // Paper ledger: starting simulated cash in CAD. Simulation only —
    // this is play money, it never touches NDAX or a bank account.
    paperStartingCad: (() => {
      const v = envFloat(env, 'NDAX_PAPER_STARTING_CAD', 10000);
      return Number.isFinite(v) && v >= 0 ? v : 10000;
    })(),
    // OMEGA AI auto-mode guardrails (all configurable via env).
    minConfidence: envInt(env, 'OMEGA_MIN_CONFIDENCE', 75), // 0-100
    maxPositionPct: envFloat(env, 'OMEGA_MAX_POSITION_PCT', 10), // % of portfolio per symbol
    dailyLossKillPct: envFloat(env, 'OMEGA_DAILY_LOSS_KILL_PCT', 2), // stop auto if day P&L < -2%
    // Global kill switch: when true, ALL orders (manual AND auto) are blocked.
    killSwitch: envBool(env, 'KILL_SWITCH', false),
    // Auto trading (OMEGA AI) is DISABLED by default — Steve's decision
    // (27 nov. 2026): TOUT MANUEL pour l'instant. Auto orders require an
    // explicit opt-in: AUTO_TRADING_ENABLED=true. When false, evaluateSignal
    // refuses every auto order before any guardrail or broker call.
    autoTradingEnabled: envBool(env, 'AUTO_TRADING_ENABLED', false),
  };
}

// Live mode requires the three fields the documented API-key auth path
// needs. Paper mode needs none of them (the local ledger has no upstream).
export function assertCredentials(config) {
  if (config.paperOnly) return;
  const missing = [];
  if (!config.apiKey) missing.push('NDAX_API_KEY');
  if (!config.apiSecret) missing.push('NDAX_API_SECRET');
  if (!config.userId) missing.push('NDAX_USER_ID');
  if (missing.length > 0) {
    throw new Error(
      'Missing NDAX live credentials: set ' +
        missing.join(', ') +
        ' in the environment. Never hardcode them.'
    );
  }
}
