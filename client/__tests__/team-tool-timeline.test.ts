import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginTheme } from "@getpaseo/plugin";
import { defineTranslations } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import ts from "typescript";
import { z } from "zod";
import { createDesktopQaLockTool } from "../../server/desktop-qa-tool.ts";
import {
  SwarmBoardActionV022Schema,
  SwarmResolutionV022Schema,
} from "../../shared/contracts.ts";
import {
  SwarmMessageKindSchema,
  SwarmTaskStatusSchema,
} from "../../shared/swarm-board.ts";
import * as sharedTimeline from "../../shared/team-tool-timeline.ts";
import { transformRosterToolCall } from "../roster-timeline-model.ts";
import * as timelineModel from "../team-tool-timeline-model.ts";
import type * as TeamToolTimelineModule from "../team-tool-timeline.tsx";

const {
  TEAM_TOOL_NAMES,
  TEAM_TOOL_TIMELINE_KIND,
  TEAM_TOOL_TIMELINE_VERSION,
  TeamToolTimelineItemDataSchema,
} = sharedTimeline;
const { describeTeamToolTimelineRow, transformTeamToolCall } = timelineModel;

type Data = sharedTimeline.TeamToolTimelineItemData;
type Tool = Data["tool"];
type Locale = "en" | "zh-CN";
type ToolCallItem = Parameters<typeof transformTeamToolCall>[0]["item"];

const CLIENT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function readLocale(locale: Locale) {
  const file = path.join(CLIENT_DIR, "locales", `${locale}.json`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

const messages = defineTranslations({
  resources: { en: readLocale("en"), "zh-CN": readLocale("zh-CN") },
});
const runtime = new PluginTranslationRuntime({
  getLocale: () => "en",
  subscribe: () => () => {},
});

/** The SDK throws on unknown keys and missing values, so these tests catch both. */
function translator(locale: Locale): timelineModel.TeamToolTimelineTranslate {
  const message = messages.message as (
    key: string,
    values?: object,
  ) => ReturnType<typeof messages.message>;
  return (key: string, values?: object) =>
    runtime.resolve(message(key, values), locale);
}

const zh = translator("zh-CN");
const en = translator("en");

function toolCall(
  name: string,
  { input = {}, output = null, ...item }: Record<string, unknown> = {},
): ToolCallItem {
  return {
    type: "tool_call",
    callId: "call-1",
    name,
    status: "completed",
    error: null,
    detail: { type: "unknown", input, output },
    ...item,
  } as ToolCallItem;
}

/** Runs a raw call through the transformer, as the host does. */
function dataFor(tool: Tool, call: Record<string, unknown> = {}): Data {
  const result = transformTeamToolCall({
    item: toolCall(`mcp__paseo__${tool}`, call),
    phase: "complete",
  });
  const [item] = result?.items ?? [];
  assert.ok(item?.type === "plugin", `${tool} must become a plugin item`);
  return TeamToolTimelineItemDataSchema.parse(item.data);
}

function makeData(overrides: Partial<Data>): Data {
  return TeamToolTimelineItemDataSchema.parse({
    callId: "call-1",
    tool: "team_swarm_board",
    rawToolName: "mcp__paseo__team_swarm_board",
    status: "completed",
    phase: "complete",
    ...overrides,
  });
}

describe("transformTeamToolCall", () => {
  it("claims each team tool under every provider's naming", () => {
    for (const tool of TEAM_TOOL_NAMES) {
      const wrapped = { server: "paseo", tool, arguments: {} };
      const calls = [
        toolCall(tool),
        toolCall(`paseo.${tool}`),
        toolCall(`mcp__paseo__${tool}`),
        toolCall("call_mcp_tool", { input: wrapped }),
      ];
      for (const item of calls) {
        const result = transformTeamToolCall({ item, phase: "streaming" });
        assert.equal(result?.items.length, 1, `${item.name} for ${tool}`);
        const [plugin] = result.items;
        assert.ok(plugin.type === "plugin");
        assert.equal(plugin.id, "call-1");
        assert.equal(plugin.kind, TEAM_TOOL_TIMELINE_KIND);
        assert.equal(plugin.version, TEAM_TOOL_TIMELINE_VERSION);
        const data = TeamToolTimelineItemDataSchema.parse(plugin.data);
        assert.equal(data.tool, tool);
        assert.equal(data.phase, "streaming");
        assert.equal(transformRosterToolCall({ item, phase: "streaming" }), undefined);
      }
    }
  });

  it("leaves the roster call and unrelated tools to their own renderers", () => {
    const roster = toolCall("mcp__paseo__team_get_roster");
    assert.equal(transformTeamToolCall({ item: roster, phase: "complete" }), undefined);
    assert.ok(transformRosterToolCall({ item: roster, phase: "complete" }));

    for (const item of [
      toolCall("Bash"),
      toolCall("mcp__paseo__create_agent"),
      toolCall("mcp__github__team_swarm_board"),
      toolCall("team_swarm_board", {
        mcp: { server: "github", tool: "team_swarm_board" },
      }),
      toolCall("call_mcp_tool", {
        input: { server: "github", tool: "team_swarm_board" },
      }),
    ]) {
      assert.equal(transformTeamToolCall({ item, phase: "complete" }), undefined, item.name);
    }
  });
});

describe("describeTeamToolTimelineRow", () => {
  it("writes a natural single-line title and a short target in both languages", () => {
    const board = "team_swarm_board";
    const plan = "team_swarm_plan";
    const model = "team_update_member_model";
    const task = { taskId: "T-12" };
    const plannedTask = { roleId: "frontend", title: "UI", goal: "Build" };
    type Row = readonly [title: string, target: string | null];
    const cases: ReadonlyArray<
      readonly [Tool, Record<string, unknown>, Row, Row]
    > = [
      [
        board,
        { input: { action: "read" }, output: { structuredContent: { tasks: [1, 2, 3, 4] } } },
        ["蜂群黑板 · 读取", "4 项任务"],
        ["Swarm board · Read", "Tasks: 4"],
      ],
      [
        board,
        { input: { action: "read", ...task }, output: { structuredContent: { tasks: [1] } } },
        ["蜂群黑板 · 读取", "T-12"],
        ["Swarm board · Read", "T-12"],
      ],
      [
        board,
        { input: { action: "resolve", resolution: "cancel_task", ...task } },
        ["蜂群黑板 · 取消任务", "T-12"],
        ["Swarm board · Cancel task", "T-12"],
      ],
      [
        board,
        { input: { action: "claim_next" } },
        ["蜂群黑板 · 认领下一项任务", null],
        ["Swarm board · Claim next task", null],
      ],
      [
        board,
        { input: { action: "update", status: "done", ...task } },
        ["蜂群黑板 · 更新任务 · 已完成", "T-12"],
        ["Swarm board · Update task · Done", "T-12"],
      ],
      [
        board,
        { input: { action: "post", messageKind: "blocker" } },
        ["蜂群黑板 · 回报阻塞", null],
        ["Swarm board · Report blocker", null],
      ],
      [
        board,
        { input: { action: "claim_files", paths: ["a.ts", "b.ts", "c.ts"], ...task } },
        ["蜂群黑板 · 认领文件锁", "3 个文件 · T-12"],
        ["Swarm board · Claim file locks", "Files: 3 · T-12"],
      ],
      [
        board,
        { input: { action: "post_tasks", tasks: [plannedTask] } },
        ["蜂群黑板 · 追加任务", "1 项任务"],
        ["Swarm board · Add tasks", "Tasks: 1"],
      ],
      [
        plan,
        { input: { tasks: Array(6).fill(plannedTask) } },
        ["蜂群计划 · 派发 6 项任务", null],
        ["Swarm plan · Dispatch tasks (6)", null],
      ],
      [
        plan,
        { input: { fanout: { count: 12 } } },
        ["蜂群计划 · 扇出 12 项任务", null],
        ["Swarm plan · Fan out tasks (12)", null],
      ],
      [
        plan,
        { input: { pool: [{ roleId: "frontend", count: 3 }] } },
        ["蜂群计划 · 调整工人池", null],
        ["Swarm plan · Adjust worker pool", null],
      ],
      [
        plan,
        { input: { tasks: [plannedTask, plannedTask], autoDispatch: false } },
        ["蜂群计划 · 手动派发计划", "2 项任务"],
        ["Swarm plan · Manual dispatch plan", "Tasks: 2"],
      ],
      [
        // The provider dropped the input, and the server had already dispatched every task.
        plan,
        { input: null, output: { structuredContent: { dispatches: [] } } },
        ["蜂群计划 · 派发任务", null],
        ["Swarm plan · Dispatch tasks", null],
      ],
      [
        "team_rename_session",
        { input: { title: "Fix login" } },
        ["重命名会话为「Fix login」", null],
        ['Rename session to "Fix login"', null],
      ],
      [
        "team_rename_session",
        { input: {} },
        ["重命名会话", null],
        ["Rename session", null],
      ],
      [
        model,
        { input: { roleId: "frontend", model: "opus" } },
        ["调整成员模型", "frontend"],
        ["Update member model", "frontend"],
      ],
      [
        model,
        { input: { roleId: "frontend", clear: true } },
        ["重置成员模型", "frontend"],
        ["Reset member model", "frontend"],
      ],
      [
        model,
        { input: { clearAll: true } },
        ["恢复全部默认模型", null],
        ["Restore all default models", null],
      ],
      [
        "team_desktop_qa_lock",
        { input: { action: "prepare_batch", scenarioId: "login-flow" } },
        ["桌面验收锁 · 执行操作批次", "login-flow"],
        ["Desktop QA lock · Run action batch", "login-flow"],
      ],
    ];
    for (const [tool, call, expectedZh, expectedEn] of cases) {
      const data = dataFor(tool, call);
      for (const [t, expected] of [
        [zh, expectedZh],
        [en, expectedEn],
      ] as const) {
        const { title, target } = describeTeamToolTimelineRow(data, t);
        assert.deepEqual([title, target], expected, JSON.stringify(call.input));
      }
    }
  });

  it("labels every value the tool contracts accept", () => {
    // Compared with the server schema, because the client cannot import it at runtime.
    const qaInput = z.toJSONSchema(
      createDesktopQaLockTool(() => ({}) as never, "/tmp", {} as never).input,
      { io: "input" },
    );
    const qa = (qaInput.properties?.action as { enum: string[] }).enum;
    const board = (action: string, subAction: string | null = null) =>
      makeData({ action, subAction });
    const groups: ReadonlyArray<readonly [Data, readonly Data[]]> = [
      [board("unknown"), SwarmBoardActionV022Schema.options.map((action) => board(action))],
      [
        board("resolve", "unknown"),
        SwarmResolutionV022Schema.options.map((value) => board("resolve", value)),
      ],
      [
        board("post", "unknown"),
        SwarmMessageKindSchema.options.map((value) => board("post", value)),
      ],
      [
        board("update", "unknown"),
        SwarmTaskStatusSchema.options.map((value) => board("update", value)),
      ],
      [
        makeData({ tool: "team_desktop_qa_lock", action: "unknown" }),
        qa.map((action) => makeData({ tool: "team_desktop_qa_lock", action })),
      ],
    ];
    for (const t of [zh, en]) {
      for (const [unlabeled, labeled] of groups) {
        const fallback = describeTeamToolTimelineRow(unlabeled, t).title;
        const titles = labeled.map((data) => describeTeamToolTimelineRow(data, t).title);
        assert.ok(!titles.includes(fallback), `Missing label among: ${titles.join(", ")}`);
        assert.equal(new Set(titles).size, labeled.length, titles.join(", "));
      }
    }
  });

  it("falls back to known labels instead of leaking unknown values", () => {
    const cases: ReadonlyArray<readonly [Partial<Data>, string, string]> = [
      [{ action: "teleport" }, "蜂群黑板", "Swarm board"],
      [{ action: "constructor" }, "蜂群黑板", "Swarm board"],
      [{ action: null }, "蜂群黑板", "Swarm board"],
      [{ action: "resolve", subAction: "teleport" }, "蜂群黑板 · 裁决任务", "Swarm board · Resolve task"],
      [{ action: "post", subAction: "teleport" }, "蜂群黑板 · 发送消息", "Swarm board · Send message"],
      [{ action: "update", subAction: "teleport" }, "蜂群黑板 · 更新任务", "Swarm board · Update task"],
      [{ tool: "team_swarm_plan", subAction: "teleport" }, "蜂群计划", "Swarm plan"],
      [{ tool: "team_rename_session", subAction: "teleport" }, "重命名指挥会话", "Rename commander session"],
      [{ tool: "team_update_member_model", subAction: "teleport" }, "调整成员模型", "Update member model"],
      [{ tool: "team_desktop_qa_lock", action: "teleport" }, "桌面验收锁", "Desktop QA lock"],
    ];
    for (const [overrides, expectedZh, expectedEn] of cases) {
      const data = makeData(overrides);
      assert.equal(describeTeamToolTimelineRow(data, zh).title, expectedZh);
      assert.equal(describeTeamToolTimelineRow(data, en).title, expectedEn);
    }
  });

  it("maps each tool to an icon and each status to a tone", () => {
    const icons = TEAM_TOOL_NAMES.map(
      (tool) => describeTeamToolTimelineRow(makeData({ tool }), en).icon,
    );
    assert.deepEqual(icons, [
      "LayoutGrid",
      "Layers",
      "Pencil",
      "SlidersHorizontal",
      "MonitorCheck",
    ]);
    const tones = (["running", "completed", "failed", "canceled"] as const).map(
      (status) => describeTeamToolTimelineRow(makeData({ status }), en).statusTone,
    );
    assert.deepEqual(tones, ["accent", "muted", "destructive", "warning"]);
  });

  it("shows repeated output once", () => {
    const describeOutput = (call: Record<string, unknown>) => {
      const { subtitle, errorText, detailText, hasDetail } =
        describeTeamToolTimelineRow(dataFor("team_swarm_board", call), en);
      return { subtitle, errorText, detailText, hasDetail };
    };
    const receipt = '\n\n{"ok":true}';

    assert.deepEqual(
      describeOutput({ output: { text: `**Board** · revision 3${receipt}` } }),
      {
        subtitle: "Board · revision 3",
        errorText: null,
        detailText: null,
        hasDetail: true,
      },
    );
    assert.deepEqual(
      describeOutput({ output: { text: `**Board**\r\nTask A\nTask B${receipt}` } }),
      {
        subtitle: "Board",
        errorText: null,
        detailText: "Task A\nTask B",
        hasDetail: true,
      },
    );
    // The provider returned the same text as the error and as the output.
    assert.deepEqual(
      describeOutput({
        status: "failed",
        error: "Swarm failed · VERSION_CONFLICT",
        output: { text: `Swarm failed · VERSION_CONFLICT${receipt}` },
      }),
      {
        subtitle: null,
        errorText: "Swarm failed · VERSION_CONFLICT",
        detailText: null,
        hasDetail: true,
      },
    );
    assert.deepEqual(
      describeOutput({
        status: "failed",
        error: "Connection closed",
        output: { text: "Saved\nSync pending" },
      }),
      {
        subtitle: "Saved",
        errorText: "Connection closed",
        detailText: "Sync pending",
        hasDetail: true,
      },
    );
    assert.deepEqual(describeOutput({ status: "running" }), {
      subtitle: null,
      errorText: null,
      detailText: null,
      hasDetail: false,
    });
  });
});

interface RenderedNode {
  readonly type: string;
  readonly props: Record<string, unknown>;
  readonly children: ReadonlyArray<RenderedNode | string>;
}

function createNode(type: unknown, props: Record<string, unknown>): RenderedNode {
  assert.equal(typeof type, "string", "The row must only render host primitives");
  const { children, ...rest } = props;
  return {
    type: type as string,
    props: rest,
    children: [children]
      .flat(Infinity)
      .filter((child) => child != null && typeof child !== "boolean") as (
      | RenderedNode
      | string
    )[],
  };
}

function evaluateTsx(file: string, load: (specifier: string) => unknown) {
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const module = { exports: {} as Record<string, unknown> };
  new Function("require", "module", "exports", outputText)(load, module, module.exports);
  return module.exports;
}

let activeLocale: Locale = "zh-CN";
let activeState: { expanded: boolean };
const rowModules: Readonly<Record<string, unknown>> = {
  react: {
    useState: (initial: boolean) => {
      activeState ??= { expanded: initial };
      const state = activeState;
      return [
        state.expanded,
        (update: (previous: boolean) => boolean) => {
          state.expanded = update(state.expanded);
        },
      ];
    },
  },
  "react/jsx-runtime": { jsx: createNode, jsxs: createNode },
  "react-native": {
    Pressable: "Pressable",
    Text: "Text",
    View: "View",
    StyleSheet: { create: (styles: object) => styles },
  },
  "@getpaseo/plugin/client": {
    useTranslation: () => ({ t: translator(activeLocale), locale: activeLocale }),
  },
  "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView" },
  "./messages.ts": { messages },
  "./team-tool-timeline-model.ts": timelineModel,
};
const rowModule = evaluateTsx(
  path.join(CLIENT_DIR, "team-tool-timeline.tsx"),
  (specifier) => {
    assert.ok(specifier in rowModules, `Unexpected import: ${specifier}`);
    return rowModules[specifier];
  },
) as unknown as typeof TeamToolTimelineModule;

// Paseo's default light and dark palettes.
const LIGHT: PluginTheme["colors"] = {
  surface0: "#ffffff",
  surface1: "#fafafa",
  surface2: "#f4f4f5",
  border: "#e4e4e7",
  foreground: "#1a1a1e",
  foregroundMuted: "#71717a",
  accent: "#20744a",
  accentForeground: "#ffffff",
  statusSuccess: "#3e704a",
  statusWarning: "#7b5d39",
  statusDanger: "#9d433b",
};
const DARK: PluginTheme["colors"] = {
  surface0: "#181b1a",
  surface1: "#1e2120",
  surface2: "#272a29",
  border: "#252b2a",
  foreground: "#fafafa",
  foregroundMuted: "#a1a5a4",
  accent: "#20744a",
  accentForeground: "#ffffff",
  statusSuccess: "#6cb17b",
  statusWarning: "#c09664",
  statusDanger: "#d8847b",
};

/** WCAG 2 contrast ratio between two #rrggbb colors. */
function contrast(first: string, second: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((start) => {
      const channel = parseInt(hex.slice(start, start + 2), 16) / 255;
      return channel <= 0.04045
        ? channel / 12.92
        : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [dark, light] = [luminance(first), luminance(second)].sort((a, b) => a - b);
  return (light + 0.05) / (dark + 0.05);
}

function mountRow(
  data: Data,
  {
    locale = "zh-CN",
    compact = false,
    platform = "web",
    theme = { colors: LIGHT },
  }: {
    locale?: Locale;
    compact?: boolean;
    platform?: "ios" | "android" | "web";
    theme?: PluginTheme;
  } = {},
) {
  const state = { expanded: false };
  const render = () => {
    activeLocale = locale;
    activeState = state;
    return rowModule.TeamToolTimelineRow({
      agentId: "agent-1",
      host: { id: "host-1", label: "Host" },
      item: {
        type: "plugin",
        kind: TEAM_TOOL_TIMELINE_KIND,
        version: TEAM_TOOL_TIMELINE_VERSION,
        data,
      },
      layout: { compact, platform },
      theme,
      timestamp: new Date(0),
    }) as unknown as RenderedNode;
  };
  return {
    render,
    press() {
      (find(render(), "Pressable").props.onPress as () => void)();
      return render();
    },
  };
}

function findAll(root: RenderedNode, type?: string): RenderedNode[] {
  const nested = root.children.flatMap((child) =>
    typeof child === "string" ? [] : findAll(child, type),
  );
  return !type || root.type === type ? [root, ...nested] : nested;
}

function find(root: RenderedNode, type: string): RenderedNode {
  const [node] = findAll(root, type);
  assert.ok(node, `Missing ${type}`);
  return node;
}

function textOf(node: RenderedNode | string): string {
  return typeof node === "string" ? node : node.children.map(textOf).join("");
}

function findText(root: RenderedNode, text: string): RenderedNode {
  const node = findAll(root, "Text").find((candidate) => textOf(candidate) === text);
  assert.ok(node, `Missing text "${text}" in "${textOf(root)}"`);
  return node;
}

function styleOf(node: RenderedNode, pressed = false): Record<string, unknown> {
  const { style } = node.props;
  const value = typeof style === "function" ? style({ pressed }) : style;
  return Object.assign({}, ...[value].flat(Infinity).filter(Boolean));
}

describe("TeamToolTimelineRow", () => {
  const completed = dataFor("team_swarm_board", {
    input: { action: "update", status: "done", taskId: "T-12" },
    output: { text: "**Board** · revision 3\nTask T-12 is done" },
  });

  it("renders a finished call as one quiet line", () => {
    const root = mountRow(completed).render();
    const row = find(root, "Pressable");
    const { minHeight, paddingVertical, paddingLeft, paddingRight, gap } = styleOf(row);
    assert.deepEqual(
      [minHeight, paddingVertical, paddingLeft, paddingRight, gap],
      [24, 2, 0, 6, 10],
    );
    assert.equal(styleOf(row).backgroundColor, undefined);
    assert.equal(styleOf(row, true).opacity, 0.78);

    const icons = findAll(row, "Icon");
    assert.equal(row.children[0], icons[0]);
    assert.equal(row.children.at(-1), icons[1]);
    assert.deepEqual(
      icons.map(({ props }) => [props.name, props.size, props.color]),
      [
        ["LayoutGrid", 12, LIGHT.foregroundMuted],
        ["ChevronRight", 12, LIGHT.foregroundMuted],
      ],
    );
    // The title and target share one truncated line, and a finished call adds no status.
    assert.equal(textOf(root), "蜂群黑板 · 更新任务 · 已完成\u2003T-12");
    const line = find(row, "Text");
    assert.equal(line.props.numberOfLines, 1);
    assert.equal(line.props.ellipsizeMode, "tail");
    assert.equal(styleOf(line).color, LIGHT.foregroundMuted);
    assert.equal(root.children.length, 1, "The details stay hidden until expanded");
  });

  it("names running, failed, and canceled calls and colors them by tone", () => {
    for (const [status, label, title, badge, tone] of [
      ["running", "执行中", "foreground", "foreground", "accent"],
      ["failed", "失败", "statusDanger", "statusDanger", "statusDanger"],
      ["canceled", "已取消", "foregroundMuted", "statusWarning", "statusWarning"],
    ] as const) {
      const root = mountRow({ ...completed, status }).render();
      assert.equal(styleOf(find(root, "Text")).color, LIGHT[title], status);
      assert.equal(styleOf(findText(root, label)).color, LIGHT[badge], status);
      assert.equal(find(root, "Icon").props.color, LIGHT[tone], status);
      const [dot] = findAll(root, "View").filter(({ children }) => !children.length);
      assert.equal(styleOf(dot).backgroundColor, LIGHT[tone], status);
      // The badge keeps its width, so only the title line is cut in a narrow row.
      assert.equal(styleOf(find(root, "Text")).flexShrink, 1);
      const pill = findAll(root, "View").find((node) => textOf(node) === label);
      assert.equal(pill && styleOf(pill).flexShrink, 0);
    }
  });

  it("keeps all text readable in the default light and dark themes", () => {
    for (const colors of [LIGHT, DARK]) {
      for (const status of ["running", "completed", "failed", "canceled"] as const) {
        const errorText = status === "failed" ? "Rejected" : null;
        const row = mountRow({ ...completed, status, errorText }, { theme: { colors } });
        // The header sits on the chat background and only the detail panel uses surface1.
        for (const [root, background] of [
          [row.render(), colors.surface0],
          [row.press().children[1] as RenderedNode, colors.surface1],
        ] as const) {
          for (const node of findAll(root, "Text")) {
            const ratio = contrast(String(styleOf(node).color), background);
            assert.ok(ratio >= 4.5, `${status} "${textOf(node)}" is ${ratio.toFixed(2)}:1`);
          }
        }
      }
    }
  });

  it("expands into a light panel with the full text and collapses again", () => {
    const row = mountRow(completed);
    const root = row.press();
    const header = find(root, "Pressable");
    const chevron = header.children.at(-1) as RenderedNode;
    assert.equal(chevron.props.name, "ChevronDown");
    assert.equal(styleOf(header).backgroundColor, undefined);
    assert.equal(find(root, "Text").props.numberOfLines, undefined);

    const panel = root.children[1] as RenderedNode;
    const { marginTop, padding, borderRadius, backgroundColor } = styleOf(panel);
    assert.deepEqual(
      [marginTop, padding, borderRadius, backgroundColor],
      [4, 8, 6, LIGHT.surface1],
    );
    assert.equal(
      panel.children.map(textOf).join("|"),
      "摘要Board · revision 3|详情Task T-12 is done|工具：mcp__paseo__team_swarm_board",
    );
    const scroll = find(panel, "ScrollView");
    assert.equal(styleOf(scroll).maxHeight, 220);
    assert.equal(scroll.props.nestedScrollEnabled, true);
    assert.equal(styleOf(find(scroll, "Text")).fontFamily, "monospace");

    assert.equal(row.press().children.length, 1);
  });

  it("puts the error first when a failed call is expanded", () => {
    const failed = dataFor("team_swarm_board", {
      input: { action: "claim", taskId: "T-12" },
      status: "failed",
      error: { message: "Swarm failed · VERSION_CONFLICT" },
      output: { text: "Swarm failed · VERSION_CONFLICT" },
    });
    const root = mountRow(failed, { locale: "en" }).press();
    const panel = root.children[1] as RenderedNode;
    assert.equal(
      panel.children.map(textOf).join("|"),
      "ErrorSwarm failed · VERSION_CONFLICT|Tool: mcp__paseo__team_swarm_board",
    );
    const error = findText(panel, "Swarm failed · VERSION_CONFLICT");
    assert.equal(styleOf(error).color, LIGHT.statusDanger);
    assert.equal(error.props.selectable, true);
  });

  it("explains an empty result", () => {
    const running = dataFor("team_swarm_plan", { status: "running" });
    const panel = mountRow(running).press().children[1] as RenderedNode;
    assert.equal(
      panel.children.map(textOf).join("|"),
      "本次调用暂无详情。|工具：mcp__paseo__team_swarm_plan",
    );
  });

  it("gives screen readers the title, target, status, and expanded state", () => {
    const row = mountRow({ ...completed, status: "failed" }, { locale: "en" });
    const collapsed = find(row.render(), "Pressable").props;
    assert.equal(collapsed.accessibilityRole, "button");
    assert.equal(collapsed["aria-expanded"], false);
    assert.equal(
      collapsed.accessibilityLabel,
      "Expand Swarm board · Update task · Done · T-12 · Failed",
    );
    const expanded = find(row.press(), "Pressable").props;
    assert.equal(expanded["aria-expanded"], true);
    assert.equal(
      expanded.accessibilityLabel,
      "Collapse Swarm board · Update task · Done · T-12 · Failed",
    );
  });

  it("adapts to compact layouts, platforms, themes, and font sizes", () => {
    const fontSize = { base: 15, sm: 13, code: 14 } as PluginTheme["fontSize"];
    const failed = { ...completed, status: "failed", errorText: "Rejected" } as const;
    for (const colors of [LIGHT, DARK]) {
      for (const compact of [false, true]) {
        for (const platform of ["ios", "android", "web"] as const) {
          const theme = { colors, ...(compact && { fontSize }) };
          const root = mountRow(failed, { compact, platform, theme }).press();

          // Narrow screens use the full width instead of indenting the panel.
          const panel = root.children[1] as RenderedNode;
          assert.equal(styleOf(panel).marginLeft, compact ? undefined : 5);
          assert.equal(styleOf(panel).borderLeftWidth, 2);
          assert.equal(styleOf(panel).borderLeftColor, colors.border);

          for (const node of [find(root, "Text"), findText(root, "失败")]) {
            const style = styleOf(node);
            assert.equal(style.fontSize, compact ? 15 : 14);
            assert.equal(style.lineHeight, compact ? 22 : 20);
          }
          for (const label of [
            "摘要",
            "Board · revision 3",
            "Rejected",
            `工具：${failed.rawToolName}`,
          ]) {
            assert.equal(styleOf(findText(panel, label)).fontSize, compact ? 13 : 12);
          }

          const code = styleOf(find(find(root, "ScrollView"), "Text"));
          assert.equal(code.fontFamily, platform === "ios" ? "Menlo" : "monospace");
          assert.equal(code.fontSize, compact ? 14 : 12);

          const palette = new Set<unknown>(Object.values(colors));
          for (const node of findAll(root)) {
            const style = styleOf(node);
            for (const color of [
              node.props.color,
              style.color,
              style.backgroundColor,
              style.borderLeftColor,
            ]) {
              assert.ok(color === undefined || palette.has(color), `Off-theme ${color}`);
            }
          }
        }
      }
    }
  });
});

describe("client entry", () => {
  it("registers the team tool row and removes it on cleanup", () => {
    // Stands in for every unrelated import and host API that the entry touches.
    const stub: unknown = new Proxy(() => {}, {
      apply: () => stub,
      get: (_target, key) => {
        if (key === "then") return undefined;
        return key === Symbol.toPrimitive ? () => "stub" : stub;
      },
    });
    const entryModules: Readonly<Record<string, unknown>> = {
      "./client/team-tool-timeline-model.ts": timelineModel,
      "./client/team-tool-timeline.tsx": rowModule,
      "./shared/team-tool-timeline.ts": sharedTimeline,
    };
    const entry = evaluateTsx(
      path.join(CLIENT_DIR, "..", "index.client.tsx"),
      (specifier) => entryModules[specifier] ?? stub,
    ) as { default: (client: unknown) => () => void };

    type Contribution = Record<string, unknown>;
    const active = new Set<Contribution>();
    const add = (contribution: Contribution) => {
      active.add(contribution);
      return () => active.delete(contribution);
    };
    const client = new Proxy(
      { addTimelineTransformer: add, addTimelineRenderer: add },
      { get: (target, key) => Reflect.get(target, key) ?? stub },
    );
    const cleanup = entry.default(client);

    const registered = [...active];
    assert.equal(registered.length, 4, "The roster and team tools each add a pair");
    assert.deepEqual(
      registered.find(({ id }) => id === "team-tool-call"),
      {
        id: "team-tool-call",
        query: { itemType: "tool_call" },
        transform: transformTeamToolCall,
      },
    );
    assert.deepEqual(
      registered.find(({ kind }) => kind === TEAM_TOOL_TIMELINE_KIND),
      {
        kind: TEAM_TOOL_TIMELINE_KIND,
        version: TEAM_TOOL_TIMELINE_VERSION,
        schema: TeamToolTimelineItemDataSchema,
        Component: rowModule.TeamToolTimelineRow,
      },
    );

    cleanup();
    assert.equal(active.size, 0);
  });
});
