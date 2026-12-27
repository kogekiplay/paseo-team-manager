import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { z } from "zod";
import { resolveFreefallRoleTier } from "../shared/freefall-qa.ts";
import {
  MAX_PROJECT_TEAM_BYTES as MAX_BYTES, MAX_PROJECT_TEAM_FILES as MAX_FILES, PROJECT_TEAM_DIRECTORY as relativeDirectory,
  type ProjectTeamsListOutput, type ProjectTeamPreviewOutput, type ProjectTeamExportOutput,
  ProjectTeamModelHintSchema, ProjectTeamSlugSchema, isValidProjectTeamSlug, projectTeamsListInputSchema,
  ProjectTeamFileV1Schema as fileSchema, sha256Hex as digest, teamDisplayText as label,
  type ProjectTeamExportPreset as ExportPreset, serializeProjectTeamFile,
} from "../shared/project-team.ts";
import type { HostPaseoApi } from "./paseo-types.ts";

const MAX_ENTRIES = 512;

export type { ProjectTeamFileV1, ProjectTeamMemberV1 } from "../shared/project-team.ts";
export interface ProjectTeamFileRef {
  fileId: string;
  relativePath: string;
  digest: string;
  bytes: number;
  name: string | null;
  memberCount: number;
  status: "valid" | "invalid" | "unsupported";
  issues: string[];
}

const workspaceId = label(256).refine(value => !/nonce|file:\/\/|^(?:\/|\\|[a-z]:[\\/])/i.test(value));

const previewInput = z.strictObject({ workspaceId, fileId: digest, expectedDigest: digest });
const exportInput = z.strictObject({
  workspaceId, presetId: label(64), slug: ProjectTeamSlugSchema,
  expectedDigest: digest.optional(), expectedContentDigest: digest.optional(),
  confirmOverwrite: z.boolean().optional(), includeModelHints: z.boolean().optional(),
});
export type ProjectTeamsListInput = z.infer<typeof projectTeamsListInputSchema>;
export type ProjectTeamPreviewInput = z.infer<typeof previewInput>;
export type ProjectTeamExportInput = z.infer<typeof exportInput>;
export type { ProjectTeamsListOutput, ProjectTeamPreviewOutput, ProjectTeamExportOutput } from "../shared/project-team.ts";

type AvailableModel = z.infer<typeof ProjectTeamModelHintSchema>;
type ModelAvailability = (provider: string, model: string) => boolean;

type Workspace = NonNullable<Awaited<ReturnType<ReturnType<HostPaseoApi["workspaces"]["ref"]>["refresh"]>>>;
export interface ProjectTeamFilePorts {
  serverId: string;
  refreshWorkspace(id: string): Promise<Pick<Workspace, "id" | "projectId" | "projectRootPath"> | null>;
  readPreset(id: string): ExportPreset | null | Promise<ExportPreset | null>;
  isModelAvailable?(provider: string, model: string): boolean;
  readModelAvailability?(root: string): Promise<ModelAvailability | AvailableModel[] | null | undefined>;
  /** The host must atomically check the directory chain, target stamp and digest, and publish these exact bytes. */
  atomicReplace?(request: WriteRequest & { expectedDigest: string; stamp: string }):
    Promise<"OK" | "FILE_CHANGED" | "DIGEST_MISMATCH" | "DIRECTORY_CHANGED" | "WRITE_UNSUPPORTED">;
}

class FileIssue extends Error {}
function fail(code: string): never {
  throw new FileIssue(code);
}

function errorCode(error: unknown) {
  if (error instanceof FileIssue) return error.message;
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "FILE_NOT_FOUND";
  return "FILE_ACCESS_FAILED";
}

function hash(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

/** Copy-only export is independent of workspace access and never serializes private preset instructions. */
export function serializeProjectTeam(
  preset: ExportPreset, includeModelHints = false, isModelAvailable?: ProjectTeamFilePorts["isModelAvailable"],
): string {
  try {
    return serializeProjectTeamFile(preset, includeModelHints, isModelAvailable);
  } catch {
    fail("INVALID_PRESET");
  }
}

function parse(bytes: Buffer) {
  if (!isUtf8(bytes)) fail("INVALID_UTF8");
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    fail("INVALID_JSON");
  }
  if (raw && typeof raw === "object" && "format" in raw
      && (raw.format !== "paseo-team-manager" || !("version" in raw) || raw.version !== 1)) fail("UNSUPPORTED_FORMAT");
  const result = fileSchema.safeParse(raw);
  if (!result.success) fail("INVALID_TEAM_FILE");
  return result.data;
}

interface Directory {
  projectId: string | null;
  root: string;
  path: string;
  identities: (string | null)[];
  signature: string;
}

function identity(info: BigIntStats) {
  if (!info.ino) fail("UNVERIFIED_DIRECTORY");
  return String(info.dev) + ":" + String(info.ino);
}

async function directoryId(path: string): Promise<string | null> {
  try {
    const info = await lstat(path, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) fail("UNSAFE_DIRECTORY");
    return identity(info);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function inspect(ports: ProjectTeamFilePorts, id: string): Promise<Directory> {
  const workspace = await ports.refreshWorkspace(id);
  if (!workspace || workspace.id !== id || !ports.serverId) fail("UNVERIFIED_WORKSPACE");
  const { projectRootPath, projectId } = workspace;
  if (projectId !== null && !workspaceId.safeParse(projectId).success) fail("UNVERIFIED_WORKSPACE");
  if (!projectRootPath || !isAbsolute(projectRootPath)) fail("PROJECT_ROOT_UNAVAILABLE");
  const info = await lstat(projectRootPath, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) fail("UNSAFE_DIRECTORY");
  const root = await realpath(projectRootPath);
  const identities = [await directoryId(root)];
  if (identities[0] !== identity(info)) fail("DIRECTORY_CHANGED");
  let path = root;
  for (const part of [".agents", "teams"]) {
    path = join(path, part);
    identities.push(identities.at(-1) ? await directoryId(path) : null);
  }
  const signature = hash(JSON.stringify([ports.serverId, id, projectId, root, identities]));
  return { projectId, root, path, identities, signature };
}

async function verify(directory: Directory) {
  let path = directory.root;
  for (const [index, part] of ["", ".agents", "teams"].entries()) {
    path = join(path, part);
    if (await directoryId(path) !== directory.identities[index]) fail("DIRECTORY_CHANGED");
    if (!directory.identities[index]) break;
  }
}

function fileStamp(info: BigIntStats) {
  if (!info.isFile() || info.nlink !== 1n) fail("UNSAFE_FILE");
  if (info.size > BigInt(MAX_BYTES)) fail("FILE_TOO_LARGE");
  return [identity(info), info.size, info.ctimeNs, info.mtimeNs].join(":");
}

async function readFileAt(directory: Directory, name: string) {
  await verify(directory);
  const path = join(directory.path, name);
  const info = await lstat(path, { bigint: true });
  const stamp = fileStamp(info);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (fileStamp(await file.stat({ bigint: true })) !== stamp || await realpath(path) !== path) fail("FILE_CHANGED");
    const buffer = Buffer.alloc(Number(info.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== Number(info.size) || fileStamp(await file.stat({ bigint: true })) !== stamp
        || fileStamp(await lstat(path, { bigint: true })) !== stamp) fail("FILE_CHANGED");
    await verify(directory);
    const bytes = buffer.subarray(0, offset);
    return { bytes, stamp, digest: hash(bytes) };
  } finally {
    await file.close();
  }
}

interface WriteRequest {
  root: string;
  identities: (string | null)[];
  name: string;
  json: string;
}

// A separate Node process owns a private cwd, so relative operations stay anchored even on
// Darwin where /dev/fd/N cannot serve as a directory. Only fixed code goes on the command
// line. All host paths, file names and content travel via stdin as data.
function publishInDirectory() {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  function check(condition: boolean, code = "DIRECTORY_CHANGED") {
    if (!condition) throw new Error(code);
  }
  function id(file: string) {
    const info = fs.lstatSync(file, { bigint: true });
    check(info.isDirectory() && !!info.ino);
    return String(info.dev) + ":" + String(info.ino);
  }

  try {
    const input: WriteRequest = JSON.parse(fs.readFileSync(0, "utf8"));
    const { root, identities, name, json } = input;
    const parts = [root, ".agents", "teams"];
    function verifyChain(last: number) {
      let current = root;
      for (let i = 0; i <= last; i++) {
        if (i) current = path.join(current, parts[i]);
        check(id(current) === identities[i]);
      }
      check(id(".") === identities[last] && fs.realpathSync(current) === current);
    }
    for (let i = 0; i < parts.length; i++) {
      if (i) verifyChain(i - 1);
      if (identities[i] === null) {
        check(i > 0);
        fs.mkdirSync(parts[i], { mode: 0o700 });
        identities[i] = id(parts[i]);
      }
      check(id(parts[i]) === identities[i]);
      process.chdir(parts[i]);
      verifyChain(i);
    }
    const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_RDONLY, O_DIRECTORY } = fs.constants;
    let fd: number;
    try {
      fd = fs.openSync(name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("FILE_EXISTS");
      throw error;
    }
    function ownsTarget() {
      const current = fs.lstatSync(name, { bigint: true });
      const opened = fs.fstatSync(fd, { bigint: true });
      return current.dev === opened.dev && current.ino === opened.ino;
    }
    try {
      fs.writeFileSync(fd, json);
      fs.fsyncSync(fd);
      const parent = fs.openSync(".", O_RDONLY | O_DIRECTORY);
      try {
        fs.fsyncSync(parent);
      } finally {
        fs.closeSync(parent);
      }
      verifyChain(2);
      check(ownsTarget() && fs.fstatSync(fd).nlink === 1, "FILE_CHANGED");
    } finally {
      // A name can be replaced between an inode check and cleanup. Only the descriptor is ours.
      fs.closeSync(fd);
    }
    process.stdout.write("OK");
  } catch (error) {
    const code = (error as Error).message;
    process.stdout.write(["DIRECTORY_CHANGED", "FILE_CHANGED", "FILE_EXISTS", "DIGEST_MISMATCH"].includes(code)
      ? code : "WRITE_FAILED");
  }
}

async function publish(request: WriteRequest) {
  if (!["linux", "darwin"].includes(process.platform) || basename(process.execPath) !== "node"
      || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) fail("WRITE_UNSUPPORTED");
  const status = await new Promise<string>(resolve => {
    const child = spawn(process.execPath, ["--input-type=commonjs", "-e", "(" + publishInDirectory.toString() + ")()"], {
      env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000,
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.on("error", () => resolve("WRITE_UNSUPPORTED"));
    child.stdin.on("error", () => {});
    child.on("close", code => resolve(code === 0 ? output : "WRITE_FAILED"));
    child.stdin.end(JSON.stringify(request));
  });
  if (status !== "OK") fail(status || "WRITE_FAILED");
}

interface Discovery {
  signature: string;
  files: Map<string, { name: string; stamp: string }>;
}
const writes = new Map<string, Promise<void>>();

export class ProjectTeamFiles {
  private readonly ports: ProjectTeamFilePorts;
  private readonly discovered = new Map<string, Discovery>();

  constructor(ports: ProjectTeamFilePorts) {
    this.ports = ports;
  }

  private async modelAvailability(directory: Directory, id: string): Promise<{
    available?: ModelAvailability; models?: Map<string, AvailableModel>;
  }> {
    if (!this.ports.readModelAvailability) return { available: this.ports.isModelAvailable };
    let result;
    try {
      result = await this.ports.readModelAvailability(directory.root);
    } catch {
      result = null;
    }
    if ((await inspect(this.ports, id)).signature !== directory.signature) fail("DIRECTORY_CHANGED");
    if (result == null) return {};
    if (typeof result === "function") return { available: result };
    const models = new Map<string, AvailableModel>();
    for (const item of result) {
      const parsed = ProjectTeamModelHintSchema.safeParse(item);
      if (parsed.success) models.set(JSON.stringify([item.provider, item.model]), parsed.data);
    }
    return { models, available: (provider, model) => models.has(JSON.stringify([provider, model])) };
  }

  async list(input: ProjectTeamsListInput): Promise<ProjectTeamsListOutput> {
    try {
      const parsed = projectTeamsListInputSchema.safeParse(input);
      if (!parsed.success) fail("INVALID_INPUT");
      const id = parsed.data.workspaceId;
      const directory = await inspect(this.ports, id);
      const files: ProjectTeamFileRef[] = [];
      const found: Discovery = { signature: directory.signature, files: new Map() };
      let truncated = false;
      if (directory.identities.at(-1)) {
        let inspected = 0;
        for await (const entry of await opendir(directory.path)) {
          if (++inspected > MAX_ENTRIES) {
            truncated = true;
            break;
          }
          const name = entry.name;
          if (!name.endsWith(".team.json") || !isValidProjectTeamSlug(name.slice(0, -10))) continue;
          if (files.length === MAX_FILES) {
            truncated = true;
            break;
          }
          const fileId = hash(JSON.stringify([directory.signature, name]));
          const ref: ProjectTeamFileRef = {
            // An unreadable entry has no usable digest or preview capability.
            fileId, relativePath: relativeDirectory + "/" + name, digest: "", bytes: 0, name: null,
            memberCount: 0, status: "invalid", issues: [],
          };
          try {
            const file = await readFileAt(directory, name);
            ref.digest = file.digest;
            ref.bytes = file.bytes.length;
            found.files.set(fileId, { name, stamp: file.stamp });
            const team = parse(file.bytes);
            ref.status = "valid";
            ref.name = team.name;
            ref.memberCount = team.members.length;
          } catch (error) {
            const code = errorCode(error);
            if (code === "UNSUPPORTED_FORMAT") ref.status = "unsupported";
            ref.issues.push(code);
          }
          files.push(ref);
        }
      }
      const { available, models } = await this.modelAvailability(directory, id);
      const { probeModels } = parsed.data;
      const availableModelsLoaded = !!models || (!!available && probeModels !== undefined);
      // Only the list projection is bounded. Always include verified preset hints first.
      const selected = new Map<string, AvailableModel>();
      for (const hint of probeModels ?? []) {
        if (available?.(hint.provider, hint.model)) selected.set(JSON.stringify([hint.provider, hint.model]), hint);
      }
      if (models) {
        for (const key of [...models.keys()].sort()) {
          if (selected.size >= 512) break;
          selected.set(key, models.get(key)!);
        }
      }
      await verify(directory);
      this.discovered.delete(id);
      if (this.discovered.size >= 128) this.discovered.delete(this.discovered.keys().next().value!);
      this.discovered.set(id, found);
      return { ok: true, projectId: directory.projectId, files, truncated, availableModels: [...selected.values()], availableModelsLoaded };
    } catch (error) {
      return { ok: false, projectId: null, files: [], truncated: false, error: errorCode(error) };
    }
  }

  async preview(input: ProjectTeamPreviewInput): Promise<ProjectTeamPreviewOutput> {
    try {
      const parsed = previewInput.safeParse(input);
      if (!parsed.success) fail("INVALID_INPUT");
      const { workspaceId, fileId, expectedDigest } = parsed.data;
      const discovery = this.discovered.get(workspaceId);
      const ref = discovery?.files.get(fileId);
      if (!discovery || !ref) fail("FILE_NOT_FOUND");
      const directory = await inspect(this.ports, workspaceId);
      if (directory.signature !== discovery.signature) fail("DIRECTORY_CHANGED");
      const { available } = await this.modelAvailability(directory, workspaceId);
      const file = await readFileAt(directory, ref.name);
      if (expectedDigest !== file.digest) fail("DIGEST_MISMATCH");
      if (ref.stamp !== file.stamp) fail("FILE_CHANGED");
      const rawTeam = parse(file.bytes);
      const team = structuredClone(rawTeam);
      const warnings: string[] = [];
      for (const member of team.members) {
        if (resolveFreefallRoleTier(member.roleId) === "operator") warnings.push("DESKTOP_QA_REVIEW_REQUIRED");
        const hint = member.modelHint;
        if (hint && !available?.(hint.provider, hint.model)) {
          delete member.modelHint;
          warnings.push("MODEL_UNAVAILABLE");
        }
      }
      return { ok: true, digest: file.digest, team, rawTeam, warnings: [...new Set(warnings)] };
    } catch (error) {
      return { ok: false, digest: null, team: null, warnings: [], error: errorCode(error) };
    }
  }

  async export(input: ProjectTeamExportInput): Promise<ProjectTeamExportOutput> {
    try {
      const parsed = exportInput.safeParse(input);
      if (!parsed.success) fail("INVALID_INPUT");
      const { workspaceId, presetId, slug, expectedDigest, confirmOverwrite, includeModelHints } = parsed.data;
      if (expectedDigest && !confirmOverwrite) fail("CONFIRMATION_REQUIRED");
      if (confirmOverwrite && !expectedDigest) fail("DIGEST_REQUIRED");
      const directory = await inspect(this.ports, workspaceId);
      const discovery = this.discovered.get(workspaceId);
      if (discovery && discovery.signature !== directory.signature) fail("DIRECTORY_CHANGED");
      const name = slug + ".team.json";
      const { available } = await this.modelAvailability(directory, workspaceId);
      const preset = await this.ports.readPreset(presetId);
      if (!preset || preset.id !== presetId) fail("PRESET_NOT_FOUND");
      const json = serializeProjectTeam(preset, includeModelHints, available);
      const contentDigest = hash(json);
      if (parsed.data.expectedContentDigest && contentDigest !== parsed.data.expectedContentDigest) fail("CONTENT_CHANGED");
      const key = directory.root;
      const previous = writes.get(key);
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      writes.set(key, pending);
      try {
        await previous;
        if ((await inspect(this.ports, workspaceId)).signature !== directory.signature) fail("DIRECTORY_CHANGED");
        const request = { root: directory.root, identities: directory.identities, name, json };
        if (expectedDigest) {
          if (!directory.identities.at(-1)) fail("FILE_NOT_FOUND");
          const file = await readFileAt(directory, name);
          if (file.digest !== expectedDigest) fail("DIGEST_MISMATCH");
          const stamp = file.stamp;
          const observed = discovery?.files.get(hash(JSON.stringify([directory.signature, name])));
          if (observed && observed.stamp !== stamp) fail("FILE_CHANGED");
          if (!this.ports.atomicReplace) fail("WRITE_UNSUPPORTED");
          const status = await this.ports.atomicReplace({ ...request, expectedDigest, stamp });
          if (status !== "OK") fail(status);
        } else {
          if (directory.identities.at(-1)) {
            const target = await lstat(join(directory.path, name)).catch(error => {
              if (errorCode(error) !== "FILE_NOT_FOUND") throw error;
            });
            if (target && (!target.isFile() || target.nlink !== 1)) fail("UNSAFE_FILE");
          }
          await publish(request);
        }

        this.discovered.delete(workspaceId);
        return { ok: true, relativePath: relativeDirectory + "/" + name, digest: contentDigest };
      } finally {
        release();
        if (writes.get(key) === pending) writes.delete(key);
      }
    } catch (error) {
      return { ok: false, relativePath: null, digest: null, error: errorCode(error) };
    }
  }
}
