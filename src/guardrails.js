// OMEGA AI auto-mode guardrails (MarketPulse / Fame Software).
// Pure logic — no network, no credentials. Every function is unit-tested in
// test/run-tests.js without any NDAX call.
//
// Identical rules to the Alpaca connector (the two connectors share the
// same safety policy):
//   1. Global KILL_SWITCH blocks EVERYTHING (manual and auto).
//   2. Auto only: confidence must be >= minConfidence (default 75).
//   3. Auto only: the new position must stay <= maxPositionPct % of the
//      portfolio per symbol (default 10%).
//   4. Auto only: daily loss kill-switch — if today's P&L is worse than
//      -dailyLossKillPct % (default -2%), all auto trading stops.
// Manual orders bypass rules 2-4 but NEVER rule 1.

export const BLOCK_REASONS = {
  KILL_SWITCH: 'kill_switch_on',
  AUTO_DISABLED: 'auto_trading_disabled',
  LOW_CONFIDENCE: 'confidence_below_minimum',
  POSITION_TOO_LARGE: 'position_exceeds_max_pct',
  DAILY_LOSS_LIMIT: 'daily_loss_limit_reached',
};

// Auto trading master switch. When false (the default), NO auto order may
// be placed, even if every guardrail would pass.
export function checkAutoEnabled(config) {
  if (config.autoTradingEnabled !== true) {
    return {
      allowed: false,
      reason: BLOCK_REASONS.AUTO_DISABLED,
      detail: 'Auto trading is DISABLED (AUTO_TRADING_ENABLED is not true) — manual mode only',
    };
  }
  return { allowed: true, reason: null, detail: null };
}

export function checkKillSwitch(config) {
  if (config.killSwitch === true) {
    return { allowed: false, reason: BLOCK_REASONS.KILL_SWITCH, detail: 'Global KILL_SWITCH is ON' };
  }
  return { allowed: true, reason: null, detail: null };
}

export function checkConfidence(confidence, minConfidence) {
  if (!Number.isFinite(confidence)) {
    return { allowed: false, reason: BLOCK_REASONS.LOW_CONFIDENCE, detail: 'confidence is missing or not a number' };
  }
  if (confidence < minConfidence) {
    return {
      allowed: false,
      reason: BLOCK_REASONS.LOW_CONFIDENCE,
      detail: `confidence ${confidence} < minimum ${minConfidence}`,
    };
  }
  return { allowed: true, reason: null, detail: null };
}

// positionValueAfter: market value of the position AFTER this order, in the
// account currency (CAD). portfolioValue: total portfolio value. Both must
// be positive numbers; a zero/unknown portfolio blocks the trade (fail closed).
export function checkPositionSize(positionValueAfter, portfolioValue, maxPositionPct) {
  if (!Number.isFinite(portfolioValue) || portfolioValue <= 0) {
    return { allowed: false, reason: BLOCK_REASONS.POSITION_TOO_LARGE, detail: 'portfolio value unknown — fail closed' };
  }
  if (!Number.isFinite(positionValueAfter) || positionValueAfter < 0) {
    return { allowed: false, reason: BLOCK_REASONS.POSITION_TOO_LARGE, detail: 'position value unknown — fail closed' };
  }
  const pct = (positionValueAfter / portfolioValue) * 100;
  if (pct > maxPositionPct) {
    return {
      allowed: false,
      reason: BLOCK_REASONS.POSITION_TOO_LARGE,
      detail: `position would be ${pct.toFixed(2)}% of portfolio > max ${maxPositionPct}%`,
    };
  }
  return { allowed: true, reason: null, detail: null };
}

// dayPnlPct: today's profit/loss as a percent of portfolio (negative = loss).
// Blocks auto trading when dayPnlPct < -dailyLossKillPct.
export function checkDailyLoss(dayPnlPct, dailyLossKillPct) {
  if (!Number.isFinite(dayPnlPct)) {
    return { allowed: false, reason: BLOCK_REASONS.DAILY_LOSS_LIMIT, detail: 'day P&L unknown — fail closed' };
  }
  if (dayPnlPct < -Math.abs(dailyLossKillPct)) {
    return {
      allowed: false,
      reason: BLOCK_REASONS.DAILY_LOSS_LIMIT,
      detail: `day P&L ${dayPnlPct}% < limit -${dailyLossKillPct}%`,
    };
  }
  return { allowed: true, reason: null, detail: null };
}

// Full auto-mode evaluation. `snapshot` is account state the caller fetched
// from the account: { portfolioValue, dayPnlPct, currentPositionValue }.
// `orderValue` is the market value of the order being considered.
// Returns { allowed, reason, detail, checks } — first failing check wins.
// The auto master switch is checked FIRST: if auto trading is disabled,
// nothing else is evaluated and no order is ever placed.
export function evaluateAutoGuardrails(config, { confidence, orderValue, snapshot }) {
  const checks = [];
  const auto = checkAutoEnabled(config);
  checks.push({ name: 'auto_enabled', ...auto });
  if (!auto.allowed) return { allowed: false, reason: auto.reason, detail: auto.detail, checks };

  const kill = checkKillSwitch(config);
  checks.push({ name: 'kill_switch', ...kill });
  if (!kill.allowed) return { allowed: false, reason: kill.reason, detail: kill.detail, checks };

  const conf = checkConfidence(confidence, config.minConfidence);
  checks.push({ name: 'confidence', ...conf });
  if (!conf.allowed) return { allowed: false, reason: conf.reason, detail: conf.detail, checks };

  const positionValueAfter = (snapshot.currentPositionValue || 0) + orderValue;
  const size = checkPositionSize(positionValueAfter, snapshot.portfolioValue, config.maxPositionPct);
  checks.push({ name: 'position_size', ...size });
  if (!size.allowed) return { allowed: false, reason: size.reason, detail: size.detail, checks };

  const loss = checkDailyLoss(snapshot.dayPnlPct, config.dailyLossKillPct);
  checks.push({ name: 'daily_loss', ...loss });
  if (!loss.allowed) return { allowed: false, reason: loss.reason, detail: loss.detail, checks };

  return { allowed: true, reason: null, detail: 'all guardrails passed', checks };
}

// Manual-mode evaluation: only the kill switch applies.
export function evaluateManualGuardrails(config) {
  const kill = checkKillSwitch(config);
  return { allowed: kill.allowed, reason: kill.reason, detail: kill.detail, checks: [{ name: 'kill_switch', ...kill }] };
}
