// Tests for the NDAX connector (MarketPulse / Fame Software).
//
// NO network calls. NO real credentials. All env values here are dummies.
// The mocked fetch throws if any code ever tries to reach a real host.
// Paper mode makes zero network calls by construction; the live client is
// tested only against a mocked fetch.
//
// Run:  npm test        (or: node test/run-tests.js)

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, assertCredentials, NDAX_REST_BASE_URL, NDAX_WS_URL } from '../src/config.js';
import { buildNonce, buildSignature, buildAuthHeaders, buildWsFrame, nextSequence, parseWsFrame } from '../src/auth.js';
import { NdaxLiveClient, buildSendOrderBody, toPairSymbol } from '../src/client.js';
import { PaperLedger } from '../src/paper.js';
import { createAutoMode } from '../src/auto-mode.js';
import { createHandler, buildTrader } from '../src/server.js';
import {
  BLOCK_REASONS,
  checkAutoEnabled,
  checkConfidence,
  checkDailyLoss,
  checkKillSwitch,
  checkPositionSize,
  evaluateAutoGuardrails,
  evaluateManualGuardrails,
} from '../src/guardrails.js';
import { Trader, adaptLiveClient } from '../src/trader.js';

let passed = 0;
let failed = 0;

function ok(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

function eq(name, actual, expected) {
  ok(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function throws(name, fn, match) {
  try {
    fn();
    ok(name, false, 'did not throw');
  } catch (err) {
    ok(name, !match || String(err.message).includes(match), `threw "${err.message}"`);
  }
}

async function throwsAsync(name, fn, match) {
  try {
    await fn();
    ok(name, false, 'did not throw');
  } catch (err) {
    ok(name, !match || String(err.message).includes(match), `threw "${err.message}"`);
  }
}

const DUMMY_ENV = {
  NDAX_API_KEY: 'DUMMY_KEY',
  NDAX_API_SECRET: 'DUMMY_SECRET',
  NDAX_API_PASSPHRASE: 'DUMMY_PASSPHRASE',
  NDAX_LOGIN: 'dummy@login.test',
  NDAX_USER_ID: '96',
};

function configWith(overrides = {}) {
  return loadConfig({ ...DUMMY_ENV, ...overrides });
}

// Mock fetch: serves canned responses in order, records every call.
// A response entry is { status, body } or a function (url, opts) => entry.
function mockFetch(entries) {
  const calls = [];
  const queue = [...entries];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    const next = queue.shift();
    if (next === undefined) throw new Error(`mock fetch exhausted at ${url}`);
    const r = typeof next === 'function' ? next(url, opts) : next;
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)),
    };
  };
  fn.calls = calls;
  return fn;
}

function jsonRes(body, status = 200) {
  return { status, body };
}

// Live-mode config for client tests (hand-built: loadConfig() only
// produces isLive=true with the code unlock AND NDAX_ALLOW_LIVE=true).
function liveConfig(overrides = {}) {
  return {
    isLive: true,
    paperOnly: false,
    restBaseUrl: NDAX_REST_BASE_URL,
    wsUrl: NDAX_WS_URL,
    apiKey: 'DUMMY_KEY',
    apiSecret: 'DUMMY_SECRET',
    apiPassphrase: 'DUMMY_PASSPHRASE',
    login: 'dummy@login.test',
    userId: '96',
    omsId: 1,
    accountId: null,
    timeoutMs: 5000,
    ...overrides,
  };
}

// ---------- config ----------
console.log('\n[config]');
{
  const c = configWith();
  eq('paper is the default execution mode', c.executionMode, 'paper');
  eq('isLive is false by default', c.isLive, false);
  eq('paperOnly is true by default', c.paperOnly, true);
  eq('REST base URL is the NDAX gateway', c.restBaseUrl, 'https://api.ndax.io:8443/AP');
  eq('WS URL is the NDAX gateway', c.wsUrl, 'wss://api.ndax.io/WSGateway');
  eq('default port is 3002', c.port, 3002);
  eq('PORT override respected', configWith({ PORT: '3005' }).port, 3005);
  eq('default timeout 15000 ms', c.timeoutMs, 15000);
  eq('invalid timeout falls back to 15000', configWith({ NDAX_TIMEOUT_MS: 'nope' }).timeoutMs, 15000);
  eq('default paper starting cash 10000 CAD', c.paperStartingCad, 10000);
  eq('paper starting cash override', configWith({ NDAX_PAPER_STARTING_CAD: '500' }).paperStartingCad, 500);
  eq('auto trading DISABLED by default', c.autoTradingEnabled, false);
  eq('kill switch OFF by default', c.killSwitch, false);
  eq('KILL_SWITCH=true enables it', configWith({ KILL_SWITCH: 'true' }).killSwitch, true);
  eq('default min confidence 75', c.minConfidence, 75);
  eq('default max position 10%', c.maxPositionPct, 10);
  eq('default daily loss kill 2%', c.dailyLossKillPct, 2);
  eq('default OMS id is 1', c.omsId, 1);
  eq('NDAX_OMS_ID override', configWith({ NDAX_OMS_ID: '7' }).omsId, 7);
  eq('accountId null by default', c.accountId, null);
  eq('NDAX_ACCOUNT_ID parsed', configWith({ NDAX_ACCOUNT_ID: '42' }).accountId, 42);

  const live = configWith({ NDAX_ALLOW_LIVE: 'true' });
  eq('code unlocked + env flag true enables live', live.executionMode, 'live');
  eq('code unlocked + env flag true: isLive true', live.isLive, true);
    eq('env flag absent: stays paper even with code unlocked', configWith({}).executionMode, 'paper');
  const typo = configWith({ NDAX_ALLOW_LIVE: 'True' });
  eq('env flag is case-sensitive (True != true)', typo.executionMode, 'paper');

  // assertCredentials: paper mode needs nothing.
  ok('assertCredentials passes in paper mode without keys', (() => {
    try {
      assertCredentials(loadConfig({}));
      return true;
    } catch {
      return false;
    }
  })());
  throws('assertCredentials throws in live mode without keys', () =>
    assertCredentials({ paperOnly: false, apiKey: '', apiSecret: '', userId: '' }), 'NDAX_API_KEY');
  throws('assertCredentials names the missing secret', () =>
    assertCredentials({ paperOnly: false, apiKey: 'K', apiSecret: '', userId: '96' }), 'NDAX_API_SECRET');
  throws('assertCredentials names the missing user id', () =>
    assertCredentials({ paperOnly: false, apiKey: 'K', apiSecret: 'S', userId: '' }), 'NDAX_USER_ID');
  ok('assertCredentials passes in live mode with all three keys', (() => {
    try {
      assertCredentials({ paperOnly: false, apiKey: 'K', apiSecret: 'S', userId: '96' });
      return true;
    } catch {
      return false;
    }
  })());
}

// ---------- auth ----------
console.log('\n[auth]');
{
  const n1 = buildNonce(1700000000000, 'aaaa');
  const n2 = buildNonce(1700000000000, 'bbbb');
  eq('nonce is a string', typeof n1, 'string');
  ok('nonce embeds the timestamp', n1.startsWith('1700000000000'));
  ok('same timestamp + different random => different nonce', n1 !== n2);
  const auto1 = buildNonce();
  const auto2 = buildNonce();
  ok('auto nonces are unique', auto1 !== auto2);

  const sigArgs = { secret: 's3cr3t', nonce: '2247733562', userId: '96', apiKey: '28c68ac3fcfafc3d4e8d653fe57e5baf' };
  const sig = buildSignature(sigArgs);
  eq('signature is 64 lowercase hex chars', /^[0-9a-f]{64}$/.test(sig), true);
  eq('signature is deterministic', buildSignature(sigArgs), sig);
  ok('different nonce => different signature', buildSignature({ ...sigArgs, nonce: '2247733563' }) !== sig);
  ok('different userId => different signature', buildSignature({ ...sigArgs, userId: '97' }) !== sig);
  ok('different apiKey => different signature', buildSignature({ ...sigArgs, apiKey: 'other' }) !== sig);
  ok('different secret => different signature', buildSignature({ ...sigArgs, secret: 'other' }) !== sig);
  throws('signature needs a secret', () => buildSignature({ ...sigArgs, secret: '' }), 'secret is required');
  throws('signature needs a nonce', () => buildSignature({ ...sigArgs, nonce: '' }), 'nonce is required');
  throws('signature needs a userId', () => buildSignature({ ...sigArgs, userId: '' }), 'userId is required');
  throws('signature needs an apiKey', () => buildSignature({ ...sigArgs, apiKey: '' }), 'apiKey is required');

  const headers = buildAuthHeaders({ apiKey: 'K', apiSecret: 'S', userId: '96', nonce: '12345' });
  eq('auth headers carry APIKey', headers.APIKey, 'K');
  eq('auth headers carry UserId as string', headers.UserId, '96');
  eq('auth headers carry the given Nonce', headers.Nonce, '12345');
  eq('auth headers carry a 64-hex Signature', /^[0-9a-f]{64}$/.test(headers.Signature), true);
  const secretHeaders = buildAuthHeaders({ apiKey: 'K', apiSecret: 'TOPSECRET-XYZ', userId: '96', nonce: '12345' });
  ok('secret never appears in auth headers', !JSON.stringify(secretHeaders).includes('TOPSECRET-XYZ'));
  const h2 = buildAuthHeaders({ apiKey: 'K', apiSecret: 'S', userId: '96' });
  ok('auto nonce is a string', typeof h2.Nonce === 'string' && h2.Nonce.length > 0);
  ok('two header builds differ (fresh nonce)', buildAuthHeaders({ apiKey: 'K', apiSecret: 'S', userId: '96' }).Signature !==
    buildAuthHeaders({ apiKey: 'K', apiSecret: 'S', userId: '96' }).Signature);

  const frame = buildWsFrame({ sequence: 2, functionName: 'GetAccountPositions', payload: { AccountId: 4, OMSId: 1 } });
  const parsed = JSON.parse(frame);
  eq('WS frame message type is 0 (request)', parsed.m, 0);
  eq('WS frame sequence', parsed.i, 2);
  eq('WS frame function name', parsed.n, 'GetAccountPositions');
  eq('WS payload is doubly encoded', JSON.parse(parsed.o).AccountId, 4);
  throws('WS frame rejects odd sequence', () => buildWsFrame({ sequence: 3, functionName: 'X', payload: {} }), 'even');
  throws('WS frame rejects sequence 0', () => buildWsFrame({ sequence: 0, functionName: 'X', payload: {} }), 'positive integer');
  throws('WS frame needs a function name', () => buildWsFrame({ sequence: 2, functionName: '', payload: {} }), 'functionName');

  eq('nextSequence(0) is 2', nextSequence(0), 2);
  eq('nextSequence(2) is 4', nextSequence(2), 4);
  eq('nextSequence(invalid) is 2', nextSequence('x'), 2);

  const reply = parseWsFrame(JSON.stringify({ m: 1, i: 2, n: 'AuthenticateUser', o: JSON.stringify({ authenticated: true }) }));
  eq('parseWsFrame reads reply type', reply.type, 1);
  eq('parseWsFrame reads function name', reply.functionName, 'AuthenticateUser');
  eq('parseWsFrame unwraps payload', reply.payload.authenticated, true);
  const event = parseWsFrame(JSON.stringify({ m: 3, i: 99, n: 'Level2UpdateEvent', o: '[]' }));
  eq('parseWsFrame reads event type', event.type, 3);
  throws('parseWsFrame rejects non-JSON', () => parseWsFrame('not json'), 'not JSON');
  throws('parseWsFrame rejects missing m/n', () => parseWsFrame(JSON.stringify({ x: 1 })), 'missing m/n');
  throws('parseWsFrame rejects bad payload JSON', () => parseWsFrame(JSON.stringify({ m: 1, i: 2, n: 'X', o: '{bad' })), 'payload');
}

// ---------- client (live, mocked fetch) ----------
console.log('\n[client]');
{
  throws('live client refuses to exist in paper mode', () =>
    new NdaxLiveClient({ ...liveConfig(), isLive: false, paperOnly: true }), 'not unlocked');
  throws('live client needs credentials', () =>
    new NdaxLiveClient(liveConfig({ apiKey: '', apiSecret: '', userId: '' })), 'NDAX_API_KEY');

  // Symbol mapping
  eq('BTC -> BTCCAD', toPairSymbol('BTC'), 'BTCCAD');
  eq('lowercase btc -> BTCCAD', toPairSymbol('btc'), 'BTCCAD');
  eq('BTC/CAD -> BTCCAD', toPairSymbol('BTC/CAD'), 'BTCCAD');
  eq('BTCCAD passes through', toPairSymbol('BTCCAD'), 'BTCCAD');
  eq('ETH -> ETHCAD', toPairSymbol('ETH'), 'ETHCAD');
  eq('BTCUSDT passes through', toPairSymbol('BTCUSDT'), 'BTCUSDT');
  throws('empty symbol throws', () => toPairSymbol(''), 'symbol is required');
  throws('non-string symbol throws', () => toPairSymbol(42), 'symbol is required');

  // SendOrder body mapping
  const marketBuy = buildSendOrderBody({ instrumentId: 47, omsId: 1, accountId: 4, side: 'buy', quantity: 0.01, type: 'market' });
  eq('market buy Side is 0', marketBuy.Side, 0);
  eq('market buy OrderType is 1', marketBuy.OrderType, 1);
  eq('market buy TimeInForce is 1 (GTC)', marketBuy.TimeInForce, 1);
  eq('market buy LimitPrice is 0', marketBuy.LimitPrice, 0);
  eq('market buy OrderIdOCO is 0', marketBuy.OrderIdOCO, 0);
  eq('market buy UseDisplayQuantity false', marketBuy.UseDisplayQuantity, false);
  const limitSell = buildSendOrderBody({ instrumentId: 47, omsId: 1, accountId: 4, side: 'sell', quantity: 0.5, type: 'limit', limitPrice: 95000, timeInForce: 'ioc' });
  eq('limit sell Side is 1', limitSell.Side, 1);
  eq('limit sell OrderType is 2', limitSell.OrderType, 2);
  eq('limit sell LimitPrice kept', limitSell.LimitPrice, 95000);
  eq('limit sell TimeInForce IOC is 3', limitSell.TimeInForce, 3);
  throws('SendOrder needs instrumentId', () => buildSendOrderBody({ instrumentId: 0, omsId: 1, accountId: 4, side: 'buy', quantity: 1 }), 'instrumentId');
  throws('SendOrder needs omsId', () => buildSendOrderBody({ instrumentId: 47, omsId: 0, accountId: 4, side: 'buy', quantity: 1 }), 'omsId');
  throws('SendOrder needs accountId', () => buildSendOrderBody({ instrumentId: 47, omsId: 1, accountId: 0, side: 'buy', quantity: 1 }), 'accountId');
  throws('SendOrder rejects bad side', () => buildSendOrderBody({ instrumentId: 47, omsId: 1, accountId: 4, side: 'hold', quantity: 1 }), 'side must be');
  throws('SendOrder rejects qty <= 0', () => buildSendOrderBody({ instrumentId: 47, omsId: 1, accountId: 4, side: 'buy', quantity: 0 }), 'positive number');
  throws('SendOrder limit needs a price', () => buildSendOrderBody({ instrumentId: 47, omsId: 1, accountId: 4, side: 'buy', quantity: 1, type: 'limit' }), 'limitPrice');
  throws('SendOrder rejects bad timeInForce', () => buildSendOrderBody({ instrumentId: 47, omsId: 1, accountId: 4, side: 'buy', quantity: 1, timeInForce: 'week' }), 'timeInForce');

  // AuthenticateUser flow (mocked)
  const authFetch = mockFetch([
    jsonRes({ authenticated: true, user: { userId: 96, userName: 'steve', accountId: 4, omsId: 1, use2FA: false } }),
  ]);
  const client = new NdaxLiveClient(liveConfig(), authFetch);
  const auth = await client.authenticate();
  eq('authenticate returns accountId', auth.accountId, 4);
  eq('authenticate returns omsId', auth.omsId, 1);
  eq('authenticate POSTs to /AuthenticateUser', authFetch.calls[0].url, `${NDAX_REST_BASE_URL}/AuthenticateUser`);
  eq('authenticate uses POST', authFetch.calls[0].opts.method, 'POST');
  ok('authenticate sends APIKey header', authFetch.calls[0].opts.headers.APIKey === 'DUMMY_KEY');
  ok('authenticate sends Signature header', /^[0-9a-f]{64}$/.test(authFetch.calls[0].opts.headers.Signature));
  ok('authenticate sends UserId header', authFetch.calls[0].opts.headers.UserId === '96');
  ok('authenticate sends Nonce header', typeof authFetch.calls[0].opts.headers.Nonce === 'string');

  await throwsAsync('authenticate refuses 2FA accounts', async () => {
    const f = mockFetch([jsonRes({ authenticated: false, requires2FA: true, twoFAType: 'Google' })]);
    await new NdaxLiveClient(liveConfig(), f).authenticate();
  }, 'requires 2FA');
  await throwsAsync('authenticate refuses unauthenticated', async () => {
    const f = mockFetch([jsonRes({ authenticated: false })]);
    await new NdaxLiveClient(liveConfig(), f).authenticate();
  }, 'not authenticated');
  await throwsAsync('authenticate surfaces NDAX rejection reason', async () => {
    const f = mockFetch([jsonRes({ authenticated: false, result: false, errormsg: 'Invalid_Signature', errorcode: 100 })]);
    await new NdaxLiveClient(liveConfig(), f).authenticate();
  }, 'Invalid_Signature');

  // resolveIds uses the auth response; throws when no account id is known
  await throwsAsync('resolveIds throws with no account id anywhere', async () => {
    const f = mockFetch([jsonRes({ authenticated: true, user: { userId: 96 } })]);
    const c = new NdaxLiveClient(liveConfig(), f);
    await c.resolveIds();
  }, 'accountId unknown');

  // GetAccountPositions (read-only, with auth first)
  const posFetch = mockFetch([
    jsonRes({ authenticated: true, user: { userId: 96, accountId: 4, omsId: 1 } }),
    jsonRes([
      { productSymbol: 'CAD', productId: 3, amount: 100.0, hold: 0 },
      { productSymbol: 'BTC', productId: 1, amount: 0.000007, hold: 0 },
    ]),
  ]);
  const posClient = new NdaxLiveClient(liveConfig(), posFetch);
  const positions = await posClient.getAccountPositions();
  eq('positions returns 2 entries', positions.length, 2);
  eq('positions include the BTC dust', positions[1].productSymbol, 'BTC');
  const posCall = posFetch.calls[1];
  eq('positions call hits GetAccountPositions', posCall.url, `${NDAX_REST_BASE_URL}/GetAccountPositions`);
  eq('positions call sends AccountId 4', JSON.parse(posCall.opts.body).AccountId, 4);
  eq('positions call sends OMSId 1', JSON.parse(posCall.opts.body).OMSId, 1);

  // Read-only calls retry once on 502; order calls never retry
  const retryFetch = mockFetch([
    { status: 502, body: { errormsg: 'Bad Gateway' } },
    jsonRes([{ productSymbol: 'CAD', amount: 50, hold: 0 }]),
  ]);
  const retryClient = new NdaxLiveClient(liveConfig({ accountId: 4 }), retryFetch);
  retryClient._auth = { accountId: 4, omsId: 1, user: {} };
  const retried = await retryClient.getAccountPositions();
  eq('read-only call retries once on 502', retryFetch.calls.length, 2);
  eq('retried call returns data', retried.length, 1);

  const noRetryFetch = mockFetch([
    jsonRes({ authenticated: true, user: { userId: 96, accountId: 4, omsId: 1 } }),
    jsonRes([{ symbol: 'BTCCAD', instrumentId: 47, product1Symbol: 'BTC', product2Symbol: 'CAD' }]),
    { status: 502, body: { errormsg: 'Bad Gateway' } },
  ]);
  const noRetryClient = new NdaxLiveClient(liveConfig(), noRetryFetch);
  await throwsAsync('SendOrder is never retried on 502', async () => {
    await noRetryClient.sendOrder({ symbol: 'BTC', side: 'buy', quantity: 0.01, type: 'market' });
  }, 'Bad Gateway');
  eq('SendOrder attempted exactly once', noRetryFetch.calls.filter((c) => c.url.endsWith('/SendOrder')).length, 1);

  // Timeout: a fetch that never resolves must reject as TimeoutError
  await throwsAsync('request times out (504)', async () => {
    const hanging = () => new Promise(() => {});
    const c = new NdaxLiveClient(liveConfig({ accountId: 4, timeoutMs: 50 }), hanging);
    c._auth = { accountId: 4, omsId: 1, user: {} };
    await c.getAccountPositions();
  }, 'timeout');

  // Instrument resolution + caching
  const insFetch = mockFetch([
    jsonRes({ authenticated: true, user: { userId: 96, accountId: 4, omsId: 1 } }),
    jsonRes([
      { symbol: 'BTCCAD', instrumentId: 47 },
      { symbol: 'ETHCAD', instrumentId: 52 },
    ]),
  ]);
  const insClient = new NdaxLiveClient(liveConfig(), insFetch);
  eq('BTC resolves to instrument 47', await insClient.resolveInstrumentId('BTC'), 47);
  eq('ETH resolves to instrument 52', await insClient.resolveInstrumentId('ETH'), 52);
  eq('instruments are cached (one GetInstruments call)', insFetch.calls.filter((c) => c.url.endsWith('/GetInstruments')).length, 1);
  await throwsAsync('unknown pair throws', async () => {
    await insClient.resolveInstrumentId('DOGE');
  }, 'instrument not found');

  // SendOrder accepted / rejected
  const orderFetch = mockFetch([
    jsonRes({ authenticated: true, user: { userId: 96, accountId: 4, omsId: 1 } }),
    jsonRes([{ symbol: 'BTCCAD', instrumentId: 47 }]),
    jsonRes({ status: 'Accepted', errormsg: '', OrderId: 123 }),
  ]);
  const orderClient = new NdaxLiveClient(liveConfig(), orderFetch);
  const placed = await orderClient.sendOrder({ symbol: 'BTC', side: 'buy', quantity: 0.01, type: 'market' });
  eq('accepted order returns OrderId', placed.OrderId, 123);
  const sendCall = orderFetch.calls[2];
  const sendBody = JSON.parse(sendCall.opts.body);
  eq('SendOrder body Side is 0 for buy', sendBody.Side, 0);
  eq('SendOrder body OrderType is 1 for market', sendBody.OrderType, 1);
  eq('SendOrder body InstrumentId 47', sendBody.InstrumentId, 47);

  const rejectFetch = mockFetch([
    jsonRes({ authenticated: true, user: { userId: 96, accountId: 4, omsId: 1 } }),
    jsonRes([{ symbol: 'BTCCAD', instrumentId: 47 }]),
    jsonRes({ status: 'Rejected', errormsg: 'Insufficient funds', OrderId: 0 }),
  ]);
  await throwsAsync('rejected order throws with the reason', async () => {
    await new NdaxLiveClient(liveConfig(), rejectFetch).sendOrder({ symbol: 'BTC', side: 'buy', quantity: 999, type: 'market' });
  }, 'Insufficient funds');

  // CancelOrder / CancelAllOrders
  const cancelFetch = mockFetch([
    jsonRes({ authenticated: true, user: { userId: 96, accountId: 4, omsId: 1 } }),
    jsonRes({ result: true, errormsg: '', errorcode: 0 }),
    jsonRes({ result: true, errormsg: '', errorcode: 0 }),
  ]);
  const cancelClient = new NdaxLiveClient(liveConfig(), cancelFetch);
  await cancelClient.cancelOrder(123);
  eq('cancelOrder hits CancelOrder', cancelFetch.calls[1].url, `${NDAX_REST_BASE_URL}/CancelOrder`);
  eq('cancelOrder sends OrderId', JSON.parse(cancelFetch.calls[1].opts.body).OrderId, 123);
  await cancelClient.cancelAllOrders();
  eq('cancelAllOrders hits CancelAllOrders', cancelFetch.calls[2].url, `${NDAX_REST_BASE_URL}/CancelAllOrders`);
  await throwsAsync('cancelOrder validates orderId', async () => {
    await cancelClient.cancelOrder(0);
  }, 'orderId');
}

// ---------- paper ledger ----------
console.log('\n[paper]');
{
  throws('ledger rejects negative starting cash', () => new PaperLedger({ startingCad: -1 }), 'non-negative');
  const ledger = new PaperLedger({ startingCad: 10000 });
  const acc0 = ledger.getAccount();
  eq('paper account starts with 10000 CAD cash', acc0.cash, 10000);
  eq('paper portfolio starts at 10000', acc0.portfolio_value, 10000);
  eq('paper currency is CAD', acc0.currency, 'CAD');
  eq('paper mode is paper', acc0.mode, 'paper');
  eq('no positions at start', ledger.listPositions().length, 0);
  eq('no open orders at start', ledger.listOpenOrders().length, 0);

  const buy = ledger.placeMarketOrder({ symbol: 'BTC', qty: 0.01, side: 'buy', priceHint: 100000 });
  eq('paper buy fills immediately', buy.status, 'filled');
  eq('paper buy id is paper-1', buy.id, 'paper-1');
  eq('paper buy costs qty x price', ledger.getAccount().cash, 9000);
  eq('paper buy records holdings', ledger.getHolding('BTC'), 0.01);
  eq('paper buy notes the price', ledger.getLastPrice('BTC'), 100000);
  const pos = ledger.listPositions();
  eq('one position after buy', pos.length, 1);
  eq('position market value uses last price', pos[0].market_value, 1000);
  eq('portfolio value includes holdings', ledger.getAccount().portfolio_value, 10000);

  throws('paper buy without priceHint fails closed', () =>
    ledger.placeMarketOrder({ symbol: 'ETH', qty: 1, side: 'buy' }), 'priceHint');
  throws('paper buy with insufficient cash fails closed', () =>
    ledger.placeMarketOrder({ symbol: 'BTC', qty: 1, side: 'buy', priceHint: 100000 }), 'insufficient paper cash');
  eq('failed buy leaves cash unchanged', ledger.getAccount().cash, 9000);
  throws('paper sell without holdings fails closed', () =>
    ledger.placeMarketOrder({ symbol: 'ETH', qty: 1, side: 'sell', priceHint: 5000 }), 'insufficient paper holdings');
  throws('paper sell of more than held fails closed', () =>
    ledger.placeMarketOrder({ symbol: 'BTC', qty: 0.02, side: 'sell', priceHint: 100000 }), 'insufficient paper holdings');

  const sell = ledger.placeMarketOrder({ symbol: 'BTC', qty: 0.005, side: 'sell', priceHint: 110000 });
  eq('paper sell fills', sell.status, 'filled');
  eq('paper sell credits cash', ledger.getAccount().cash, 9550);
  eq('paper sell reduces holdings', ledger.getHolding('BTC'), 0.005);

  const limit = ledger.placeLimitOrder({ symbol: 'ETH', qty: 1, side: 'buy', limit_price: 4000 });
  eq('paper limit order stays open', limit.status, 'open');
  eq('paper limit order does not move cash', ledger.getAccount().cash, 9550);
  eq('open orders list shows the limit', ledger.listOpenOrders().length, 1);
  throws('paper limit needs a price', () =>
    ledger.placeLimitOrder({ symbol: 'ETH', qty: 1, side: 'buy', limit_price: 0 }), 'limit_price');

  const cancelled = ledger.cancelOrder(limit.id);
  eq('cancelled limit is cancelled', cancelled.status, 'cancelled');
  eq('no open orders after cancel', ledger.listOpenOrders().length, 0);
  throws('cancelling a filled order throws', () => ledger.cancelOrder(buy.id), 'cannot be cancelled');
  throws('cancelling an unknown order throws', () => ledger.cancelOrder('paper-999'), 'not found');

  ledger.placeLimitOrder({ symbol: 'ETH', qty: 2, side: 'buy', limit_price: 3900 });
  ledger.placeLimitOrder({ symbol: 'BTC', qty: 0.001, side: 'sell', limit_price: 120000 });
  eq('two open limit orders', ledger.listOpenOrders().length, 2);
  const allCancelled = ledger.cancelAllOrders();
  eq('cancelAll cancels both', allCancelled.length, 2);
  eq('no open orders after cancelAll', ledger.listOpenOrders().length, 0);
  eq('order history keeps everything', ledger.listOrders().length, 5);
  eq('order ids are sequential', ledger.listOrders()[4].id, 'paper-5');

  // Valuation with an unknown price counts as 0, never guessed
  const ledger2 = new PaperLedger({ startingCad: 0 });
  ledger2.holdings.set('BTC', 1);
  eq('holdings without a price value at 0', ledger2.getAccount().portfolio_value, 0);
  ledger2.notePrice('BTC', 90000);
  eq('notePrice values the holdings', ledger2.getAccount().portfolio_value, 90000);
  ledger2.notePrice('BTC', -5);
  eq('invalid price is ignored', ledger2.getLastPrice('BTC'), 90000);
}

// ---------- guardrails ----------
console.log('\n[guardrails]');
{
  const base = { autoTradingEnabled: true, killSwitch: false, minConfidence: 75, maxPositionPct: 10, dailyLossKillPct: 2 };
  const snap = { portfolioValue: 10000, dayPnlPct: 0, currentPositionValue: 0 };

  eq('auto enabled passes', checkAutoEnabled(base).allowed, true);
  eq('auto disabled blocks', checkAutoEnabled({ ...base, autoTradingEnabled: false }).reason, BLOCK_REASONS.AUTO_DISABLED);
  eq('kill switch off passes', checkKillSwitch(base).allowed, true);
  eq('kill switch on blocks', checkKillSwitch({ ...base, killSwitch: true }).reason, BLOCK_REASONS.KILL_SWITCH);

  eq('confidence 75 passes at minimum 75', checkConfidence(75, 75).allowed, true);
  eq('confidence 90 passes', checkConfidence(90, 75).allowed, true);
  eq('confidence 74 blocks', checkConfidence(74, 75).reason, BLOCK_REASONS.LOW_CONFIDENCE);
  eq('missing confidence fails closed', checkConfidence(undefined, 75).reason, BLOCK_REASONS.LOW_CONFIDENCE);
  eq('NaN confidence fails closed', checkConfidence(NaN, 75).reason, BLOCK_REASONS.LOW_CONFIDENCE);

  eq('position 10% exactly passes', checkPositionSize(1000, 10000, 10).allowed, true);
  eq('position 5% passes', checkPositionSize(500, 10000, 10).allowed, true);
  eq('position 10.01% blocks', checkPositionSize(1001, 10000, 10).reason, BLOCK_REASONS.POSITION_TOO_LARGE);
  eq('unknown portfolio fails closed', checkPositionSize(100, 0, 10).reason, BLOCK_REASONS.POSITION_TOO_LARGE);
  eq('unknown position fails closed', checkPositionSize(NaN, 10000, 10).reason, BLOCK_REASONS.POSITION_TOO_LARGE);
  eq('negative position fails closed', checkPositionSize(-1, 10000, 10).reason, BLOCK_REASONS.POSITION_TOO_LARGE);

  eq('day P&L 0 passes', checkDailyLoss(0, 2).allowed, true);
  eq('day P&L -2% exactly passes', checkDailyLoss(-2, 2).allowed, true);
  eq('day P&L -2.01% blocks', checkDailyLoss(-2.01, 2).reason, BLOCK_REASONS.DAILY_LOSS_LIMIT);
  eq('day P&L +5% passes', checkDailyLoss(5, 2).allowed, true);
  eq('unknown day P&L fails closed', checkDailyLoss(undefined, 2).reason, BLOCK_REASONS.DAILY_LOSS_LIMIT);

  const full = evaluateAutoGuardrails(base, { confidence: 90, orderValue: 500, snapshot: snap });
  eq('all guardrails pass', full.allowed, true);
  eq('auto disabled is checked first', evaluateAutoGuardrails({ ...base, autoTradingEnabled: false }, { confidence: 90, orderValue: 500, snapshot: snap }).reason, BLOCK_REASONS.AUTO_DISABLED);
  eq('kill switch blocks auto', evaluateAutoGuardrails({ ...base, killSwitch: true }, { confidence: 90, orderValue: 500, snapshot: snap }).reason, BLOCK_REASONS.KILL_SWITCH);
  eq('low confidence blocks auto', evaluateAutoGuardrails(base, { confidence: 10, orderValue: 500, snapshot: snap }).reason, BLOCK_REASONS.LOW_CONFIDENCE);
  eq('oversized position blocks auto', evaluateAutoGuardrails(base, { confidence: 90, orderValue: 5000, snapshot: snap }).reason, BLOCK_REASONS.POSITION_TOO_LARGE);
  eq('daily loss blocks auto', evaluateAutoGuardrails(base, { confidence: 90, orderValue: 500, snapshot: { ...snap, dayPnlPct: -5 } }).reason, BLOCK_REASONS.DAILY_LOSS_LIMIT);
  eq('unknown order value fails closed', evaluateAutoGuardrails(base, { confidence: 90, orderValue: NaN, snapshot: snap }).reason, BLOCK_REASONS.POSITION_TOO_LARGE);

  eq('manual passes with kill off', evaluateManualGuardrails(base).allowed, true);
  eq('manual blocked by kill switch', evaluateManualGuardrails({ ...base, killSwitch: true }).reason, BLOCK_REASONS.KILL_SWITCH);
}

// ---------- trader ----------
console.log('\n[trader]');
{
  function mockPaperClient() {
    const calls = [];
    return {
      calls,
      account: { portfolio_value: 10000, cash: 10000 },
      positions: [],
      openOrders: [],
      async getAccount() { return this.account; },
      async listPositions() { return this.positions; },
      async listOpenOrders() { return this.openOrders; },
      async placeMarketOrder(args) {
        calls.push({ fn: 'placeMarketOrder', args });
        return { id: 'paper-1', ...args, status: 'filled' };
      },
      async placeLimitOrder(args) {
        calls.push({ fn: 'placeLimitOrder', args });
        return { id: 'paper-2', ...args, status: 'open' };
      },
      async cancelOrder(id) { calls.push({ fn: 'cancelOrder', id }); return { id }; },
      async cancelAllOrders() { calls.push({ fn: 'cancelAllOrders' }); return []; },
    };
  }

  function traderConfig(overrides = {}) {
    return {
      executionMode: 'paper',
      isLive: false,
      paperOnly: true,
      paperStartingCad: 10000,
      autoTradingEnabled: false,
      killSwitch: false,
      minConfidence: 75,
      maxPositionPct: 10,
      dailyLossKillPct: 2,
      ...overrides,
    };
  }

  const snap = { portfolioValue: 10000, dayPnlPct: 0, currentPositionValue: 0 };

  // Manual paper order
  {
    const client = mockPaperClient();
    const trader = new Trader(traderConfig(), client);
    const res = await trader.placeManualOrder({ symbol: 'BTC', qty: 0.01, side: 'buy', type: 'market', priceHint: 100000 });
    eq('manual paper order allowed', res.allowed, true);
    eq('manual paper order id', res.orderId, 'paper-1');
    eq('manual paper order mode is paper', res.executionMode, 'paper');
    eq('client received the market order', client.calls.length, 1);
  }
  // Kill switch blocks manual
  {
    const client = mockPaperClient();
    const trader = new Trader(traderConfig({ killSwitch: true }), client);
    const res = await trader.placeManualOrder({ symbol: 'BTC', qty: 0.01, side: 'buy', priceHint: 100000 });
    eq('kill switch blocks manual order', res.allowed, false);
    eq('kill switch block reason', res.blockReason, 'kill_switch_on');
    eq('kill switch: client never called', client.calls.length, 0);
  }
  // Execution-mode gate
  {
    const client = mockPaperClient();
    const trader = new Trader(traderConfig(), client);
    const liveRes = await trader.placeManualOrder({ symbol: 'BTC', qty: 0.01, side: 'buy', priceHint: 100000, execution_mode: 'live' });
    eq('live order refused in paper mode', liveRes.allowed, false);
    eq('live refusal reason', liveRes.blockReason, 'live_not_unlocked');
    eq('live refusal: client never called', client.calls.length, 0);
    const badRes = await trader.placeManualOrder({ symbol: 'BTC', qty: 0.01, side: 'buy', priceHint: 100000, execution_mode: 'real' });
    eq('unknown execution_mode refused', badRes.allowed, false);
    eq('unknown mode reason', badRes.blockReason, 'invalid_execution_mode');
    const paperRes = await trader.placeManualOrder({ symbol: 'BTC', qty: 0.01, side: 'buy', priceHint: 100000, execution_mode: 'paper' });
    eq('explicit paper mode allowed', paperRes.allowed, true);
  }
  // Paper validation errors become blocked decisions, not throws
  {
    const failing = mockPaperClient();
    failing.placeMarketOrder = async () => {
      const err = new Error('insufficient paper cash: need 999999 CAD, have 10000 CAD');
      err.code = 'insufficient_funds';
      throw err;
    };
    const trader = new Trader(traderConfig(), failing);
    const res = await trader.placeManualOrder({ symbol: 'BTC', qty: 10, side: 'buy', priceHint: 99999 });
    eq('insufficient funds becomes a blocked decision', res.allowed, false);
    eq('blocked reason is the paper code', res.blockReason, 'insufficient_funds');
  }
  // Limit order path
  {
    const client = mockPaperClient();
    const trader = new Trader(traderConfig(), client);
    const res = await trader.placeManualOrder({ symbol: 'ETH', qty: 1, side: 'sell', type: 'limit', limit_price: 5000 });
    eq('manual limit order allowed', res.allowed, true);
    eq('limit goes through placeLimitOrder', client.calls[0].fn, 'placeLimitOrder');
  }
  // Auto: disabled by default
  {
    const client = mockPaperClient();
    const trader = new Trader(traderConfig(), client);
    const res = await trader.evaluateSignal({ symbol: 'BTC', direction: 'bullish', confidence: 95, qty: 0.01, priceHint: 100000, snapshot: snap });
    eq('auto signal refused while OFF', res.allowed, false);
    eq('auto refusal reason', res.blockReason, 'auto_trading_disabled');
    eq('auto OFF: client never called', client.calls.length, 0);
  }
  // Auto: enabled + guardrails pass
  {
    const client = mockPaperClient();
    const autoMode = { isEnabled: () => true, generation: 0 };
    const trader = new Trader(traderConfig({ autoTradingEnabled: true }), client, autoMode);
    const res = await trader.evaluateSignal({ symbol: 'BTC', direction: 'bullish', confidence: 95, qty: 0.01, priceHint: 100000, snapshot: snap });
    eq('auto signal allowed when ON + guardrails pass', res.allowed, true);
    eq('auto order placed', client.calls.length, 1);
  }
  // Auto: low confidence blocks
  {
    const client = mockPaperClient();
    const autoMode = { isEnabled: () => true, generation: 0 };
    const trader = new Trader(traderConfig({ autoTradingEnabled: true }), client, autoMode);
    const res = await trader.evaluateSignal({ symbol: 'BTC', direction: 'bullish', confidence: 50, qty: 0.01, priceHint: 100000, snapshot: snap });
    eq('auto low confidence blocked', res.allowed, false);
    eq('auto low confidence reason', res.blockReason, 'confidence_below_minimum');
    eq('auto blocked: client never called', client.calls.length, 0);
  }
  // Auto: bearish => sell
  {
    const client = mockPaperClient();
    const autoMode = { isEnabled: () => true, generation: 0 };
    const trader = new Trader(traderConfig({ autoTradingEnabled: true }), client, autoMode);
    const res = await trader.evaluateSignal({ symbol: 'BTC', direction: 'bearish', confidence: 95, qty: 0.01, priceHint: 100000, snapshot: snap });
    eq('bearish signal sells', res.side, 'sell');
    eq('bearish order placed', res.allowed, true);
  }
  // Auto: disable mid-flight aborts before the broker call
  {
    const client = mockPaperClient();
    let enabled = true;
    const gen = { value: 0 };
    const autoMode = {
      isEnabled: () => enabled,
      get generation() { return gen.value; },
    };
    const trader = new Trader(traderConfig({ autoTradingEnabled: true }), client, autoMode);
    const pending = trader.evaluateSignal({ symbol: 'BTC', direction: 'bullish', confidence: 95, qty: 0.01, priceHint: 100000, snapshot: snap });
    enabled = false;
    gen.value += 1;
    const res = await pending;
    eq('mid-flight disable aborts the order', res.allowed, false);
    eq('mid-flight abort reason', res.blockReason, 'auto_trading_disabled');
    eq('mid-flight abort: client never called', client.calls.length, 0);
  }
  // Auto: live execution_mode refused in paper mode before guardrails
  {
    const client = mockPaperClient();
    const autoMode = { isEnabled: () => true, generation: 0 };
    const trader = new Trader(traderConfig({ autoTradingEnabled: true }), client, autoMode);
    const res = await trader.evaluateSignal({ symbol: 'BTC', direction: 'bullish', confidence: 95, qty: 0.01, priceHint: 100000, snapshot: snap, execution_mode: 'live' });
    eq('auto live request refused in paper mode', res.allowed, false);
    eq('auto live refusal reason', res.blockReason, 'live_not_unlocked');
  }
  // Read-through helpers
  {
    const client = mockPaperClient();
    const trader = new Trader(traderConfig(), client);
    eq('getAccount passes through', (await trader.getAccount()).portfolio_value, 10000);
    eq('listPositions passes through', (await trader.listPositions()).length, 0);
    eq('listOpenOrders passes through', (await trader.listOpenOrders()).length, 0);
  }

  // adaptLiveClient maps the NDAX live client to the Trader interface
  {
    const live = {
      calls: [],
      async getAccountPositions() {
        return [
          { productSymbol: 'CAD', productId: 3, amount: 5000, hold: 100 },
          { productSymbol: 'BTC', productId: 1, amount: 0.05, hold: 0 },
        ];
      },
      async resolveInstrumentId(symbol) {
        return symbol === 'BTC' ? 47 : 52;
      },
      async getLevel1(instrumentId) {
        return { lastTradedPx: instrumentId === 47 ? 100000 : 5000 };
      },
      async getOpenOrders() {
        return [{ OrderId: 9, ClientOrderId: 1, Instrument: 47, Side: 'Buy', Quantity: 0.01, Price: 99000, OrderType: 'Limit', OrderState: 'Working' }];
      },
      async sendOrder(args) { this.calls.push(args); return { status: 'Accepted', OrderId: 77 }; },
      async cancelOrder(id) { return { result: true }; },
      async cancelAllOrders() { return { result: true }; },
    };
    const adapted = adaptLiveClient(live);
    const acc = await adapted.getAccount();
    eq('live adapter cash is CAD minus hold', acc.cash, 4900);
    eq('live adapter values BTC at last price', acc.holdings_value, 5000);
    eq('live adapter portfolio value', acc.portfolio_value, 9900);
    eq('live adapter mode is live', acc.mode, 'live');
    const positions = await adapted.listPositions();
    eq('live adapter lists 2 positions', positions.length, 2);
    const open = await adapted.listOpenOrders();
    eq('live adapter maps open orders', open[0].id, 9);
    eq('live adapter maps order side', open[0].side, 'Buy');
    const placed = await adapted.placeMarketOrder({ symbol: 'BTC', qty: 0.01, side: 'buy' });
    eq('live adapter market order delegates to sendOrder', placed.OrderId, 77);
    eq('live adapter sends market type', live.calls[0].type, 'market');

    // A price fetch failure values that holding at 0 (never guessed)
    const flaky = {
      async getAccountPositions() {
        return [
          { productSymbol: 'CAD', productId: 3, amount: 1000, hold: 0 },
          { productSymbol: 'ETH', productId: 2, amount: 2, hold: 0 },
        ];
      },
      async resolveInstrumentId() { throw new Error('boom'); },
      async getLevel1() { throw new Error('boom'); },
    };
    const flakyAcc = await adaptLiveClient(flaky).getAccount();
    eq('unpriced holding values at 0', flakyAcc.holdings_value, 0);
    eq('unpriced holding flags prices_partial', flakyAcc.prices_partial, true);
  }
}

// ---------- auto-mode ----------
console.log('\n[auto-mode]');
{
  const dir = mkdtempSync(join(tmpdir(), 'ndax-auto-'));
  const stateFile = join(dir, 'auto-mode.json');
  const quiet = () => {};
  const mode = createAutoMode({ stateFile, envConsent: false, logger: quiet });
  eq('auto starts OFF', mode.isEnabled(), false);
  eq('auto status OFF', mode.status().autoTradingEnabled, false);
  const on = mode.enable('test');
  eq('enable flips ON', on.autoTradingEnabled, true);
  eq('enable records toggledBy', on.toggledBy, 'test');
  const off = mode.disable('test');
  eq('disable flips OFF', off.autoTradingEnabled, false);
  const genBefore = mode.generation;
  mode.disable();
  ok('disable bumps the generation', mode.generation > genBefore);

  // Persist ON + restore only with env consent
  const mode2 = createAutoMode({ stateFile, envConsent: false, logger: quiet });
  mode2.enable('persist');
  const restoredNoConsent = createAutoMode({ stateFile, envConsent: false, logger: quiet });
  eq('persisted ON does NOT restore without env consent', restoredNoConsent.isEnabled(), false);
  const restoredWithConsent = createAutoMode({ stateFile, envConsent: true, logger: quiet });
  eq('persisted ON restores with env consent', restoredWithConsent.isEnabled(), true);

  // Corrupt state file fails safe to OFF
  writeFileSync(stateFile, '{not json', 'utf8');
  const corrupt = createAutoMode({ stateFile, envConsent: true, logger: quiet });
  eq('corrupt state file starts OFF', corrupt.isEnabled(), false);

  // No state file at all starts OFF
  const fresh = createAutoMode({ stateFile: join(dir, 'missing.json'), envConsent: true, logger: quiet });
  eq('missing state file starts OFF', fresh.isEnabled(), false);

  // State file holds no credential
  mode.enable('check-content');
  const raw = readFileSync(stateFile, 'utf8');
  ok('state file contains no secret-like keys', !/secret|password|api[_-]?key/i.test(raw));
}

// ---------- server ----------
console.log('\n[server]');
{
  // Minimal req/res harness for the node:http handler.
  async function callHandler(handler, { method, path, body = undefined, ip = '127.0.0.1' }) {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = {
      method,
      url: path,
      headers: {},
      socket: { remoteAddress: ip },
      [Symbol.asyncIterator]: async function* () {
        for (const c of chunks) yield c;
      },
    };
    let captured = null;
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(b) { captured = { status: this.status, headers: this.headers, body: b ? JSON.parse(b) : null }; },
    };
    await handler(req, res);
    return captured;
  }

  function paperSetup() {
    const dir = mkdtempSync(join(tmpdir(), 'ndax-server-'));
    const config = loadConfig({ ...DUMMY_ENV, PORT: '3002' });
    const autoMode = createAutoMode({ stateFile: join(dir, 'auto-mode.json'), envConsent: false, logger: () => {} });
    const trader = buildTrader(config, autoMode);
    const handler = createHandler({ config, trader, autoMode });
    return { config, autoMode, trader, handler };
  }

  // buildTrader wiring
  {
    const dir = mkdtempSync(join(tmpdir(), 'ndax-build-'));
    const paperConfig = loadConfig({ ...DUMMY_ENV });
    const paperTrader = buildTrader(paperConfig, createAutoMode({ stateFile: join(dir, 'a.json'), envConsent: false, logger: () => {} }));
    ok('buildTrader in paper mode uses the paper ledger', paperTrader.client instanceof PaperLedger);
    throws('buildTrader in live mode without keys fails fast', () =>
      buildTrader(
        { ...paperConfig, paperOnly: false, isLive: true, executionMode: 'live', apiKey: '', apiSecret: '', userId: '' },
        createAutoMode({ stateFile: join(dir, 'b.json'), envConsent: false, logger: () => {} })
      ), 'NDAX_API_KEY');
  }

  const { handler, autoMode } = paperSetup();

  const health = await callHandler(handler, { method: 'GET', path: '/health' });
  eq('health is 200', health.status, 200);
  eq('health paperOnly true', health.body.paperOnly, true);
  eq('health executionMode paper', health.body.executionMode, 'paper');
  eq('health isLive false', health.body.isLive, false);
  eq('health restBaseUrl is NDAX', health.body.restBaseUrl, NDAX_REST_BASE_URL);
  eq('health killSwitch false', health.body.killSwitch, false);
  eq('health minConfidence 75', health.body.minConfidence, 75);
  eq('health paperStartingCad 10000', health.body.paperStartingCad, 10000);
  eq('health carries nosniff', health.headers['X-Content-Type-Options'], 'nosniff');
  eq('health carries DENY frame', health.headers['X-Frame-Options'], 'DENY');
  eq('health carries no-store', health.headers['Cache-Control'], 'no-store');

  const account = await callHandler(handler, { method: 'GET', path: '/account' });
  eq('account is 200', account.status, 200);
  eq('account starts with 10000 CAD', account.body.cash, 10000);

  const buy = await callHandler(handler, {
    method: 'POST', path: '/orders',
    body: { symbol: 'BTC', qty: 0.01, side: 'buy', type: 'market', priceHint: 100000 },
  });
  eq('paper buy returns 201', buy.status, 201);
  eq('paper buy allowed', buy.body.allowed, true);
  eq('paper buy order id', buy.body.orderId, 'paper-1');

  const liveOrder = await callHandler(handler, {
    method: 'POST', path: '/orders',
    body: { symbol: 'BTC', qty: 0.01, side: 'buy', type: 'market', priceHint: 100000, execution_mode: 'live' },
  });
  eq('live order in paper mode is 403', liveOrder.status, 403);
  eq('live order block reason', liveOrder.body.blockReason, 'live_not_unlocked');

  const noPrice = await callHandler(handler, {
    method: 'POST', path: '/orders',
    body: { symbol: 'BTC', qty: 0.01, side: 'buy', type: 'market' },
  });
  eq('market order without priceHint is 403', noPrice.status, 403);
  eq('missing price reason', noPrice.body.blockReason, 'price_required');

  const limit = await callHandler(handler, {
    method: 'POST', path: '/orders',
    body: { symbol: 'ETH', qty: 1, side: 'buy', type: 'limit', limit_price: 4000 },
  });
  eq('limit order returns 201', limit.status, 201);
  const orders = await callHandler(handler, { method: 'GET', path: '/orders' });
  eq('one open order listed', orders.body.length, 1);
  eq('open order is the limit', orders.body[0].type, 'limit');
  const cancelled = await callHandler(handler, { method: 'DELETE', path: `/orders/${orders.body[0].id}` });
  eq('cancel one order is 200', cancelled.status, 200);
  eq('cancelled order status', cancelled.body.status, 'cancelled');
  const ordersAfter = await callHandler(handler, { method: 'GET', path: '/orders' });
  eq('no open orders after cancel', ordersAfter.body.length, 0);

  const positions = await callHandler(handler, { method: 'GET', path: '/positions' });
  eq('positions list has the BTC holding', positions.body.length, 1);
  eq('position symbol is BTC', positions.body[0].symbol, 'BTC');

  const autoStatus = await callHandler(handler, { method: 'GET', path: '/auto/status' });
  eq('auto status starts OFF', autoStatus.body.autoTradingEnabled, false);
  const enabled = await callHandler(handler, { method: 'POST', path: '/auto/enable', body: { toggledBy: 'test' } });
  eq('auto enable returns ON', enabled.body.autoTradingEnabled, true);
  const disabled = await callHandler(handler, { method: 'POST', path: '/auto/disable', body: { toggledBy: 'test' } });
  eq('auto disable returns OFF', disabled.body.autoTradingEnabled, false);
  ok('auto switch state is visible to the handler', autoMode.isEnabled() === false);

  const evalOff = await callHandler(handler, {
    method: 'POST', path: '/signals/evaluate',
    body: { symbol: 'BTC', direction: 'bullish', confidence: 95, qty: 0.001, priceHint: 100000 },
  });
  eq('evaluate with auto OFF is 503', evalOff.status, 503);
  eq('evaluate OFF reason', evalOff.body.blockReason, 'auto_trading_disabled');

  await callHandler(handler, { method: 'POST', path: '/auto/enable', body: { toggledBy: 'test' } });
  const evalOn = await callHandler(handler, {
    method: 'POST', path: '/signals/evaluate',
    body: { symbol: 'BTC', direction: 'bullish', confidence: 95, qty: 0.001, priceHint: 100000, snapshot: { portfolioValue: 10000, dayPnlPct: 0, currentPositionValue: 0 } },
  });
  eq('evaluate with auto ON + snapshot is 201', evalOn.status, 201);
  eq('evaluate ON order allowed', evalOn.body.allowed, true);

  const evalNoSnap = await callHandler(handler, {
    method: 'POST', path: '/signals/evaluate',
    body: { symbol: 'ETH', direction: 'bullish', confidence: 95, qty: 0.01, priceHint: 5000 },
  });
  eq('evaluate without snapshot fetches it live (201)', evalNoSnap.status, 201);

  const evalLowConf = await callHandler(handler, {
    method: 'POST', path: '/signals/evaluate',
    body: { symbol: 'BTC', direction: 'bullish', confidence: 10, qty: 0.001, priceHint: 100000 },
  });
  eq('evaluate with low confidence is 403', evalLowConf.status, 403);
  eq('evaluate low confidence reason', evalLowConf.body.blockReason, 'confidence_below_minimum');
  await callHandler(handler, { method: 'POST', path: '/auto/disable', body: { toggledBy: 'test' } });

  const notFound = await callHandler(handler, { method: 'GET', path: '/nope' });
  eq('unknown path is 404', notFound.status, 404);
  eq('unknown path error', notFound.body.error, 'not_found');

  const tooBig = await callHandler(handler, {
    method: 'POST', path: '/orders',
    body: { data: 'x'.repeat(1024 * 1024 + 1) },
  });
  eq('body over 1 MB is 413', tooBig.status, 413);
  eq('body too large error', tooBig.body.error, 'body_too_large');

  // Rate limit: 120 allowed, 121st refused (fresh handler, same IP)
  {
    const fresh = paperSetup();
    let last = null;
    for (let i = 0; i < 121; i += 1) {
      last = await callHandler(fresh.handler, { method: 'GET', path: '/health', ip: '10.0.0.9' });
    }
    eq('121st request in a minute is 429', last.status, 429);
    eq('rate limit error', last.body.error, 'rate_limited');
    ok('rate limit sends Retry-After', Number(last.headers['Retry-After']) >= 1);
    const otherIp = await callHandler(fresh.handler, { method: 'GET', path: '/health', ip: '10.0.0.10' });
    eq('a different IP is not limited', otherIp.status, 200);
  }

  // Error redaction: a secret-looking string in a thrown error never leaks
  {
    const throwingTrader = {
      async getAccount() { throw new Error('upstream blew up NDAX_API_SECRET=abc123-leaked'); },
      async listPositions() { return []; },
      async listOpenOrders() { return []; },
      async placeManualOrder() { throw new Error('x'); },
      async cancelOrder() { throw new Error('x'); },
      async cancelAllOrders() { throw new Error('x'); },
      async evaluateSignal() { throw new Error('x'); },
    };
    const dir = mkdtempSync(join(tmpdir(), 'ndax-redact-'));
    const cfg = loadConfig({ ...DUMMY_ENV });
    const am = createAutoMode({ stateFile: join(dir, 'a.json'), envConsent: false, logger: () => {} });
    const h = createHandler({ config: cfg, trader: throwingTrader, autoMode: am });
    const res = await callHandler(h, { method: 'GET', path: '/account' });
    eq('upstream error is 500', res.status, 500);
    ok('secret value is redacted from the error', !String(res.body.error).includes('abc123-leaked'));
    ok('redaction marker is present', String(res.body.error).includes('[redacted]'));
  }
}

// ---------- summary ----------
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
