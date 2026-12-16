import { z } from "zod";
import { DesktopQaSettingsSchema } from "./desktop-qa-settings.ts";

// Store short semantic keys and UI labels only. Commands, coordinates, task prose, captures and
// parameter values have no representation here. Scope keys are derived by the server.
const forbidden = /#\s*\d|@|(?:\d[ ().+-]*){8}|(?:\d+\s*[,x×]\s*\d+)|password|token|secret|bearer|api[ _-]?key|access[ _-]?key|sk-|gh[pousr]_|eyJ|screenshot|base64|data:image|密码|令牌|密钥|截图|[A-Za-z0-9]{32,}/i;
const key = z.string().min(1).max(96).regex(/^[\p{L}\p{N}_.-]+$/u).refine((s) => !forbidden.test(s));
const label = z.string().trim().min(1).max(72).regex(/^[\p{L}\p{N} _.…-]+$/u).refine((s) => !forbidden.test(s));
export const SemanticLocatorSchema = z.strictObject({
  axIdentifier: key.optional(), role: key, title: label.optional(), label: label.optional(),
  placeholder: label.optional(), ancestor: label.optional(),
});
export const WorkflowStepSchema = z.strictObject({
  id: key, operation: z.enum(["type", "press", "focus"]), semanticLocator: SemanticLocatorSchema,
  parameterRef: key.optional(), expectedState: key, endsBatch: z.boolean().optional(), hasSideEffect: z.boolean(),
}).refine((step) => (step.operation === "type") === !!step.parameterRef, "Only type requires a parameter reference.");

const settings = DesktopQaSettingsSchema.shape;
export const WorkflowTargetSchema = z.strictObject({
  workflowId: key, workflowVersion: z.int().positive(), channel: z.enum(["native-freefall", "isolated-browser", "simulated"]),
  bundleId: key, appVersion: key, pageSignature: key,
});
export const SemanticPlanSchema = WorkflowTargetSchema.extend({
  preconditions: z.array(key).min(1).max(64), steps: z.array(WorkflowStepSchema).min(1).max(128),
  assertions: z.array(key).min(1).max(64),
}).refine(({ steps }) => new Set(steps.map((step) => step.id)).size === steps.length, "Duplicate step ID.");
export const ReusableQaWorkflowSchema = SemanticPlanSchema.safeExtend({
  schemaVersion: z.literal(1), scopeKey: z.union([key, z.string().regex(/^scope-[a-f0-9]{64}$/)]),
  settlePolicy: z.strictObject({
    settleMs: settings.settleMs, framePollMs: settings.framePollMs,
    frameTimeoutMs: settings.frameTimeoutMs, adaptiveWait: settings.adaptiveWait,
  }).refine((policy) => policy.frameTimeoutMs > policy.settleMs),
  lastDurationMs: z.number().nonnegative().nullable(), successCount: z.int().nonnegative(),
  failureCount: z.int().nonnegative(), lastVerifiedAt: z.int().nonnegative().nullable(),
  invalidSteps: z.array(key).max(128),
}).refine(({ invalidSteps, steps }) => invalidSteps.every((id) => steps.some((step) => step.id === id)));
export type ReusableQaWorkflow = z.infer<typeof ReusableQaWorkflowSchema>;
export type SemanticPlan = z.infer<typeof SemanticPlanSchema>;
export type WorkflowTarget = z.infer<typeof WorkflowTargetSchema>;
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export function sanitizeWorkflowForStorage(candidate: unknown): ReusableQaWorkflow | null {
  const parsed = ReusableQaWorkflowSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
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
    const matches = table.elements.filter((element) =>
      Object.entries(step.semanticLocator).every(([k, v]) => v === undefined || element[k as keyof typeof element] === v));
    const element = matches[0];
    if (matches.length > 1 || (element && table.elements.filter((e) => e.index === element.index).length > 1)) {
      return fail("ambiguous_target", step.id);
    }
    if (!element?.enabled || !Number.isSafeInteger(element.index) || element.index < 0) return fail("stale_target", step.id);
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
  const first = changedVersion ? 0 : Math.max(0, workflow.steps.findIndex((step) => step.id === changed.stepId));
  return { ...workflow, invalidSteps: [...new Set([...workflow.invalidSteps, ...workflow.steps.slice(first).map((s) => s.id)])] };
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
  return { ...workflow, lastVerifiedAt: null, successCount: 0, failureCount: 0 };
}
