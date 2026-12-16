import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DesktopQaSettings } from "../shared/desktop-qa-settings.ts";
import {
  sanitizeWorkflowForStorage, type ReusableQaWorkflow, type WorkflowTarget,
} from "../shared/freefall-workflow.ts";

type Policy = Pick<DesktopQaSettings, "enabled" | "reuseWorkflows">;
const permitted = (policy: Policy) => policy.enabled && policy.reuseWorkflows;
type Lookup = WorkflowTarget & { scopeKey: string };
function matches(workflow: ReusableQaWorkflow, key: Lookup) {
  return workflow.scopeKey === key.scopeKey && workflow.workflowId === key.workflowId &&
    workflow.workflowVersion === key.workflowVersion && workflow.bundleId === key.bundleId &&
    workflow.channel === key.channel && workflow.appVersion === key.appVersion && workflow.pageSignature === key.pageSignature;
}

export class WorkflowStore {
  private readonly directory: string;
  private readonly file: string;
  private writes = Promise.resolve();
  private readonly enabled: () => boolean;

  constructor(options: { paseoHome?: string; directory?: string; enabled?: () => boolean } = {}) {
    const home = options.paseoHome ?? (process.env.PASEO_HOME || join(homedir(), ".paseo"));
    this.directory = options.directory ?? join(home, "plugin-data", "paseo-team-manager");
    this.file = join(this.directory, "workflows.v1.json");
    this.enabled = options.enabled ?? (() => true);
  }

  private async read(): Promise<ReusableQaWorkflow[]> {
    if (!this.enabled()) return [];
    try {
      const items: unknown = JSON.parse(await readFile(this.file, "utf8"));
      return Array.isArray(items) ? items.slice(0, 100).map(sanitizeWorkflowForStorage)
        .filter((item): item is ReusableQaWorkflow => item !== null) : [];
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async lookup(key: Lookup, policy: Policy) {
    if (!permitted(policy) || !this.enabled()) return null;
    await this.writes;
    return (await this.read().catch(() => [])).find((workflow) => matches(workflow, key)) ?? null;
  }

  save(candidate: unknown, policy: Policy): Promise<boolean> {
    if (!permitted(policy) || !this.enabled()) return Promise.resolve(false);
    const workflow = sanitizeWorkflowForStorage(candidate);
    if (!workflow) return Promise.resolve(false);
    const operation = this.writes.then(async () => {
      if (!this.enabled()) return false;
      const items = (await this.read()).filter((item) => !matches(item, workflow));
      if (!this.enabled()) return false;
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const tmp = this.file + "." + randomUUID() + ".tmp";
      try {
        if (!this.enabled()) return false;
        await writeFile(tmp, JSON.stringify([workflow, ...items.slice(0, 99)]), { mode: 0o600, flag: "wx" });
        if (!this.enabled()) return false;
        await rename(tmp, this.file);
        return true;
      } finally {
        await unlink(tmp).catch(() => {});
      }
    }).catch(() => false);
    this.writes = operation.then(() => {});
    return operation;
  }

  async flush() { await this.writes; }
}
