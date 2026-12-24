import {
  DecisionBackendSchema, DesktopQaInterventionSchema, VisualDecisionBackendSchema, DesktopQaHealthSnapshotSchema,
  RawTaskEvidenceSchema,
  classifyDesktopQaIntervention, classifyOfficialTaskStatus, normalizeOpaqueTaskId, projectRawTaskEvidence,
  type ConfirmationCategory, type DesktopQaHealthSnapshot, type DesktopQaResultStatus, type ExecutionPath,
  type RawTaskEvidence, type TargetReadinessPhase,
  type ActReceiptStatus, type DesktopQaIntervention, type ExecutionResult, type OfficialTaskRecord,
  type TaskOutcome, type VerificationResult,
} from "./freefall-contracts.ts";
export type { DesktopQaIntervention, ExecutionResult, TaskOutcome, VerificationResult } from "./freefall-contracts.ts";
import {
  buildBatchVerificationQuestions, buildDesktopQaPerformanceSummary, DesktopQaMetricsSchema, evaluateLunaBatchVerification,
  FreefallToolsSchema, legacyFreefallSnapshot, LunaBatchVerificationSchema, validateScopedFreefallCapabilities,
} from "./freefall-strategy.ts";
import { DEFAULT_LAUNCH_TIMEOUT_MS, type DesktopQaSettings } from "./desktop-qa-settings.ts";
import { FrameHealthSchema, type FrameHealth } from "./freefall-frame-health.ts";
import { classifyModelHealthSignal, mergeModelHealth } from "./freefall-model-health.ts";
import { DesktopQaStopReasonSchema, ScrollResultSchema, type DesktopQaStopReason, type ScrollResult } from "./freefall-progress.ts";
export { requiredFreefallTools } from "./freefall-strategy.ts";
import { z } from "zod";

export type FreefallRoleTier = "operator" | "observer";

export type HostPlatform = "darwin" | "win32" | "linux" | "other";

export function normalizeHostPlatform(platform?: string | null): HostPlatform {
  return platform === "darwin" || platform === "win32" || platform === "linux" ? platform : "other";
}

export function detectHostPlatform(): HostPlatform {
  return normalizeHostPlatform(globalThis.process?.platform);
}

// Execution lanes describe scheduling independently of the desktop report's scoring channel.
export type QaLaneKind = "web-browser" | "desktop-gui" | "macos-desktop-freefall" | "ios-simulator-native"
  | "ios-simulator-freefall" | "android-emulator-native" | "android-emulator-freefall" | "unit-api";
export type SimulatorDeviceKind = "ios-simulator" | "android-emulator";

export function normalizeSimulatorDeviceId(kind: SimulatorDeviceKind, rawId: unknown): string | null {
  if (typeof rawId !== "string") return null;
  const id = rawId.trim();
  if (kind === "ios-simulator") {
    return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ? id.toUpperCase() : null;
  }
  if (kind !== "android-emulator") return null;
  // Only concrete emulator console serials and explicit ADB endpoints identify a lock.
  const emulator = /^emulator-([1-9]\d{0,4})$/i.exec(id);
  if (emulator && Number(emulator[1]) <= 65535) return id.toLowerCase();
  const network = /^((?:\d{1,3}\.){3}\d{1,3}):([1-9]\d{0,4})$/.exec(id);
  if (network && Number(network[2]) <= 65535 &&
      network[1].split(".").every((part) => Number(part) <= 255 && String(Number(part)) === part)) return id;
  return null;
}

const desktopRunners = {
  darwin: "freefall-mcp", win32: "windows-uia-or-desktop-mcp",
  linux: "linux-atspi-xvfb-or-desktop-mcp", other: "host-desktop-automation",
} as const;

const directRunners = {
  "web-browser": "bsk-or-playwright", "unit-api": "local-test-runner",
  "android-emulator-native": "adb-uiautomator-maestro-appium", "ios-simulator-native": "xcrun-simctl-xcuitest-maestro-appium",
} as const;

type QaRunner = (typeof desktopRunners)[HostPlatform] | (typeof directRunners)[keyof typeof directRunners];
export type QaExecutionLane = {
  requiresDeviceLock: boolean;
  deviceKind: SimulatorDeviceKind | null;
  hostPlatform: HostPlatform;
  requiresDesktopLock: boolean;
  canRunInParallelWithDesktop: boolean;
  queueOnDesktopLock: boolean;
} & (
  | { supported: true; runner: QaRunner; fallbackAdvice?: string }
  | { supported: false; runner: null; fallbackAdvice: string }
);

export function resolveQaExecutionLane(kind: QaLaneKind, hostPlatform: HostPlatform = detectHostPlatform()): QaExecutionLane {
  const deviceKind: SimulatorDeviceKind | null = kind.startsWith("ios-simulator-") ? "ios-simulator" :
    kind.startsWith("android-emulator-") ? "android-emulator" : null;
  const device = { deviceKind, requiresDeviceLock: deviceKind !== null };
  const parallel = { ...device, hostPlatform, requiresDesktopLock: false, canRunInParallelWithDesktop: true, queueOnDesktopLock: false } as const;
  const desktop = { ...device, hostPlatform, requiresDesktopLock: true, canRunInParallelWithDesktop: false, queueOnDesktopLock: true } as const;
  const mac = hostPlatform === "darwin";
  switch (kind) {
    case "web-browser":
    case "unit-api":
    case "android-emulator-native":
    case "ios-simulator-native":
      if (kind === "ios-simulator-native" && !mac) return {
        ...parallel, supported: false, runner: null, fallbackAdvice: "requires-macos-host-use-android-emulator-or-remote-mac",
      };
      return { ...parallel, supported: true, runner: directRunners[kind] };
    case "desktop-gui":
    case "macos-desktop-freefall":
      if (kind === "macos-desktop-freefall" && !mac) return {
        ...desktop, supported: false, runner: null, fallbackAdvice: `use-${desktopRunners[hostPlatform]}`,
      };
      return { ...desktop, supported: true, runner: desktopRunners[hostPlatform] };
    case "android-emulator-freefall":
    case "ios-simulator-freefall":
      return mac
        ? { ...desktop, supported: true, runner: desktopRunners.darwin, fallbackAdvice: "sequence-after-desktop-or-queue" }
        : { ...desktop, supported: false, runner: null, fallbackAdvice: "requires-macos-host" };
  }
}

export function describeHostQaLanes(hostPlatform: HostPlatform = detectHostPlatform()) {
  const web = "Web 用 bsk/Playwright";
  const lock = "独占同机锁（maxDesktopConcurrency=1）";
  if (hostPlatform === "darwin") {
    const direct = `${web}，iOS 模拟器直连用 xcrun simctl + XCUITest/Maestro/Appium，Android 模拟器用 adb/Maestro/Appium`;
    const desktop = `macOS 桌面用 Freefall MCP ${lock}。确需 Freefall 看 iOS 模拟器时，由桌面 QA 顺延切换目标或 FIFO 排队。iOS 和 Android 直连均独占对应设备，Freefall 操作模拟器时同时占用设备锁和桌面锁。`;
    return {
      hostPlatform, platformLabel: "macOS",
      commanderLine: `按槽位派多名 QA 三路并行。${direct}，均不占 Freefall 与桌面锁。${desktop}`,
      qaOperatorLead: `${direct}。这些直连任务及单测/API 不占 Freefall 与桌面锁，可与其他 QA 三路并行，跳过第 2–7 条。${desktop}`,
      rosterNote: `${direct}，不占 Freefall 与桌面锁，可按 QA 槽位并行。${desktop}`,
      scoringChannels: "原生 Freefall / 独立浏览器 / iOS/Android 模拟器 / 模拟测试",
    };
  }
  if (hostPlatform === "other") {
    const routes = `按宿主机 OS 动态适配。${web}，移动模拟器直连用 macOS 的 xcrun simctl 或跨平台 Android 的 adb，均不占桌面锁。` +
      `宿主机桌面 GUI（macOS Freefall / Windows UIA / Linux AT-SPI）${lock}。先确认平台与可用工具，禁止虚构工具。`;
    return {
      hostPlatform, platformLabel: "通用",
      commanderLine: `按 QA 槽位并行，${routes}`,
      qaOperatorLead: `${routes}单测/API 也不占桌面锁。以上免锁任务跳过第 2–7 条。`,
      rosterNote: routes,
      scoringChannels: "宿主机桌面自动化 / 独立浏览器 / 移动模拟器 / 模拟测试",
    };
  }
  const platformLabel = hostPlatform === "win32" ? "Windows" : "Linux";
  const desktop = hostPlatform === "win32"
    ? `Windows 桌面 GUI（WinAppDriver/FlaUI/pywinauto 或宿主已安装的桌面 MCP）${lock}。`
    : `Linux 共享桌面 GUI（AT-SPI/X11/Wayland 或宿主已安装的桌面 MCP）${lock}。独立 Xvfb 会话可按隔离目标并行。`;
  const routes = `${web}，Android 模拟器/设备用 adb + uiautomator/Maestro/Appium，两者不占桌面锁。${desktop}` +
    "本机不支持 iOS 模拟器（xcrun simctl）与 macOS 专属 Freefall，严禁虚构工具。";
  return {
    hostPlatform, platformLabel,
    commanderLine: `按 QA 槽位并行。${routes}`,
    qaOperatorLead: `${routes}单测/API 也不占桌面锁。Web、Android 直连及单测/API 跳过第 2–7 条。`,
    rosterNote: routes,
    scoringChannels: `${platformLabel} 桌面自动化 / 独立浏览器 / Android 模拟器 / 模拟测试`,
  };
}

const freefallOperators = new Set([
  "qa", "test", "tester", "e2e", "verify", "verification", "gui", "desktop", "computer-use", "automation",
]);
const freefallObservers = new Set([
  "frontend", "ui", "web", "client", "mobile", "ux", "devops", "ops", "sre", "deploy", "release", "infra",
]);

export function resolveFreefallRoleTier(roleId: string): FreefallRoleTier | null {
  const role = roleId.trim().toLowerCase();
  if (freefallOperators.has(role)) return "operator";
  if (freefallObservers.has(role)) return "observer";
  return null;
}

const field = z.string().trim().min(1);
const checklist = z.array(field).min(1);
const uniqueIds = (items: { id: string }[]) => new Set(items.map(({ id }) => id)).size === items.length;
const browser = {
  isolatedBrowserApp: z.boolean().optional(),
  openTabCount: z.int().nonnegative().optional(),
  targetTabSelected: z.boolean().optional(),
};
export const DesktopQaScenarioSchema = z.strictObject({
  scenarioId: field,
  authorizationScope: field,
  target: z.strictObject({
    channel: z.enum(["native-freefall", "isolated-browser", "simulated"]),
    appName: field,
    appVersion: field.optional(),
    bundleId: field.optional(),
    pageIdentifier: field.optional(),
    syntheticMarker: field,
    privateModeBound: z.boolean(),
    ...browser,
  }),
  preconditions: checklist,
  syntheticData: checklist,
  steps: z.array(z.strictObject({ id: field, description: field, hasSideEffect: z.boolean() }))
    .min(1).refine(uniqueIds, "Duplicate step ID"),
  checkpoints: z.array(z.strictObject({ id: field, description: field, requiredEvidence: checklist }))
    .min(1).refine(uniqueIds, "Duplicate checkpoint ID"),
  forbiddenActions: checklist,
  stopConditions: checklist,
  cleanupSteps: z.array(field),
});
export type DesktopQaScenario = z.infer<typeof DesktopQaScenarioSchema>;

export interface DesktopQaSummary {
  state: "idle" | "held" | "waiting-external" | "recovering";
  queueLength: number;
  ownedByCurrentTeam: boolean;
  occupiedByOtherWorkspace: boolean;
}

export function planDesktopQaDispatch({ members, agents, desktopQa, capacityKnown = true }: {
  members: readonly { roleId: string; availableSlots: number }[];
  agents: readonly { agentId: string; roleId: string; status: string; syncStatus?: string | null; isExternalWorktree?: boolean }[];
  desktopQa: DesktopQaSummary;
  capacityKnown?: boolean;
}) {
  const roles = members.filter(({ roleId }) => resolveFreefallRoleTier(roleId) === "operator");
  const available = roles.filter(({ availableSlots }) => availableSlots > 0);
  const role = available.find(({ roleId }) => roleId === "qa") ?? available[0];
  if (!capacityKnown || !role) return { action: "wait", reason: "capacity", count: 0 } as const;
  const idle = agents.find((agent) => agent.status === "idle" && !agent.isExternalWorktree &&
    (!agent.syncStatus || agent.syncStatus === "in-sync") && available.some(({ roleId }) => roleId === agent.roleId));
  const assignment = { roleId: idle?.roleId ?? role.roleId, agentId: idle?.agentId ?? null };
  if (desktopQa.state !== "idle" || desktopQa.queueLength) {
    return { action: "queue", reason: "desktop-busy", count: 0, ...assignment } as const;
  }
  return { action: idle ? "reuse" : "create", count: 1, ...assignment } as const;
}

export const FreefallCapabilitiesSchema = FreefallToolsSchema;
export function validateFreefallCapabilities(capabilities: z.infer<typeof FreefallCapabilitiesSchema>) {
  const { exploreReady, missing } = validateScopedFreefallCapabilities(legacyFreefallSnapshot(capabilities));
  return { ready: exploreReady, missing };
}

const taskIdSchema = z.int().positive();
const taskSnapshot = { activeTaskIds: z.array(taskIdSchema), unknownPendingCommands: z.boolean() };
export const DesktopQaPreflightSchema = z.strictObject({
  ...taskSnapshot,
  freefallRunning: z.boolean().optional(),
  clientConnected: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  label: z.string().optional(),
  targetBound: z.boolean().optional(),
  bundleId: field.optional(),
  mode: field,
  frameSeq: z.int().nonnegative(),
  blankFrame: z.boolean(),
  fullScreenPrivacy: z.boolean(),
  missingPermissions: z.union([z.boolean(), z.array(field)]),
  errorLabel: z.boolean(),
  privateModeBound: z.boolean(),
  appName: z.string(),
  pageIdentifier: z.string().optional(),
  syntheticMarker: z.string().optional(),
  userTakeover: z.boolean().optional(),
  ...browser,
});
type Preflight = z.infer<typeof DesktopQaPreflightSchema>;

export interface TargetReadinessInput {
  phase?: TargetReadinessPhase;
  mode: string;
  authorized: boolean;
  privateModeBound: boolean;
  connected: boolean;
  leaseValid: boolean;
  otherTaskActive: boolean;
  unknownPendingCommands: boolean;
  running?: boolean;
  launchAllowed?: boolean;
  launchAttempted?: boolean;
  elapsedMs: number;
  launchTimeoutMs?: number;
  previousPid?: number;
  pid?: number;
  processChanged?: boolean;
  windowBound?: boolean;
  windowChanged?: boolean;
  pageMatches?: boolean;
  markerMatches?: boolean;
  targetExited?: boolean;
}

export function evaluateTargetReadiness(input: TargetReadinessInput) {
  const launched = input.launchAttempted === true || input.phase === "launching";
  const result = (phase: TargetReadinessPhase, reason: string | null = null) => ({
    phase, reason, allowInput: phase === "ready", allowOpen: phase === "launching",
    launchAttempted: phase === "launching" || launched,
    endsBatch: phase !== "ready", allowForeground: false as const,
    discardExecutionProof: phase !== "ready",
  });
  if (input.phase === "lost" || input.phase === "blocked") return result(input.phase, "target-unavailable");
  const wasBound = input.phase === "ready" || input.phase === "waiting-page" || input.previousPid !== undefined;
  if (input.leaseValid !== true || input.otherTaskActive !== false || input.unknownPendingCommands !== false) {
    return result("blocked", "lease-unavailable");
  }
  if (!input.authorized || !input.connected || input.mode !== "background" || !input.privateModeBound) {
    return result(wasBound ? "lost" : "blocked", "binding-unverified");
  }
  if (input.targetExited || input.processChanged || input.windowChanged ||
      (input.previousPid !== undefined && input.pid !== input.previousPid) ||
      (wasBound && input.running === false) || (input.phase === "waiting-page" && input.windowBound === false) ||
      (input.phase === "ready" && (!input.windowBound || !input.running || !input.pid))) {
    return result("lost", "target-changed");
  }
  const timeout = input.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
  if (!Number.isFinite(input.elapsedMs) || input.elapsedMs < 0 || !Number.isFinite(timeout) || timeout <= 0 ||
      (input.phase !== "ready" && input.elapsedMs >= timeout)) return result("blocked", "launch-timeout");
  if (input.running === undefined) return result(launched || input.phase === "waiting-window" ? "waiting-window" : "checking");
  if (!input.running) {
    if (launched || input.phase === "waiting-window") return result("waiting-window");
    return input.launchAllowed ? result("launching") : result("blocked", "launch-unavailable");
  }
  if (!input.pid || !Number.isSafeInteger(input.pid) || input.pid <= 0 || !input.windowBound) return result("waiting-window");
  if (!input.pageMatches || !input.markerMatches) return result("waiting-page");
  return result("ready");
}

export function classifyConfirmationCategory(signal: {
  duplicateSend?: boolean; repeatedMessage?: boolean; field?: string; action?: string; sensitive?: boolean;
}): ConfirmationCategory {
  if (signal.duplicateSend) return "duplicate_send";
  if (signal.repeatedMessage) return "repeated_message";
  const field = signal.field ?? "";
  const action = signal.action ?? "";
  if (/password|user[ _-]?name|passcode|verification.?code|\botp\b|密码|用户名|验证码/i.test(field) ||
      /\b(?:sign|log)[ -]?in\b|登录/i.test(action)) return "login_credentials";
  if (/\b(?:sign|e-sign|signature)\b|签署|签名/i.test(action)) return "document_sign";
  if (/card[ _-]?(?:number|no)|\b(?:card|cvv|cvc|payment)\b|卡号|支付/i.test(field) ||
      /\b(?:pay|buy|checkout|check out|place order|kharido)\b|购买|支付|下单|结账/i.test(action)) return "payment_checkout";
  return signal.sensitive ? "sensitive_field" : "destructive_or_other";
}

function hasValidDesktopFrame(observation: Preflight) {
  const missing = observation.missingPermissions;
  return Number.isSafeInteger(observation.frameSeq) && observation.frameSeq >= 0 &&
    observation.blankFrame === false && observation.fullScreenPrivacy === false && observation.errorLabel === false &&
    (missing === false || (Array.isArray(missing) && missing.every((p) => p === "microphone" || p === "talk-shortcut")));
}

export function validateDesktopQaPreflight({ target }: DesktopQaScenario, observation: Preflight) {
  if (observation.userTakeover) return { ready: false, blocked: "user-takeover" } as const;
  if (observation.label === "Waiting for you") return { ready: false, blocked: "awaiting-confirmation" } as const;
  if (observation.freefallRunning !== true) return { ready: false, blocked: "freefall-unavailable" } as const;
  if (observation.clientConnected !== true) return { ready: false, blocked: "disconnected" } as const;
  if (observation.targetBound !== true || (target.bundleId && observation.bundleId !== target.bundleId)) {
    return { ready: false, blocked: "target-mismatch" } as const;
  }
  if (!Array.isArray(observation.activeTaskIds) || observation.activeTaskIds.length || observation.unknownPendingCommands !== false) {
    return { ready: false, blocked: "external-task-active" } as const;
  }
  if (observation.mode !== "background") return { ready: false, blocked: "background-required" } as const;
  if (observation.dryRun !== false) return { ready: false, blocked: "dry-run" } as const;
  if (!hasValidDesktopFrame(observation)) {
    return { ready: false, blocked: "invalid-frame" } as const;
  }
  if (!target.privateModeBound || !observation.privateModeBound || observation.appName !== target.appName ||
      (target.pageIdentifier && target.pageIdentifier !== observation.pageIdentifier) ||
      observation.syntheticMarker !== target.syntheticMarker) {
    return { ready: false, blocked: "target-mismatch" } as const;
  }
  if (target.channel === "isolated-browser" && (!observation.isolatedBrowserApp || observation.openTabCount !== 1 ||
      !observation.targetTabSelected || target.isolatedBrowserApp === false || target.targetTabSelected === false ||
      (target.openTabCount !== undefined && target.openTabCount !== 1))) {
    return { ready: false, blocked: "background-tab-invisible" } as const;
  }
  return { ready: true } as const;
}

export const desktopQaPollDelaysMs = [2000, 3000, 5000, 8000, 10000] as const;

export function nextDesktopQaPollDelayMs(poll: number, nowMs: number, deadlineMs: number) {
  const remaining = deadlineMs - nowMs;
  if (!Number.isFinite(remaining) || remaining <= 0 || !Number.isSafeInteger(poll) || poll < 0) {
    return { timedOut: true } as const;
  }
  const delay = desktopQaPollDelaysMs[Math.min(poll, desktopQaPollDelaysMs.length - 1)];
  return { timedOut: false, delayMs: Math.min(delay, remaining) } as const;
}

export interface DesktopQaIdentity {
  ownerAgentId: string;
  turnId: string | null;
  leaseToken: string;
  generation: number;
  scenarioId: string;
}

export const DesktopQaRetrySchema = z.strictObject({
  blockedTaskId: taskIdSchema,
  diagnosis: field,
  authorizationScope: field,
  steps: z.array(z.strictObject({
    id: field, status: z.enum(["executed", "not-executed", "unknown"]), safeToRetry: z.boolean(),
  })).min(1).refine(uniqueIds),
});
type Retry = z.infer<typeof DesktopQaRetrySchema>;

export type StepProgress = "pending" | "executed" | "not-executed" | "unknown" | "verified";
type Progress = Record<string, StepProgress>;
export function remainingDesktopQaSteps(state: DesktopQaRunState) {
  return state.scenario?.steps.filter(({ id }) => ["pending", "not-executed"].includes(state.stepProgress[id])) ?? [];
}

export function parseFreefallActResults(groups: readonly string[][], result: readonly unknown[]) {
  const entries: [string, StepProgress][] = [];
  let staleStep: string | undefined;
  for (const [index, group] of groups.entries()) {
    const item = result[index];
    const status = typeof item === "string" ? item : item && typeof item === "object" && "status" in item
      ? String(item.status) : "";
    // An error or absent response cannot establish that a side effect didn't happen.
    const contradictory = item && typeof item === "object" &&
      (("error" in item && item.error) || ("ok" in item && item.ok === false));
    const normalized = contradictory ? "" : status.trim().toLowerCase();
    const stale = /^stale[_ -]target\b/.test(normalized);
    const progress = stale || /^(?:skipped|rejected|denied|refused|not-executed)\b/.test(normalized) ? "not-executed"
      : /^(?:executed|ok|success|succeeded)$/.test(normalized) ? "executed" : "unknown";
    if (stale) staleStep ??= group[0];
    for (const id of group) entries.push([id, result.length > groups.length ? "unknown" : progress]);
  }
  return { progress: Object.fromEntries(entries), staleStep };
}

export interface DesktopQaRunState extends DesktopQaIdentity {
  phase: "ready" | "submit-unknown" | "running" | "blocked" | "user-takeover" |
    "batch-reserved" | "batch-unknown" | "settling" | "next-batch" | "verified" | "paused-confirmation";
  rawTaskEvidence?: RawTaskEvidence;
  observedConfirmationCount?: number;
  confirmation?: {
    category: ConfirmationCategory;
    waitingReason: "awaiting-confirmation";
    pending: "task" | "batch" | null;
    verifiedCheckpointIds: string[];
    canAutoApprove: false;
    canBypass: false;
  };
  taskOutcome: TaskOutcome;
  executionResult: ExecutionResult;
  verificationResult: VerificationResult;
  intervention: DesktopQaIntervention;
  needsInputRecorded: boolean;
  actStatus?: ActReceiptStatus;
  batchCount: number;
  stepProgress: Progress;
  requestedStrategy: DesktopQaSettings["strategy"];
  effectiveStrategy: "fast" | "explore" | "blocked";
  fallbackReason: string | null;
  workflowId: string | null;
  workflowVersion: number | null;
  planDigest: string | null;
  retryCount: number;
  submissions: number;
  taskId: number | null;
  previousTaskId: number | null;
  boundAtMs: number | null;
  scenario: DesktopQaScenario | null;
}

export function createDesktopQaRunState(identity: DesktopQaIdentity): DesktopQaRunState {
  return {
    ...identity, taskOutcome: "unknown", executionResult: "unknown", verificationResult: "unverified",
    intervention: "none", needsInputRecorded: false, phase: "ready", batchCount: 0, stepProgress: {}, retryCount: 0,
    requestedStrategy: "explore", effectiveStrategy: "explore", fallbackReason: null,
    workflowId: null, workflowVersion: null, planDigest: null, submissions: 0, taskId: null, previousTaskId: null, boundAtMs: null, scenario: null,
  };
}

export function planRemainingDesktopQaRetry(state: DesktopQaRunState, retry: Retry) {
  const { scenario } = state;
  if (state.intervention !== "none" || state.needsInputRecorded || state.executionResult === "stopped" ||
      state.phase !== "blocked" || state.submissions !== 1 || !scenario || !retry.diagnosis.trim() ||
      state.taskId !== retry.blockedTaskId || scenario.authorizationScope !== retry.authorizationScope) {
    return { allowed: false, reason: "retry-not-authorized" } as const;
  }
  const progress = new Map(retry.steps.map((entry) => [entry.id, entry]));
  if (progress.size !== retry.steps.length || progress.size !== scenario.steps.length ||
      scenario.steps.some(({ id }) => !progress.has(id))) {
    return { allowed: false, reason: "incomplete-progress" } as const;
  }
  const steps = scenario.steps.filter(({ id }) => {
    const entry = progress.get(id)!;
    return entry.status === "not-executed" && entry.safeToRetry &&
      !["executed", "verified", "unknown"].includes(state.stepProgress[id]);
  });
  if (!steps.length) return { allowed: false, reason: "no-safe-steps" } as const;
  return { allowed: true, steps } as const;
}

export type DesktopQaEvent =
  | { type: "record-task-status"; task: OfficialTaskRecord }
  | { type: "record-intervention"; intervention: Exclude<DesktopQaIntervention, "none">;
      category?: ConfirmationCategory; verifiedCheckpoints?: readonly { id: string; sensitive: boolean }[] }
  | { type: "prepare-batch"; ids: string[] }
  | { type: "batch-unknown" | "settled" }
  | { type: "record-batch"; progress: Progress; actStatus?: ActReceiptStatus }
  | { type: "recover-batch"; fallback: boolean; reason: string; maxStepRetries: number }
  | { type: "prepare-submit"; scenario: DesktopQaScenario; retry?: Retry }
  | { type: "submit-unknown" | "user-takeover" | "blocked" }
  | { type: "bind-task"; taskId: number; nowMs: number };

export function transitionDesktopQa(state: DesktopQaRunState, event: DesktopQaEvent): {
  state: DesktopQaRunState;
  blocked?: string;
  freefallRunTaskParams?: { mode: "background"; text: string };
} {
  if (event.type === "user-takeover" || (event.type === "record-intervention" && event.intervention === "user-takeover")) {
    return { state: { ...state, phase: "user-takeover", intervention: "user-takeover", confirmation: undefined } };
  }
  if (state.phase === "user-takeover") return { state, blocked: state.phase };
  if (state.needsInputRecorded) return { state, blocked: "needs-input" };
  if (event.type === "record-intervention") {
    if (event.intervention === state.intervention) return { state };
    if (state.intervention !== "none" && state.intervention !== "awaiting-confirmation") return { state, blocked: state.intervention };
    if (event.intervention === "awaiting-confirmation") {
      const verified = new Set(event.verifiedCheckpoints?.filter((item) => item.sensitive === false).map((item) => item.id));
      const verifiedCheckpointIds = (state.scenario?.checkpoints ?? []).map(({ id }) => id)
        .filter((id) => verified.has(id) && /^[\p{L}\p{N}_.-]{1,64}$/u.test(id) && !/sk-|AIza[\w-]{20,}|token|secret|password|\d{8}/i.test(id));
      return { state: { ...state, phase: "paused-confirmation", intervention: event.intervention,
        observedConfirmationCount: (state.observedConfirmationCount ?? 0) + 1,
        confirmation: { category: event.category ?? "destructive_or_other", waitingReason: event.intervention,
          pending: state.phase === "batch-unknown" ? "batch" : state.phase === "running" ? "task" : null,
          verifiedCheckpointIds, canAutoApprove: false, canBypass: false } } };
    }
    return { state: { ...state, phase: "blocked", confirmation: undefined, intervention: event.intervention,
      needsInputRecorded: event.intervention === "needs-input" } };
  }
  // A label disappearing is insufficient. Only the actual in-flight receipt or a terminal
  // status observation can resolve a confirmation without operator reconciliation.
  const resolving = state.intervention === "awaiting-confirmation" &&
    ((state.confirmation?.pending === "batch" && event.type === "record-batch" && event.actStatus !== undefined) ||
      (state.confirmation?.pending === "task" && event.type === "record-task-status" &&
        (event.task.state === "done" || event.task.state === "stopped")));
  if (state.intervention !== "none" && !resolving) return { state, blocked: state.intervention };
  if (state.executionResult === "stopped") return { state, blocked: "stopped" };
  switch (event.type) {
    case "record-task-status": {
      const { task } = event;
      if ((state.phase !== "running" && !resolving) || state.taskId === null ||
          normalizeOpaqueTaskId(state.taskId).canonicalId !== task.task_id) {
        return { state: { ...state, phase: "blocked", intervention: "reconciliation-required" }, blocked: "task-mismatch" };
      }
      const rawTaskEvidence = projectRawTaskEvidence(task);
      const { status, intervention: original } = classifyOfficialTaskStatus(task);
      const denied = rawTaskEvidence.stopReason === "confirmation-denied" || rawTaskEvidence.stopReason === "duplicate-send-denied";
      const intervention = denied ? "confirmation-denied" : original;
      const needsInputRecorded = task.outcome === "needs_input";
      const executionResult = status === "awaiting-verification" ? "completed" :
        status === "needs-input" || status === "stopped" ? status : "unknown";
      const taskOutcome = task.outcome === undefined ? (status === "legacy-verification" ? "missing" : "unknown") :
        task.outcome === null || task.outcome === "completed" || task.outcome === "needs_input" || task.outcome === "stopped"
          ? task.outcome : "unknown";
      return { state: { ...state, taskOutcome, executionResult, intervention, needsInputRecorded,
        rawTaskEvidence, confirmation: undefined,
        phase: intervention !== "none" || status === "stopped" ? "blocked" : "running" } };
    }
    case "prepare-batch": {
      const remaining = remainingDesktopQaSteps(state);
      if (state.effectiveStrategy !== "fast" || !["ready", "next-batch"].includes(state.phase) ||
          !event.ids.length || event.ids.some((id, i) => remaining[i]?.id !== id)) return { state, blocked: "invalid-batch" };
      const stepProgress = { ...state.stepProgress };
      for (const id of event.ids) stepProgress[id] = "unknown";
      return { state: { ...state, phase: "batch-reserved", batchCount: state.batchCount + 1, stepProgress } };
    }
    case "batch-unknown":
      return state.phase === "batch-reserved" ? { state: { ...state, phase: "batch-unknown" } }
        : { state, blocked: "no-reservation" };
    case "record-batch": {
      const unknown = Object.keys(state.stepProgress).filter((id) => state.stepProgress[id] === "unknown");
      if ((state.phase !== "batch-unknown" && !resolving) || !unknown.length || Object.keys(event.progress).length !== unknown.length ||
          unknown.some((id) => !["unknown", "executed", "not-executed"].includes(event.progress[id]))) {
        return { state, blocked: "invalid-progress" };
      }
      const stepProgress = { ...state.stepProgress, ...event.progress };
      const ambiguous = Object.values(event.progress).includes("unknown");
      const actStatus = ambiguous ? "unknown-side-effect" : event.actStatus;
      const intervention = classifyDesktopQaIntervention({ actStatus });
      const incomplete = (actStatus && actStatus !== "executed") || Object.values(event.progress).some((v) => v !== "executed");
      return { state: { ...state, phase: incomplete ? "blocked" : "settling", stepProgress, actStatus, intervention,
        confirmation: undefined,
        executionResult: "not-applicable", taskOutcome: "not-applicable" } };
    }
    case "settled":
      return state.phase === "settling" ? { state: { ...state, phase: "next-batch" } } : { state, blocked: "not-settling" };
    case "recover-batch": {
      if ((state.actStatus && !["executed", "stale-target"].includes(state.actStatus)) ||
          state.effectiveStrategy !== "fast" || !["ready", "next-batch", "blocked"].includes(state.phase) ||
          Object.values(state.stepProgress).includes("unknown") || !remainingDesktopQaSteps(state).length) {
        return { state, blocked: "no-safe-steps" };
      }
      if (event.fallback) return { state: { ...state, effectiveStrategy: "explore", fallbackReason: event.reason, phase: "ready" } };
      if (state.retryCount >= event.maxStepRetries) return { state, blocked: "retry-exhausted" };
      return { state: { ...state, retryCount: state.retryCount + 1, phase: "next-batch" } };
    }
    case "prepare-submit": {
      if (state.effectiveStrategy !== "explore") return { state, blocked: "strategy-mismatch" };
      const { scenario, retry } = event;
      if (state.scenarioId !== scenario.scenarioId) return { state, blocked: "scenario-mismatch" };
      if (state.scenario && JSON.stringify(state.scenario) !== JSON.stringify(scenario)) return { state, blocked: "scenario-changed" };
      let steps = state.scenario ? remainingDesktopQaSteps(state) : scenario.steps;
      if (retry) {
        // Both scenarios are normalized by the same strict schema. Pin all fields, including the action text.
        if (JSON.stringify(state.scenario) !== JSON.stringify(scenario)) return { state, blocked: "scenario-changed" };
        const plan = planRemainingDesktopQaRetry(state, retry);
        if (!plan.allowed) return { state, blocked: plan.reason };
        steps = plan.steps;
      } else if (state.phase !== "ready" || state.submissions !== 0) {
        return { state, blocked: "permit-consumed" };
      }
      if (!steps.length) return { state, blocked: "no-safe-steps" };
      const stepProgress: Progress = state.scenario ? { ...state.stepProgress } : Object.fromEntries(steps.map(({ id }) => [id, "pending"]));
      for (const item of retry?.steps ?? []) {
        if (stepProgress[item.id] === "pending") stepProgress[item.id] = item.status;
      }
      // Reserve synchronously, before returning anything the caller can submit. Only a real ID resolves uncertainty.
      return {
        state: {
          ...state, phase: "submit-unknown", scenario, stepProgress, retryCount: state.retryCount + (retry ? 1 : 0), submissions: state.submissions + 1,
          previousTaskId: state.taskId, taskId: null, boundAtMs: null, taskOutcome: "unknown",
          executionResult: "unknown", actStatus: undefined, rawTaskEvidence: undefined,
        },
        freefallRunTaskParams: {
          mode: "background",
          text: (retry || state.batchCount ? "仅执行剩余安全步骤，禁止重做此前操作。" : "只在指定隔离目标执行。") +
            "仅按 steps 顺序各执行一次，逐项记录可见证据。遇目标不符、意外确认或权限不足立即停止。" +
            JSON.stringify({ ...scenario, steps }),
        },
      };
    }
    case "submit-unknown":
      return state.phase === "submit-unknown" ? { state } : { state, blocked: "no-pending-submit" };
    case "bind-task":
      if (state.taskId === event.taskId && state.phase === "running") return { state };
      if (state.phase !== "submit-unknown" || !taskIdSchema.safeParse(event.taskId).success ||
          event.taskId === state.previousTaskId) return { state, blocked: "invalid-task-binding" };
      return { state: { ...state, phase: "running", taskId: event.taskId, boundAtMs: event.nowMs } };
    case "blocked":
      return state.phase === "running" ? { state: { ...state, phase: "blocked" } } : { state, blocked: "no-running-task" };
  }
}

export function canActDesktopQa(state: DesktopQaRunState, observation: z.infer<typeof DesktopQaPreflightSchema>,
  purpose: "diagnose" | "user-request" | "normal") {
  return observation.freefallRunning === true && observation.clientConnected === true && observation.targetBound === true &&
    observation.dryRun === false && observation.mode === "background" && observation.privateModeBound === true &&
    observation.label !== "Waiting for you" && hasValidDesktopFrame(observation) && state.intervention === "none" &&
    state.phase === "ready" && !state.scenario && !observation.userTakeover && !observation.activeTaskIds.length &&
    observation.unknownPendingCommands === false && (purpose === "diagnose" || purpose === "user-request");
}

export const DesktopQaObservedTasksSchema = z.strictObject({
  ...taskSnapshot,
  turnId: field.nullable(),
  scenarioId: field,
  generation: z.int().positive(),
  observedAtMs: z.int().nonnegative(),
});

export function canStopDesktopQaTask(state: DesktopQaRunState, caller: DesktopQaIdentity,
  observed: z.infer<typeof DesktopQaObservedTasksSchema>, nowMs: number, userTakeover = false) {
  if (userTakeover || state.phase === "user-takeover") return { allowed: false, reason: "user-takeover" };
  if (caller.ownerAgentId !== state.ownerAgentId) return { allowed: false, reason: "owner-mismatch" };
  if (caller.leaseToken !== state.leaseToken) return { allowed: false, reason: "token-mismatch" };
  if (!state.turnId || caller.turnId !== state.turnId || observed.turnId !== state.turnId) {
    return { allowed: false, reason: "turn-mismatch" };
  }
  if (caller.scenarioId !== state.scenarioId || observed.scenarioId !== state.scenarioId) {
    return { allowed: false, reason: "scenario-mismatch" };
  }
  if (caller.generation !== state.generation || observed.generation !== state.generation) {
    return { allowed: false, reason: "generation-mismatch" };
  }
  if (state.phase !== "running" || state.boundAtMs === null || !taskIdSchema.safeParse(state.taskId).success) {
    return { allowed: false, reason: "unbound-task" };
  }
  if (!Number.isFinite(observed.observedAtMs) || observed.observedAtMs < state.boundAtMs ||
      observed.observedAtMs > nowMs || nowMs - observed.observedAtMs > 10_000) {
    return { allowed: false, reason: "stale-task-list" };
  }
  if (observed.unknownPendingCommands !== false) return { allowed: false, reason: "pending-commands" };
  if (observed.activeTaskIds.length !== 1 || observed.activeTaskIds[0] !== state.taskId) {
    return { allowed: false, reason: "active-task-mismatch" };
  }
  return { allowed: true, reason: "sole-bound-task" };
}

export const DesktopQaReportSchema = z.strictObject({
  taskId: taskIdSchema.nullable().optional(),
  controlsMatch: z.boolean().optional(),
  lunaVerification: LunaBatchVerificationSchema.optional(),
  metrics: DesktopQaMetricsSchema.partial().optional(),
  // Agent reports can request intervention, but cannot supply trusted task or receipt outcomes.
  intervention: DesktopQaInterventionSchema.optional(),
  taskStatus: z.enum(["done", "failed", "blocked", "stopped", "timeout", "unknown"]),
  toolOk: z.boolean().optional(),
  postFrameSeq: z.int().nonnegative().optional(),
  targetMatches: z.boolean(),
  assertions: z.array(z.strictObject({
    checkpointId: field,
    requirement: field,
    status: z.enum(["passed", "failed", "blocked", "unverified"]),
    source: z.enum(["frame", "task-record", "app-event"]).optional()
      .describe("Defaults to frame. Task records and app events are only valid for intermediate checkpoints."),
    frameSeq: z.int().nonnegative().optional().describe("Required for frame evidence, including the final checkpoint."),
    evidence: field.optional(),
  }).refine((item) => (item.source ?? "frame") !== "frame" || item.frameSeq !== undefined, {
    path: ["frameSeq"], message: "Frame evidence requires frameSeq.",
    // Report this omission even when a sibling such as requirement is also missing.
    when: ({ value }) => typeof value === "object" && value !== null && !Array.isArray(value),
  })),
});

function redact(value: string) {
  return value
    .replace(/\btype\s+#\d+\s+[^\r\n]*/gi, "[redacted]")
    .replace(/^\s*type\s+["'][^\r\n]*/gim, "[redacted]")
    .replace(/(?:\botp\b|verification[ _-]?code|passcode|cvv|cvc|验证码|密码|卡号)\s*[:=：]?\s*\d{3,}/gi, "[redacted]")
    .replace(/\bhttps?:\/\/[^\s]+/gi, "[redacted]")
    .replace(/\bBearer\s+[\w.+/=-]+/gi, "[redacted]")
    .replace(/\b(?:[\w-]*token|api[_-]?key|password|secret|access[_-]?key)["']?\s*[:=]\s*["']?[^"'\s,;]+/gi, "[redacted]")
    .replace(/AIza[\w-]{20,}/g, "[redacted]")
    .replace(/\b(?:sk-[\w-]{6,}|gh[pousr]_[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, "[redacted]")
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[redacted]")
    .replace(/\+?\d(?:[ ().-]*\d){7,14}/g, "[redacted]");
}

type Verdict = VerificationResult;
function verdict(statuses: Verdict[]): Verdict {
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("blocked")) return "blocked";
  return statuses.length && statuses.every((s) => s === "passed") ? "passed" : "unverified";
}

type Report = z.infer<typeof DesktopQaReportSchema>;
type RunEvidence = Pick<DesktopQaRunState, "taskOutcome" | "intervention" | "needsInputRecorded" |
  "actStatus" | "taskId" | "phase" | "stepProgress" | "rawTaskEvidence" | "observedConfirmationCount"> &
  Partial<Pick<DesktopQaRunState, "requestedStrategy" | "effectiveStrategy" | "fallbackReason" |
    "workflowId" | "workflowVersion" | "batchCount">>;

// Trusted run evidence belongs to the lease. Never let a later report clear an earlier intervention.
// "missing" permits compatibility verification only after a five-field status/list observation.
export function evaluateDesktopQaOutcome(input: {
  taskId: number | null; taskStatus: Report["taskStatus"]; taskOutcome?: TaskOutcome;
  actStatus?: ActReceiptStatus; intervention?: DesktopQaIntervention; runState?: RunEvidence;
  toolOk?: boolean; simulated?: boolean; verificationResult: VerificationResult;
  independentVisualVerified: boolean; decisionBackend?: string | null;
}) {
  const { taskId, taskStatus, runState } = input;
  const reported = input.taskOutcome === undefined ? (taskId === null ? "not-applicable" : "missing") : input.taskOutcome;
  const taskOutcome = runState ? runState.taskOutcome : reported;
  const actStatus = runState ? runState.actStatus : input.actStatus;
  const mismatch = runState && (runState.taskId !== taskId ||
    (input.taskOutcome !== undefined && input.taskOutcome !== taskOutcome) ||
    (input.actStatus !== undefined && input.actStatus !== actStatus));
  const needsInput = runState?.needsInputRecorded || taskOutcome === "needs_input" || input.taskOutcome === "needs_input";
  const contradictory = (taskOutcome === "stopped" && taskStatus !== "stopped") ||
    (taskStatus === "stopped" && taskOutcome === "completed") ||
    (taskStatus === "done" && (taskOutcome === "unknown" || taskOutcome === null));
  const intervention: DesktopQaIntervention = needsInput ? "needs-input" :
    runState && runState.intervention !== "none" ? runState.intervention :
    mismatch || contradictory ? "reconciliation-required" :
    input.intervention && input.intervention !== "none" ? input.intervention :
    classifyDesktopQaIntervention({ taskOutcome, actStatus });
  const stopped = taskStatus === "stopped" || taskOutcome === "stopped";
  const legacy = taskId !== null && taskOutcome === "missing" && runState?.taskOutcome === "missing";
  const executionResult: ExecutionResult = needsInput ? "needs-input" : stopped ? "stopped" :
    taskStatus === "failed" || input.toolOk === false ? "failed" :
    taskId === null ? "not-applicable" : taskStatus === "done" && taskOutcome === "completed" ? "completed" : "unknown";
  const incomplete = runState && (taskId === null
    ? runState.phase !== "next-batch" || !Object.keys(runState.stepProgress).length ||
      Object.values(runState.stepProgress).some((value) => value !== "executed" && value !== "verified")
    : runState.phase !== "running");
  const blocked = intervention !== "none" || stopped || input.simulated || incomplete || taskStatus === "blocked" ||
    taskStatus === "timeout" || (actStatus !== undefined && actStatus !== "executed");
  const executed = taskStatus === "done" && (taskId === null
    ? taskOutcome === "not-applicable" && actStatus === "executed"
    : taskIdSchema.safeParse(taskId).success && (executionResult === "completed" || legacy));
  const executionConfirmed = !input.simulated && !mismatch && !contradictory && !needsInput &&
    intervention !== "reconciliation-required" && intervention !== "command-result-unknown" &&
    (taskId !== null ? taskIdSchema.safeParse(taskId).success && (legacy || taskOutcome === "completed") :
      actStatus === "executed" && taskOutcome === "not-applicable" && !incomplete);
  const canScore = !blocked && executed && executionConfirmed && input.toolOk !== false && input.independentVisualVerified &&
    VisualDecisionBackendSchema.safeParse(input.decisionBackend).success;
  const verificationResult: VerificationResult = blocked ? "blocked" :
    input.verificationResult === "passed" && !canScore ? "unverified" : input.verificationResult;
  const status: Verdict = executionResult === "failed" ? "failed" : verificationResult;
  return { status, executionResult, verificationResult, taskOutcome, intervention, canScore, executionConfirmed };
}

export type DesktopQaReportInput = Report & {
  // Inject from the bound task / official receipt after parsing the agent's report.
  runState?: RunEvidence; taskOutcome?: TaskOutcome; actStatus?: ActReceiptStatus;
  preFrameSeq: number; initialFrameSeq?: number; taskId: number | null; elapsedMs: number;
  performanceReport?: boolean; requireLuna?: boolean;
  health?: DesktopQaHealthSnapshot;
  actualPlanner?: Exclude<DesktopQaHealthSnapshot["runningPlanner"], "inherit" | null>;
  requestedDecider?: DesktopQaHealthSnapshot["configuredDecider"];
  modelHealth?: DesktopQaHealthSnapshot["modelHealth"];
  executionPath?: ExecutionPath;
  targetPhase?: TargetReadinessPhase;
  frameHealth?: FrameHealth;
  scrollResult?: ScrollResult;
  stopReason?: DesktopQaStopReason;
  dryRun?: boolean;
  permissionMissing?: boolean;
  cancelled?: boolean;
};

function reportDiagnostics(report: DesktopQaReportInput) {
  const health = report.health && DesktopQaHealthSnapshotSchema.parse(report.health);
  const current = DesktopQaHealthSnapshotSchema.shape.modelHealth.parse(report.modelHealth);
  const modelHealth = current ? { ...health?.modelHealth } : health?.modelHealth;
  if (modelHealth && current) {
    for (const service of ["planner", "decider"] as const) {
      const signal = current[service];
      if (signal) modelHealth[service] = mergeModelHealth(modelHealth[service], signal);
    }
  }
  const frameHealth = report.frameHealth ? FrameHealthSchema.parse(report.frameHealth) : health?.frameHealth;
  const scrollResult = report.scrollResult && ScrollResultSchema.parse(report.scrollResult);
  const rawTaskEvidence = report.runState?.rawTaskEvidence
    ? RawTaskEvidenceSchema.parse(report.runState.rawTaskEvidence) : null;
  const stopReason = rawTaskEvidence?.stopReason ?? (report.stopReason && DesktopQaStopReasonSchema.parse(report.stopReason));
  const phase = report.targetPhase ?? health?.targetPhase;
  const permissionMissing = report.permissionMissing || frameHealth?.state === "screen_permission_missing" ||
    health?.blockedReason === "permission-missing" || (health?.diagnosticFreshness === "recent" &&
      (health.accessibility === "denied" || (health.screenRecording === "denied" && !health.frameAvailable)));
  const targetLost = !report.targetMatches || (phase !== undefined && phase !== "ready") ||
    health?.privateBinding === "mismatch" || health?.targetVerified === false || health?.mode === "drive" ||
    health?.mode === "guide" ||
    frameHealth?.state === "target_unbound" || stopReason === "no_target_app" ||
    stopReason === "off_target_app" || stopReason === "open_not_found";
  const quota = modelHealth?.decider?.state === "quota_exhausted" || modelHealth?.planner?.state === "quota_exhausted";
  const actStatus = report.runState ? report.runState.actStatus : report.actStatus;
  const simulated = !!report.dryRun || health?.mode === "dry-run" || actStatus === "simulated";
  const inFlight = (rawTaskEvidence?.rawState === "active" || rawTaskEvidence?.rawState === "queued") &&
    rawTaskEvidence.rawOutcome == null && report.runState?.phase === "running";
  return { health, modelHealth, frameHealth, scrollResult, rawTaskEvidence, stopReason, permissionMissing,
    targetLost, quota, actStatus, simulated, inFlight };
}

function resolveReportResult(report: DesktopQaReportInput, outcome: ReturnType<typeof evaluateDesktopQaOutcome>,
  facts: ReturnType<typeof reportDiagnostics>, visualReason: string | null) {
  const result = (resultStatus: DesktopQaResultStatus | null, reasonCode: string | null = resultStatus) =>
    ({ resultStatus, reasonCode });
  const { stopReason, actStatus } = facts;
  const { intervention, executionConfirmed } = outcome;
  if (intervention === "needs-input") return result("needs_user_input", intervention);
  if (intervention === "awaiting-confirmation" || intervention === "confirmation-denied" ||
      stopReason === "confirmation-denied" || stopReason === "duplicate-send-denied") {
    return result("blocked_by_confirmation", stopReason ?? intervention);
  }
  if (intervention === "user-takeover" || report.cancelled || stopReason === "cancelled") return result("cancelled");
  if (actStatus === "isolation-violation" || actStatus === "stale-target") return result("target_unavailable", actStatus);
  if (intervention === "reconciliation-required" || intervention === "command-result-unknown") {
    return result("needs_user_input", intervention);
  }
  if (facts.permissionMissing) return result("blocked_by_permission");
  if (facts.targetLost) return result("target_unavailable", stopReason ?? "target-mismatch");
  if (facts.inFlight) return result(null);
  if (outcome.verificationResult === "failed") return result("failed", "verification-failed");
  if (facts.quota) return result(executionConfirmed ? "execution_completed_unverified" : "blocked_by_quota", "blocked_by_quota");
  if (stopReason && stopReason !== "not-verified") return result("stopped_no_progress", stopReason);
  if (outcome.executionResult === "failed") return result("failed", "execution-failed");
  if (outcome.status === "passed") return result("passed", null);
  if (executionConfirmed) return result("execution_completed_unverified", visualReason ?? stopReason ?? "unverified");
  return result("failed", visualReason ?? stopReason ?? actStatus ?? report.taskStatus);
}

export function evaluateDesktopQaReport(scenario: DesktopQaScenario, report: DesktopQaReportInput) {
  const { target, checkpoints } = scenario;
  const { postFrameSeq, preFrameSeq, assertions, runState } = report;
  const facts = reportDiagnostics(report);
  const { health, frameHealth, scrollResult, rawTaskEvidence, stopReason } = facts;
  const targetMatches = !facts.targetLost;
  const simulated = facts.simulated || target.channel === "simulated";
  const initialFrameSeq = report.initialFrameSeq ?? preFrameSeq;
  const fresh = Number.isSafeInteger(preFrameSeq) && preFrameSeq >= 0 && postFrameSeq !== undefined &&
    Number.isSafeInteger(postFrameSeq) && postFrameSeq > preFrameSeq;
  const results = checkpoints.map(({ id, requiredEvidence }, index) => {
    const evidence: string[] = [];
    const final = index === checkpoints.length - 1;
    const statuses = requiredEvidence.map((requirement): Verdict => {
      if (targetMatches !== true) return "blocked";
      const matches = assertions.filter((item) => {
        if (item.checkpointId !== id || item.requirement !== requirement) return false;
        const { source = "frame", frameSeq } = item;
        if (final) return fresh && source === "frame" && frameSeq === postFrameSeq;
        if (source === "frame") {
          return frameSeq !== undefined && frameSeq > initialFrameSeq && postFrameSeq !== undefined && frameSeq < postFrameSeq;
        }
        if (source !== "task-record" && source !== "app-event") return false;
        // A record can arrive with the last frame, but a completion flag alone describes no intermediate event.
        const detail = item.evidence?.trim();
        if (!detail || /^(?:done|ok)(?:[\s/,]+(?:done|ok))*[.!。]?$/i.test(detail)) return false;
        return frameSeq === undefined ||
          (frameSeq > initialFrameSeq && postFrameSeq !== undefined && frameSeq <= postFrameSeq);
      });
      if (matches.length !== 1) return "unverified";
      const assertion = matches[0];
      if (assertion.status === "passed") {
        if (!assertion.evidence?.trim() || /^(?:done|ok)(?:[\s/,]+(?:done|ok))*[.!。]?$/i.test(assertion.evidence.trim())) return "unverified";
        evidence.push(redact(assertion.evidence));
      }
      return assertion.status;
    });
    return { id: redact(id), status: verdict(statuses), evidence };
  });
  const verification = report.lunaVerification;
  const luna = verification && evaluateLunaBatchVerification(
    buildBatchVerificationQuestions(checkpoints.at(-1)!.requiredEvidence), verification);
  const actualDecisionBackend = luna?.backend ? DecisionBackendSchema.safeParse(luna.backend).data ?? "other" : null;
  const modelHealth = actualDecisionBackend === "local" && !facts.modelHealth?.decider?.localReason
    ? { ...facts.modelHealth, decider: mergeModelHealth(facts.modelHealth?.decider,
        classifyModelHealthSignal({ source: "answer", backend: "local" })) }
    : facts.modelHealth;
  const deciderState = modelHealth?.decider?.state;
  const visualReason = simulated ? "simulated" : facts.quota ? "blocked_by_quota" :
    frameHealth?.affectsAssertion ? frameHealth.state :
    actualDecisionBackend === "local" ? "local_fallback" :
    deciderState && deciderState !== "available" && deciderState !== "unknown" ? deciderState :
    scrollResult && (scrollResult.certainty !== "verified" || !["scrolled", "at_end"].includes(scrollResult.outcome))
      ? "scroll-unverified" : null;
  const reconciliation = stopReason === "reconciliation-required" || stopReason === "unknown-side-effect" ||
    runState?.phase === "submit-unknown" || runState?.phase === "batch-unknown" ||
    (report.taskStatus === "unknown" && report.taskId !== null && !facts.inFlight);
  const blocked = facts.targetLost || facts.permissionMissing || report.cancelled || facts.inFlight ||
    (stopReason && stopReason !== "not-verified");
  // The official decision has no frame ID. Bracket it with two consistent, fresh observations.
  const independentVisualVerified = !!(!blocked && !visualReason && !stopReason &&
    fresh && luna?.independentVisualVerified && verification &&
    verification.before.frameSeq > preFrameSeq && verification.before.frameSeq <= postFrameSeq &&
    verification.after.frameSeq >= postFrameSeq && report.controlsMatch !== false);
  const verified: Verdict = report.controlsMatch === false || (!visualReason && luna?.status === "failed") ? "failed" :
    independentVisualVerified ? "passed" : "unverified";
  const final = results.at(-1)!;
  final.status = verdict([final.status, verified]);
  const evaluation = evaluateDesktopQaOutcome({
    ...report, taskStatus: facts.inFlight ? "blocked" : report.taskStatus,
    simulated, independentVisualVerified, decisionBackend: actualDecisionBackend,
    intervention: reconciliation ? "reconciliation-required" : report.intervention,
    verificationResult: blocked ? "blocked" : verdict(results.map((item) => item.status)),
  });
  const { canScore, ...outcome } = evaluation;
  const result = resolveReportResult(report, evaluation, facts, visualReason);
  if (!canScore) {
    for (const item of results) {
      if (item.status === "passed") item.status = outcome.status === "blocked" ? "blocked" : "unverified";
    }
  }
  const scores = {
    "native-freefall": { passed: 0, total: 0 },
    "isolated-browser": { passed: 0, total: 0 },
    simulated: { passed: 0, total: 0 },
  };
  scores[target.channel] = { passed: results.filter((item) => item.status === "passed").length, total: results.length };
  const latency = luna?.latencyMs != null ? { value: luna.latencyMs, source: "freefall" } as const
    : { value: null, source: "unavailable" } as const;
  const requestedStrategy = runState?.requestedStrategy ?? report.metrics?.requestedStrategy?.value ?? null;
  const effectiveStrategy = runState?.effectiveStrategy ?? report.metrics?.effectiveStrategy?.value ?? null;
  const fallbackReason = runState?.fallbackReason ?? report.metrics?.fallbackReason?.value ?? null;
  return {
    ...outcome, ...result, independentVisualVerified, rawTaskEvidence,
    rawState: rawTaskEvidence?.rawState ?? null, rawOutcome: rawTaskEvidence?.rawOutcome ?? null,
    outcomePresent: rawTaskEvidence?.outcomePresent ?? null, actStatus: facts.actStatus ?? null,
    errorType: stopReason ?? visualReason ?? result.reasonCode, scenarioId: redact(scenario.scenarioId),
    workflowId: runState?.workflowId ? redact(runState.workflowId) : null, workflowVersion: runState?.workflowVersion ?? null,
    requestedStrategy, effectiveStrategy, executionPath: report.executionPath ??
      (effectiveStrategy === "fast" ? null : effectiveStrategy), fallbackReason,
    platform: health?.platform ?? detectHostPlatform(), clientVersion: health?.appVersion ?? null,
    build: health?.build ?? null, cliVersion: health?.cliVersion ?? null, coreVersion: health?.coreVersion ?? null,
    diagnosticCheckedAt: health?.diagnosticCheckedAt ?? null, diagnosticFreshness: health?.diagnosticFreshness ?? "unknown",
    screenRecording: health?.screenRecording ?? "unknown", accessibility: health?.accessibility ?? "unknown",
    readerAxTrusted: health?.readerAxTrusted ?? null, microphone: health?.microphone ?? "unknown",
    talkShortcut: health?.talkShortcut ?? "unknown", mode: health?.mode ?? "unknown",
    ...(health ? { privateBinding: health.privateBinding } : {}), targetVerified: health?.targetVerified ?? null,
    configuredPlanner: health?.configuredPlanner ?? null, runningPlanner: health?.runningPlanner ?? null,
    actualPlanner: report.actualPlanner ?? null, configuredDecider: health?.configuredDecider ?? null,
    requestedDecider: report.requestedDecider ?? null, actualDecisionBackend, modelHealth: modelHealth ?? null,
    frameSeq: postFrameSeq ?? null, frameHealth: frameHealth ?? null, scrollResult: scrollResult ?? null,
    finalAssertions: checkpoints.at(-1)!.requiredEvidence.map(redact),
    evidence: results.filter((item) => item.status === "passed").flatMap((item) => item.evidence),
    ...(luna ? { lunaVerification: luna.status } : {}),
    ...(report.performanceReport !== false ? { metrics: buildDesktopQaPerformanceSummary({
      ...report.metrics, totalDurationMs: { value: report.elapsedMs, source: "plugin" },
      ...(runState?.observedConfirmationCount !== undefined ? {
        observedConfirmationCount: { value: runState.observedConfirmationCount, source: "plugin" },
      } : {}),
      ...(runState?.batchCount !== undefined ? { batchCount: { value: runState.batchCount, source: "plugin" } } : {}),
      totalMs: { value: report.elapsedMs, source: "plugin" },
      firstAttemptPassed: result.resultStatus === null ? { value: null, source: "unavailable" } :
        outcome.status === "passed" ? report.metrics?.firstAttemptPassed ?? { value: null, source: "unavailable" }
          : { value: false, source: "plugin" },
      verificationResult: { value: outcome.verificationResult, source: "plugin" },
      taskOutcome: outcome.taskOutcome === "missing" || outcome.taskOutcome === "unknown"
        ? { value: null, source: "unavailable" }
        : { value: outcome.taskOutcome, source: report.taskId === null ? "plugin" : "freefall" },
      decisionBackend: actualDecisionBackend ? { value: actualDecisionBackend, source: "freefall" }
        : { value: null, source: "unavailable" },
      lunaDecisionMs: latency, decisionLatencyMs: latency,
    }) } : {}),
    channel: target.channel, target: redact([target.appName, target.pageIdentifier].filter(Boolean).join(" / ")),
    appVersion: target.appVersion ? redact(target.appVersion) : null, elapsedMs: report.elapsedMs, taskId: report.taskId,
    checkpoints: results, uncovered: results.filter((item) => item.status !== "passed").map(({ id }) => id), scores,
  };
}
