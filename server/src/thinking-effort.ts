export const THINKING_EFFORTS = [
  { value: 'low', label: 'Light' },
  { value: 'medium', label: 'Balanced' },
  { value: 'high', label: 'Deep' },
  { value: 'xhigh', label: 'Extended' },
] as const;

export type ThinkingEffort = typeof THINKING_EFFORTS[number]['value'];
export const DEFAULT_THINKING_EFFORT: ThinkingEffort = 'medium';

export function isThinkingEffort(value: unknown): value is ThinkingEffort {
  return THINKING_EFFORTS.some((effort) => effort.value === value);
}

export const THINKING_GUIDANCE: Record<ThinkingEffort, string> = {
  low: 'Take the shortest reliable approach. Reserve deeper analysis for ambiguity, complexity, or high stakes.',
  medium: 'Match the depth of analysis and verification to the task.',
  high: 'Think through the important alternatives and edge cases. Verify key assumptions and results before concluding.',
  xhigh: 'For complex tasks, work through plausible approaches, test assumptions against evidence, and cross-check important results before concluding.',
};
