export interface ActionTrigger {
    type: string;
    patterns: RegExp[];
    priority: number;
    label: string;
    promptInstruction: string;
    answerStyle?: {
        maxWords: number;
        format: 'bullets' | 'short_script' | 'code' | 'checklist' | 'summary';
        tone: string;
    };
}

const GENERAL_TRIGGERS: ActionTrigger[] = [
    {
        type: 'general_assistance_request',
        patterns: [
            /\b(can you help me|help me with|what should I say|how should I respond|how do I answer)\b/i,
        ],
        priority: 0.82,
        label: 'Suggest response',
        promptInstruction:
            'You are in General mode. The user needs help responding. Provide a concise, context-aware answer they can say out loud.',
        answerStyle: { maxWords: 100, format: 'short_script', tone: 'helpful' },
    },
    {
        type: 'general_summarize',
        patterns: [/\b(summarize this|recap this|quick summary|what did they say|what was decided)\b/i],
        priority: 0.78,
        label: 'Summarize discussion',
        promptInstruction:
            'You are in General mode. Summarize the relevant discussion into the fewest useful bullets.',
        answerStyle: { maxWords: 90, format: 'bullets', tone: 'neutral' },
    },
    {
        type: 'general_explain',
        patterns: [/\b(explain that|what does that mean|break that down|in simple terms)\b/i],
        priority: 0.76,
        label: 'Explain clearly',
        promptInstruction:
            'You are in General mode. Explain the current topic plainly and avoid inventing details not present in context.',
        answerStyle: { maxWords: 120, format: 'bullets', tone: 'clear' },
    },
];

/**
 * The trigger set the detector scans live transcript against. This was keyed
 * per user-facing mode (sales / recruiting / team meeting / interview /
 * lecture / technical interview); the Modes system was removed and the app
 * only ever ran the `general` set, which is now the only one.
 */
export const DYNAMIC_ACTION_TRIGGERS: readonly ActionTrigger[] = GENERAL_TRIGGERS;

export class DynamicActionDetector {
    private triggers: readonly ActionTrigger[];

    constructor(triggers: readonly ActionTrigger[] = DYNAMIC_ACTION_TRIGGERS) {
        this.triggers = triggers;
    }

    detectTriggers(params: {
        transcript: string;
    }): Array<{ trigger: ActionTrigger; match: string; index: number }> {
        const { transcript } = params;
        const matchedTriggers: Array<{ trigger: ActionTrigger; match: string; index: number }> = [];

        for (const trigger of this.triggers) {
            for (const pattern of trigger.patterns) {
                const match = pattern.exec(transcript);
                if (match) {
                    matchedTriggers.push({
                        trigger,
                        match: match[0],
                        index: match.index,
                    });
                    break; // Only use first matching pattern per trigger
                }
            }
        }

        return matchedTriggers;
    }

    getTriggerForType(type: string): ActionTrigger | undefined {
        return this.triggers.find((t) => t.type === type);
    }
}