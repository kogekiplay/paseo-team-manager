import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostPaseoApi } from "../paseo-types.ts";
import {
  captureSwarmTurnOrigin, classifyAssistantTurnError, detectSwarmTurnErrorOutput, inspectSwarmTurnOutput,
  SWARM_TURN_ERROR_CODES, type SwarmTurnErrorCode,
} from "../swarm-turn-error.ts";

// 4c028d5e emitted this as assistant text. Substitute the host and private diagnostic data.
const proxyFailure = "⚠ request failed (code 503): " + JSON.stringify({
  error: "acp-proxy failure: connect-timeout upstream.invalid (circuit open, next probe +27s)",
  detail: "Error: upstream circuit open: upstream.invalid: 3 consecutive pre-response failures " +
    "since 2026-12-28T17:39:34.726Z · last failure connect-timeout " +
    "(kind=connect-timeout code=UND_ERR_CONNECT_TIMEOUT message=fetch failed) PRIVATE_DIAGNOSTIC",
});

const turn = { agentId: "worker", serverId: "local", turnId: "current" };
const started = Date.parse("2026-12-28T17:40:10.000Z");
const undetected = { detected: false };

function assistant(text: unknown, turnId = turn.turnId, atMs = started) {
  return { turnId, timestamp: new Date(atMs).toISOString(), item: { type: "assistant_message", text } };
}

function host(refetch: (request: unknown) => unknown, address = { serverId: turn.serverId }) {
  return {
    agents: {
      ref(id: string) {
        assert.equal(id, turn.agentId);
        return { address, timeline: { refetch } };
      },
    },
  } as unknown as HostPaseoApi;
}

function page(...entries: unknown[]) {
  return { agentId: turn.agentId, projection: "projected", entries };
}

test("4c028d5e: classify the embedded upstream timeout and return only the fixed result", async () => {
  const requests: unknown[] = [];
  const paseo = host(async request => {
    requests.push(request);
    return page(assistant(proxyFailure), { turnId: turn.turnId, item: { type: "turn_completed" } });
  });
  const result = await detectSwarmTurnErrorOutput({ paseo, ...turn });
  assert.deepEqual(result, { detected: true, code: "upstream_timeout" });
  assert.deepEqual(requests, [{ direction: "tail", limit: 8, projection: "canonical" }]);
});

test("fatal envelopes yield only the contracted error codes", () => {
  const cases: Record<SwarmTurnErrorCode, string[]> = {
    upstream_5xx: [
      "⚠️ request failed (code 503): PRIVATE_DIAGNOSTIC",
      "request failed (code 500)", "API Error: 502 Bad Gateway", "[System Error] HTTP 503",
      "API Error 503", "API Error: 503 Service Unavailable", 'API Error: 503 {"error":"overloaded"}',
      "Upstream Error: 504 Gateway failure", "[System Error] unexpected status 503 Service Unavailable",
    ],
    upstream_4xx: [
      "request failed (code 401): PRIVATE_DIAGNOSTIC", "Provider Error: 403 Forbidden",
    ],
    upstream_timeout: [
      "acp-proxy failure: connect-timeout", "[System Error] timeout",
      "⚠ [System Error] request timed out", "Upstream Error: ETIMEDOUT",
      "API Error: 503 connect-timeout", 'request failed (code 503): {\n  "error": "timeout"\n}',
    ],
    quota_exhausted: [
      "You've hit your usage limit. PRIVATE_DIAGNOSTIC", "You exceeded your current quota, please retry.",
      "Quota exhausted", "Quota exceeded. PRIVATE_DIAGNOSTIC", "Insufficient quota.", "Credit balance exhausted", "Usage limit reached.",
      "Rate limit reached for PRIVATE_MODEL", "⚠ request failed (code 429): PRIVATE_DIAGNOSTIC",
      "[System Error] quota exceeded", "[System Error]: rate limit exceeded",
      "[System Error] unexpected status 429 Too Many Requests",
      "API Error: 400 insufficient_quota", "Provider Error: 429 Too Many Requests",
    ],
    stream_disconnected: [
      "⚠ [System Error] stream disconnected before completion: PRIVATE_DIAGNOSTIC",
      "Codex System Error: stream disconnected before completion",
    ],
    provider_error: [
      "upstream circuit open: PRIVATE_DIAGNOSTIC", "acp-proxy failure: network unavailable",
      "[System Error] request failed", "Provider Error: PRIVATE_DIAGNOSTIC",
      "**Codex System Error**\n\nPRIVATE_DIAGNOSTIC",
    ],
  };
  assert.deepEqual(Object.keys(cases), SWARM_TURN_ERROR_CODES);
  for (const code of SWARM_TURN_ERROR_CODES) {
    for (const message of cases[code]) assert.equal(classifyAssistantTurnError(message), code, message);
  }
});

test("projected output can end in a separate provider error paragraph", async () => {
  const text = 'Checking logs.\r\n\r\n```txt\n503\n```\r\n  \r\n  ⚠ request failed (code 503): {"error":"overloaded"}\r\n';
  const paseo = host(async () => ({ ...page(assistant(text)), projection: "projected" }));
  assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), { detected: true, code: "upstream_5xx" });
});

test("provider headers require a diagnostic, even when a report mentions a failure code", () => {
  for (const text of [
    "API Error: 先遇到 503，后重试成功。",
    "检查完成。\n\nProvider Error：最初返回 503，现已恢复。",
    "Upstream Error: the first request got HTTP 503 but the retry succeeded.",
    "API Error: the issue has been fixed.",
    "Provider Error: timeout handling is covered by tests.",
    "API Error: quota exceeded. Retried successfully.",
    "Upstream Error: too many requests. Retried successfully.",
    "Provider Error: 403 Bad Gateway",
    "API Error: 503: retry succeeded.",
    "Upstream Error: {the 503 was transient}",
    'API Error: 503 {"error":"overloaded"}\nRetry succeeded.',
  ]) assert.equal(classifyAssistantTurnError(text), null, text);

  assert.equal(classifyAssistantTurnError("API Error"), "provider_error");
  assert.equal(classifyAssistantTurnError("API Error: Bad Gateway"), "provider_error");
  assert.equal(classifyAssistantTurnError('API Error: {"error":{"status":503}}'), "upstream_5xx");
  assert.equal(classifyAssistantTurnError('Provider Error: {\n  "error": "overloaded"\n}'), "provider_error");
  assert.equal(classifyAssistantTurnError("Upstream Error: request timed out"), "upstream_timeout");
  assert.equal(classifyAssistantTurnError("API Error: stream disconnected before completion: error sending request"), "stream_disconnected");
});

test("recovered failures and explanatory suffixes are not terminal diagnostics", () => {
  const reports = [
    "API Error: 503 request failed: the retry succeeded.",
    "Codex System Error: initial status was 503, then the retry succeeded.",
    "Codex System Error: request failed (code 503): the retry succeeded.",
    "[System Error] stream disconnected before completion: the retry succeeded.",
    "**Codex System Error**\n\ntimeout: the retry succeeded.",
    "Provider Error: timeout：重试成功。",
    "Upstream Error: gateway failure: the retry succeeded.",
    "API Error: 503 request failed: quota exceeded: the retry succeeded.",
    "[System Error] quota exceeded for API calls but the retry succeeded.",
    "API Error: 503 request failed: HTTP 503 Service Unavailable, retry succeeded.",
    "acp-proxy failure: resolved on retry.",
    "upstream circuit open: the retry succeeded.",
    "request failed (code 503): {invalid}",
    'request failed (code 503): {"recovered":true}',
    'request failed (code 503): {"error":"transient"}\nRetry succeeded.',
  ];
  assert.deepEqual(reports.filter(text => classifyAssistantTurnError(text) !== null), []);
});

test("bare quota diagnostics must end before any recovery narrative", () => {
  for (const text of [
    "Quota exceeded. The retry succeeded.",
    "Quota exceeded: 已恢复。",
    "Usage limit reached.\nRetry succeeded.",
    "Too many requests, recovered on retry.",
    "Rate limit reached for model. The retry succeeded.",
    "You've hit your usage limit. The retry succeeded.",
  ]) assert.equal(classifyAssistantTurnError(text), null, text);
  assert.equal(classifyAssistantTurnError("Quota exceeded."), "quota_exhausted");
  assert.equal(classifyAssistantTurnError('Quota exceeded: {"error":"insufficient_quota"}'), "quota_exhausted");
});

test("provider JSON needs an error status or diagnostic and rejects successful HTTP responses", () => {
  for (const payload of [
    { status: 200, message: "The retry succeeded." },
    { code: 204, message: "HTTP 503" },
    { status: "200", error: { status: 503 } },
    { error: { code: 201, message: "Service Unavailable" } },
    { message: "The retry succeeded." },
    { message: "Quota exceeded. The retry succeeded." },
    { code: "RETRY_SUCCEEDED" },
    { status: "ok", message: "The earlier 503 was transient." },
    { error: null, message: "Done" },
    { type: "response", detail: "已成功恢复" },
  ]) {
    for (const label of ["Codex System Error:", "API Error:"]) {
      const text = label + " " + JSON.stringify(payload);
      assert.equal(classifyAssistantTurnError(text), null, text);
    }
  }
  assert.equal(classifyAssistantTurnError('API Error: {"message":"HTTP 503 Service Unavailable"}'), "upstream_5xx");
  assert.equal(classifyAssistantTurnError('API Error: {"error":{"code":"rate_limit_exceeded"}}'), "quota_exhausted");
});

test("explicit recovery flags and successful retries override JSON error statuses", () => {
  for (const payload of [
    { status: 503, recovered: true, message: "The retry succeeded." },
    { status: 503, recovered: true },
    { code: 503, ok: true },
    { success: true, error: { status: 503 } },
    { error: { status: 503, success: true } },
    { status: 503, message: "The retry succeeded." },
    { error: { code: 503, message: "Retried successfully." } },
    { status: 503, message: "上游请求失败，重试成功。" },
  ]) {
    const text = "API Error: " + JSON.stringify(payload);
    assert.equal(classifyAssistantTurnError(text), null, text);
  }
  assert.equal(classifyAssistantTurnError('API Error: {"status":503,"recovered":false,"message":"Retry failed."}'), "upstream_5xx");
});

test("structured status and code precede incidental numbers in a JSON message", () => {
  for (const [payload, code] of [
    ['{"message":"request 404","status":503}', "upstream_5xx"],
    ['{"message":"request 404","code":503}', "upstream_5xx"],
    ['{"error":{"message":"request 429","status":503}}', "upstream_5xx"],
    ['{"message":"request 503","error":{"code":404}}', "upstream_4xx"],
    ['{"message":"request 503","status":429}', "quota_exhausted"],
  ]) {
    assert.equal(classifyAssistantTurnError("API Error: " + payload), code, payload);
    assert.equal(classifyAssistantTurnError(payload), code, payload);
  }
  assert.equal(classifyAssistantTurnError('{"message":"HTTP 503 Service Unavailable"}'), null);
});

test("negated failures and incidental quota mentions preserve a structured HTTP status", () => {
  for (const message of [
    "request 404; no timeout", "request 404; not a quota error", "neither timeout nor quota",
    "timeout: false; not a rate limit", "quota: none", "without any request timeout",
    "no connection timed out", "no quota exceeded", "not a usage limit", "not too many requests",
    "no rate_limit_exceeded", "NOT an insufficient_quota error", "quota remaining: 10",
    "not a real timeout", "no upstream request timeout", "no quota_exceeded",
    "无超时，非超时，不是超时，非配额，无配额，不是配额，非限流",
  ]) {
    for (const prefix of ["", "API Error: "]) {
      const text = prefix + JSON.stringify({ status: 503, message });
      assert.equal(classifyAssistantTurnError(text), "upstream_5xx", text);
    }
  }
  assert.equal(classifyAssistantTurnError('{"status":403,"timeout":false,"quota":"none"}'), "upstream_4xx");
  assert.equal(classifyAssistantTurnError('{"error":{"code":429,"message":"no timeout"}}'), "quota_exhausted");
});

test("causal and shared negations preserve a structured 503", () => {
  for (const message of [
    "not due to a timeout", "not caused by a timeout", "not caused by an upstream request timeout",
    "not due to a provider timeout", "not caused by an upstream timeout",
    "not due to a provider-side timeout", "not caused by an upstream-side request timeout",
    "without a server-side timeout or a client-side rate limit",
    "no timeout or rate limit", "without timeout or quota", "without a timeout or a quota error",
    "no quota or timeout", "not due to a rate limit or a connection timeout",
    "no timeout or a provider rate limit", "no timeout, quota, or rate limit",
    "without timeout, quota, or rate limit", "no provider rate limit, quota or an upstream timeout",
    "neither timeout nor quota error", "no timeout, quota limit, or a provider-side usage limit",
  ]) {
    const payload = JSON.stringify({ status: 503, message });
    assert.equal(classifyAssistantTurnError(payload), "upstream_5xx", message);
    assert.equal(classifyAssistantTurnError("API Error: " + payload), "upstream_5xx", message);
  }
});

test("nor explicitly negates full diagnostics while or shares up to four nouns", () => {
  for (const message of [
    "neither a timeout nor insufficient quota", "neither timeout nor ETIMEDOUT",
    "neither timeout, quota, nor insufficient_quota", "nor ETIMEDOUT",
    "no timeout nor credit_balance_exhausted", "no quota nor timed out",
    "neither timeout, rate limit, nor insufficient_quota",
    "neither timeout, rate limit exceeded, nor quota",
    "neither rate limit exceeded nor insufficient quota",
    "neither usage_limit_exhausted, rate-limit-reached, nor usage limit error",
    "neither timeout, insufficient quota, nor rate limit",
    "neither timeout, ETIMEDOUT, nor rate limit",
    "neither timeout, insufficient quota, ETIMEDOUT nor rate limit nor quota exceeded",
  ]) {
    const payload = JSON.stringify({ status: 503, message });
    for (const prefix of ["", "API Error: "]) {
      assert.equal(classifyAssistantTurnError(prefix + payload), "upstream_5xx", message);
    }
  }
  for (const label of ["", "API Error: "]) {
    const message = "no quota" + " or timeout".repeat(4);
    assert.equal(classifyAssistantTurnError(label + JSON.stringify({ status: 503, message })), "upstream_5xx");
    const fifth = JSON.stringify({ status: 503, message: message + " or timeout" });
    assert.equal(classifyAssistantTurnError(label + fifth), "upstream_timeout");
  }
});

test("specific positive failures still override a generic status after negation filtering", () => {
  for (const message of [
    "quota exceeded", "quota exhausted", "quota limit", "quota reached", "you exceeded your current quota",
    "rate_limit", "usage limit", "credit_balance_exhausted", "too many requests", "insufficient_quota",
    "no timeout; quota exceeded", "not caused by a timeout; insufficient_quota",
    "no timeout, quota exceeded", "no timeout, quota, or rate limit; insufficient_quota",
    "no timeout, rate limit exceeded", "no timeout, exceeded your current quota, and insufficient_quota",
    "no timeout and insufficient_quota", "no timeout and rate limit",
    "no timeout, exceeded your current quota, or rate limit", "no timeout or insufficient_quota",
    "no timeout or credit_balance_exhausted", "no timeout or too many requests",
    "no timeout or quota exceeded", "no timeout or rate limit reached",
  ]) {
    const payload = JSON.stringify({ status: 503, message });
    for (const prefix of ["", "API Error: "]) {
      assert.equal(classifyAssistantTurnError(prefix + payload), "quota_exhausted", message);
    }
  }
  for (const message of [
    "not a quota error; request timed out", "timeout; no quota issue", "no quota, request timed out",
    "no quota or request timed out", "no quota or timed out",
  ]) {
    const payload = JSON.stringify({ status: 503, message });
    for (const prefix of ["", "API Error: "]) {
      assert.equal(classifyAssistantTurnError(prefix + payload), "upstream_timeout", message);
    }
  }
  const mixed = JSON.stringify({ status: 503, message: "no timeout or rate limit", error: "connect-timeout" });
  assert.equal(classifyAssistantTurnError(mixed), "upstream_timeout");
});

test("a 64 KiB diagnostic keeps real failures after repeated negations", () => {
  const prefix = 'API Error: {"status":503,"message":"';
  const repeated = "no timeout; not a rate limit; not due to a provider-side timeout; without timeout, quota, or rate limit; " +
    "neither timeout nor ETIMEDOUT; neither timeout, quota, nor insufficient_quota; " +
    "neither timeout, insufficient quota, nor rate limit; neither timeout, ETIMEDOUT, nor rate limit; " +
    "neither timeout, rate limit exceeded, nor quota; neither rate limit exceeded nor insufficient quota; ";
  for (const [tail, code] of [["", "upstream_5xx"], ["connect-timeout", "upstream_timeout"]] as const) {
    const size = 64 * 1024 - prefix.length - tail.length - 2;
    const text = prefix + repeated.repeat(Math.floor(size / repeated.length)).padEnd(size) + tail + '"}';
    assert.equal(classifyAssistantTurnError(text), code);
  }
});

test("shared negations stop after four comma items even in a 64 KiB list", () => {
  const prefix = '{"status":503,"message":"without timeout';
  const item = ", quota";
  for (const label of ["", "API Error: "]) {
    assert.equal(classifyAssistantTurnError(label + prefix + item.repeat(4) + ', or rate limit"}'), "upstream_5xx");
    assert.equal(classifyAssistantTurnError(label + prefix + item.repeat(5) + ', or rate limit"}'), "quota_exhausted");
  }
  for (const tail of [", or rate limit", ", quota exceeded"]) {
    const size = 64 * 1024 - prefix.length - tail.length - 2;
    const text = prefix + item.repeat(Math.floor(size / item.length)).padEnd(size) + tail + '"}';
    assert.equal(classifyAssistantTurnError(text), "quota_exhausted");
  }
});

test("blank lines inside a terminal JSON object preserve the complete diagnostic", () => {
  for (const newline of ["\n\n", "\r\n \r\n"]) {
    const payload = '{"message":"request 404",' + newline + '"error":{"detail":"} \\" {",' + newline + '"status":503}}';
    for (const prefix of ["", "API Error: ", "request failed (code 503): ", "**System Error**\n\n"]) {
      const text = prefix + payload;
      assert.equal(classifyAssistantTurnError(text), "upstream_5xx", text);
      assert.equal(classifyAssistantTurnError("Checking logs.\n\n" + text), "upstream_5xx");
      assert.equal(classifyAssistantTurnError("Example output\n\n" + text), null);
      assert.equal(classifyAssistantTurnError(text + "\nRetry succeeded."), null);
      assert.equal(classifyAssistantTurnError(text.slice(0, -1)), null);
    }
  }
});

test("a 64 KiB chain of provider prefixes must validate the final diagnostic", () => {
  const prefix = "API Error: ";
  const repeated = "request failed: ";
  for (const [tail, expected] of [["503 Service Unavailable", "upstream_5xx"], ["The retry succeeded.", null]] as const) {
    const size = 64 * 1024 - tail.length;
    const chain = prefix + repeated.repeat(Math.floor((size - prefix.length) / repeated.length));
    assert.equal(classifyAssistantTurnError(chain.padEnd(size) + tail), expected);
  }
});

test("report headings apply across intervening recovery paragraphs", () => {
  for (const heading of ["## Incident report", "## 排查报告", "## 事故复盘", "**Troubleshooting**"]) {
    for (const tail of ["API Error: 503 Service Unavailable", "**Codex System Error**\n\nHTTP 503"]) {
      const text = heading + "\n\nThe retry succeeded.\n\n" + tail;
      assert.equal(classifyAssistantTurnError(text), null, text);
    }
  }
  const progress = "Checking logs.\n\n~~~text\n## Incident report\n~~~\n\nDone.\n\nAPI Error: 503";
  assert.equal(classifyAssistantTurnError(progress), "upstream_5xx");
});

test("a sibling or higher Markdown heading ends a historical report outside fences", async () => {
  const deployment = "## Incident report\n\nPrevious issue resolved.\n\n## Deploy\n\nDeploying a new request.";
  const text = deployment + "\n\nAPI Error: 503 Service Unavailable";
  const paseo = host(async () => page(assistant(text)));
  assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), { detected: true, code: "upstream_5xx" });
  for (const prefix of [
    "## 排查报告\n\n上次问题已恢复。\n\n## 后续部署",
    "# 排查报告\n\n# 最终执行", "### Incident report\n\n## Deploy",
    "**Troubleshooting**\n\nPrevious issue resolved.\n\n###### Deploy",
    "排查报告：\n\n###### 最终执行", "  ## **Incident report** ##\n\n  ## Deploy ##",
    "## Incident report\n\n## Deploy" + " ".repeat(64 * 1024) + "again",
  ]) {
    for (const tail of ["API Error: 503", "API Error: 503 Service Unavailable"]) {
      assert.equal(classifyAssistantTurnError(prefix + "\n\n" + tail), "upstream_5xx", prefix);
    }
  }
  for (const prefix of [
    "# 排查报告\n\n## 503 细节", "## Incident report\n\n### Root cause",
    "## Incident report\n\n### Root cause\n\n### Logs", "## Incident report\n\n**Troubleshooting**\n\n### Logs",
    "  ## **Incident report** ##\n\n### Logs", "## Incident report\n\n~~~md\n## Deploy\n~~~",
    "排查报告：\n\n重试成功。",
  ]) {
    assert.equal(classifyAssistantTurnError(prefix + "\n\nAPI Error: 503"), null, prefix);
  }
});

test("a colon on a heading ending a report does not suppress the next error paragraph", async () => {
  const report = "## Incident report\n\n";
  const error = "\n\nAPI Error: 503 Service Unavailable";
  const paseo = host(async () => page(assistant(report + "## Deploy:" + error)));
  assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), { detected: true, code: "upstream_5xx" });
  assert.equal(classifyAssistantTurnError(report + "# Deploy：" + error), "upstream_5xx");
  const split = "\n\n**Codex System Error**\n\nHTTP 503";
  assert.equal(classifyAssistantTurnError("## Incident report\n## Deploy:" + split), "upstream_5xx");
  assert.equal(classifyAssistantTurnError("## Incident report\n## 示例：" + split), null);
  for (const heading of ["### Root cause", "### Deploy:", "## Example output:", "## Deploy:\n\nPrevious output:"]) {
    assert.equal(classifyAssistantTurnError(report + heading + error), null, heading);
  }
});

test("Markdown examples suppress intervening paragraphs until a sibling or higher heading", async () => {
  const error = "\n\nAPI Error: 503 Service Unavailable";
  const description = "\n\nThe previous request produced this output.";
  for (const heading of ["## Example output:", "## 示例输出：", "### Sample error:"]) {
    const sample = "## Incident report\n\n" + heading + description + error;
    const paseo = host(async () => page(assistant(sample)));
    assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), undetected, heading);
    const deploy = host(async () => page(assistant(sample + "\n\n## Deploy:" + error)));
    assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo: deploy, ...turn }),
      { detected: true, code: "upstream_5xx" }, heading);
  }
  for (const heading of ["## Incident report", "## Example output:", "## Incident report\n\n### Sample error:"]) {
    const nested = heading + "\n\n### Root cause\n\n### Logs" + description + error;
    assert.equal(classifyAssistantTurnError(nested), null, heading);
  }
  assert.equal(classifyAssistantTurnError("### Sample error:" + description + error), null);
  assert.equal(classifyAssistantTurnError("Example output:" + error), null);
  assert.equal(classifyAssistantTurnError("Example output:" + description + error), "upstream_5xx");
});

test("emphasized headings keep their scope with a colon inside or outside the markers", async () => {
  const error = "\n\nAPI Error: 503 Service Unavailable";
  const description = "\n\nThe previous request produced this output.";
  for (const heading of [
    "## **Example output**:", "## **Example output:**", "## __示例输出__：", "## *Sample error:*",
    "## _Example output_:", "## `Example output:`", "## **_`Example output`_**: ##",
  ]) {
    const sample = "## Incident report\n\n" + heading + description + error;
    const paseo = host(async () => page(assistant(sample)));
    assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), undetected, heading);
    for (const title of ["## **Deploy**:", "## **Deploy:**"]) {
      const deploy = host(async () => page(assistant(sample + "\n\n" + title + error)));
      assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo: deploy, ...turn }),
        { detected: true, code: "upstream_5xx" }, title);
    }
  }
  assert.equal(classifyAssistantTurnError("## *Incident report*:" + description + error), null);
  assert.equal(classifyAssistantTurnError("```\nExample output:\n```" + error), "upstream_5xx");
  for (const intro of ["**Example output**:", "**See output**:", "**See output:**", "_See output：_"]) {
    assert.equal(classifyAssistantTurnError(intro + error), null, intro);
    assert.equal(classifyAssistantTurnError(intro + description + error), "upstream_5xx", intro);
  }
});

test("local emphasis in example and report headings preserves the section until deployment", () => {
  const error = "\n\nAPI Error: 503 Service Unavailable";
  const description = "\n\nThe previous request produced this output.";
  for (const heading of [
    "## **Example** output:", "## Example **output**:", "## **示例**输出：",
    "## ***Example*** `output:`", "## __Example__  _output_:", "## `Example` **output:** ##",
  ]) {
    const sample = "## Incident report\n\n" + heading + description + error;
    assert.equal(classifyAssistantTurnError(sample), null, heading);
    for (const deploy of ["## **Deploy**:", "## **Deploy** log:"]) {
      assert.equal(classifyAssistantTurnError(sample + "\n\n" + deploy + error), "upstream_5xx", deploy);
    }
  }
  assert.equal(classifyAssistantTurnError("## *Incident*  **report**:" + description + error), null);
  assert.equal(classifyAssistantTurnError("## Ex_am_ple output:" + description + error), "upstream_5xx");
  assert.equal(classifyAssistantTurnError("See **output:**" + error), null);
});

test("nested emphasis in an example heading covers single and split system errors", () => {
  for (const heading of [
    "## **Example *output***:", "## *Example **output***:", "## ***Example*** output:",
    "## **Ex*ample* output**:", "## *Ex**ample** output*:",
    "## __Example _output___:", "## **Example *`output`***:", "## **示例**输出：",
  ]) {
    const sample = "## Incident report\n\n" + heading + "\n\nThe previous request produced this output.";
    for (const error of ["\n\nAPI Error: 503", "\n\nAPI Error: 503 Service Unavailable", "\n\n**Codex System Error**\n\nHTTP 503"]) {
      assert.equal(classifyAssistantTurnError(sample + error), null, heading);
      assert.equal(classifyAssistantTurnError(sample + "\n\n## Deploy:" + error), "upstream_5xx", heading);
    }
  }
});

test("long headings still close reports and skip inline normalization beyond 256 characters", () => {
  const report = "## Incident report\n\n";
  const tail = "\n\nEarlier output.\n\nAPI Error: 503 Service Unavailable";
  const heading = "## **Example**".padEnd(256 - "output:".length) + "output:";
  assert.equal(classifyAssistantTurnError(report + heading + tail), null);
  assert.equal(classifyAssistantTurnError(report + heading + " " + tail), "upstream_5xx");
  const longHeading = "## " + "*_`".repeat(21_844) + ":";
  assert.equal(classifyAssistantTurnError(report + longHeading + tail), "upstream_5xx");
});

test("incident and troubleshooting headings introduce quoted historical failures", () => {
  for (const heading of [
    "## 排查报告", "## 故障排查", "## 复盘", "## 诊断报告", "## 事故复盘", "## Incident report",
    "## Root cause", "## Root cause analysis", "**Troubleshooting**", "## Postmortem", "## 排障报告",
  ]) {
    for (const tail of ["API Error: 503 Service Unavailable", "**Codex System Error**\n\nHTTP 503"]) {
      const text = heading + "\n\n" + tail;
      assert.equal(classifyAssistantTurnError(text), null, text);
    }
  }
});

test("long 503 JSON is checked as a complete diagnostic without dropping its closing brace", () => {
  const payload = JSON.stringify({ status: 503, message: "x".repeat(2_100) });
  for (const prefix of ["API Error: ", "Codex System Error: ", "request failed (code 503): "]) {
    assert.equal(classifyAssistantTurnError(prefix + payload), "upstream_5xx");
    assert.equal(classifyAssistantTurnError(prefix + payload + "\nRetry succeeded."), null);
    assert.equal(classifyAssistantTurnError(prefix + payload.slice(0, -1)), null);
  }
  const large = "x".repeat(1024 * 1024);
  assert.equal(classifyAssistantTurnError("API Error: " + JSON.stringify({ status: 503, message: large })), null);
  assert.equal(classifyAssistantTurnError(large + "\n\nAPI Error: " + payload), "upstream_5xx");
});

test("standalone example headings introduce both single and split error envelopes", () => {
  for (const heading of [
    "Example output", "Sample error", "Error example", "Reproduction output", "# Example output",
    "**Example output**", "## **Sample error**", "示例输出", "报错示例", "复现输出", "**错误示例**",
  ]) {
    for (const tail of ["API Error: 503 Service Unavailable", "**Codex System Error**\n\nHTTP 503"]) {
      const text = heading + "\n\n" + tail;
      assert.equal(classifyAssistantTurnError(text), null, text);
    }
  }
});

test("technical diagnostics survive progress reports and provider or system labels", () => {
  for (const [tail, code] of [
    [proxyFailure, "upstream_timeout"],
    ['⚠ request failed (code 503): {"error":"unavailable"}', "upstream_5xx"],
    ["**Codex System Error**\n\nstream disconnected before completion: error sending request", "stream_disconnected"],
    ["Codex System Error: stream disconnected before completion: error sending request", "stream_disconnected"],
    ["API Error: 503 Service Unavailable", "upstream_5xx"],
    ["acp-proxy failure: connect-timeout upstream.invalid (circuit open, next probe +27s)", "upstream_timeout"],
    ["acp-proxy failure: upstream circuit open: upstream.invalid: 3 consecutive pre-response failures", "provider_error"],
    ["request failed (code 503): Service Unavailable", "upstream_5xx"],
    ["API Error: 503 request failed: HTTP 503 Service Unavailable", "upstream_5xx"],
    ["request failed (code 503): 503 Service Unavailable", "upstream_5xx"],
    ["request failed (code 503): ECONNRESET", "upstream_5xx"],
    ["request failed (code 503): connect ECONNREFUSED 127.0.0.1:443", "upstream_5xx"],
    ["Provider Error: connection error: UND_ERR_HEADERS_TIMEOUT", "upstream_timeout"],
    ["Provider Error: connection error: EAI_AGAIN", "provider_error"],
    ["[System Error] request failed: code=ETIMEDOUT", "upstream_timeout"],
    ["API Error: request failed: status=503", "upstream_5xx"],
    ["Upstream Error: request failed: timeout: 5000ms", "upstream_timeout"],
  ]) {
    assert.equal(classifyAssistantTurnError(tail), code, tail);
    assert.equal(classifyAssistantTurnError("Checking example output.\n\n" + tail), code, tail);
  }
});

test("a projected turn can end with a system error title and a separate diagnostic", async () => {
  for (const [tail, code] of [
    ["**Codex System Error**\n\nstream disconnected before completion: error sending request", "stream_disconnected"],
    ["**System Error**\r\n  \r\nHTTP 503 Service Unavailable", "upstream_5xx"],
    ["[System Error]\n\nrequest timed out", "upstream_timeout"],
    ["Codex System Error\n\nPRIVATE_DIAGNOSTIC", "provider_error"],
  ]) {
    const text = "Checking logs.\n\nDone.\n\n" + tail;
    const paseo = host(async () => ({ ...page(assistant(text)), projection: "projected" }));
    assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), { detected: true, code }, text);
  }
});

test("the paragraph before a split system error controls example and fence exclusions", () => {
  const tail = "**Codex System Error**\n\nrequest failed (code 503)";
  for (const prefix of ["Example:", "示例：", "```txt", "Earlier.\n\n~~~", "````txt\n```"]) {
    const text = prefix + "\n\n" + tail;
    assert.equal(classifyAssistantTurnError(text), null, text);
  }
  assert.equal(classifyAssistantTurnError("```txt\nexample\n```\n\n" + tail), "upstream_5xx");
  for (const example of ["Retry succeeded.", "    HTTP 503", "```txt\nHTTP 503\n```"]) {
    assert.equal(classifyAssistantTurnError("Report.\n\n**System Error**\n\n" + example), null, example);
  }
});

test("a 503 in a report or an earlier paragraph is not a terminal provider error", () => {
  for (const text of [
    "API Error 503 occurred on the first attempt.\n\nRetry succeeded.",
    "API Error: 503 Service Unavailable\r\n \r\n重试成功。",
    "API Error 503 是上次的结果，本轮已恢复。",
    "检查完成。\n\nAPI Error: 503 is handled by the retry policy.",
    "[System Error] HTTP 503 Service Unavailable was a previous result.",
    "API Error: 503\nRetry succeeded.",
    "request failed (code 503). Retried successfully.",
    proxyFailure + "\n\nRecovered successfully.",
  ]) assert.equal(classifyAssistantTurnError(text), null, text);
  assert.equal(classifyAssistantTurnError("API Error 503\n\nProvider Error: 403 Forbidden"), "upstream_4xx");
  assert.equal(classifyAssistantTurnError("Checking logs.\n\nAPI Error 503 Service Unavailable"), "upstream_5xx");
});

test("normal discussion, quoted warnings and fenced or indented examples stay unclassified", () => {
  for (const text of [
    "", "The proxy returned HTTP 503. I fixed the retry loop.", "HTTP 503 是我们覆盖的测试场景。",
    "Codex System Error handling is covered by tests.", "This is how to handle a rate limit exceeded error.",
    "request failed (code 503) is an example.", "Quota exhausted warnings are handled.",
    "[System Error] is the prefix", "request failed (code 200): example", "provider_error",
    "重试成功。以下为上次错误\n" + proxyFailure, "示例：\n\n" + proxyFailure,
    "> " + proxyFailure, "    " + proxyFailure, "`" + proxyFailure + "`",
    "~~~text\n" + proxyFailure + "\n~~~", "```text\n\n" + proxyFailure + "\n```",
    "Example\n\n````json\n```\n\n" + proxyFailure, "~~~\n\n" + proxyFailure,
    "Example\n\n" + proxyFailure + "\n\nRecovered successfully.",
  ]) assert.equal(classifyAssistantTurnError(text), null, text);
});

test("only the last assistant output of the requested tail turn can report a failure", async () => {
  const old = assistant(proxyFailure, "old");
  const current = assistant(proxyFailure);
  const ok = assistant("Done");
  for (const entries of [
    [], [old], [old, ok], [current, ok], [current, assistant("Starting", "next")],
    [current, { turnId: "next", item: { type: "notification" } }],
    [{ item: current.item }], [assistant(null)],
    ...["user_message", "agent_message", "reasoning", "tool_call", "error"].map(type => [
      current, { turnId: turn.turnId, item: { type, text: proxyFailure, message: proxyFailure } },
    ]),
    [{ turnId: turn.turnId, item: { type: "notification", message: proxyFailure } }],
  ]) {
    const paseo = host(async () => page(...entries));
    assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), undetected);
  }
  const paseo = host(async () => page(old, ok, current));
  assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), { detected: true, code: "upstream_timeout" });
});

test("unscoped plugin rows do not hide a terminal error or extend the search beyond the last output", async () => {
  const plugins = [{ item: { type: "plugin" } }, { turnId: null, item: { type: "plugin" } }];
  const error = assistant(proxyFailure);
  const probe = (entries: unknown[], turnId: string | null = turn.turnId) => detectSwarmTurnErrorOutput({
    ...turn, turnId, turnStartedAtMs: started, paseo: host(async () => page(error, ...entries, ...plugins)),
  });
  for (const id of [turn.turnId, null]) {
    assert.deepEqual(await probe(plugins, id), { detected: true, code: "upstream_timeout" });
    for (const boundary of [
      assistant("Done"), { item: { type: "assistant_message", text: "Done" } },
      { item: { type: "tool_call" } }, { turnId: turn.turnId, item: { type: "tool_call" } },
      { turnId: "next", item: { type: "plugin" } }, { turnId: "next", item: { type: "notification" } },
    ]) assert.deepEqual(await probe([boundary], id), undetected);
  }
});

test("folded rows use the last update to distinguish a terminal error from an earlier one", async () => {
  const user = { turnId: turn.turnId, seqStart: 5, seqEnd: 5, item: { type: "user_message" } };
  const error = { ...assistant(proxyFailure), seqStart: 3, seqEnd: 7 };
  const tool = { turnId: turn.turnId, seqStart: 1, seqEnd: 8, item: { type: "tool_call", status: "completed" } };
  const read = (...entries: unknown[]) => inspectSwarmTurnOutput({
    ...turn, findUserMessage: true, paseo: host(async () => page(...entries)),
  });
  const failed = await read(error, user);
  assert.equal(failed.userMessage, true);
  assert.equal(failed.code, "upstream_timeout");
  assert.equal((await read(tool, error, user)).code, undefined);
  assert.equal((await read({ ...error, seqEnd: 4 }, user)).code, undefined);
  assert.equal((await read(error, user, { ...assistant("Done"), seqStart: 8, seqEnd: 9 })).code, undefined);
});

test("a folded reply anchored on an older page can end after a user prompt on the tail", async () => {
  const epoch = "one";
  const user = { turnId: turn.turnId, seqStart: 18, seqEnd: 18, item: { type: "user_message" } };
  const paseo = host(async raw => {
    const request = raw as { direction: string };
    if (request.direction === "tail") return {
      ...page(user), epoch, startCursor: { epoch, seq: 18 }, endCursor: { epoch, seq: 21 }, hasOlder: true,
    };
    return { ...page({ ...assistant(proxyFailure), seqStart: 15, seqEnd: 21 }), epoch, hasNewer: true };
  });
  const output = await inspectSwarmTurnOutput({ ...turn, paseo, findUserMessage: true });
  assert.equal(output.userMessage, true);
  assert.equal(output.code, "upstream_timeout");
});

test("a projected origin skips updates anchored before the cursor when revisiting a long turn", async () => {
  const epoch = "one";
  const originCursor = { epoch, seq: 50 };
  const cursors: number[] = [];
  const paseo = host(async raw => {
    const request = raw as { direction: string; cursor?: { seq: number } };
    if (request.cursor) cursors.push(request.cursor.seq);
    if (request.direction === "after") return {
      ...page({ turnId: "old", seqStart: 37, seqEnd: 60, item: { type: "tool_call" } },
        { turnId: turn.turnId, seqStart: 51, seqEnd: 51, item: { type: "user_message" } }), epoch,
    };
    const seq = (request.cursor?.seq ?? 501) - 100;
    return { ...page({ ...assistant("Done"), seqStart: seq, seqEnd: seq + 99 }),
      epoch, startCursor: { epoch, seq }, hasOlder: true };
  });
  const output = await inspectSwarmTurnOutput({ ...turn, paseo, originCursor, findUserMessage: true });
  assert.deepEqual(cursors, [401, 301, 201, 50]);
  assert.equal(output.userMessage, true);
});

test("the origin cursor precedes the first observed row of an already active turn", async () => {
  const epoch = "origin";
  const entries = [
    { ...assistant("done", "previous"), seqStart: 21, seqEnd: 22 },
    { turnId: turn.turnId, seqStart: 23, seqEnd: 25, item: { type: "tool_call" } },
    { ...assistant("working"), seqStart: 26, seqEnd: 26 },
  ];
  const paseo = host(async () => ({ ...page(...entries), epoch, startCursor: { epoch, seq: 21 },
    endCursor: { epoch, seq: 26 }, hasOlder: true }));
  const origin = await captureSwarmTurnOrigin({ paseo, ...turn });
  assert.deepEqual(origin.endCursor, { epoch, seq: 22 });
});

test("a page full of plugins can be followed back to the last reply in the same timeline", async () => {
  let reads = 0;
  const plugin = { item: { type: "plugin" } };
  let epoch = "one";
  const paseo = host(async request => {
    reads++;
    if (reads === 1) return { ...page(...Array(8).fill(plugin)), epoch: "one", hasOlder: true,
      startCursor: { epoch: "one", seq: 10 } };
    assert.partialDeepStrictEqual(request, { direction: "before", cursor: { epoch: "one", seq: 10 } });
    return { ...page(assistant(proxyFailure), plugin), epoch, hasNewer: true };
  });
  assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), { detected: true, code: "upstream_timeout" });
  assert.equal(reads, 2);
  reads = 0;
  epoch = "reset";
  assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), undetected);
});

test("a missing hook turn ID cannot cross a new turn or user or agent message", async () => {
  const error = assistant(proxyFailure);
  for (const boundary of [
    { turnId: "next", item: { type: "notification" } },
    { turnId: turn.turnId, item: { type: "user_message" } },
    { turnId: turn.turnId, item: { type: "agent_message" } },
    { turnId: turn.turnId, item: { type: "tool_call", name: "agent_message" } },
  ]) {
    const paseo = host(async () => page(error, boundary));
    assert.deepEqual(await detectSwarmTurnErrorOutput({ ...turn, turnId: null, turnStartedAtMs: started, paseo }), undetected);
  }
});

test("anonymous callbacks skip the timeline without a valid turn start", async () => {
  let reads = 0;
  const paseo = host(async () => {
    reads++;
    return page(assistant(proxyFailure));
  });
  for (const turnStartedAtMs of [undefined, null, NaN, Infinity]) {
    assert.deepEqual(await detectSwarmTurnErrorOutput({ ...turn, turnId: null, turnStartedAtMs, paseo }), undetected);
  }
  assert.deepEqual(await detectSwarmTurnErrorOutput({ ...turn, turnId: undefined, paseo }), undetected);
  assert.deepEqual(await detectSwarmTurnErrorOutput({ ...turn, turnId: " ", paseo }), undetected);
  assert.equal(reads, 0);
});

test("anonymous callbacks require an assistant timestamp at or after the turn start", async () => {
  const probe = (...entries: unknown[]) => detectSwarmTurnErrorOutput({
    ...turn, turnId: null, turnStartedAtMs: started, paseo: host(async () => page(...entries)),
  });
  const current = assistant("API Error: 503");
  assert.deepEqual(await probe(assistant(proxyFailure, "previous", started - 500)), undetected);
  assert.deepEqual(await probe(assistant(proxyFailure, turn.turnId, started - 1)), undetected);
  const completed = { turnId: null, timestamp: current.timestamp, item: { type: "turn_completed" } };
  const previous = { ...assistant(proxyFailure, "previous", started - 500), turnId: null };
  assert.deepEqual(await probe(previous, completed), undetected);
  assert.deepEqual(await probe({ ...current, turnId: null }, completed), { detected: true, code: "upstream_5xx" });
  assert.deepEqual(await probe({ ...current, timestamp: "invalid" }), undetected);
  assert.deepEqual(await probe({ ...current, timestamp: undefined }), undetected);
  assert.deepEqual(await probe(current), { detected: true, code: "upstream_5xx" });
  assert.deepEqual(await probe(assistant(proxyFailure, turn.turnId, started + 1)), { detected: true, code: "upstream_timeout" });
});

test("a matching explicit turn ID permits one second of clock skew", async () => {
  const probe = (entry: unknown) => detectSwarmTurnErrorOutput({
    ...turn, turnStartedAtMs: started, paseo: host(async () => page(entry)),
  });
  const recent = assistant("API Error: 503", turn.turnId, started - 1_000);
  assert.deepEqual(await probe(recent), { detected: true, code: "upstream_5xx" });
  assert.deepEqual(await probe(assistant(proxyFailure, turn.turnId, started - 1_001)), undetected);
  assert.deepEqual(await probe({ ...recent, timestamp: "invalid" }), undetected);
});

test("agent and host identities must match before and after the read", async () => {
  const result = page(assistant(proxyFailure));
  for (const invalid of [
    null, {}, { ...result, agentId: "other" }, { ...result, projection: "unknown" },
    { ...result, staleCursor: true }, { ...result, gap: true }, { ...result, hasNewer: true },
    { ...result, error: "PRIVATE_DIAGNOSTIC" }, { ...result, entries: null }, page(null), page({ turnId: turn.turnId }),
  ]) assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo: host(async () => invalid), ...turn }), undetected);

  let reads = 0;
  const address = { serverId: "other" };
  const paseo = host(async () => {
    reads++;
    address.serverId = "other";
    return result;
  }, address);
  assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), undetected);
  assert.equal(reads, 0);
  address.serverId = turn.serverId;
  assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), undetected);
  assert.equal(reads, 1);
});

test("missing or throwing host APIs never expose their errors", async () => {
  const unavailable = {} as HostPaseoApi;
  const rejected = host(async () => { throw new Error("PRIVATE_DIAGNOSTIC"); });
  const throwing = host(() => { throw new Error("PRIVATE_DIAGNOSTIC"); });
  for (const paseo of [unavailable, rejected, throwing]) {
    assert.deepEqual(await detectSwarmTurnErrorOutput({ paseo, ...turn }), undetected);
  }
});

test("timeout and cancellation settle without accepting late results", async () => {
  let reads = 0;
  let finish!: (value: unknown) => void;
  const deferred = new Promise<unknown>(resolve => { finish = resolve; });
  const paseo = host(() => {
    reads++;
    return deferred;
  });
  const controller = new AbortController();
  const input = { ...turn, paseo, signal: controller.signal };
  assert.deepEqual(await detectSwarmTurnErrorOutput({ ...input, timeoutMs: 5 }), undetected);
  const pending = detectSwarmTurnErrorOutput(input);
  controller.abort();
  assert.deepEqual(await pending, undetected);
  assert.deepEqual(await detectSwarmTurnErrorOutput(input), undetected);
  assert.equal(reads, 2);
  finish(page(assistant(proxyFailure)));
});
