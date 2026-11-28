// Runtime toggle for OMEGA AI auto trading (MarketPulse / Fame Software).
//
// Steve's decision (27 nov. 2026): auto trading exists but is SWITCHABLE
// (enclenchable) — manual stays the default. Auto can be turned ON and OFF
// at runtime via the HTTP endpoints (GET /auto/status, POST /auto/enable,
// POST /auto/disable). Disabling takes effect immediately: no new auto
// order after disable, and an in-flight auto evaluation is aborted before
// any broker call.
//
// State model — two layers, both must agree for auto to be ON:
//   1. In-memory runtime state (the switch itself), persisted to a local
//      JSON file (state/auto-mode.json). The file holds ONLY a boolean +
//      timestamps — never any credential.
//   2. Env consent: AUTO_TRADING_ENABLED=true. This is the operator's
//      standing permission for auto to run at all.
//
// Startup rule (fail-safe): the server ALWAYS starts with auto OFF, UNLESS
// BOTH the persisted state is ON *and* env consent (AUTO_TRADING_ENABLED)
// is true. If either is missing/false/corrupt, auto starts OFF. Toggling
// at runtime via the endpoints does not need env consent — the switch
// itself is the authority while the server runs; env consent only gates
// the automatic restore across restarts.
//
// Disabling bumps an internal `generation` counter. evaluateSignal()
// captures the generation when it starts and re-checks it right before
// the broker call (after an event-loop yield, so a concurrent disable can
// land): if the generation changed, the evaluation is aborted and no
// order is placed. The kill switch and all other guardrails are untouched
// — they are enforced separately by src/guardrails.js.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

function defaultLogger(entry) {
  console.log(JSON.stringify(entry));
}

function safeToggledBy(value) {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim().slice(0, 80);
  }
  return 'api';
}

export function createAutoMode({ stateFile, envConsent = false, logger = defaultLogger } = {}) {
  const state = {
    enabled: false,
    since: null,
    toggledBy: null,
    generation: 0,
  };

  function persist() {
    if (!stateFile) return;
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      const payload = JSON.stringify(
        { enabled: state.enabled, since: state.since, toggledBy: state.toggledBy },
        null,
        2
      );
      // Atomic-ish write: temp file + rename, so a crash never leaves a
      // half-written state file behind.
      const tmp = `${stateFile}.tmp`;
      writeFileSync(tmp, payload, 'utf8');
      renameSync(tmp, stateFile);
    } catch (err) {
      logger({
        ts: new Date().toISOString(),
        level: 'error',
        event: 'auto_mode_persist_failed',
        error: String(err && err.message ? err.message : err),
      });
    }
  }

  function logToggle(action, previous) {
    logger({
      ts: new Date().toISOString(),
      level: 'info',
      event: 'auto_mode_toggle',
      action,
      previous,
      enabled: state.enabled,
      since: state.since,
      toggledBy: state.toggledBy,
    });
  }

  // --- Restore persisted state (startup rule) ---
  // Auto restores ON only if the persisted file says ON *and* env consent
  // (AUTO_TRADING_ENABLED=true) is present. Anything else -> OFF.
  let restored = false;
  if (stateFile) {
    try {
      const raw = readFileSync(stateFile, 'utf8');
      const saved = JSON.parse(raw);
      if (saved && saved.enabled === true && envConsent === true) {
        state.enabled = true;
        state.since = typeof saved.since === 'string' ? saved.since : new Date().toISOString();
        state.toggledBy = typeof saved.toggledBy === 'string' ? saved.toggledBy : 'restored';
        restored = true;
      }
    } catch {
      // Missing, unreadable or corrupt state file -> start OFF (fail-safe).
      state.enabled = false;
      state.since = null;
      state.toggledBy = null;
    }
  }
  logger({
    ts: new Date().toISOString(),
    level: 'info',
    event: 'auto_mode_init',
    enabled: state.enabled,
    restored,
    envConsent: envConsent === true,
  });

  return {
    isEnabled() {
      return state.enabled;
    },
    get generation() {
      return state.generation;
    },
    status() {
      // Never exposes any credential — only the switch state.
      return {
        autoTradingEnabled: state.enabled,
        since: state.since,
        toggledBy: state.toggledBy,
      };
    },
    enable(toggledBy = 'api') {
      const previous = state.enabled;
      state.enabled = true;
      state.since = new Date().toISOString();
      state.toggledBy = safeToggledBy(toggledBy);
      persist();
      logToggle('enable', previous);
      return this.status();
    },
    disable(toggledBy = 'api') {
      const previous = state.enabled;
      state.enabled = false;
      // Bump the generation so any in-flight evaluation aborts.
      state.generation += 1;
      state.since = new Date().toISOString();
      state.toggledBy = safeToggledBy(toggledBy);
      persist();
      logToggle('disable', previous);
      return this.status();
    },
  };
}
