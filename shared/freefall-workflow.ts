import { z } from "zod";
import { DesktopQaSettingsSchema } from "./desktop-qa-settings.ts";

// Store short semantic keys and UI labels only. Commands, coordinates, task prose, captures and
// parameter values have no representation here. Scope keys are derived by the server.
const forbidden = /#\s*\d|@|(?:\d[ ().+-]*){8}|(?:\d+\s*[,x×]\s*\d+)|(?:^|\s)\d+(?:\.\d+)?\s+\d+(?:\.\d+)?(?:\s|$)|secure(?:text|field)|sensitive|passcode|password|token|secret|bearer|api[ _-]?key|access[ _-]?key|sk-|AIza[\w-]{20,}|gh[pousr]_|eyJ|screenshot|base64|data:image|密码|令牌|密钥|截图|[A-Za-z0-9]{32,}/i;

// Let Zod localize regex issues without publishing a pattern that would lose its Unicode flag.
function unicodePattern(schema: z.ZodString, pattern: RegExp) {
  return schema.superRefine((value, ctx) => {
    if (!pattern.test(value)) {
      ctx.addIssue({ origin: "string", code: "invalid_format", format: "regex", pattern: pattern.toString(), input: value });
    }
  });
}

const key = unicodePattern(z.string().min(1).max(96), /^[\p{L}\p{N}_.-]+$/u)
  .refine((s) => !forbidden.test(s));
export const WorkflowValueRefSchema = unicodePattern(key, /^[\p{L}_][\p{L}\p{N}_-]*(?:\.[\p{L}_][\p{L}\p{N}_-]*)*$/u)
  .refine((ref) => !/(?:^|\.)(?:__proto__|constructor|prototype|env|process|sh|bash|zsh|exec|eval|sudo|curl|wget|cmd|powershell)(?:\.|$)/i.test(ref));
const label = unicodePattern(z.string().trim().min(1).max(72), /^[\p{L}\p{N} _.…-]+$/u)
  .refine((s) => !forbidden.test(s));
const ratio = z.number().min(0).max(1);
const normalizedBounds = z.strictObject({
  x: ratio, y: ratio, width: ratio.positive(), height: ratio.positive(),
}).refine(({ x, y, width, height }) => x + width <= 1 && y + height <= 1);
export const WindowFeaturesSchema = z.strictObject({
  title: label.optional(), role: key, normalizedBounds: normalizedBounds.optional(),
});
const pathSegment = z.strictObject({ role: key, axIdentifier: key.optional(), label: label.optional() });
export const SemanticLocatorSchema = z.strictObject({
  axIdentifier: key.optional(), role: key, title: label.optional(), label: label.optional(),
  placeholder: label.optional(), ancestor: label.optional(),
  window: WindowFeaturesSchema.optional(), hierarchyPath: z.array(pathSegment).min(1).max(24).optional(),
  relativePosition: z.strictObject({ x: ratio, y: ratio }).optional(),
  isOverlay: z.boolean().optional(), isModal: z.boolean().optional(),
}).refine(({ role, title }) => !title || !/textfield|textarea|searchfield|combobox/i.test(role),
  "Use a stable label or placeholder for editable controls.");
export const WorkflowStepSchema = z.strictObject({
  id: key, operation: z.enum(["type", "press", "focus", "scroll"]), semanticLocator: SemanticLocatorSchema,
  parameterRef: WorkflowValueRefSchema.optional(), valueRef: WorkflowValueRefSchema.optional(), sensitive: z.boolean().optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(), maxScrollSteps: z.int().min(1).max(20).optional(),
  expectedState: key, endsBatch: z.boolean().optional(), hasSideEffect: z.boolean(),
  dependsOn: z.array(key).max(127).optional(),
  sideEffect: z.enum(["read-only", "reversible", "side-effect"]).optional(),
  verificationStatus: z.enum(["unverified", "verified", "failed", "pending-recovery"]).optional(),
  expectChange: z.boolean().optional(),
}).refine(({ operation, parameterRef, valueRef, sensitive }) => operation === "type"
  ? !!(parameterRef || valueRef) && (!parameterRef || !valueRef || parameterRef === valueRef) &&
    (!valueRef || sensitive !== undefined || !!parameterRef)
  : parameterRef === undefined && valueRef === undefined && sensitive === undefined, "Invalid type reference.")
  .refine(({ operation, direction, maxScrollSteps }) => operation === "scroll"
    ? !!direction && maxScrollSteps !== undefined : direction === undefined && maxScrollSteps === undefined,
  "Scroll requires a direction and a bounded step count.")
  .refine((step) => step.sideEffect === undefined || step.sideEffect === "reversible" ||
    step.hasSideEffect === (step.sideEffect === "side-effect"), "Contradictory side effect classification.");

const settings = DesktopQaSettingsSchema.shape;
export const WorkflowTargetSchema = z.strictObject({
  workflowId: key, workflowVersion: z.int().positive(), channel: z.enum(["native-freefall", "isolated-browser", "simulated"]),
  bundleId: key, appVersion: key, pageSignature: key,
});
export const SemanticPlanSchema = WorkflowTargetSchema.extend({
  preconditions: z.array(key).min(1).max(64), steps: z.array(WorkflowStepSchema).min(1).max(128),
  assertions: z.array(key).min(1).max(64),
}).refine(({ steps }) => {
  const preceding = new Set<string>();
  for (const { id, dependsOn = [] } of steps) {
    if (preceding.has(id) || new Set(dependsOn).size !== dependsOn.length ||
        dependsOn.some((dependency) => !preceding.has(dependency))) return false;
    preceding.add(id);
  }
  return true;
}, "Step IDs must be unique and dependencies must reference earlier steps.");
export const ReusableQaWorkflowSchema = SemanticPlanSchema.safeExtend({
  schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]), scopeKey: z.union([key, z.string().regex(/^scope-[a-f0-9]{64}$/)]),
  settlePolicy: z.strictObject({
    settleMs: settings.settleMs, framePollMs: settings.framePollMs,
    frameTimeoutMs: settings.frameTimeoutMs, adaptiveWait: settings.adaptiveWait,
  }).refine((policy) => policy.frameTimeoutMs > policy.settleMs),
  lastDurationMs: z.number().nonnegative().nullable(), successCount: z.int().nonnegative(),
  failureCount: z.int().nonnegative(), lastVerifiedAt: z.int().nonnegative().nullable(),
  recentDurationsMs: z.array(z.number().nonnegative()).max(20).optional(),
  successRate: ratio.nullable().optional(),
  invalidSteps: z.array(key).max(128),
}).refine(({ invalidSteps, steps }) => invalidSteps.every((id) => steps.some((step) => step.id === id)))
  .refine(({ schemaVersion, steps }) => schemaVersion !== 3 ||
    steps.every((step) => step.operation !== "type" || (!!step.valueRef && step.sensitive !== undefined)));
export type ReusableQaWorkflow = z.infer<typeof ReusableQaWorkflowSchema>;
export type SemanticPlan = z.infer<typeof SemanticPlanSchema>;
export type WorkflowTarget = z.infer<typeof WorkflowTargetSchema>;
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export function normalizeWorkflowV3(candidate: unknown): ReusableQaWorkflow | null {
  const workflow = sanitizeWorkflowForStorage(candidate);
  if (!workflow) return null;
  const steps = workflow.steps.map(({ parameterRef, ...step }) => step.operation !== "type" ? step : {
    ...step, valueRef: step.valueRef ?? parameterRef, sensitive: step.sensitive ?? false,
  });
  return ReusableQaWorkflowSchema.parse({ ...workflow, schemaVersion: 3, steps });
}

const inputKind = z.enum(["text", "password", "credential", "payment", "card number", "unknown"]);
export type InputKind = z.infer<typeof inputKind>;
const inputResult = z.enum(["executed", "refused", "unknown"]);
const typedMarker = /^(?:type\s+#\d+\s+)?(?:\[typed\s+(\d+)\s+chars?(?::\s*([^\]]+))?\]|typed\s+(\d+)\s+chars?|\[redacted\])(?:\s+\(ok\))?$/i;
export function parseTypedPlaceholder(text: string): { kind: InputKind; length: number | null } | null {
  const match = typedMarker.exec(text.trim());
  if (!match) return null;
  const length = Number(match[1] ?? match[3]);
  const kind = inputKind.safeParse(match[2]?.toLowerCase()).data ?? "unknown";
  return { kind, length: Number.isSafeInteger(length) ? length : null };
}

export function projectTypedInputLog(value: string, kind: InputKind, result: z.infer<typeof inputResult>) {
  const marker = parseTypedPlaceholder(value);
  return { kind: marker?.kind ?? inputKind.parse(kind), length: marker ? marker.length : Array.from(value).length,
    result: inputResult.parse(result) };
}

export function sanitizeWorkflowForStorage(candidate: unknown): ReusableQaWorkflow | null {
  const parsed = ReusableQaWorkflowSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const workflow = parsed.data;
  if (workflow.successRate !== undefined) workflow.successRate = workflowSuccessRate(workflow);
  return workflow;
}

export function workflowSuccessRate({ successCount, failureCount }: Pick<ReusableQaWorkflow, "successCount" | "failureCount">) {
  const attempts = successCount + failureCount;
  return attempts ? successCount / attempts : null;
}

export function recordWorkflowExecution(workflow: ReusableQaWorkflow, passed: boolean, durationMs: number): ReusableQaWorkflow {
  const lastDurationMs = z.number().nonnegative().parse(durationMs);
  const counts = {
    successCount: workflow.successCount + Number(passed), failureCount: workflow.failureCount + Number(!passed),
  };
  return { ...workflow, ...counts, lastDurationMs, successRate: workflowSuccessRate(counts),
    recentDurationsMs: [...(workflow.recentDurationsMs ?? []), lastDurationMs].slice(-20) };
}

export interface AxTableBinding {
  sessionId: string;
  targetBundleId: string;
  processIdentity: string;
  windowId: string;
  captureMode: "private";
  tableId: string;
  frameSeq: number;
}
export interface AxTableSnapshot extends AxTableBinding {
  frameSize: { width: number; height: number };
  signature: string;
  elements: Array<z.infer<typeof SemanticLocatorSchema> & { index: number; enabled: boolean }>;
}

// Structural comparison keeps optional locator constraints independent of object key order.
function matchesLocator(expected: unknown, actual: unknown): boolean {
  if (expected === undefined || expected === actual) return true;
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.length === actual.length &&
    expected.every((item, index) => matchesLocator(item, actual[index]));
  return !!expected && !!actual && typeof expected === "object" && typeof actual === "object" &&
    Object.entries(expected).every(([k, v]) => matchesLocator(v, (actual as Record<string, unknown>)[k]));
}

export type AxParameters = readonly { ref: string; value: string }[];
export type ParameterStep = Pick<WorkflowStep, "id" | "operation" | "valueRef" | "parameterRef" | "sensitive">;
export type TrustedValueResolver = (step: { stepId: string; valueRef: string }) => string | undefined;

function parameterKey(step: ParameterStep) {
  if (step.valueRef !== undefined && step.parameterRef !== undefined && step.valueRef !== step.parameterRef) return;
  if (step.parameterRef === undefined && typeof step.sensitive !== "boolean") return;
  return WorkflowValueRefSchema.safeParse(step.valueRef ?? step.parameterRef).data;
}
function usableValue(value: string | undefined) {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\r\n\0]/.test(value) &&
    !/\[redacted\]|\[typed\b|\btyped\s+\d+\s+chars?\b|^type\s+#\d+\s/i.test(value.trim());
}
function runtimeValue(step: ParameterStep, ref: string, parameters: AxParameters, trusted?: TrustedValueResolver) {
  if (step.sensitive) {
    const value = trusted?.({ stepId: step.id, valueRef: ref });
    return usableValue(value) ? value : undefined;
  }
  const values = parameters.filter((item) => item.ref === ref);
  if (values.length !== 1) return;
  const { value } = values[0];
  if (!usableValue(value) || /(?:bearer\s|sk-|AIza[\w-]{20,}|gh[pousr]_|eyJ|password|secret|token|api.?key|^\s*\d{4,8}\s*$|(?:\d[ -]*){13,19})/i.test(value)) return;
  return value;
}

// History may lack references. Only parameters for this invocation can satisfy them.
export function checkWorkflowParameters(steps: readonly ParameterStep[], parameters: AxParameters = [],
  trusted?: TrustedValueResolver) {
  const missingRefs = new Set<string>();
  const missingStepIds = new Set<string>();
  for (const step of steps) {
    if (step.operation !== "type") continue;
    const ref = parameterKey(step);
    if (!ref) missingStepIds.add(key.parse(step.id));
    else if (!runtimeValue(step, ref, parameters, trusted)) missingRefs.add(ref);
  }
  const ok = missingRefs.size === 0 && missingStepIds.size === 0;
  return { ok, missingRefs: [...missingRefs], missingStepIds: [...missingStepIds],
    resultStatus: ok ? null : "needs_user_input" as const };
}

export function resolveWorkflowBatchFromAxTable(
  steps: readonly WorkflowStep[], table: AxTableSnapshot, binding: AxTableBinding, parameters: AxParameters = [],
  trusted?: TrustedValueResolver,
) {
  const fail = (reason: "stale_target" | "ambiguous_target" | "invalid_parameter", stepId: string) =>
    ({ ok: false, reason, stepId } as const);
  if (!steps.length || !table.tableId || !table.sessionId || !table.processIdentity || !table.windowId ||
      table.captureMode !== "private" || !(table.frameSize.width > 0 && table.frameSize.height > 0) ||
      table.tableId !== binding.tableId || table.frameSeq !== binding.frameSeq || table.windowId !== binding.windowId ||
      table.sessionId !== binding.sessionId || table.targetBundleId !== binding.targetBundleId ||
      table.processIdentity !== binding.processIdentity || table.captureMode !== binding.captureMode) {
    return fail("stale_target", steps[0]?.id ?? "");
  }
  const commands: { stepIds: string[]; line: string; index: number }[] = [];
  for (const step of steps) {
    // Freefall scroll is a coordinate operation. Only a verified pixel adapter can compile it.
    if (step.operation === "scroll") return fail("stale_target", step.id);
    const ref = step.operation === "type" ? parameterKey(step) : undefined;
    if (step.operation === "type" && !ref) return { ...fail("invalid_parameter", step.id),
      resultStatus: "needs_user_input", missingRefs: [], missingStepIds: [step.id] } as const;
    if (!WorkflowStepSchema.safeParse(step).success || step.verificationStatus === "pending-recovery" ||
        step.verificationStatus === "failed") return fail("stale_target", step.id);
    const matches = table.elements.filter((element) => matchesLocator(step.semanticLocator, element));
    const element = matches[0];
    if (matches.length > 1 || (element && table.elements.filter((e) => e.index === element.index).length > 1)) {
      return fail("ambiguous_target", step.id);
    }
    if (!element?.enabled || !Number.isSafeInteger(element.index) || element.index < 1 || element.index > 100000) return fail("stale_target", step.id);
    const { index } = element;
    let line = step.operation + " #" + index;
    const stepIds = [step.id];
    if (ref) {
      const value = runtimeValue(step, ref, parameters, trusted);
      if (!value) return { ...fail("invalid_parameter", step.id), resultStatus: "needs_user_input",
        missingRefs: [ref], missingStepIds: [] } as const;
      line += " " + JSON.stringify(value);
      const last = commands.at(-1);
      if (last?.index === index && last.line.startsWith("focus ") &&
          !steps.find((prev) => prev.id === last.stepIds[0])?.hasSideEffect) {
        stepIds.unshift(...commands.pop()!.stepIds);
      }
    }
    commands.push({ stepIds, line, index });
    if (step.endsBatch) break;
  }
  return { ok: true, lines: commands.map(({ line }) => line), groups: commands.map(({ stepIds }) => stepIds) } as const;
}

export function invalidateWorkflowSteps(workflow: ReusableQaWorkflow, changed: {
  appVersion?: string; pageSignature?: string; stepId?: string;
}): ReusableQaWorkflow {
  const changedVersion = changed.appVersion !== undefined && changed.appVersion !== workflow.appVersion;
  const changedPage = changed.pageSignature !== undefined && changed.pageSignature !== workflow.pageSignature;
  if (!changedVersion && !changedPage && !changed.stepId) return workflow;
  const invalid = new Set(workflow.invalidSteps);
  // A global change without a specific failing locator cannot be narrowed to a dependency subtree.
  const globalChange = (changedVersion || changedPage) && !workflow.steps.some(({ id }) => id === changed.stepId);
  const steps = workflow.steps.map((step) => {
    if (globalChange || step.id === changed.stepId || step.dependsOn?.some((id) => invalid.has(id))) invalid.add(step.id);
    return invalid.has(step.id) ? { ...step, verificationStatus: "pending-recovery" as const } : step;
  });
  return { ...workflow, steps, invalidSteps: steps.filter(({ id }) => invalid.has(id)).map(({ id }) => id) };
}

export const WorkflowEvidenceSchema = z.array(z.strictObject({
  id: key, expectedState: key, observed: z.literal(true), frameSeq: z.int().nonnegative(),
}));
export function extractCandidateWorkflowFromExplore(candidate: unknown, evidence: z.infer<typeof WorkflowEvidenceSchema>) {
  const workflow = sanitizeWorkflowForStorage(candidate);
  if (!workflow || workflow.invalidSteps.length || evidence.length !== workflow.steps.length ||
      !WorkflowEvidenceSchema.safeParse(evidence).success || workflow.steps.some((step, index) => {
        const item = evidence[index];
        return item.id !== step.id || item.expectedState !== step.expectedState ||
          (index > 0 && evidence[index - 1].frameSeq > item.frameSeq);
      })) return null;
  return { ...workflow, lastVerifiedAt: null, successCount: 0, failureCount: 0,
    lastDurationMs: null, recentDurationsMs: [], successRate: null,
    steps: workflow.steps.map((step) => ({ ...step, verificationStatus: "unverified" as const })) };
}
