// electron/services/skills/formatCompliance.ts
//
// Checks whether a GENERATED answer actually obeyed the shape its matched
// skill declared (frontmatter `format: bullets | numbered | steps |
// paragraph` — see SkillsManager.ts's SkillAnswerFormat), rather than just
// trusting that injecting the instruction into the prompt was enough.
//
// WHY THIS EXISTS (2026-10-22, user: "THEN IS IT FALLINGBACK TO SYSTEM
// PROMPT ALL THE TIME" — asked after noticing a skill-matched answer that
// didn't look like it had followed the skill's declared shape): tonight's
// logs could confirm a skill was MATCHED and its prompt block INJECTED, but
// nothing checked whether the model's actual output text OBEYED it. Unlike
// code verification (a real sandboxed pass/fail), skill format compliance
// had no check at all — every suspected mismatch needed a human to paste
// the actual rendered text for comparison. This is a cheap, local,
// zero-latency text check (no LLM call) that closes that observability gap:
// it never blocks or alters the answer, it only emits a
// `skill_format_violation` telemetry event when the text doesn't match the
// declared shape, so a mismatch is finally visible in the logs on its own.

import type { SkillAnswerFormat, SkillLengthGuidance } from '../SkillsManager';

export interface FormatComplianceResult {
  compliant: boolean;
  /** Only present when compliant is false — short machine-readable reason. */
  reason?: string;
}

const BULLET_LINE = /^[ \t]*[-*•][ \t]+\S/m;
const NUMBERED_LINE = /^[ \t]*\d+[.)][ \t]+\S/m;

/**
 * Pure text check — no LLM call, no false "unsure" state: a format is either
 * structurally present or it is not. `paragraph` is the only shape that can
 * be violated by PRESENCE of structure (bullets/numbers) rather than absence.
 */
export function checkSkillFormatCompliance(text: string, format: SkillAnswerFormat | undefined): FormatComplianceResult {
  if (!format) return { compliant: true }; // no declared format, nothing to check
  const trimmed = text.trim();
  if (!trimmed) return { compliant: true }; // nothing generated — a separate failure mode, not a format one

  const hasBullets = BULLET_LINE.test(trimmed);
  const hasNumbered = NUMBERED_LINE.test(trimmed);

  switch (format) {
    case 'bullets':
      return hasBullets ? { compliant: true } : { compliant: false, reason: 'no_bullet_lines_found' };
    case 'numbered':
    case 'steps':
      return hasNumbered ? { compliant: true } : { compliant: false, reason: 'no_numbered_lines_found' };
    case 'paragraph':
      return (hasBullets || hasNumbered)
        ? { compliant: false, reason: hasBullets ? 'unexpected_bullet_lines' : 'unexpected_numbered_lines' }
        : { compliant: true };
    default:
      return { compliant: true };
  }
}

/**
 * Generalized version of codingContract.ts's strict heading check
 * (AnswerValidator.hasExactMarkdownSectionOrder), for any skill-declared
 * `sections` list (2026-10-22, user: "the way the answer planner has for
 * the coding, can we do for any skill that gets uploaded"). Checks that
 * every declared heading appears as a markdown heading (`## Label`, any
 * `#`-`###` depth, optional trailing `:`/dash) AND that they appear in the
 * declared order relative to each other — a skill with ["Overview", "Code"]
 * is violated if "Code" appears before "Overview", even if both are present.
 */
export function checkSkillSectionCompliance(text: string, sections: string[] | undefined): FormatComplianceResult {
  if (!sections?.length) return { compliant: true };
  const trimmed = text.trim();
  if (!trimmed) return { compliant: true }; // nothing generated — a separate failure mode

  const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingIndex = (label: string): number => {
    const re = new RegExp(`^[ \\t]*#{1,3}[ \\t]+${escapeRegExp(label)}[ \\t]*(?::|[-–—])?[ \\t]*$`, 'im');
    const m = re.exec(trimmed);
    return m ? m.index : -1;
  };

  const indices = sections.map(headingIndex);
  const missingAt = indices.findIndex((i) => i < 0);
  if (missingAt >= 0) {
    return { compliant: false, reason: `missing_heading:${sections[missingAt]}` };
  }
  for (let i = 1; i < indices.length; i++) {
    if (indices[i] <= indices[i - 1]) {
      return { compliant: false, reason: `out_of_order:${sections[i - 1]}>${sections[i]}` };
    }
  }
  return { compliant: true };
}

/**
 * Soft length check against a skill's declared `lengthGuidance.default`
 * (2026-10-22 — see SkillsManager.ts's SkillLengthGuidance doc comment).
 * Deliberately checks ONLY `default`, not `short`/`followUp`: this module
 * has no reliable local signal for which situation actually applied to a
 * given turn (that's a judgment call the live prompt makes, not something
 * derivable from the generated text alone), so holding every answer to the
 * `default` range would produce false positives on legitimately short or
 * follow-up answers. Only an EXTREME deviation from `default` (under half
 * the minimum, or over 1.6x the maximum) is flagged — a loose tripwire for
 * "the model ignored length guidance entirely", not a strict band.
 * Non-numeric guidance (e.g. "2-3 sentences") is accepted by buildPromptBlock
 * but can't be checked here — returns compliant in that case.
 */
export function checkSkillLengthCompliance(text: string, lengthGuidance: SkillLengthGuidance | undefined): FormatComplianceResult {
  const range = lengthGuidance?.default?.match(/(\d+)\s*-\s*(\d+)/);
  if (!range) return { compliant: true }; // no declared default, or not a numeric range — nothing to check

  const trimmed = text.trim();
  if (!trimmed) return { compliant: true }; // nothing generated — a separate failure mode

  const min = Number(range[1]);
  const max = Number(range[2]);
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  const floor = Math.floor(min * 0.5);
  const ceiling = Math.ceil(max * 1.6);

  if (wordCount < floor) return { compliant: false, reason: `too_short:${wordCount}<${floor}` };
  if (wordCount > ceiling) return { compliant: false, reason: `too_long:${wordCount}>${ceiling}` };
  return { compliant: true };
}
