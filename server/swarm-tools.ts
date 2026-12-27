import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { TeamMemberSchema } from "../shared/settings.ts";
import {
  detectSensitiveSwarmSecret, MAX_SWARM_CONTRACT_CHARS, MAX_SWARM_MESSAGE_CHARS, MAX_SWARM_MESSAGES,
  SwarmIntegrationStatusSchema, SwarmMessageKindSchema, SwarmTaskStatusSchema,
} from "../shared/swarm-board.ts";
import { refineSwarmId } from "../shared/swarm-capacity.ts";
import { MAX_SWARM_PLAN_BATCH } from "../shared/swarm-plan.ts";
import type { SwarmRuntimeService } from "./swarm-runtime.ts";

const safe = (max: number) => z.string().trim().min(1).max(max)
  .refine(value => !detectSensitiveSwarmSecret(value), "SENSITIVE_CONTENT_REJECTED");
const id = safe(256).superRefine(refineSwarmId);
const role = TeamMemberSchema.shape.roleId.refine(value => !detectSensitiveSwarmSecret(value), "SENSITIVE_CONTENT_REJECTED");
const note = safe(MAX_SWARM_MESSAGE_CHARS);
const detail = safe(MAX_SWARM_CONTRACT_CHARS);
const list = (item: z.ZodString) => z.array(item).max(64).optional();
const batchSize = z.int().min(1).max(MAX_SWARM_PLAN_BATCH);

export const swarmBoardInputSchema = z.strictObject({
  action: z.enum(["read", "claim", "update", "post", "resolve", "complete_run", "reset_corrupted"]),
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
  resolution: z.enum(["accept_contract", "unblock_task", "reassign_task", "set_integration_status"]).optional(),
  sinceRevision: z.int().nonnegative().optional(),
  includeCompleted: z.boolean().optional(),
  limit: z.int().min(1).max(MAX_SWARM_MESSAGES).optional(),
}).superRefine((data, ctx) => {
  const { action, operationId, taskId, expectedVersion, messageKind, resolution } = data;
  function requireField(field: string) {
    ctx.addIssue({ code: "custom", path: [field], message: "Missing or incompatible action field" });
  }
  if (action !== "read") {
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
  if (action === "update" && !data.status) requireField("status");
  if (action === "post") {
    if (!messageKind) requireField("messageKind");
    if (messageKind === "contract" && !data.contractKey) requireField("contractKey");
    if (messageKind !== "contract" && (data.contractValue || data.breaking !== undefined)) requireField("contractValue");
    if (!data.body && !data.contractValue && !data.summary) requireField("body");
    if (messageKind === "mention" && !data.toAgentId && !data.toRoleId) requireField("toAgentId");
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
  resources: list(safe(256)),
  contractRefs: list(id),
  acceptance: list(note),
};
export const swarmPlanInputSchema = z.strictObject({
  operationId: id,
  goal: detail.optional(),
  newRun: z.boolean().optional(),
  resetCorrupted: z.boolean().optional(),
  tasks: z.array(z.strictObject({
    ...planFields, taskId: id.optional(), title: note, goal: detail,
    blueprintRefs: list(note), decisions: list(note), forbidden: list(note),
  })).min(1).max(MAX_SWARM_PLAN_BATCH).optional(),
  fanout: z.strictObject({
    ...planFields, count: batchSize, titlePrefix: safe(160), goalTemplate: detail,
    targets: z.array(safe(1024)).min(1).max(MAX_SWARM_PLAN_BATCH),
  }).optional(),
}).refine(({ tasks, fanout }) => Boolean(tasks) !== Boolean(fanout), "Choose tasks or fanout")
  .refine(({ fanout }) => !fanout || fanout.count === fanout.targets.length, "Target count mismatch");
export type SwarmPlanToolInput = z.infer<typeof swarmPlanInputSchema>;

// Some MCP hosts forward only text to the model, including on tool errors.
function swarmResponse(summary: string, result: object) {
  const singleLine = summary.replace(/[\r\n]+/g, " ").trim();
  const json = JSON.stringify(result);
  if (typeof json !== "string") throw new Error("Missing Swarm JSON payload");
  const safePayload: unknown = JSON.parse(json);
  if (!safePayload || typeof safePayload !== "object" || Array.isArray(safePayload) || !Object.keys(safePayload).length) {
    throw new Error("Invalid Swarm JSON payload");
  }
  return { text: singleLine + "\n\n" + json, structuredContent: safePayload };
}

function failure(result: { ok: false; code: string }) {
  return { isError: true, ...swarmResponse("蜂群操作失败 · " + result.code, result) };
}

export function createSwarmBoardTool(runtime: SwarmRuntimeService, isReady = () => runtime.isReady()) {
  const tool = defineAgentTool({
    name: "team_swarm_board",
    title: "蜂群共享黑板",
    description: "read 增量读取。写入必传 operationId 和 expectedVersion，使用任务版本、接受契约时的契约版本或无任务时的黑板修订号。先 claim 再 in_progress，done 附 evidence。post 提交发现或契约。仅指挥可结束或重置损坏的运行（版本 0）。",
    input: swarmBoardInputSchema,
    async execute(input, { agent, paseo, signal }) {
      try {
        if (!isReady()) return failure({ ok: false, code: "SWARM_INACTIVE" });
        const result = await runtime.executeBoardAction(paseo, agent, input, signal);
        if (!result.ok) return failure(result);
        const text = "**蜂群黑板** · " + result.status + " · 修订 " + result.revision +
          ("tasks" in result ? " · 可见任务 " + result.tasks.length + " · 消息 " + result.messages.length : "");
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
    description: "提交 tasks 或 fanout（targets 为范围字符串，模板用 {scope}/{index}），每批 1–12 项。按同一 operationId 重试。返回原子预留和原生派发参数，由调用者执行。",
    input: swarmPlanInputSchema,
    async execute(input, { agent, paseo, signal }) {
      try {
        if (!isReady()) return failure({ ok: false, code: "SWARM_INACTIVE" });
        const result = await runtime.planDispatch(paseo, agent, input, signal);
        if (!result.ok) return failure(result);
        if (result.replayed) {
          return swarmResponse("**蜂群计划** · 已处理该操作，返回现有预留状态。", result);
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
