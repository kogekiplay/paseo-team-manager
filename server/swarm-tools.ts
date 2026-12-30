import { defineAgentTool } from "@getpaseo/plugin/server";
import {
  swarmBoardV022InputSchema, swarmPlanV022InputSchema, type SwarmBoardV022Input, type SwarmPlanV022Input,
} from "../shared/contracts.ts";
import {
  isSafeSwarmPublicId, MAX_SWARM_PLAN_BATCH, sanitizeSwarmHint, sanitizeSwarmReadableMessage, SWARM_TICKET_LABEL_KEY,
} from "../shared/swarm-plan.ts";
import { SWARM_METADATA_KEYS } from "../shared/swarm-scope.ts";
import type { SwarmDispatch, SwarmRuntimeService } from "./swarm-runtime.ts";

export const swarmBoardInputSchema = swarmBoardV022InputSchema;
export const swarmPlanInputSchema = swarmPlanV022InputSchema;
export type SwarmBoardInput = SwarmBoardV022Input;
export type SwarmPlanToolInput = SwarmPlanV022Input;

// Strip private storage fields even if a future projection passes them through.
const privateFields = new Set([
  "stack", "nonce", "ticket", "ledger", "createNonce", SWARM_METADATA_KEYS.createNonce, "consumedWorkspaceId",
  "stackTrace", "rawError", "rawInput", "toolInput", "providerOptions", "sdkOptions", "process.env", "swarm-create-nonce",
  "workerDispatchJobs", "workerPool", "poolOperationDigests", "executionLeases", "assignmentOutbox", "recipientBindings",
  "dispatchJobs", "manualBindings", "pendingNotifications", "deliveryState", "ticketDigest", "configDigest",
  "reservations", "operationReceipts", "planOperationDigests", "postOperationDigests",
]);
const readableFields = new Set([
  "goal", "title", "body", "summary", "evidence", "blocker", "progressNote", "handoff", "initialPrompt",
  "decisions", "acceptance", "forbidden", "blueprintRefs", "feedback", "brief", "nonGoals", "waitingOn",
  "briefAcceptance", "briefNonGoals", "blockerSummary",
]);

function publicWireValue(dispatches: readonly SwarmDispatch[]) {
  const readableArrays = new WeakSet<object>();
  return function (this: object, key: string, value: unknown) {
    if (privateFields.has(key)) return undefined;
    // Only a fresh manual dispatch needs a ticket label for create_agent.
    if (key === SWARM_TICKET_LABEL_KEY && !dispatches.some(spec => spec.createAgentParams.labels === this)) return undefined;
    // JSON.stringify uses numeric keys for array items. Tag a copy so an array
    // reused as both acceptance and writePaths gets each field's own policy.
    if (Array.isArray(value) && readableFields.has(key)) {
      const items = value.slice();
      readableArrays.add(items);
      return items;
    }
    if (typeof value !== "string") return value;
    const readable = readableFields.has(key) || readableArrays.has(this);
    if (!readable && !isSafeSwarmPublicId(value.replace(/[\r\n\t]+/g, " "))) return "[REDACTED]";
    return sanitizeSwarmReadableMessage(value, value.length);
  };
}

// Some MCP hosts forward only text to the model, including on tool errors.
function swarmResponse(summary: string, result: object, dispatches: readonly SwarmDispatch[] = []) {
  const singleLine = summary.replace(/[\r\n]+/g, " ").trim();
  const json = JSON.stringify(result, publicWireValue(dispatches));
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
    description: "read 支持 taskId 按任务过滤、limit(默认40,最大256)、sinceRevision 增量或 beforeRevision 向前翻页查历史消息。events 查事件（afterSeq 或 beforeSeq）。写入必传 operationId 和 expectedVersion，使用任务版本、接受契约时的契约版本或无任务时的黑板修订号。常驻工人用 claim_next（workerVersion），update 带 claimId（claimVersion），done 附 evidence 可带 next，post_tasks/propose_tasks 需来源 claimId 与 claimVersion。旧运行先 claim 再 in_progress。post 提交发现、blocker 或契约。mention 指定 toAgentId、toTaskId、toRoleId 之一。仅任务含 claimScopes 时需用 claim_files、release_files（带 paths 与 attempt）动态认领；静态 writePaths 在 claim 任务后可直接写入，无需 claim_files。send_back 带 attempt 和 feedback。resolve 可 reprioritize、cancel_task、split_task、settle_task、approve_task、reject_task、drop_task、settle_returned_worktree（旧 attempt、黑板版本）。仅指挥可 set_brief、结束或重置损坏的运行（版本 0）。",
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
    description: `提交 tasks 或 fanout（targets 为范围字符串，模板用 {scope}/{index}），每批 1–${MAX_SWARM_PLAN_BATCH} 项。pool 按角色指定目标工人数，空数组仅追加，单独传 pool 可调容，count=0 缩容。按同一 operationId 重试。claimScopes 指定按需认领范围。brief 指定运行目标，required 须先 set_brief 等待确认。worktree 可用 existingWorkspaceId。autoDispatch:false 本批手动。服务端直派勿重复创建或订阅，仅执行非空 dispatches。`,
    input: swarmPlanInputSchema,
    async execute(input, { agent, paseo, signal }) {
      try {
        if (!isReady()) return failure({ ok: false, code: "SWARM_INACTIVE" });
        const result = await runtime.planSwarm(paseo, agent, input, signal);
        if (!result.ok && result.code === "VERSION_CONFLICT") {
          return failure({ ...result, hint: "规划期间运行、配置或目录已变化，请核对当前状态后重试。同批参数可复用原 operationId。" });
        }
        if (!result.ok) return failure(result);
        if ("poolVersion" in result && "enqueued" in result) {
          const { tasks, authoritativeCapacity, ...receipt } = result;
          return swarmResponse("**蜂群任务池** · 已入池 " + result.enqueued + " 项，按队列调度。", receipt);
        }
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
          }, result.dispatches);
        }
        const text = "**蜂群计划** · 待派发 " + result.dispatches.length +
          " 项。按 dispatches 顺序执行。需要工作树时先调用 `create_workspace`，将返回的 workspaceId 填进 createAgentParams。" +
          "用 `create_agent` 创建，再把 $createdAgentId 替换为返回的 agentId 调用 `subscribe_agent`。" +
          "禁传 null。过期或已创建的任务跳过，勿重复预留。";
        return swarmResponse(text, result, result.dispatches);
      } catch {
        return failure({ ok: false, code: "HOST_UNAVAILABLE" });
      }
    },
  });
  return { ...tool, inputSchema: swarmPlanInputSchema };
}
