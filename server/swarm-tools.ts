import { defineAgentTool } from "@getpaseo/plugin/server";
import {
  swarmBoardV022InputSchema, swarmPlanV022InputSchema, type SwarmBoardV022Input, type SwarmFailure, type SwarmPlanV022Input,
} from "../shared/contracts.ts";
import {
  containsPrivateDiagnostic, isSafeSwarmPublicId, MAX_SWARM_PLAN_BATCH, redactSwarmReadableText, sanitizeSwarmHint, SWARM_TICKET_LABEL_KEY,
} from "../shared/swarm-plan.ts";
import { parseSwarmWorkerMarkers, SWARM_METADATA_KEYS } from "../shared/swarm-scope.ts";
import { SWARM_SNAPSHOT_WARNING } from "../shared/swarm-board.ts";
import { workspaceDispatchHint } from "./swarm-dispatch.ts";
import type { SwarmDispatch, SwarmRuntimeFailure, SwarmRuntimeService } from "./swarm-runtime.ts";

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
// Agents and people wrote these fields. Readers get the text the write accepted.
const readableFields = new Set([
  "goal", "title", "body", "summary", "evidence", "blocker", "progressNote", "handoff", "initialPrompt",
  "decisions", "acceptance", "forbidden", "blueprintRefs", "feedback", "reason", "brief", "nonGoals", "waitingOn",
  "briefAcceptance", "briefNonGoals", "blockerSummary", "resources", "settlementSummary",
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
    if (!readableFields.has(key) && !readableArrays.has(this)) {
      // IDs, states and hints can carry a raw host error.
      const line = value.replace(/[\r\n\t]+/g, " ");
      if (!isSafeSwarmPublicId(line) || containsPrivateDiagnostic(line)) return "[REDACTED]";
    }
    return redactSwarmReadableText(value);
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
  const approval = ("approvalRequired" in safePayload && safePayload.approvalRequired === true) ||
    ("pendingAuthorizations" in safePayload && Array.isArray(safePayload.pendingAuthorizations) && safePayload.pendingAuthorizations.length);
  const hint = approval && "hint" in safePayload && typeof safePayload.hint === "string"
    ? " · " + safePayload.hint.replace(/[\r\n\u2028\u2029]+/g, " ") : "";
  return { text: singleLine + hint + "\n\n" + json, structuredContent: safePayload };
}

type Recovery = readonly [NonNullable<SwarmFailure["retry"]>, string];
type DispatchFailureCode = "SETTINGS_CHANGED" | "ROLE_REMOVED" | "BASE_BRANCH_NOT_FOUND" | "UNKNOWN_BRANCH" | "BRANCH_ALREADY_CHECKED_OUT" |
  "MISSING_CHECKOUT_TARGET" | "DIRECTORY_NOT_FOUND" | "SOURCE_REQUIRED" | "TURN_START_FAILED";
const recovery: Record<string, Recovery> = {
  INVALID_INPUT: ["no", "请按 issues 中的字段和原因修改参数。"],
  PAYLOAD_TOO_LARGE: ["no", "请缩短超限字段或分批提交。"],
  SENSITIVE_CONTENT_REJECTED: ["no", "请移除凭据和敏感内容，改用脱敏摘要。"],
  INVALID_TARGET: ["read", "当前没有可接收的目标。请移除收件人，用 post finding 留在黑板上，或用 mention 联系指挥。"],
  FANOUT_LIMIT: ["no", "收件人过多，请改用 toTaskId 或 toAgentId 定向发送。"],
  INVALID_TRANSITION: ["read", "请 read 核对当前状态和 attempt，再选择允许的操作。"],
  VERSION_CONFLICT: ["same", "运行、配置或目录正在变化，请原样重试，operationId 不变。"],
  OPERATION_ID_CONFLICT: ["no", "该 operationId 已用于其他参数。重放请使用原参数，新操作请换用新的 operationId。"],
  TASK_NOT_FOUND: ["read", "请 read 并带 includeCompleted=true，从可见任务中核对 taskId。"],
  CLAIM_NOT_FOUND: ["read", "请 read 核对当前任务的 claimId 和 claimVersion，已结束的认领请停止更新。"],
  CONTRACT_NOT_FOUND: ["read", "请 read 核对 contractKey 和提案 version，缺少提案时先 post contract。"],
  WORKER_BUSY: ["read", "请 read 核对当前 claimId，完成当前任务后再 claim_next，也可在 done 时带 next=true。"],
  NO_READY_TASK: ["read", "请 read 查看 readyTaskIds，等待依赖就绪后再认领。"],
  ROLE_MISMATCH: ["no", "请用 team_get_roster 核对 roleId，派发时只填可用角色，认领时选择自己的角色。"],
  UNMET_DEPENDENCY: ["read", "请 read 核对 dependsOn、waitingOn 与契约版本，检查任务是否重名、缺失或循环依赖。"],
  ACTIVE_HELPERS: ["read", "请等待助手完成任务，再提交当前任务。"],
  UNAUTHORIZED: ["no", "请核对当前会话绑定和操作权限，需要管理权限时联系指挥。"],
  FORBIDDEN_ROLE: ["no", "成员只能更新自己的任务。指挥请用 resolve（unblock_task、reassign_task、drop_task、set_integration_status）、send_back 或 complete_run。"],
  DEPTH_EXCEEDED: ["no", "已达派发深度上限，请交由上级指挥派发。"],
  RUN_DRAINING: ["read", "请 read 确认运行状态。收尾时可结清现有任务。启用 Swarm 后，指挥可调用 team_swarm_plan 提交任务或 pool，省略 newRun 即可恢复本轮。"],
  ROOT_NOT_FOUND: ["no", "请核对指挥会话，由指挥先提交计划或 set_brief 建立运行。"],
  SWARM_INACTIVE: ["no", "请先启用蜂群并等待服务就绪。"],
  TEAM_DISABLED: ["no", "请先启用当前会话的团队管理。"],
  BRIEF_CONFIRMATION_REQUIRED: ["read", "请先使用 set_brief 并等待用户确认，再用新的 operationId 派发。"],
  BRIEF_SCOPE_VIOLATION: ["no", "请将任务的 writePaths 和 claimScopes 限制在运行说明授权的范围内。"],
  BRIEF_FROZEN: ["no", "运行说明已锁定，请沿用当前说明，提交计划时省略 brief 字段。"],
  INVALID_CLAIM_PATH: ["no", "请在 paths 中填写工作区内的相对路径，移除越界项和通配符。"],
  CLAIM_SCOPE_VIOLATION: ["read", "请先 read 核对任务的 claimScopes，再认领范围内的文件。"],
  CLAIM_INDEX_UNAVAILABLE: ["read", "请核实工作区与运行快照，恢复认领索引后再试。"],
  CLAIM_LIMIT_EXCEEDED: ["no", "请缩小本次认领范围，先 release_files 释放闲置文件。"],
  FILE_CLAIM_CONFLICT: ["read", "请 read 核对文件占用，待持有人释放后使用新的 operationId 认领。"],
  VERIFICATION_REQUIRED: ["read", "请先核实工作区归属和当前派发权限，再认领任务。"],
  REVIEW_NOT_ALLOWED: ["read", "请核对任务的状态和提交记录，由具备权限的其他成员复核。"],
  REVIEW_ALREADY_INTEGRATED: ["no", "交付已接受或合入，请为后续修正创建新任务。"],
  DEPENDENT_ALREADY_STARTED: ["no", "下游任务已启动，请联系下游并另建修正任务。"],
  RETURNED_OWNER_EXCLUDED: ["no", "退回的任务请交由同角色的其他成员认领。"],
  POSTING_LIMIT_EXCEEDED: ["no", "已达到追加任务的限制，请联系指挥安排后续任务。"],
  TASK_LIMIT_EXCEEDED: ["no", "请减少本批任务数，本轮已满时由指挥另开运行。"],
  PLAN_IDEMPOTENCY_LIMIT_REACHED: ["no", "本轮计划回执已满，请由指挥结清后开启新运行。"],
  POST_DIGEST_LIMIT_EXCEEDED: ["no", "本轮消息回执已满，请由指挥结清后开启新运行。"],
  CAPACITY_EXCEEDED: ["read", "请核对并发容量，减少本批任务或等待在途任务结束。"],
  BATCH_CONFLICT: ["no", "请拆分存在写入或资源冲突的任务，或使用独立工作树。"],
  INVALID_WORKSPACE: ["no", "请核对 existingWorkspaceId 和工作树归属，或省略该字段以创建新工作树。"],
  WORKSPACE_SETUP_BLOCKED: ["no", workspaceDispatchHint("WORKSPACE_SETUP_BLOCKED")!],
  BASE_BRANCH_NOT_FOUND: ["no", workspaceDispatchHint("BASE_BRANCH_NOT_FOUND")!],
  UNKNOWN_BRANCH: ["no", workspaceDispatchHint("UNKNOWN_BRANCH")!],
  BRANCH_ALREADY_CHECKED_OUT: ["no", "分支已被其他工作树使用，请更换 branchName。"],
  MISSING_CHECKOUT_TARGET: ["no", "请核对要检出的仓库和分支。"],
  DIRECTORY_NOT_FOUND: ["no", "请核对工作区目录是否存在。"],
  SOURCE_REQUIRED: ["no", "请指定工作树来源。"],
  TURN_START_FAILED: ["read", "成员启动失败，请 read 核对任务和认领状态后再安排处理。"],
  SETTINGS_CHANGED: ["no", "设置已变更，请用户在 /team dashboard 的成员页核对并批准授权。"],
  ROLE_REMOVED: ["no", "当前方案已移除该角色，请用户在 /team dashboard 的成员页拒绝授权。"],
  UNRESOLVED_MODEL: ["no", "请核对角色配置，在可用厂商目录中选择已启用的模型。"],
  PROVIDER_SCOPE: ["no", "请将任务角色的厂商调整到当前运行允许的范围。"],
  PROVIDER_UNAVAILABLE: ["no", "请先检查并启用角色使用的厂商。"],
  CATALOG_STALE: ["same", "模型目录正在更新，请稍后原样重试，operationId 不变。"],
  TOOL_DISABLED: ["no", "请核对当前会话的创建工具权限，由具备权限的指挥派发。"],
  MODE_CEILING_EXCEEDED: ["no", "请将成员权限模式调整到指挥授权范围内。"],
  MODE_CEILING_UNVERIFIED: ["no", "请核实指挥和角色的权限模式后再派发。"],
  MODE_REAPPROVAL_REQUIRED: ["no", "权限配置已变化，请重新确认派发权限。"],
  LEAD_CEILING_EXCEEDED: ["no", "请降低助手权限或由根指挥派发。"],
  CALLER_UNVERIFIED: ["no", "请核对当前会话和工作区归属后再派发。"],
  RESERVATION_UNAVAILABLE: ["read", "请 read 核对任务和派发状态，避免重复创建成员。"],
  SNAPSHOT_CORRUPTED: ["no", "请由指挥确认后使用 reset_corrupted，expectedVersion 填 0。"],
  INVALID_SNAPSHOT: ["no", "请停止写入并联系指挥核查当前运行快照。"],
  SNAPSHOT_TOO_LARGE: ["no", SWARM_SNAPSHOT_WARNING],
  POOL_BUDGET_EXCEEDED: ["no", "请减少本批工人或任务数量后再提交。"],
  WRITER_CONFLICT: ["read", "请先核实运行的写入归属，再 read 核对最新状态。"],
  NOT_RECONCILED: ["same", "运行正在恢复，请稍后原样重试，operationId 不变。"],
  WRITE_FAILED: ["read", "写入结果待确认，请 read 核实是否已提交，重放时保留原 operationId。"],
  ABORTED: ["read", "操作已中止，请先 read 核实提交结果。"],
  HOST_UNAVAILABLE: ["same", "宿主暂时不可用，请稍后原样重试，operationId 不变。"],
  COMMANDER_WAKE_FAILED: ["same", "未能唤醒指挥或小组长。请稍后原样重试，保留原 operationId。"],
} satisfies Record<SwarmRuntimeFailure["code"] | DispatchFailureCode, Recovery>;

function failure(result: SwarmFailure & Pick<SwarmRuntimeFailure, "latestTask">) {
  const { hint, expected, currentStatus, latestTask } = result;
  const [retry, fallback] = recovery[result.code] ?? ["no", "请核对参数和操作权限。"];
  const attempt = latestTask ? `，attempt 为 ${latestTask.attempt}` : "";
  const guidance = expected
    ? `当前 ${expected.name} 为 ${expected.current}，状态为 ${currentStatus}${attempt}。请先 read 核对，仍需操作时将 expectedVersion 设为该版本并使用新 operationId。`
    : fallback;
  return { isError: true, ...swarmResponse("蜂群操作失败 · " + result.code, {
    ...result, retry: result.retry ?? retry, hint: sanitizeSwarmHint(hint ?? guidance) ?? fallback,
  }) };
}

export function createSwarmBoardTool(runtime: SwarmRuntimeService, isReady = () => runtime.isReady()) {
  const tool = defineAgentTool({
    name: "team_swarm_board",
    title: "蜂群共享黑板",
    description: "read 用 taskId 查详情，limit 默认40最大256，sinceRevision 增量或 beforeRevision 回翻。events 用 afterSeq/beforeSeq，最多100条。写入传 operationId 和 expectedVersion（任务版本、接受契约用契约版本、无任务用 revision）。post 发 finding/blocker/evidence/contract/mention，除 contract 外可省版本。mention 选 toAgentId/toTaskId/toRoleId。常驻工人 claim_next 用 workerVersion，update/post_tasks/propose_tasks 带 claimId（版本用 claimVersion），done 附 evidence 可带 next。旧运行先 claim 再 in_progress。仅任务含 claimScopes 时需用 claim_files、release_files（带 paths 与 attempt）动态认领；静态 writePaths 在 claim 任务后可直接写入，无需 claim_files。send_back 带 attempt、feedback。resolve 可 reprioritize/cancel_task/split_task/settle_task/approve_task/reject_task/drop_task/settle_returned_worktree（旧 attempt、黑板版本）。resolve 的 rule_finding 裁决 blocker/finding，传 messageId、decision（accepted/rejected）、reason，expectedVersion 首次用消息 revision，改判用 ruling.revision。仅指挥可 set_brief、结束或重置损坏运行（版本0）。",
    input: swarmBoardInputSchema,
    async execute(input, { agent, paseo, signal }) {
      try {
        if (!isReady()) return failure({ ok: false, code: "SWARM_INACTIVE" });
        const worker = parseSwarmWorkerMarkers(undefined, agent.metadata);
        if (worker && await runtime.isFormerWorker(paseo, agent.id, worker)) {
          const hint = "本轮已结束，直接回复即可。";
          return swarmResponse(hint, { ok: false, status: "completed", retry: "no", hint });
        }
        const result = await runtime.executeBoardAction(paseo, agent, input, signal);
        if (!result.ok) return failure(result);
        let text = "**蜂群黑板** · " + result.status + " · 修订 " + result.revision;
        if ("tasks" in result) {
          text += " · 可见任务 " + result.tasks.length + " · 消息 " + result.messages.length;
          if (result.hasOlderMessages) {
            const { omittedOlderMessages, omittedOlderContracts, firstReturnedRevision } = result;
            if (omittedOlderMessages) text += `/${result.totalMessages}`;
            const older = omittedOlderContracts
              ? `还有 ${omittedOlderMessages} 条消息、${omittedOlderContracts} 份契约`
              : `较早 ${omittedOlderMessages} 条未展示`;
            text += `（${older}，可用 beforeRevision:${firstReturnedRevision} 继续读取）`;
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
    description: `提交 tasks 或 fanout（targets 为范围字符串，模板用 {scope}/{index}），每批 1–${MAX_SWARM_PLAN_BATCH} 项。tasks/slots/fanout 可传 candidate（1主模型，2起为花名册候选）。pool 按角色指定目标工人数，空数组仅追加，单独传 pool 可调容，count=0 缩容，expectedVersion 填 poolVersion。原样重试沿用 operationId。claimScopes 指定按需认领范围。brief 指定运行目标，required 须先 set_brief 等待确认。worktree 可用 existingWorkspaceId。autoDispatch:false 本批手动。服务端直派勿重复创建或订阅，仅执行非空 dispatches。`,
    input: swarmPlanInputSchema,
    async execute(input, { agent, paseo, signal }) {
      try {
        if (!isReady()) return failure({ ok: false, code: "SWARM_INACTIVE" });
        const result = await runtime.planSwarm(paseo, agent, input, signal);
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
