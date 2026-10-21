/**
 * Stage catalog — .mjs companion to stageCatalog.ts.
 *
 * Trimmed to the permissions stage only (2026-10), mirroring stageCatalog.ts:
 * every marketing/upsell nag stage (browser_extension, profile_intelligence,
 * modes_manager, trial_promo, quiet_window, support, ads, review_prompt) was
 * removed. Permissions is a real OS-permission request, not a nag.
 */

export const STAGE_ORDER = [
  'permissions',
];

export const STAGES = [
  {
    id: 'permissions',
    order: 1,
    onceEver: false,
    triggers: {
      requiresHomepageMounted: true,
      requiresHomepageDuration: 2000,
      requiresForeground: true,
      requiresMeetingInactive: true,
    },
    skipWhen: (s) => (s.permsShown && !s.macTCCBlocked),
    reEligibility: (s) => s.macTCCBlocked,
  },
];
