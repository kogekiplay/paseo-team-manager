import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { SwarmBoardActionV018Schema, swarmBoardExtensionFields, swarmPlanExtensionFields, swarmPlanTaskExtensionFields } from "../shared/contracts.ts";
import { SwarmClaimPathsInputSchema } from "../shared/swarm-claims.ts";
import { MAX_SWARM_EVENT_PAGE } from "../shared/swarm-events.ts";
import { TeamMemberSchema } from "../shared/settings.ts";
import {
  detectSensitiveSwarmSecret, MAX_SWARM_CONTRACT_CHARS, MAX_SWARM_MESSAGE_CHARS, MAX_SWARM_MESSAGES,
  swarmHandoffFields, SwarmIntegrationStatusSchema, SwarmMessageKindSchema, SwarmTaskStatusSchema,
} from "../shared/swarm-board.ts";
import { refineSwarmId } from "../shared/swarm-capacity.ts";
import {
  detectSensitiveSwarmUrlUserinfo, MAX_SWARM_PLAN_BATCH, redactSwarmReadableText, sanitizeSwarmHint, validSwarmWorkspaceTargets,
} from "../shared/swarm-plan.ts";
import { SWARM_METADATA_KEYS } from "../shared/swarm-scope.ts";
import type { SwarmRuntimeService } from "./swarm-runtime.ts";

const safeInputText = (value: string) => !detectSensitiveSwarmSecret(value) && !detectSensitiveSwarmUrlUserinfo(value);
const safe = (max: number) => z.string().trim().min(1).max(max).refine(safeInputText, "SENSITIVE_CONTENT_REJECTED");
const id = safe(256).superRefine(refineSwarmId);
const role = TeamMemberSchema.shape.roleId.refine(safeInputText, "SENSITIVE_CONTENT_REJECTED");
const note = safe(MAX_SWARM_MESSAGE_CHARS);
const detail = safe(MAX_SWARM_CONTRACT_CHARS);
const list = (item: z.ZodString) => z.array(item).max(64).optional();
const batchSize = z.int().min(1).max(MAX_SWARM_PLAN_BATCH);

// Brief, feedback and handoff fields reuse persisted schemas. Check their
// parsed values at the request boundary without changing legacy decoders.
function withoutUrlUserinfo(value: unknown): boolean {
  if (typeof value === "string") return !detectSensitiveSwarmUrlUserinfo(value);
  return !value || typeof value !== "object" || Object.values(value).every(withoutUrlUserinfo);
}

export const swarmBoardInputSchema = z.strictObject({
  action: SwarmBoardActionV018Schema,
  ...swarmBoardExtensionFields,
  operationId: id.optional(),
  taskId: id.optional(),
  expectedVersion: z.int().nonnegative().optional(),
  attempt: z.int().positive().optional(),
  status: SwarmTaskStatusSchema.optional(),
  waitingOn: list(id),
  integrationStatus: SwarmIntegrationStatusSchema.exclude(["none"]).optional(),
  summary: note.optional(),
  evidence: note.optional(),
  blocker: note.optional(),
  messageKind: SwarmMessageKindSchema.optional(),
  body: note.optional(),
  toAgentId: id.optional(),
  toRoleId: role.optional(),
  contractKey: id.optional(),
  contractValue: detail.optional(),
  breaking: z.boolean().optional(),
  resolution: z.enum(["accept_contract", "unblock_task", "reassign_task", "drop_task", "set_integration_status", "settle_returned_worktree"]).optional(),
  sinceRevision: z.int().nonnegative().optional(),
  beforeRevision: z.int().positive().optional(),
  includeCompleted: z.boolean().optional(),
  limit: z.int().min(1).max(MAX_SWARM_MESSAGES).optional(),
}).refine(withoutUrlUserinfo, "SENSITIVE_CONTENT_REJECTED").superRefine((data, ctx) => {
  const { action, operationId, taskId, expectedVersion, messageKind, resolution } = data;
  function requireField(field: string) {
    ctx.addIssue({ code: "custom", path: [field], message: "Missing or incompatible action field" });
  }
  if (data.beforeRevision !== undefined && (action !== "read" || data.sinceRevision !== undefined)) {
    requireField("beforeRevision");
  }
  if (action !== "read" && action !== "events") {
    if (!operationId) requireField("operationId");
    if (expectedVersion === undefined) requireField("expectedVersion");
  }
  if (action === "claim" || action === "update" || action === "resolve") {
    if (!expectedVersion) requireField("expectedVersion");
    const accept = action === "resolve" && (resolution === "accept_contract" || (!resolution && data.contractKey));
    if (!accept && !taskId) requireField("taskId");
    if (accept && !data.contractKey) requireField("contractKey");
    if (resolution === "set_integration_status" && !data.integrationStatus) requireField("integrationStatus");
  }
  if (action === "events") {
    if (data.beforeSeq !== undefined && data.afterSeq !== undefined) requireField("afterSeq");
    if (data.limit && data.limit > MAX_SWARM_EVENT_PAGE) requireField("limit");
  } else if (data.kind || data.beforeSeq !== undefined || data.afterSeq !== undefined) requireField("kind");
  const files = action === "claim_files" || action === "release_files";
  if (files || action === "send_back") {
    if (!taskId) requireField("taskId");
    if (!expectedVersion) requireField("expectedVersion");
    if (!data.attempt) requireField("attempt");
  }
  if (files !== !!data.paths) requireField("paths");
  if ((action === "send_back") !== !!data.feedback) requireField("feedback");
  if (action === "set_brief" ? !data.brief : Object.keys(data).some(key => key.startsWith("brief"))) requireField("brief");
  if (resolution === "settle_returned_worktree" && !data.attempt) requireField("attempt");
  if (resolution && action !== "resolve") requireField("resolution");
  if (action === "update" && !data.status) requireField("status");
  if (action === "post") {
    if (!messageKind) requireField("messageKind");
    if (messageKind === "contract" && !data.contractKey) requireField("contractKey");
    if (messageKind !== "contract" && (data.contractValue || data.breaking !== undefined)) requireField("contractValue");
    if (!data.body && !data.contractValue && !data.summary) requireField("body");
    const targets = [data.toAgentId, data.toRoleId, data.toTaskId].filter(Boolean).length;
    if (targets > 1 || (messageKind === "mention" && !targets) || (messageKind === "contract" && targets)) requireField("toAgentId");
  }
});
export type SwarmBoardInput = z.infer<typeof swarmBoardInputSchema>;

const planFields = {
  roleId: role,
  parentTaskId: id.optional(),
  isolation: z.enum(["inherit", "worktree"]).optional(),
  branchName: id.optional(),
  baseBranch: id.optional(),
  allowLeadSpawn: z.boolean().optional(),
  dependsOn: list(id),
  writePaths: list(safe(1024)),
  claimScopes: SwarmClaimPathsInputSchema.optional(),
  resources: list(safe(256)),
  contractRefs: list(id),
  acceptance: swarmHandoffFields.acceptance,
};
export const swarmPlanInputSchema = z.strictObject({
  ...swarmPlanExtensionFields,
  operationId: id,
  goal: detail.optional(),
  newRun: z.boolean().optional(),
  resetCorrupted: z.boolean().optional(),
  tasks: z.array(z.strictObject({
    ...planFields, ...swarmPlanTaskExtensionFields, taskId: id.optional(), title: note, goal: detail,
    ...swarmHandoffFields,
  })).min(1).max(MAX_SWARM_PLAN_BATCH).optional(),
  fanout: z.strictObject({
    ...planFields, count: batchSize, titlePrefix: safe(160), goalTemplate: detail,
    targets: z.array(safe(1024)).min(1).max(MAX_SWARM_PLAN_BATCH),
  }).optional(),
}).refine(withoutUrlUserinfo, "SENSITIVE_CONTENT_REJECTED")
  .refine(({ tasks, fanout }) => Boolean(tasks) !== Boolean(fanout), "Choose tasks or fanout")
  .refine(({ tasks }) => !tasks || validSwarmWorkspaceTargets(tasks), "Invalid existing workspace")
  .refine(({ fanout }) => !fanout || fanout.count === fanout.targets.length, "Target count mismatch")
  .refine(data => !!data.brief || !(data.briefAcceptance || data.briefWritePaths || data.briefNonGoals), "Missing brief");
export type SwarmPlanToolInput = z.infer<typeof swarmPlanInputSchema>;

// Older boards can contain host paths in evidence or messages. Strip private
// storage fields even if a future projection accidentally passes them through.
const privateFields = new Set([
  "stack", "nonce", "ticket", "ledger", "createNonce", SWARM_METADATA_KEYS.createNonce, "consumedWorkspaceId",
  "dispatchJobs", "manualBindings", "pendingNotifications", "deliveryState", "ticketDigest", "configDigest",
  "reservations", "operationReceipts", "planOperationDigests", "postOperationDigests",
]);
const readableFields = new Set([
  "goal", "title", "body", "summary", "evidence", "blocker", "progressNote", "handoff", "initialPrompt",
  "decisions", "acceptance", "forbidden", "blueprintRefs", "feedback", "brief",
]);

function publicWireValue(key: string, value: unknown) {
  if (privateFields.has(key)) return undefined;
  // JSON.stringify passes numeric keys for array entries. Scope the grant to direct strings only.
  if (Array.isArray(value) && readableFields.has(key)) {
    return value.map(item => typeof item === "string" ? redactSwarmReadableText(item) : item);
  }
  return typeof value === "string" ? redactSwarmReadableText(value, readableFields.has(key)) : value;
}

// Some MCP hosts forward only text to the model, including on tool errors.
function swarmResponse(summary: string, result: object) {
  const singleLine = summary.replace(/[\r\n]+/g, " ").trim();
  const json = JSON.stringify(result, publicWireValue);
  if (typeof json !== "string") throw new Error("Missing Swarm JSON payload");
  const safePayload: unknown = JSON.parse(json);
  if (!safePayload || typeof safePayload !== "object" || Array.isArray(safePayload) || !Object.keys(safePayload).length) {
    throw new Error("Invalid Swarm JSON payload");
  }
  return { text: singleLine + "\n\n" + json, structuredContent: safePayload };
}

const hints: Record<string, string> = {
  FORBIDDEN_ROLE: "成员只能更新自己的任务。指挥请用 resolve（unblock_task、reassign_task、drop_task、set_integration_status）、send_back 或 complete_run。",
  VERSION_CONFLICT: "请 read 最新任务与运行版本，更新 expectedVersion 后用新 operationId 重试。",
  BRIEF_CONFIRMATION_REQUIRED: "请先使用 set_brief 并等待用户确认，再用新的 operationId 派发。",
  CLAIM_SCOPE_VIOLATION: "请先 read 核对任务的 claimScopes，再认领范围内的文件。",
  CLAIM_INDEX_UNAVAILABLE: "请核实工作区与运行快照，恢复认领索引后再试。",
};

function failure(result: { ok: false; code: string; hint?: string }) {
  const { hint, ...fields } = result;
  const safeHint = sanitizeSwarmHint(hint ?? hints[result.code] ?? "");
  return { isError: true, ...swarmResponse("蜂群操作失败 · " + result.code, safeHint ? { ...fields, hint: safeHint } : fields) };
}

export function createSwarmBoardTool(runtime: SwarmRuntimeService, isReady = () => runtime.isReady()) {
  const tool = defineAgentTool({
    name: "team_swarm_board",
    title: "蜂群共享黑板",
    description: "read 支持 taskId 按任务过滤、limit(默认40,最大256)、sinceRevision 增量或 beforeRevision 向前翻页查历史消息。events 查事件（afterSeq 或 beforeSeq）。写入必传 operationId 和 expectedVersion，使用任务版本、接受契约时的契约版本或无任务时的黑板修订号。先 claim 再 in_progress，done 附 evidence。post 提交发现、blocker 或契约。mention 指定 toAgentId、toTaskId、toRoleId 之一。仅任务含 claimScopes 时需用 claim_files、release_files（带 paths 与 attempt）动态认领；静态 writePaths 在 claim 任务后可直接写入，无需 claim_files。send_back 带 attempt 和 feedback。resolve 可 drop_task、settle_returned_worktree（旧 attempt、黑板版本）。仅指挥可 set_brief、结束或重置损坏的运行（版本 0）。",
    input: swarmBoardInputSchema,
    async execute(input, { agent, paseo, signal }) {
      try {
        if (!isReady()) return failure({ ok: false, code: "SWARM_INACTIVE" });
        const result = await runtime.executeBoardAction(paseo, agent, input, signal);
        if (!result.ok && result.code === "VERSION_CONFLICT" && (input.action === "read" || input.action === "events")) {
          return failure({ ...result, hint: "当前运行版本或归属已变化，请省略 runId 与 generation 重试 read 以获取最新运行。" });
        }
        if (!result.ok) return failure(result);
        let text = "**蜂群黑板** · " + result.status + " · 修订 " + result.revision;
        if ("tasks" in result) {
          text += " · 可见任务 " + result.tasks.length + " · 消息 " + result.messages.length;
          if (result.omittedOlderMessages > 0) {
            text += `/${result.totalMessages}（较早 ${result.omittedOlderMessages} 条未展示，可用 beforeRevision:${result.firstReturnedRevision}、sinceRevision:0+limit:256 或 taskId 过滤读取）`;
          }
        }
        return swarmResponse(text, result);
      } catch {
        return failure({ ok: false, code: "HOST_UNAVAILABLE" });
      }
    },
  });
  return { ...tool, inputSchema: swarmBoardInputSchema };
}

export function createSwarmPlanTool(runtime: SwarmRuntimeService, isReady = () => runtime.isReady()) {
  const tool = defineAgentTool({
    name: "team_swarm_plan",
    title: "蜂群批量派发计划",
    description: `提交 tasks 或 fanout（targets 为范围字符串，模板用 {scope}/{index}），每批 1–${MAX_SWARM_PLAN_BATCH} 项。按同一 operationId 重试。claimScopes 指定按需认领范围。brief 指定运行目标，required 须先 set_brief 等待确认。worktree 可用 existingWorkspaceId。autoDispatch:false 本批手动。服务端直派勿重复创建或订阅，仅执行非空 dispatches。`,
    input: swarmPlanInputSchema,
    async execute(input, { agent, paseo, signal }) {
      try {
        if (!isReady()) return failure({ ok: false, code: "SWARM_INACTIVE" });
        const result = await runtime.planDispatch(paseo, agent, input, signal);
        if (!result.ok && result.code === "VERSION_CONFLICT") {
          return failure({ ...result, hint: "规划期间运行、配置或目录已变化，请核对当前状态后重试。同批参数可复用原 operationId。" });
        }
        if (!result.ok) return failure(result);
        if (result.replayed) {
          const { tasks, authoritativeCapacity, ...receipt } = result;
          return swarmResponse("**蜂群计划** · 已处理该操作，返回现有预留状态。", result.results ? receipt : result);
        }
        if (result.results) {
          const summary = result.dispatches.length
            ? "仅执行 dispatches 手动项，按原生权限创建并订阅。已有 workspaceId 直接使用，需新工作树时先 create_workspace。"
            : "已提交服务端派发。请查看 results，勿重复创建或订阅。";
          return swarmResponse(summary, {
            ok: true, runId: result.runId, generation: result.generation, revision: result.revision,
            eventSeq: result.eventSeq, status: result.status, replayed: false, results: result.results,
            dispatches: result.dispatches.map(spec => ({
              taskId: spec.taskId, kind: spec.kind, expiresAtMs: spec.expiresAtMs,
              ...(spec.kind === "worktree" && { createWorkspaceParams: spec.createWorkspaceParams }),
              createAgentParams: spec.createAgentParams, subscribeAgentParams: spec.subscribeAgentParams,
            })),
            ...(result.fallbackReason && { fallbackReason: result.fallbackReason, hint: result.hint }),
          });
        }
        const text = "**蜂群计划** · 待派发 " + result.dispatches.length +
          " 项。按 dispatches 顺序执行。需要工作树时先调用 `create_workspace`，将返回的 workspaceId 填进 createAgentParams。" +
          "用 `create_agent` 创建，再把 $createdAgentId 替换为返回的 agentId 调用 `subscribe_agent`。" +
          "禁传 null。过期或已创建的任务跳过，勿重复预留。";
        return swarmResponse(text, result);
      } catch {
        return failure({ ok: false, code: "HOST_UNAVAILABLE" });
      }
    },
  });
  return { ...tool, inputSchema: swarmPlanInputSchema };
}
