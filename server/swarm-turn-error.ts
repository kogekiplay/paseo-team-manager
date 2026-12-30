import { STATUS_CODES } from "node:http";
import type { HostPaseoApi } from "./paseo-types.ts";
import { boundedRead } from "./swarm-scope.ts";

export const SWARM_TURN_ERROR_CODES = [
  "upstream_5xx", "upstream_4xx", "upstream_timeout", "quota_exhausted", "stream_disconnected", "provider_error",
] as const;
export type SwarmTurnErrorCode = typeof SWARM_TURN_ERROR_CODES[number];
export interface SwarmTurnErrorContext {
  claimId?: string;
  workerEpoch?: number;
}
export type SwarmTurnErrorProbeResult = SwarmTurnErrorContext & { detected: boolean; code?: SwarmTurnErrorCode };

const MAX_DIAGNOSTIC_LENGTH = 64 * 1024;
const MAX_TURN_PAGES = 4;
const requestError = /^request failed \(code ([45]\d\d)\)(?:\.?$|[:：][ \t]*)/i;
const proxyError = /^(?:acp-proxy failure|upstream circuit open)(?:\.?$|[:：][ \t]*)/i;
const providerError = /^(?:(?:API|Provider|Upstream) Error|(?:\*\*)?Codex System Error(?:\*\*)?)(?:[:：]\s*| (?=[45]\d\d\b)|\r?\n|$)/i;
const systemTitle = /^ {0,3}(?:⚠️?[ \t]*)?(?:\*\*(?:Codex )?System Error\*\*|\[(?:Codex )?System Error\]|(?:Codex )?System Error)[:：]?[ \t]*$/i;
const systemHeader = /^\[(?:Codex )?System Error\]:?\s*/i;
const systemFailure = /^(?:stream disconnected|quota|rate limit|request failed|(?:request )?(?:timeout|timed out))\b/i;
const systemStatus = /^(?:(?:unexpected status|HTTP) )?(?:429|5\d\d)\b/i;
const diagnosticStatus = /^(?:(?:unexpected status|HTTP) )?([45]\d\d)\b\s*[:：]?\s*/i;
const quotaError = /^(?:quota|usage limit|rate limit) (?:exceeded|exhausted|reached)(?:[.:,]|$| for\b)/i;
const creditError = /^(?:insufficient[ _]quota|credit[ _]balance[ _](?:is )?exhausted|too many requests)(?:[.:,]|$)/i;
const usageError = /^(?:you exceeded your current quota|you(?:'ve|’ve| have) hit your usage limit)(?:[.,:]|$)/i;
const timeoutError = /^(?:(?:connect-|request )?timeout|(?:request )?timed out|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)(?:\.?$|[:：][ \t]*)/i;
const upstreamError = /^(?:gateway failure|connection error|request failed|stream disconnected(?: before completion)?)(?:\.?$|[:：][ \t]*)/i;
const networkError = /^(?:network unavailable|error sending request(?: for url \(\S+\))?)\.?$/i;
const socketError = /^(?:(?:connect|read|write|getaddrinfo) )?(?:ECONN[A-Z]+|EAI_AGAIN|ETIMEDOUT)(?: (?:localhost|[\w.-]+\.[\w-]+)(?::\d+)?)?\.?$/i;
const proxyEndpoint = /^(?:connect-timeout|upstream circuit open)[:： ]+(?:localhost|[\w.-]+\.[\w-]+)(?::\d+)?(?: \(circuit open, next probe \+\d+s\)|: \d+ consecutive pre-response failures)?$/i;
const diagnosticField = /^(?:(?:code|status)=(?:[45]\d\d|[A-Z][A-Z_\d]+)|timeout[:=][ \t]*\d+(?:\.\d+)?[ \t]*(?:ms|s)?)$/;
const diagnosticCode = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const providerFailure = /^(?:overloaded|unavailable|[a-z][a-z_\d]*_(?:error|failed|timeout|exceeded|unavailable))$/i;
const exampleHeading = /^(?:(?:example|sample|demo|reproduction|repro)(?:[ \t]+(?:output|error|log|response))?|(?:error|output)[ \t]+(?:example|sample|demo))$/i;
const chineseExampleHeading = /^(?:(?:示例|样例|演示|复现)(?:输出|报错|错误|日志)?|(?:报错|错误|输出)(?:示例|样例|演示))$/;
const reportHeading = /^(?:incident (?:report|review|summary|analysis)|root cause(?: analysis)?|(?:incident )?post[ -]?mortem|(?:troubleshooting|investigation)(?: report)?|(?:(?:diagnostic|error|outage) )?report)$/i;
const chineseReportHeading = /^(?:(?:事故|故障|问题|异常|错误|事件)?(?:复盘|排查|排障|诊断|分析)(?:报告|汇报|记录|总结)?|根因分析|(?:事故|故障|问题)?(?:报告|汇报))$/;
const recoveryMessage = /\b(?:retry (?:succeeded|has succeeded|was successful)|retried successfully|successfully (?:retried|recovered)|(?:recovered|resolved) on retry|has recovered|recovered successfully)\b|重试成功|成功重试|已(?:成功)?恢复|重试后恢复正常/i;
const timeoutFailure = /\b(?:timeout|timed out|ETIMEDOUT|UND_ERR_[A-Z_]*TIMEOUT)\b/i;
const quotaFailure = /\b(?:insufficient[ _]quota|quota[ _-](?:exceeded|exhausted|limit|reached|error)|exceeded(?: [\w-]+){0,4} quota|(?:rate|usage)[ _-]limit(?:[ _-](?:exceeded|exhausted|reached|error))?|credit[ _]balance[ _](?:is )?exhausted|too many requests)\b/i;
const failureModifiers = /(?:(?:an?|the|any)\s+)?/.source +
  /(?:(?:connect(?:ion)?|request|(?:provider|upstream|server|client)(?:-side)?|gateway|actual|real|network)[ -]){0,2}/.source;
const firstFailure = failureModifiers +
  "(?:" + timeoutFailure.source + "|" + quotaFailure.source + "|quota\\b)";
// "Neither ... nor" negates full diagnostics throughout the list. Other
// negations extend across nouns only, unless "nor" renews the negation.
const neitherFailure = String.raw`\bneither\s+${firstFailure}(?:\s*,\s*${firstFailure}){0,4}(?:(?:\s*,\s*|\s+)nor\s+${firstFailure}){1,4}`;
const failureNoun = failureModifiers +
  /\b(?:timeout|quota(?:[ _-](?:limit|error))?|(?:rate|usage)[ _-]limit)\b/.source +
  /(?![ _-](?:exceeded|exhausted|reached|limit|error)\b)/.source;
const commaItem = /\s*,\s*/.source + failureNoun;
const joinedItem = /(?:\s*,\s*|\s+)/.source +
  `(?:or\\s+${failureNoun}|nor\\s+${firstFailure})`;
const negatedFailure = new RegExp(
  neitherFailure + "|" +
  /\b(?:no|not(?:\s+(?:due\s+to|caused\s+by|because\s+of))?|without|nor)\s+/.source +
  `${firstFailure}(?:(?:${commaItem}){0,4}(?:${joinedItem}){1,4})?` +
  "|(?:无|非|不是)(?:超时|配额|限流)",
  "gi",
);
const disabledFailure = /\b(?:timeout|quota|(?:rate|usage)[ _-]limit)"?\s*[:：=]\s*"?(?:false|none|null)\b/gi;
const errorReasons = new Set(Object.entries(STATUS_CODES)
  .filter(([code]) => /^[45]/.test(code))
  .map(([, reason]) => reason?.toLowerCase()));

function quotaPrefix(detail: string) {
  return quotaError.exec(detail) ?? creditError.exec(detail) ?? usageError.exec(detail);
}

interface ProviderDiagnostic {
  httpStatus?: string;
}

function parseDiagnosticPayload(detail: string, hasErrorStatus: boolean): ProviderDiagnostic | null {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(detail);
  } catch {
    return null;
  }
  const entries = [payload];
  if (payload.error && typeof payload.error === "object" && !Array.isArray(payload.error)) {
    entries.push(payload.error as Record<string, unknown>);
  }
  if (entries.some(entry => entry.recovered === true || entry.ok === true || entry.success === true ||
      (typeof entry.message === "string" && recoveryMessage.test(entry.message)))) return null;
  const statuses = entries.flatMap(entry => [entry.status, entry.code])
    .filter(value => typeof value === "string" || typeof value === "number")
    .map(value => String(value).trim());
  if (statuses.some(value => /^2\d\d$/.test(value))) return null;
  const httpStatus = statuses.find(value => /^[45]\d\d$/.test(value));
  if (httpStatus) return { httpStatus };

  // A generic message or type is also common in successful responses. Check
  // each field as plain diagnostic text, without parsing embedded JSON again.
  const fields = entries.flatMap(entry => [entry.error, entry.message, entry.detail, entry.type, entry.code, entry.status]);
  const diagnostic = fields.some(value => {
    if (typeof value !== "string") return false;
    const text = value.trim();
    return !!text && (hasErrorStatus || parseProviderDiagnostic(text, "field"));
  });
  return diagnostic ? {} : null;
}

// Check the whole diagnostic before looking for error codes embedded in its text.
function parseProviderDiagnostic(detail: string, source: "envelope" | "field" = "envelope"): ProviderDiagnostic | null {
  let status: string | undefined;
  // Each colon introduces another diagnostic. Validate the entire remaining suffix.
  while (detail) {
    const http = diagnosticStatus.exec(detail);
    if (!http && (networkError.test(detail) || socketError.test(detail) ||
        proxyEndpoint.test(detail) || diagnosticField.test(detail))) return {};
    const prefix = http ?? requestError.exec(detail) ?? proxyError.exec(detail) ?? timeoutError.exec(detail) ?? upstreamError.exec(detail);
    if (!prefix) break;
    status = prefix[1] ?? status;
    detail = detail.slice(prefix[0].length);
  }
  if (!detail) return {};
  if (detail.startsWith("{")) return source === "envelope" ? parseDiagnosticPayload(detail, !!status) : null;
  const reason = detail.replace(/\.$/, "").toLowerCase();
  if (errorReasons.has(reason)) return !status || reason === STATUS_CODES[Number(status)]?.toLowerCase() ? {} : null;
  const quota = quotaPrefix(detail);
  if (quota) {
    const suffix = detail.slice(quota[0].length);
    if (/ for$/i.test(quota[0])) return /^ [\w.-]+$/.test(suffix) ? {} : null;
    const tail = suffix.trimStart();
    if (!tail || diagnosticCode.test(tail) || /^please retry\.?$/i.test(tail)) return {};
    return source === "envelope" && tail.startsWith("{") ? parseDiagnosticPayload(tail, !!status) : null;
  }
  if (source === "field") return providerFailure.test(detail) ? {} : null;
  return reason === "rate_limit_exceeded" || diagnosticCode.test(detail) ? {} : null;
}

function classifyEnvelope(paragraph: string, hasSystemTitle: boolean): SwarmTurnErrorCode | null {
  // Never classify a prefix that may omit a JSON terminator or a recovery sentence.
  if (paragraph.length > MAX_DIAGNOSTIC_LENGTH) return null;
  const envelope = paragraph.replace(/^ {0,3}(?:⚠️?[ \t]*)?/, "");
  const header = envelope.replace(systemHeader, "");
  const quota = quotaPrefix(header);
  const systemError = envelope !== header && (systemFailure.test(header) || systemStatus.test(header));
  const label = providerError.exec(header);
  const bareObject = !hasSystemTitle && header.startsWith("{");
  if (!bareObject && !quota && !label && !hasSystemTitle && !systemError &&
      !requestError.test(header) && !proxyError.test(header)) return null;
  const detail = label ? header.slice(label[0].length) : header;
  const diagnostic = parseProviderDiagnostic(detail);
  if (!diagnostic || (bareObject && !diagnostic.httpStatus)) return null;
  if (quota) return "quota_exhausted";

  // Only affirmative diagnostics can refine a structured status. Keep other
  // failures in the same message, e.g. "no timeout; quota exceeded".
  const failures = header.replace(negatedFailure, " ").replace(disabledFailure, " ");
  if (timeoutFailure.test(failures)) return "upstream_timeout";
  const rateLimited = diagnostic.httpStatus ? diagnostic.httpStatus === "429" : /\b429\b/.test(header);
  if (rateLimited || quotaFailure.test(failures)) return "quota_exhausted";
  const status = diagnostic.httpStatus ?? /\b([45]\d\d)\b/.exec(header)?.[1];
  if (status) return status.startsWith("5") ? "upstream_5xx" : "upstream_4xx";
  if (/\bstream disconnected\b/i.test(header)) return "stream_disconnected";
  return "provider_error";
}

// Keep a terminal object together across blank lines. Scan only the bounded
// tail, then let JSON.parse validate the complete object once.
function terminalObjectStart(body: string): number {
  if (!body.endsWith("}")) return body.length;
  const limit = Math.max(0, body.length - MAX_DIAGNOSTIC_LENGTH);
  let depth = 0;
  let quoted = false;
  for (let i = body.length - 1; i >= limit; i--) {
    if (body[i] === '"') {
      let escapes = 0;
      while (i - escapes > limit && body[i - escapes - 1] === "\\") escapes++;
      if (escapes % 2 === 0) quoted = !quoted;
    } else if (!quoted && body[i] === "}") {
      depth++;
    } else if (!quoted && body[i] === "{") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return body.length;
}

function headingDelimiterRun(text: string, start: number, len: number) {
  const delimiter = text[start];
  const before = text[start - 1] ?? " ";
  const after = text[start + len] ?? " ";
  const beforePunctuation = /[\p{P}\p{S}]/u.test(before);
  const afterPunctuation = /[\p{P}\p{S}]/u.test(after);
  const leftFlanking = /\S/.test(after) && (!afterPunctuation || /\s/.test(before) || beforePunctuation);
  const rightFlanking = /\S/.test(before) && (!beforePunctuation || /\s/.test(after) || afterPunctuation);
  return {
    start, len, origLen: len, delimiter,
    canOpen: leftFlanking && (delimiter === "*" || !rightFlanking || beforePunctuation),
    canClose: rightFlanking && (delimiter === "*" || !leftFlanking || afterPunctuation),
  };
}

function stripHeadingEmphasis(title: string) {
  const text = title.replace(/`([^`\r\n]+)`/g, "$1");
  if (!/[*_]/.test(text)) return text;
  const result = text.split("");
  const openers: ReturnType<typeof headingDelimiterRun>[] = [];
  // Remember failed searches by delimiter, flanking and length modulo three.
  // Runs below that boundary cannot match a later closer of the same kind.
  const lowerBounds = new Map<string, number>();
  for (const match of text.matchAll(/\*+|_+/g)) {
    const closer = headingDelimiterRun(text, match.index, match[0].length);
    const kind = closer.delimiter + (closer.origLen % 3) + closer.canOpen;
    const lowerBound = lowerBounds.get(kind) ?? 0;
    let index = openers.length - 1;
    while (closer.canClose && closer.len > 0) {
      const opener = openers[index];
      if (!opener || opener.start < lowerBound) {
        lowerBounds.set(kind, closer.start);
        break;
      }
      // CommonMark's rule of three uses the original lengths even after a partial match.
      const blocked = (opener.canClose || closer.canOpen) && (opener.origLen + closer.origLen) % 3 === 0 &&
        (opener.origLen % 3 !== 0 || closer.origLen % 3 !== 0);
      if (opener.delimiter !== closer.delimiter || blocked) {
        index--;
        continue;
      }
      const use = opener.len >= 2 && closer.len >= 2 ? 2 : 1;
      opener.len -= use;
      closer.len -= use;
      result.fill("", opener.start + opener.len, opener.start + opener.len + use);
      result.fill("", closer.start, closer.start + use);
      closer.start += use;
      // Unmatched inner runs stay literal and cannot cross this span.
      openers.length = index + (opener.len > 0 ? 1 : 0);
      index = openers.length - 1;
    }
    if (closer.len > 0 && closer.canOpen) openers.push(closer);
  }
  return result.join("");
}

function parseHeading(line: string) {
  // Even a long heading can close a section. Inspect only its prefix and suffix.
  const markdown = /^ {0,3}(#{1,6})[ \t](?=.)/.exec(line);
  const level = markdown?.[1].length;
  if (line.length > 256) {
    return { level, title: "", hasColon: line.endsWith(":") || line.endsWith("：") };
  }
  let title = markdown ? line.slice(markdown[0].length).trim().replace(/[ \t]#+$/, "").trimEnd() : line.trim();
  const outerColon = /[:：]$/.test(title);
  // Keep closed fences intact when parsing the full preceding paragraph.
  if (title.includes("\n")) return { level, title, hasColon: outerColon };
  if (outerColon) title = title.slice(0, -1);
  title = stripHeadingEmphasis(title).replace(/\s+/g, " ").trim();
  const innerColon = /[:：]$/.test(title);
  if (innerColon) title = title.slice(0, -1).trimEnd();
  return { level, title, hasColon: outerColon || innerColon };
}

function isExampleHeading(title: string) {
  return exampleHeading.test(title) || chineseExampleHeading.test(title);
}

export function classifyAssistantTurnError(text: string): SwarmTurnErrorCode | null {
  if (typeof text !== "string") return null;
  const body = text.trimEnd().replace(/^(?:[ \t]*\r?\n)+/, "");
  const objectStart = terminalObjectStart(body);
  const paragraphs = body.slice(0, objectStart).split(/\r?\n(?:[ \t]*\r?\n)+/);

  // A separate system title and its diagnostic form one terminal error in projected output.
  const last = (paragraphs.pop() ?? "") + body.slice(objectStart);
  const hasSystemTitle = systemTitle.test(paragraphs.at(-1) ?? "");
  if (hasSystemTitle) paragraphs.pop();
  const code = classifyEnvelope(last, hasSystemTitle);
  const previous = paragraphs.at(-1);
  if (!code || !previous) return code;

  // Reports and Markdown examples can span several paragraphs of historical output.
  // Only headings outside a fenced example describe the enclosing message.
  let fence: string | undefined;
  let suppressedLevel: number | null = null;
  let closingHeading: string | undefined;
  for (const line of paragraphs.join("\n").split(/\r?\n/)) {
    closingHeading = undefined;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    } else if (!fence && line) {
      const { level, title } = parseHeading(line);
      if (reportHeading.test(title) || chineseReportHeading.test(title) ||
          (level !== undefined && isExampleHeading(title))) {
        // A plain report title lasts until any Markdown heading. Nested headings
        // cannot shorten the enclosing section's scope.
        suppressedLevel = Math.min(suppressedLevel ?? 7, level ?? 7);
      } else if (level !== undefined && suppressedLevel !== null && level <= suppressedLevel) {
        suppressedLevel = null;
        // A colon on the heading closing this section is not an example marker.
        closingHeading = title;
      }
    }
  }
  if (fence || suppressedLevel !== null) return null;
  if (closingHeading !== undefined) return code;
  const { title, hasColon } = parseHeading(previous);
  if (hasColon || isExampleHeading(title)) return null;
  return code;
}

interface SwarmTurnProbe extends SwarmTurnErrorContext {
  /** Revalidate the captured assignment across the asynchronous timeline read. */
  isCurrent?: () => boolean;
  paseo: HostPaseoApi;
  agentId: string;
  serverId: string;
  turnId?: string | null;
  turnStartedAtMs?: number | null;
  signal?: AbortSignal;
  timeoutMs?: number;
}

type TimelineCursor = { epoch: string; seq: number };
type Timeline = ReturnType<HostPaseoApi["agents"]["ref"]>["timeline"];

function cursorBeforeTurn(page: Awaited<ReturnType<Timeline["refetch"]>>, turnId: string) {
  const { entries, epoch } = page;
  const first = entries.findIndex(entry => entry.turnId === turnId);
  // If this page starts inside the turn, its first sequence is not a safe anchor.
  if (page.hasOlder && !entries.some((entry, index) => entry.turnId != null && (first < 0 || index < first))) return;
  if (first < 0) return page.endCursor ?? (!entries.length && { epoch, seq: page.window?.maxSeq ?? 0 });
  const seq = entries[first].seqStart - 1;
  if (seq >= 0) return { epoch, seq };
}

interface SwarmTurnOutput {
  turn: "matched" | "different" | "unavailable";
  userMessage?: boolean;
  code?: SwarmTurnErrorCode;
  endCursor?: TimelineCursor;
}

// turn.before can run before the host records the prompt. Keep just the
// origin or a cursor from which to read the start of this turn later.
export async function captureSwarmTurnOrigin(input: SwarmTurnProbe) {
  const probe = { ...input, findUserMessage: true, captureOrigin: true, timeoutMs: 500 };
  const start = await inspectSwarmTurnOutput(probe);
  if (start.turn !== "unavailable" || start.endCursor) return start;
  return inspectSwarmTurnOutput(probe);
}

// Read the prompt and the final output from the same tail. A short turn normally
// takes one read. Plugin-only pages and split turns share a deadline and page cap.
export async function inspectSwarmTurnOutput(input: SwarmTurnProbe & {
  findUserMessage?: boolean;
  captureOrigin?: boolean;
  originCursor?: TimelineCursor;
  /** A cold resident callback must prove that the entire turn belongs to its current claim. */
  claimedAtMs?: number;
}): Promise<SwarmTurnOutput> {
  const { paseo, agentId, serverId, turnId, turnStartedAtMs, signal, timeoutMs = 1_500 } = input;
  const none: SwarmTurnOutput = { turn: "unavailable" };
  const output: SwarmTurnOutput = { turn: "unavailable" };
  try {
    const { claimId, workerEpoch } = input;
    if (!agentId.trim() || !serverId.trim() || signal?.aborted || input.isCurrent?.() === false) return none;
    if (claimId !== undefined && (!claimId.trim() || claimId !== claimId.trim())) return none;
    if (workerEpoch !== undefined && (!Number.isSafeInteger(workerEpoch) || workerEpoch <= 0)) return none;
    if (turnId == null && turnStartedAtMs == null) return none;
    if (turnId != null && !turnId.trim()) return none;
    if (turnStartedAtMs != null && !Number.isFinite(turnStartedAtMs)) return none;
    const ref = paseo.agents.ref(agentId);
    if (ref.address.serverId !== serverId) return none;
    const deadline = Date.now() + timeoutMs;
    const verifyClaim = input.claimedAtMs !== undefined;
    // After a reload there is no saved cursor to revisit the prompt. Use the
    // full first page when looking for an origin or a claim boundary.
    const needStart = verifyClaim || (input.findUserMessage && !input.originCursor);
    let page = await boundedRead(() => ref.timeline.refetch({
      direction: "tail", limit: needStart ? 200 : 8, projection: "canonical",
    }), signal, timeoutMs);
    const { epoch, projection } = page;
    if (projection !== "canonical" && projection !== "projected") return none;
    const findUser = input.findUserMessage && turnId != null;
    // Only an explicit matching turn ID can disambiguate overlapping clock ranges.
    const earliest = turnStartedAtMs == null ? null : turnStartedAtMs - (turnId == null ? 0 : 1_000);
    let beforeSeq = Infinity;
    let targetTurn = turnId;
    let lastOutputSeq = -1;
    let tailSeq = projection === "projected" ? page.endCursor?.seq : undefined;
    for (let reads = 1; ; reads++) {
      if (input.isCurrent?.() === false || ref.address.serverId !== serverId || page.agentId !== agentId) return none;
      if (page.error || page.projection !== projection || page.epoch !== epoch || page.staleCursor || page.gap || page.reset ||
          !Array.isArray(page.entries)) return verifyClaim ? none : output;
      const activeTurn = page.agent?.activeTurn?.turnId;
      if (reads === 1 && (page.hasNewer || (turnId && activeTurn && activeTurn !== turnId))) return { turn: "different" };
      if (input.captureOrigin && findUser && epoch) {
        const cursor = cursorBeforeTurn(page, turnId);
        if (cursor && cursor.epoch === epoch && Number.isSafeInteger(cursor.seq) && cursor.seq >= 0) {
          output.endCursor = { epoch, seq: cursor.seq };
        }
      }
      for (let i = page.entries.length - 1; i >= 0; i--) {
        const entry = page.entries[i];
        const item = entry.item;
        const plugin = entry.turnId == null && item.type === "plugin";
        const ignored = plugin || ["notification", "turn_completed"].includes(item.type);
        if (ignored && tailSeq !== undefined && entry.seqEnd === tailSeq) tailSeq--;
        if (plugin) continue;
        if (output.turn !== "matched" && turnId == null) targetTurn = entry.turnId;
        if (entry.turnId !== targetTurn) {
          if (output.turn !== "matched") output.turn = "different";
          return output;
        }
        if (input.claimedAtMs !== undefined) {
          const time = Date.parse(entry.timestamp);
          if (!Number.isFinite(time) || time < input.claimedAtMs) return none;
        }
        output.turn = "matched";
        if (findUser && item.type === "user_message") output.userMessage = true;
        if (ignored) continue;
        // Projected rows stay at their first sequence even when a later chunk
        // or tool update finishes after another row. Only the last output counts.
        const seq = entry.seqEnd ?? entry.seqStart ?? Infinity;
        if (seq <= lastOutputSeq) continue;
        lastOutputSeq = seq;
        output.code = item.type === "assistant_message" && (earliest == null || Date.parse(entry.timestamp) >= earliest)
          ? classifyAssistantTurnError(item.text) ?? undefined : undefined;
      }
      if (input.captureOrigin) return output;
      // An update at the tail can belong to a row anchored on the previous page.
      if (!verifyClaim && lastOutputSeq >= (tailSeq ?? 0) && (!findUser || output.userMessage)) return output;
      const cursor = page.startCursor;
      if (reads >= MAX_TURN_PAGES || !page.hasOlder || !page.entries.length || !cursor || cursor.epoch !== epoch ||
          !Number.isSafeInteger(cursor.seq) || cursor.seq >= beforeSeq) break;
      beforeSeq = cursor.seq;
      page = await boundedRead(() => ref.timeline.refetch({
        direction: "before", cursor, limit: 200, projection,
      }), signal, deadline - Date.now());
    }
    if (verifyClaim && page.hasOlder) return none;
    // A large turn can push its prompt out of even the bounded backward scan.
    const cursor = input.originCursor;
    if (findUser && output.turn === "matched" && page.hasOlder && cursor && cursor.epoch === epoch) {
      const first = await boundedRead(() => ref.timeline.refetch({
        direction: "after", cursor, limit: 200, projection,
      }), signal, deadline - Date.now());
      if (input.isCurrent?.() === false || ref.address.serverId !== serverId || first.agentId !== agentId) return none;
      if (first.error || first.projection !== projection || first.epoch !== epoch || first.staleCursor ||
          first.reset || first.gap) return output;
      for (const entry of first.entries) {
        // An after page can replay an updated row anchored before the cursor.
        if (entry.seqStart <= cursor.seq) continue;
        if (entry.turnId == null && entry.item.type === "plugin") continue;
        if (entry.turnId !== turnId) break;
        if (entry.item.type === "user_message") return { ...output, userMessage: true };
      }
    }
  } catch {
    // Host reads are best-effort. Neither the timeline nor error details leave the probe.
    if (input.claimedAtMs !== undefined) return none;
  }
  return output;
}

export async function detectSwarmTurnErrorOutput(input: SwarmTurnProbe): Promise<SwarmTurnErrorProbeResult> {
  const { claimId, workerEpoch } = input;
  const { code } = await inspectSwarmTurnOutput(input);
  return code ? { detected: true, code, ...(claimId && { claimId }), ...(workerEpoch && { workerEpoch }) } : { detected: false };
}
