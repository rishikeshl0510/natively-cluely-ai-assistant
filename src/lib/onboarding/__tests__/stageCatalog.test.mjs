// src/lib/onboarding/__tests__/stageCatalog.test.mjs
//
// Decision-engine tests for the stage catalog. Validates the permissions
// stage's shouldShowToaster behavior against fixture contexts.
//
// Trimmed (2026-10): every other stage (browser_extension, profile_intelligence,
// modes_manager, trial_promo, quiet_window, support, ads, review_prompt) was
// removed from the catalog along with its UI — those stages' tests went with
// them. Permissions is a real OS-permission request, not a nag, so it and its
// coverage stay.
//
// Run: node --experimental-strip-types --test src/lib/onboarding/__tests__/stageCatalog.test.mjs
// (--experimental-strip-types is required: this file imports stageCatalog.ts
// directly, see the drain-loop invariant below.)

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { shouldShowToaster } from '../orchestrator.mjs';
import { STAGES } from '../stageCatalog.mjs';
import { STAGES as STAGES_TS } from '../stageCatalog.ts';

// ─── Drain-loop safety invariant ────────────────────────────────────
// A gate-only stage is auto-completed inside evaluateAndDispatch()'s
// `do { … } while (progressMade && !activeToasterId)` loop. completeToaster()
// records completion, but shouldShowToaster() only suppresses a completed stage
// when `onceEver` is set. So a gate-only stage WITHOUT onceEver stays eligible
// after completing, keeps setting progressMade=true, and the loop spins
// synchronously forever — pegging the renderer main thread and OOM-crashing it
// (the 2026-07-19 quiet_window regression: RSS → ~9 GB, exitCode-5 crash).
// This invariant makes that misconfiguration a failing test, not a field crash.
//
// Checked against BOTH catalogs: stageCatalog.mjs is a hand-maintained mirror
// used only so this suite can run under `node --test` without a build step —
// stageCatalog.ts is what the app actually ships. A test that only checked
// the .mjs mirror could stay green while the real .ts catalog regresses.
function assertEveryGateOnlyStageIsOnceEver(stages, label) {
  for (const s of stages) {
    if (s.isGateOnly) {
      assert.equal(
        s.onceEver, true,
        `[${label}] gate-only stage "${s.id}" must set onceEver:true or evaluateAndDispatch spins forever`,
      );
    }
  }
}

test('INVARIANT: every gate-only stage is onceEver — stageCatalog.mjs (test mirror)', () => {
  assertEveryGateOnlyStageIsOnceEver(STAGES, 'stageCatalog.mjs');
});

test('INVARIANT: every gate-only stage is onceEver — stageCatalog.ts (production)', () => {
  assertEveryGateOnlyStageIsOnceEver(STAGES_TS, 'stageCatalog.ts');
});

// ─── Fixtures ──────────────────────────────────────────────────────

const DEFAULT_USER_STATE = {
  isPremium: false,
  hasProfile: false,
  hasNativelyKey: false,
  hasTrialToken: false,
  extensionConnected: false,
  extensionSupported: true,
  permsShown: false,
  macTCCBlocked: false,
  seenProfileOnboarding: false,
  seenModesOnboarding: false,
  activeModeSet: false,
  donationShouldShow: false,
  isV2_8_OrNewer: true,
};

function makeCtx(overrides = {}) {
  return {
    startupCount: 0,
    totalUsageMs: 0,
    turnCount: 0,
    homepageMountedFor: 0,
    appInForeground: true,
    homepageCurrentlyMounted: true,
    meetingActive: false,
    userState: { ...DEFAULT_USER_STATE },
    completed: {},
    skipped: new Set(),
    lastShownTimes: {},
    now: Date.now(),
    ...overrides,
  };
}

const stageById = Object.fromEntries(STAGES.map((s) => [s.id, s]));

function show(id, ctx) {
  return shouldShowToaster(stageById[id], ctx);
}

// ─── Permissions ──────────────────────────────────────────────────

test('permissions: fires on first launch when perms not yet shown', () => {
  assert.equal(show('permissions', makeCtx({ homepageMountedFor: 3_000 })), true);
});

test('permissions: skipped when perms shown AND no TCC block', () => {
  const ctx = makeCtx({
    userState: { ...DEFAULT_USER_STATE, permsShown: true, macTCCBlocked: false },
    homepageMountedFor: 3_000,
  });
  assert.equal(show('permissions', ctx), false);
});

test('permissions: re-fires when mac TCC is blocked (returning user)', () => {
  const ctx = makeCtx({
    userState: { ...DEFAULT_USER_STATE, permsShown: true, macTCCBlocked: true },
    homepageMountedFor: 3_000,
  });
  assert.equal(show('permissions', ctx), true);
});

test('permissions: blocked by homepage duration < 2s', () => {
  assert.equal(show('permissions', makeCtx({ homepageMountedFor: 1_500 })), false);
});

// ─── Backgrounding / meeting ──────────────────────────────────────

test('any stage with requiresMeetingInactive: blocked when meetingActive', () => {
  const ctx = makeCtx({
    meetingActive: true,
    homepageMountedFor: 5_000,
  });
  assert.equal(show('permissions', ctx), false);
});

test('any stage with requiresForeground: blocked when !appInForeground', () => {
  const ctx = makeCtx({
    appInForeground: false,
    homepageMountedFor: 5_000,
  });
  assert.equal(show('permissions', ctx), false);
});
