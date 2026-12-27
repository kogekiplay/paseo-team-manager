import { z } from "zod";

export const DesktopQaStopReasonSchema = z.enum([
  "nothing-moved", "no-new-frame", "all-refused", "not-verified", "repeated-input", "repeated-drawing",
  "repeated-step", "repeated-open", "repeated-send", "no-progress", "unknown-side-effect",
  "no_target_app", "open_not_found", "off_target_app", "duplicate-send-denied", "confirmation-denied",
  "reconciliation-required", "cancelled",
]);
export type DesktopQaStopReason = z.infer<typeof DesktopQaStopReasonSchema>;

// Parse terminal notes only. The reusable record intentionally contains no command or note text.
const stopPatterns: readonly [DesktopQaStopReason, RegExp][] = [
  ["reconciliation-required", /\bunknown task\b/i],
  ["duplicate-send-denied", /^(?=.*(?:duplicate|same|again|repeat|twice))(?=.*(?:send|message))(?=.*(?:denied|refused|declined|not confirmed|did(?:n't| not) confirm|said no))/im],
  ["confirmation-denied", /\b(?:not confirmed|did(?:n't| not) confirm)\b|(?:confirmation|user).*(?:denied|declined|refused|timed out|said no)|(?:denied|refused).*confirm/i],
  ["no_target_app", /\bno_target_app\b/i],
  ["open_not_found", /\bopen_not_found\b/i],
  ["off_target_app", /\boff_target_(?:app|window)\b/i],
  ["cancelled", /\b(?:cancelled by (?:the )?user|user (?:cancelled|canceled|took over))\b/i],
  ["all-refused", /every planned line was refused/i],
  ["nothing-moved", /nothing on screen moved/i],
  ["no-new-frame", /no new screen frame/i],
  ["not-verified", /^\s*not verified:/im],
  ["repeated-input", /\b(?:typ(?:e|ed|ing)|input|text)\b.*(?:twice|again|repeated|already typed)|(?:repeat\w*|same|already).*?(?:typ(?:e|ed|ing)|input|text)\b/i],
  ["repeated-drawing", /(?:repeat\w*|same).*draw|draw\w*.*(?:twice|again)/i],
  ["repeated-open", /(?:repeat\w*|already).*open|open\w*.*(?:twice|again)/i],
  ["repeated-step", /(?:repeat\w*|already).*(?:done|completed) step/i],
  ["no-progress", /no (?:new |more |visible )?progress|without (?:making )?(?:any )?progress|repeat\w* (?:the )?same (?:action|step)|(?:repeating|repeated).*(?:stuck|not making progress)/i],
];

export function parseFreefallStopReason(notes: string | readonly string[]): DesktopQaStopReason | null {
  const lines = typeof notes === "string" ? [notes] : notes;
  return stopPatterns.find(([, pattern]) => lines.some((line) => pattern.test(line)))?.[0] ?? null;
}

const keyPattern = /^[\p{L}\p{N}_.-]+$/u;
const key = z.string().min(1).max(96)
  .superRefine((value, ctx) => {
    if (!keyPattern.test(value)) {
      ctx.addIssue({ origin: "string", code: "invalid_format", format: "regex", pattern: keyPattern.toString(), input: value });
    }
  })
  .refine((s) => !/(?:sk-|AIza[\w-]{20,}|gh[pousr]_|bearer|api[_-]?key|password|secret|token|\d{8})/i.test(s));
const count = z.int().nonnegative();
// Order and whitelist business facts. A changing sequence, video, clock or image hash is never an effect.
export const BusinessStateSchema = z.object({
  pageStage: key.optional(), controlState: key.optional(), contentId: key.optional(),
  objectId: key.optional(), checkpoint: key.optional(), targetVisible: z.boolean().optional(),
  scrollPosition: z.number().optional(), itemCount: count.optional(),
});
const parameterFeature = z.strictObject({
  valueRef: key.optional(), kind: z.enum(["text", "password", "credential", "payment", "card number", "drawing", "other"]),
  length: count.optional(), comparisonId: key.optional(),
});
export const BusinessProgressRecordSchema = z.strictObject({
  stepId: key,
  operation: z.enum(["type", "open", "draw", "send", "press", "click", "focus", "scroll", "wait", "other"]),
  semanticTarget: key, parameterFeature: parameterFeature.nullable(),
  beforeState: BusinessStateSchema, afterState: BusinessStateSchema, expectedTransition: key,
  effectStatus: z.enum(["not-executed", "executed", "unknown", "verified"]),
  noProgressStreak: count, refusedStreak: count, stopReason: DesktopQaStopReasonSchema.nullable(),
});
export type BusinessProgressRecord = z.infer<typeof BusinessProgressRecordSchema>;
export type BusinessProgressInput = Omit<BusinessProgressRecord, "noProgressStreak" | "refusedStreak" | "stopReason"> & {
  allRefused?: boolean;
  transitionObserved?: boolean;
  officialNotes?: readonly string[];
};

function repeatedEffect(history: readonly BusinessProgressRecord[], step: BusinessProgressRecord): DesktopQaStopReason | null {
  for (const prior of history) {
    if (prior.effectStatus === "not-executed") continue;
    if (prior.stepId === step.stepId) {
      if (prior.effectStatus === "unknown") return "unknown-side-effect";
      if (prior.effectStatus === "verified") return "repeated-step";
      if (prior.effectStatus === "executed" && ["click", "press", "focus"].includes(prior.operation)) return "repeated-step";
    }
    if (prior.operation !== step.operation || prior.semanticTarget !== step.semanticTarget) continue;
    if (step.operation === "open") return "repeated-open";
    const a = prior.parameterFeature, b = step.parameterFeature;
    // comparisonId is an opaque scenario-local handle, never a digest of a protected value.
    if (a?.comparisonId && b?.comparisonId ? a.comparisonId !== b.comparisonId :
        a?.valueRef && b?.valueRef && a.valueRef !== b.valueRef) continue;
    if (step.operation === "type") return "repeated-input";
    if (step.operation === "draw") return "repeated-drawing";
    if (step.operation === "send") return "repeated-send";
  }
  return null;
}

export function evaluateBusinessProgress(input: BusinessProgressInput, history: readonly BusinessProgressRecord[] = []) {
  const { allRefused, transitionObserved, officialNotes, ...facts } = input;
  const previous = history.at(-1);
  const record = BusinessProgressRecordSchema.parse({ ...facts, noProgressStreak: 0, refusedStreak: 0, stopReason: null });
  const changed = Object.entries(record.afterState).some(([key, value]) => value !== undefined &&
    record.beforeState[key as keyof typeof record.beforeState] !== value);
  const repeated = allRefused ? null : repeatedEffect(history, record);
  const progressed = !repeated && !allRefused && (record.effectStatus === "verified" ||
    (record.effectStatus === "executed" && changed && transitionObserved !== false));
  if (allRefused) record.refusedStreak = (previous?.refusedStreak ?? 0) + 1;
  if (!progressed && !allRefused) record.noProgressStreak = (previous?.noProgressStreak ?? 0) + 1;
  const guard = record.effectStatus === "unknown" ? "unknown-side-effect" :
    record.refusedStreak >= 3 ? "all-refused" : record.noProgressStreak >= 2 ? "no-progress" : null;
  record.stopReason = previous?.stopReason ?? parseFreefallStopReason(officialNotes ?? []) ?? repeated ?? guard;
  return {
    record, progressed, stopReason: record.stopReason, shouldStop: !!record.stopReason,
    canRecover: !record.stopReason && !allRefused && !progressed && record.effectStatus === "not-executed",
    canResubmitTask: false as const,
  };
}

export const ScrollOutcomeSchema = z.enum(["scrolled", "at_end", "wrong_target", "not_scrollable", "failed"]);
export type ScrollOutcome = z.infer<typeof ScrollOutcomeSchema>;
export const ScrollResultSchema = z.strictObject({
  outcome: ScrollOutcomeSchema, certainty: z.enum(["verified", "unknown"]), canRelocate: z.boolean(),
});
export type ScrollResult = z.infer<typeof ScrollResultSchema>;
export interface ScrollSignal {
  targetMatches?: boolean;
  scrollable?: boolean;
  atBoundary?: boolean;
  lastItemVisible?: boolean;
  positionBefore?: number;
  positionAfter?: number;
  visibleItemsMoved?: boolean;
  targetAppeared?: boolean;
  commandResult?: "no_change" | "unchecked" | "(ok)" | "failed" | "moved";
  confirmedNoProgress?: boolean;
  unrelatedChange?: boolean;
  relocationCount?: number;
}

export function evaluateScrollResult(signal: ScrollSignal): ScrollResult {
  const result = (outcome: ScrollOutcome, certainty: ScrollResult["certainty"] = "verified"): ScrollResult => ({
    outcome, certainty, canRelocate: (signal.relocationCount ?? 0) === 0 && outcome !== "at_end" && outcome !== "scrolled",
  });
  if (signal.targetMatches === false) return result("wrong_target");
  if (signal.commandResult === "failed") return result("failed");
  if (!signal.targetMatches) return result("failed", "unknown");
  if (signal.scrollable === false) return result("not_scrollable");
  if (signal.atBoundary || signal.lastItemVisible) return result("at_end");
  const moved = Number.isFinite(signal.positionBefore) && Number.isFinite(signal.positionAfter) &&
    signal.positionBefore !== signal.positionAfter;
  if (moved || signal.targetAppeared || (signal.visibleItemsMoved && !signal.unrelatedChange)) return result("scrolled");
  return result("failed", signal.confirmedNoProgress ? "verified" : "unknown");
}
