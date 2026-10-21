/**
 * Stage catalog — declarative configs for the orchestrated onboarding stages.
 *
 * Trimmed to the permissions stage only (2026-10): every marketing/upsell
 * nag stage (browser_extension, profile_intelligence, modes_manager,
 * trial_promo, quiet_window, support, ads, review_prompt) was removed on the
 * user's explicit instruction. Permissions is a real OS-permission request,
 * not a nag, so it stays. `UserState`/`ToasterId` in orchestrator.ts still
 * declare the removed stages' fields — left alone deliberately: App.tsx's
 * data-fetching for isPremium/hasProfile/etc. backs other, unrelated features
 * (billing settings, trial banner) and must not be touched just because the
 * onboarding queue no longer reads those fields.
 *
 * Order matters: stages are evaluated front-to-back by the orchestrator, and
 * the first eligible wins (single-slot invariant).
 */

import type { StageConfig, ToasterId } from './orchestrator';

export const STAGE_ORDER: ToasterId[] = [
  'permissions',
];

export const STAGES: StageConfig[] = [
  // ──────────────────────────────────────────────────────────────
  // 1. Permissions — first launch OR returning mac user with revoked TCC
  // ──────────────────────────────────────────────────────────────
  {
    id: 'permissions',
    order: 1,
    onceEver: false, // can re-fire if mac TCC is denied
    triggers: {
      requiresHomepageMounted: true,
      requiresHomepageDuration: 2_000,
      requiresForeground: true,
      requiresMeetingInactive: true,
    },
    skipWhen: (s) =>
      // Skip if fully resolved
      (s.permsShown && !s.macTCCBlocked),
    reEligibility: (s) => s.macTCCBlocked,
  },
];