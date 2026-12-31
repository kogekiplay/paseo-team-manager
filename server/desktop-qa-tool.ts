import { resolveDesktopQaSettings, resolveDesktopQaDeciderPolicy } from "../shared/desktop-qa-settings.ts";
import { FreefallCapabilitySnapshotSchema } from "../shared/freefall-strategy.ts";
import { SemanticPlanSchema, WorkflowValueRefSchema, WorkflowTargetSchema, WorkflowEvidenceSchema } from "../shared/freefall-workflow.ts";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  DesktopQaObservedTasksSchema, DesktopQaPreflightSchema, DesktopQaReportSchema, DesktopQaRetrySchema,
  DesktopQaScenarioSchema, FreefallCapabilitiesSchema, resolveFreefallRoleTier, validateDesktopQaPreflight,
} from "../shared/freefall-qa.ts";
import { hasLocalParent } from "./agent-message-queue.ts";
import { isActiveCommander } from "./tools.ts";
import { resolveSessionIdentity, resolveEffectiveTeamConfig } from "../shared/policy.ts";
import { METADATA_KEYS, type TeamSettingsValues } from "../shared/settings.ts";
import { createHash } from "node:crypto";
import type { HostAgent, HostPaseoApi } from "./paseo-types.ts";
import type { DesktopQaCoordinator, OfficialTrace, TraceFailure, TraceRead } from "./desktop-qa-lock.ts";

const id = z.string().trim().min(1);
const leaseToken = id;
const taskId = z.union([z.int().positive(), z.string().regex(/^[1-9]\d*$/)]);
const channel = z.enum(["ios-simulator-device", "android-emulator-device"]);
const device = { channel, deviceId: id };
const reportSchema = DesktopQaReportSchema.omit({ metrics: true, lunaVerification: true });
const singleStep = z.strictObject({
  purpose: z.enum(["diagnose", "user-request"]), scenario: DesktopQaScenarioSchema, preflight: DesktopQaPreflightSchema,
}).optional();

const parameters = z.array(z.strictObject({ ref: WorkflowValueRefSchema, value: z.string().max(4096) })).max(128).optional();
const planFields = {
  workflowTarget: WorkflowTargetSchema.optional().describe(
    "Optional structured workflow target object { workflowId, workflowVersion, channel, bundleId, appVersion, pageSignature } (not a plain string); omit when not looking up a reusable workflow.",
  ),
  semanticPlan: SemanticPlanSchema.optional(),
};
const stepEvidence = WorkflowEvidenceSchema.optional();

// MCP clients can lose nested properties under a top-level oneOf. Publish one object and validate the action below.
const desktopQaInput = z.strictObject({
  action: z.enum(["acquire", "status", "renew", "prepare_submit", "bind_task", "check_stop", "release",
    "prepare_plan", "prepare_batch", "record_batch", "verify", "device_acquire", "device_release", "sync_task", "prepare_verification"]),
  launchIfNeeded: z.boolean().optional(),
  channel: channel.optional(), deviceId: id.optional(), idleConfirmed: z.boolean().optional(),
  discovery: FreefallCapabilitySnapshotSchema.optional(),
  ...planFields,
  parameters,
  batchId: id.optional(),
  stepEvidence,
  scenarioId: id.optional(),
  turnId: id.optional(),
  leaseToken: leaseToken.optional(),
  singleStep,
  scenario: DesktopQaScenarioSchema.optional(),
  capabilities: FreefallCapabilitiesSchema.optional(),
  preflight: DesktopQaPreflightSchema.optional(),
  retry: DesktopQaRetrySchema.optional(),
  taskId: taskId.optional(),
  observedTasks: DesktopQaObservedTasksSchema.optional(),
  userTakeover: z.boolean().optional(),
  reason: id.optional(),
  externalTaskStillRunning: z.boolean().optional(),
  report: reportSchema.optional(),
});

const desktopQaActionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("prepare_plan"), leaseToken, scenario: DesktopQaScenarioSchema,
    discovery: FreefallCapabilitySnapshotSchema, preflight: DesktopQaPreflightSchema, launchIfNeeded: z.boolean().optional(), ...planFields,
  }),
  z.strictObject({ action: z.literal("prepare_batch"), leaseToken, preflight: DesktopQaPreflightSchema, parameters }),
  z.strictObject({ action: z.literal("record_batch"), leaseToken, batchId: id }),
  z.strictObject({ action: z.literal("verify"), leaseToken, report: reportSchema, stepEvidence, semanticPlan: planFields.semanticPlan }),
  z.strictObject({ action: z.literal("device_acquire"), ...device, idleConfirmed: z.boolean().optional() }),
  z.strictObject({ action: z.literal("device_release"), leaseToken: leaseToken.optional(), externalTaskStillRunning: z.boolean().optional() }),
  z.strictObject({ action: z.literal("sync_task"), leaseToken }),
  z.strictObject({ action: z.literal("prepare_verification"), leaseToken }),
  z.strictObject({ action: z.literal("acquire"), scenarioId: id, turnId: id.optional(),
    channel: channel.optional(), deviceId: id.optional() }),
  z.strictObject({ action: z.literal("status"), singleStep }),
  z.strictObject({ action: z.literal("renew"), leaseToken }),
  z.strictObject({
    action: z.literal("prepare_submit"), leaseToken, scenario: DesktopQaScenarioSchema,
    capabilities: FreefallCapabilitiesSchema, preflight: DesktopQaPreflightSchema, retry: DesktopQaRetrySchema.optional(),
  }),
  z.strictObject({ action: z.literal("bind_task"), leaseToken, taskId }),
  z.strictObject({
    action: z.literal("check_stop"), leaseToken, observedTasks: DesktopQaObservedTasksSchema, userTakeover: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("release"), leaseToken: leaseToken.optional(), reason: id.optional(),
    externalTaskStillRunning: z.boolean().optional(), report: reportSchema.optional(),
  }),
]);

function result(value: object) {
  return {
    text: JSON.stringify(value), structuredContent: value,
    ...("status" in value && value.status === "blocked" ? { isError: true } : {}),
  };
}
const reject = (reason: string) => result({ status: "blocked", reason });

function invalidInput(error: z.ZodError) {
  const issues = error.issues.slice(0, 5).map((issue) => {
    // Strict objects report arbitrary user-supplied keys in their default message. Only echo declared names.
    const location = issue.path.map((part, index) => typeof part === "number"
      ? `[${part}]` : `${index ? "." : ""}${String(part)}`).join("");
    if (issue.code === "unrecognized_keys") {
      const known = !location && issue.keys.find((key) => Object.hasOwn(desktopQaInput.shape, key));
      return { path: known || location || "$", message: "Unexpected field for this action." };
    }
    return { path: location || "$", message: issue.message.slice(0, 120) };
  });
  return result({ status: "blocked", reason: "invalid-input", issues });
}

function decode(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

type Timeline = ReturnType<HostPaseoApi["agents"]["ref"]>["timeline"];
type Entry = Awaited<ReturnType<Timeline["refetch"]>>["entries"][number];
type ToolCall = Extract<Entry["item"], { type: "tool_call" }>;

const freefallName = /^(magpie\.freefall__|freefall\.|mcp__freefall__|(?:mcp__magpie__)?freefall__)?(freefall_[a-z_]+)$/;
function officialName({ name, mcp }: ToolCall) {
  if (typeof name === "string" && name.includes("run_code")) return;
  const byName = typeof name === "string" ? freefallName.exec(name) : null;
  if (!object(mcp) || typeof mcp.tool !== "string") return byName;
  if (mcp.server !== "magpie" && mcp.server !== "freefall") return;
  const byMcp = freefallName.exec(mcp.server + "." + mcp.tool);
  if (!byMcp || (byName && byMcp[2] !== byName[2])) return;
  if (byName?.[1] && (byName[1].includes("magpie") || byName[1] === "freefall__") !== (mcp.server === "magpie")) return;
  return byMcp;
}

function parseOutput(value: unknown) {
  const raw = decode(value);
  const blocks = Array.isArray(raw) && raw.some(v => object(v) && v.type === "text") ? raw :
    object(raw) && Array.isArray(raw.content) ? raw.content : [];
  const texts = blocks.filter(v => object(v) && v.type === "text");
  const payloadTexts = texts.filter(t => t.text !== "[image]");
  let output = raw;
  if (object(raw) && raw.structuredContent != null) output = raw.structuredContent;
  else if (payloadTexts.length === 1) output = decode(payloadTexts[0].text);
  else if (payloadTexts.length > 1) {
    const records = payloadTexts.map(t => decode(t.text));
    if (records.every(object)) output = records;
  }
  const failed = object(raw) && raw.isError === true || object(output) && (output.isError === true || output.error != null);
  if (!failed && object(output) && "result" in output) output = decode(output.result);
  return { output, failed, blocks };
}

function imageEvidence(blocks: unknown[]) {
  const images = blocks.filter(object).filter(v => v.type === "image");
  if (!images.length) return { imagePresent: blocks.some(v => object(v) && v.type === "text" && v.text === "[image]") };
  if (images.length !== 1) return { imagePresent: false };
  const { data } = images[0];
  if (data == null) return { imagePresent: true };
  if (typeof data !== "string" || !data) return { imagePresent: false };
  // Buffer.from tolerates arbitrary junk. Only a round-tripping payload is image evidence.
  const bytes = Buffer.from(data, "base64");
  const encoded = bytes.toString("base64");
  if (!bytes.length || (encoded !== data && encoded.replace(/=+$/, "") !== data)) return { imagePresent: false };
  return { imagePresent: true, imageDigest: createHash("sha256").update(bytes).digest("hex") };
}

function acquiredLease({ item }: Entry, token: string) {
  if (item.type !== "tool_call" || item.status !== "completed" || item.detail?.type !== "unknown" ||
      !/^(?:paseo\.|mcp__paseo__)?team_desktop_qa_lock$/.test(item.name)) return false;
  const input = decode(item.detail.input);
  if (!object(input) || input.action !== "acquire") return false;
  const { output, failed } = parseOutput(item.detail.output);
  return !failed && object(output) && output.leaseToken === token;
}

// Both projections come from the daemon. Never mine assistant text, run_code stdout or caller-provided evidence.
async function officialTrace(paseo: HostPaseoApi, agentId: string, turnId: string | null, token: string): Promise<TraceRead> {
  const counts = { entryCount: 0, turnIdPresentCount: 0, matchedEntryCount: 0, freefallCallCount: 0 };
  let actualProjection: TraceRead["actualProjection"];
  const fail = (traceReason: TraceFailure): TraceRead => ({ traceReason, counts, actualProjection });
  if (!turnId) return fail("missing-turn-id");
  const entries: Entry[] = [];
  let epoch: string | undefined;
  try {
    const timeline = paseo.agents.ref(agentId).timeline;
    // Older daemons silently drop wholeTurns. Read entries and page back to a trusted boundary.
    const limit = 200;
    let page = await timeline.refetch({ limit, projection: "canonical", direction: "tail" });
    const firstProjection = page.projection;
    let beforeSeq = Infinity;
    while (true) {
      const projection = page.projection;
      actualProjection = projection === "canonical" || projection === "projected" ? projection :
        projection == null ? "missing" : "other";
      if (page.agentId !== agentId) return fail("agent-id-mismatch");
      if (typeof page.epoch !== "string" || !page.epoch.trim()) return fail("missing-epoch");
      if (actualProjection === "missing" || actualProjection === "other") return fail("unsupported-projection");
      if (projection !== firstProjection) return fail("projection-mismatch");
      if (epoch && epoch !== page.epoch) return fail("epoch-mismatch");
      epoch = page.epoch;
      if (!page.entries.length) return fail(entries.length ? "incomplete-page" : "empty-entries");
      if (page.staleCursor || page.gap || page.entries.some(e => e.seqEnd >= beforeSeq)) {
        return fail("incomplete-page");
      }
      counts.entryCount += page.entries.length;
      counts.turnIdPresentCount += page.entries.filter(e => e.turnId).length;
      entries.push(...page.entries);
      if (!page.hasOlder || page.entries.some(e => e.item.type === "user_message" ||
          (e.turnId && e.turnId !== turnId) || acquiredLease(e, token))) break;
      const cursor = page.startCursor;
      if (!cursor || cursor.epoch !== epoch || !Number.isSafeInteger(cursor.seq) || cursor.seq >= beforeSeq) {
        return fail("incomplete-page");
      }
      beforeSeq = cursor.seq;
      page = await timeline.refetch({ limit, projection: firstProjection, direction: "before", cursor });
    }
  } catch { return fail("refetch-failed"); }

  entries.sort((a, b) => a.seqEnd - b.seqEnd);
  let matched: Entry[];
  if (counts.turnIdPresentCount) {
    const start = entries.findIndex(e => e.turnId === turnId);
    if (start < 0) return fail("no-matching-turn");
    const end = entries.findIndex((e, i) => i > start && e.turnId && e.turnId !== turnId);
    matched = entries.slice(start, end < 0 ? undefined : end);
  } else {
    // A newer user message always cuts off evidence, even if an older lease is still visible.
    const anchor = entries.findLastIndex(e => e.item.type === "user_message" || acquiredLease(e, token));
    if (anchor < 0) return fail("no-matching-turn");
    matched = entries.slice(anchor + 1);
  }
  counts.matchedEntryCount = matched.length;
  const candidates = matched.flatMap(({ item, seqEnd, timestamp }) => {
    if (item.type !== "tool_call") return [];
    const match = officialName(item);
    return match ? [{ item, seq: seqEnd, timestamp, name: match[2], transport: match[1] ?? "direct" }] : [];
  });
  // Pages are already sorted by seqEnd. Only an official call in this turn can supersede
  // an earlier lifecycle entry. Calls without IDs remain distinct.
  const latest = new Map<string, number>();
  candidates.forEach(({ item }, index) => {
    if (typeof item.callId === "string" && item.callId.trim()) latest.set(item.callId, index);
  });
  const official = candidates.filter(({ item }, index) => (latest.get(item.callId) ?? index) === index);
  counts.freefallCallCount = official.length;
  if (official.some(({ item }) => item.status === "running")) return fail("running-freefall-call");
  const calls: OfficialTrace["calls"] = [];
  for (const { item, seq, timestamp, name, transport } of official) {
    const at = typeof timestamp === "number" ? timestamp : Date.parse(timestamp);
    if (item.detail?.type !== "unknown" || !Number.isFinite(at)) return fail("invalid-freefall-call");
    const zeroArgs = name === "freefall_tasks" || name === "freefall_observe";
    const input = decode(item.detail.input) ?? (zeroArgs ? {} : undefined);
    if (!object(input)) return fail("invalid-freefall-call");
    const { output, failed, blocks } = parseOutput(item.detail.output ?? item.error);
    calls.push({ seq, at, name, transport, input, output, ...imageEvidence(blocks), failed: item.status !== "completed" || failed });
  }
  return { epoch, cursor: matched.at(-1)?.seqEnd ?? 0, calls, counts, actualProjection };
}

export function createDesktopQaLockTool(getSettings: () => TeamSettingsValues, homeDir: string, coordinator: DesktopQaCoordinator,
  getStatus: () => "loading" | "ready" | "invalid" = () => "ready",
  getSessionConfigGeneration: (agentId: string) => number = () => 0,
) {
  return defineAgentTool({
    name: "team_desktop_qa_lock",
    title: "同机桌面验收锁",
    description: "仅 QA 使用。直连设备用 device_acquire/device_release。驱动模拟器用 acquire 同传 channel 和 deviceId。FIFO 申请桌面。prepare_plan 按 discovery 路由与会话选择策略。Fast 用 prepare_batch 由可信适配器执行、record_batch 按 batchId 结算，Explore 用 prepare_submit 后绑定 task_id，查状态后 sync_task。后台启动仅用 launchIfNeeded 申请一次，独立执行返回的 open，再预检。prepare_verification 许可后 observe→decide→observe，随后 verify，服务端取同轮官方记录，最后释放。只传脱敏状态与证据，禁止传截图。时间为 Unix 毫秒。",
    input: desktopQaInput,
    async execute(raw, { agent, paseo, signal }) {
      const parsed = desktopQaActionSchema.safeParse(raw);
      if (!parsed.success) return invalidInput(parsed.error);
      const input = parsed.data;
      const ownerAgentId = agent.id;
      const turn = coordinator.currentTurn(ownerAgentId);
      // Releasing an owned lease (or withdrawing from the queue) must survive revocation.
      if (input.action === "device_release") return result(coordinator.deviceRelease(ownerAgentId, turn ?? null,
        input.leaseToken, input.externalTaskStillRunning));
      const denied = (reason: string) => input.action === "release"
        ? result(coordinator.release({ ...input, ownerAgentId, turnId: turn, report: undefined }))
        : reject(reason);
      if (input.action === "release" && !input.report) return result(coordinator.release({ ...input, ownerAgentId, turnId: turn }));
      const enabled = () => {
        const settings = getSettings();
        return getStatus() === "ready" && settings.enabled && resolveDesktopQaSettings(settings).enabled;
      };
      if (!enabled()) return denied("desktop-qa-disabled");
      const refresh = async (): Promise<HostAgent | null> => (await paseo.agents.ref(ownerAgentId).refresh())?.agent ?? null;
      const current = await refresh().catch(() => null);
      if (!enabled()) return denied("desktop-qa-disabled");
      if (signal?.aborted || turn !== coordinator.currentTurn(ownerAgentId)) return denied("turn-ended");
      const liveOperator = (snapshot: HostAgent | null) => {
        if (!snapshot || snapshot.id !== ownerAgentId || snapshot.background || agent.background || snapshot.archivedAt ||
            snapshot.status !== "running" || snapshot.metadata?.[METADATA_KEYS.teamEnabled] === false) return null;
        // The caller context predates detach/reparent events. It may constrain
        // the live parent but must never supply a missing parent signal.
        const member = resolveSessionIdentity(snapshot);
        if (member.kind !== "team-member" || !member.parentAgentId || member.parentAgentId !== agent.parentAgentId ||
            !hasLocalParent(paseo, member, member.parentAgentId) ||
            !member.roleId || member.roleSource === "title" || resolveFreefallRoleTier(member.roleId) !== "operator") return null;
        return member;
      };
      const member = liveOperator(current);
      if (!member?.parentAgentId || !current) return denied("operator-required");
      const { parentAgentId } = member;
      const parentGenBefore = getSessionConfigGeneration(parentAgentId);
      const parent = await Promise.resolve().then(() => paseo.agents.ref(parentAgentId).refresh()).catch(() => null);
      const commander = parent?.agent;
      if (commander?.id !== parentAgentId || commander.archivedAt || ("archived" in commander && commander.archived)) {
        return denied("desktop-qa-disabled");
      }
      const authorized = commander.status === "closed" ? resolveSessionIdentity(commander).isCommander : isActiveCommander(commander);
      if (!authorized) return denied("desktop-qa-disabled");
      const latest = await refresh().catch(() => null);
      const confirmed = liveOperator(latest);
      if (!confirmed || confirmed.roleId !== member.roleId || confirmed.roleSource !== member.roleSource ||
          confirmed.parentAgentId !== parentAgentId || current.workspaceId !== latest?.workspaceId) return denied("operator-required");
      // A mode write during the second operator refresh invalidates the parent snapshot.
      if (getSessionConfigGeneration(parentAgentId) !== parentGenBefore || !enabled() ||
          !resolveEffectiveTeamConfig({ ...commander, settings: getSettings(), homeDir }).enabled) {
        return denied("desktop-qa-disabled");
      }
      if (signal?.aborted || turn !== coordinator.currentTurn(ownerAgentId)) return denied("turn-ended");
      if (input.action === "device_acquire" || input.action === "acquire") {
        if (!turn?.trim()) {
          const status = coordinator.status(ownerAgentId);
          return status.status === "blocked" ? result(status) : reject("missing-turn-id");
        }
        if (!!input.channel !== !!input.deviceId) return reject("invalid-device");
        const deviceResource = input.channel && input.deviceId ? {
          kind: input.channel === "ios-simulator-device" ? "ios-simulator" as const : "android-emulator" as const,
          deviceId: input.deviceId,
        } : undefined;
        if (input.action === "device_acquire") return result(coordinator.deviceAcquire(ownerAgentId, turn,
          deviceResource!, input.idleConfirmed));
        if (input.turnId !== undefined && turn !== input.turnId) return reject("turn-mismatch");
        return result(coordinator.acquire({
          ownerAgentId, parentAgentId, deviceResource, workspaceId: current.workspaceId ?? agent.workspaceId, refresh,
          desktopQA: resolveDesktopQaSettings(getSettings()), deciderPolicy: resolveDesktopQaDeciderPolicy(getSettings()),
          scenarioId: input.scenarioId, turnId: turn,
        }));
      }
      const status = coordinator.status(ownerAgentId);
      if (status.status !== "held") return input.action === "status" ? result(status) : reject("invalid-lease");
      const { leaseToken, generation, scenarioId, turnId } = status;
      const identity = { ownerAgentId, leaseToken, generation, scenarioId, turnId };
      if (turn !== undefined && turnId !== turn) return reject("turn-mismatch");
      if (input.action === "status") {
        if (!input.singleStep) return result(status);
        const { purpose, scenario, preflight } = input.singleStep;
        const issue = await coordinator.precheck(identity, preflight, await officialTrace(paseo, ownerAgentId, turnId, leaseToken), scenario);
        const actAllowed = !issue && coordinator.checkAct(identity, preflight, purpose) &&
          scenario.scenarioId === scenarioId && validateDesktopQaPreflight(scenario, preflight).ready;
        return result({ ...coordinator.status(ownerAgentId), actAllowed });
      }
      if (leaseToken !== input.leaseToken) return reject("invalid-lease");
      // A cancelled host call may be the only notification while the adapter is awaiting a live table.
      const cancel = () => coordinator.release({ ...identity, reason: "cancelled" });
      if (input.action === "renew") return result(coordinator.renew(identity));
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        if (input.action === "record_batch") return result(await coordinator.recordBatch({ ...identity, ...input }));
        const read = await officialTrace(paseo, ownerAgentId, turnId, leaseToken);
        if (signal?.aborted || turn !== coordinator.currentTurn(ownerAgentId)) return reject("turn-ended");
        if (input.action === "prepare_plan" || input.action === "prepare_submit" || input.action === "prepare_batch") {
          const launch = input.action === "prepare_plan" && input.launchIfNeeded === true &&
            input.discovery.routes.some(route => route.tools.some(tool =>
              typeof tool === "string" && /^(?:(?:mcp__magpie__)?freefall__|mcp__freefall__)?freefall_act$/.test(tool)));
          const issue = await coordinator.precheck(identity, input.preflight, read,
            input.action === "prepare_batch" ? undefined : input.scenario, launch);
          if (issue) return result(issue);
          if (input.action === "prepare_plan") return result(await coordinator.preparePlan({ ...identity, ...input }));
          if (input.action === "prepare_submit") return result(coordinator.prepareSubmit({ ...identity, ...input }));
          return result(await coordinator.prepareBatch({ ...identity, ...input }));
        }
        const trace = "traceReason" in read ? undefined : read;
        if (input.action === "bind_task") return result(coordinator.bindTask({ ...identity, taskId: input.taskId }, trace));
        const synced = await coordinator.syncEvidence(identity, trace);
        switch (input.action) {
          case "sync_task": return result(synced);
          case "prepare_verification": return result(synced.status === "blocked" ? synced :
            await coordinator.prepareVerificationPermit(identity, trace));
          case "verify": return result(await coordinator.verify({ ...identity, ...input }));
          case "release": return result(coordinator.release({ ...identity, ...input }));
          case "check_stop": return result(coordinator.checkStop({ ...identity, ...input }));
        }
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    },
  });
}
