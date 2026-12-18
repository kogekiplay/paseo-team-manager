import { z } from "zod";
import { DesktopQaSettingsSchema } from "./desktop-qa-settings.ts";

// Store short semantic keys and UI labels only. Commands, coordinates, task prose, captures and
// parameter values have no representation here. Scope keys are derived by the server.
const forbidden = /#\s*\d|@|(?:\d[ ().+-]*){8}|(?:\d+\s*[,x×]\s*\d+)|(?:^|\s)\d+(?:\.\d+)?\s+\d+(?:\.\d+)?(?:\s|$)|secure(?:text|field)|sensitive|passcode|password|token|secret|bearer|api[ _-]?key|access[ _-]?key|sk-|gh[pousr]_|eyJ|screenshot|base64|data:image|密码|令牌|密钥|截图|[A-Za-z0-9]{32,}/i;
const key = z.string().min(1).max(96).regex(/^[\p{L}\p{N}_.-]+$/u).refine((s) => !forbidden.test(s));
const label = z.string().trim().min(1).max(72).regex(/^[\p{L}\p{N} _.…-]+$/u).refine((s) => !forbidden.test(s));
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
  id: key, operation: z.enum(["type", "press", "focus"]), semanticLocator: SemanticLocatorSchema,
  parameterRef: key.optional(), expectedState: key, endsBatch: z.boolean().optional(), hasSideEffect: z.boolean(),
  dependsOn: z.array(key).max(127).optional(),
  sideEffect: z.enum(["read-only", "reversible", "side-effect"]).optional(),
  verificationStatus: z.enum(["unverified", "verified", "failed", "pending-recovery"]).optional(),
  expectChange: z.boolean().optional(),
}).refine((step) => (step.operation === "type") === !!step.parameterRef, "Only type requires a parameter reference.")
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
  schemaVersion: z.union([z.literal(1), z.literal(2)]), scopeKey: z.union([key, z.string().regex(/^scope-[a-f0-9]{64}$/)]),
  settlePolicy: z.strictObject({
    settleMs: settings.settleMs, framePollMs: settings.framePollMs,
    frameTimeoutMs: settings.frameTimeoutMs, adaptiveWait: settings.adaptiveWait,
  }).refine((policy) => policy.frameTimeoutMs > policy.settleMs),
  lastDurationMs: z.number().nonnegative().nullable(), successCount: z.int().nonnegative(),
  failureCount: z.int().nonnegative(), lastVerifiedAt: z.int().nonnegative().nullable(),
  recentDurationsMs: z.array(z.number().nonnegative()).max(20).optional(),
  successRate: ratio.nullable().optional(),
  invalidSteps: z.array(key).max(128),
}).refine(({ invalidSteps, steps }) => invalidSteps.every((id) => steps.some((step) => step.id === id)));
export type ReusableQaWorkflow = z.infer<typeof ReusableQaWorkflowSchema>;
export type SemanticPlan = z.infer<typeof SemanticPlanSchema>;
export type WorkflowTarget = z.infer<typeof WorkflowTargetSchema>;
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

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
export function resolveWorkflowBatchFromAxTable(
  steps: readonly WorkflowStep[], table: AxTableSnapshot, binding: AxTableBinding, parameters: AxParameters = [],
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
    if (step.operation === "type") {
      const values = parameters.filter((param) => param.ref === step.parameterRef);
      if (values.length !== 1 || !values[0].value || /[\r\n\0]/.test(values[0].value)) return fail("invalid_parameter", step.id);
      line += " " + JSON.stringify(values[0].value);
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
