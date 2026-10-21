// src/lib/onboarding/__tests__/orchestrator.test.mjs
//
// Tests for the orchestrator's decision engine wiring — verifying the
// STAGES catalog drives a sensible first-launch sequence. Uses the .mjs
// shouldShowToaster + STAGES to simulate pass-by-pass without RAF/DOM.
//
// Trimmed (2026-10): the multi-stage sequencing tests (browser_extension,
// profile_intelligence, modes_manager, trial_promo, ...) were removed along
// with those stages — only `permissions` remains in the catalog. See the
// sibling stageCatalog.test.mjs for permissions-specific coverage.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { shouldShowToaster } from '../orchestrator.mjs';
import { STAGES } from '../stageCatalog.mjs';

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

// ─── Tests ─────────────────────────────────────────────────────────

test('first-launch ordering: only permissions fires on cold install', () => {
  const ctx = makeCtx({ homepageMountedFor: 3_000 });
  // Only permissions should fire — it is the only stage left in the catalog.
  for (const stage of STAGES) {
    const fired = shouldShowToaster(stage, ctx);
    if (stage.id === 'permissions') {
      assert.equal(fired, true, `permissions should fire, got ${fired}`);
    } else {
      assert.equal(fired, false, `${stage.id} should NOT fire on cold install, got ${fired}`);
    }
  }
});

test('all stages respect foreground requirement', () => {
  const ctx = makeCtx({
    appInForeground: false,
    homepageMountedFor: 10_000,
  });
  // No foreground-gated stage should fire when the app is backgrounded
  for (const stage of STAGES) {
    assert.equal(shouldShowToaster(stage, ctx), false, `${stage.id} should fail when backgrounded`);
  }
});
