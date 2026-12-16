# Paseo Team Manager

Paseo Team Manager is a Paseo plugin (`>=0.17.1`) that equips top-level project conversations with a configurable Commander role and a reusable team roster. It supports Paseo desktop, web, iOS, and Android clients, including light and dark themes and English and Simplified Chinese interfaces.

## Features

- **Built-in teams** — The default full-stack team and the Blender 3D modeling team match roles to the host's available models and inherit its permission mode. In v0.7.0, DevOps prefers the latest Codex Astra 6.3+ with `medium` thinking. Blender's `exporter` keeps its own lightweight preferences.
- **Optional desktop control** — Hosts with Freefall MCP can [delegate desktop tasks to QA](#optional-desktop-control-with-freefall-mcp). This feature is off by default.
- **Automatic Commander instructions**: Top-level sessions receive the workspace context, role limits, model parameters and shared `create_agent` instructions.
- **Direct-edit boundary**: The default Commander policy forbids direct changes to project business source files. The Commander researches, plans, delegates, reviews diffs, validates tests, and reports results.
- **Live roster and sync plans**: `team_get_roster` shows each role's model pool, dispatch capacity, and drift for the Commander's live children, including those in other worktrees.
- **Native Paseo collaboration**: The Commander uses Paseo's native `create_agent` and `send_agent_prompt` tools, with `notifyOnFinish` to preserve completion wakeups and the native Subagents track.
- **Role isolation and configuration fallback**: Role labels and metadata receive member-specific defaults for model, mode, thinking level, and provider options. Child sessions receive only their role instructions and do not receive Commander instructions.
- **Cross-platform controls**: A sidebar entry, settings screen, live host provider and model catalog, searchable scrollable model picker modal, Composer team selector, `/team` shortcuts, and a `⌘K` Command Center entry provide configuration and status access.
- **Workspace policy**: Global settings, workspace or directory overrides, per-session metadata, and excluded directories determine whether team coordination applies.

In v0.5.8 the Commander prompt lists shared labels and title formats once. Roles with identical primary model settings can refer to the first matching role and keep their own candidates. If several Core roles need model discovery, the prompt groups them by status and target provider and gives one `list_providers / list_models` instruction per group. A host substitution still shows the affected role's reason and replacement parameters. If a saved model is unavailable and neither the host nor the caller provides a fallback, the Commander prompt and roster creation parameters ask for a new provider and model and omit the saved settings.

Before dispatch, the Commander checks `team_get_roster` for each role's full creation parameters, available slots and sync plan. Its structured output now uses `presetId`, `presetName` and one `members` list. The timeline can also read older results with `preset` or `resolvedMembers`.

In the v0.7.0 full-stack test with Freefall disabled, both Advisor models are ready and DevOps uses Astra at `medium`. When Astra supports up to `xhigh`, the Commander prompt measures 2,054 characters (limit 2,100), down from 3,440 in v0.5.6. When Astra supports `max`, the Advisor has its own settings and the prompt measures 2,153 characters (limit 2,160). With an empty catalog and an Antigravity caller, the same preset takes 1,732 characters. The Backend prompt went from 652 to 484 characters and keeps the role instructions, file boundaries, verification and reporting requirements. Workspace paths, overrides and pending sync plans can change prompt length.

Completion callbacks flow one way. The Commander dispatches with `notifyOnFinish: true`, and Paseo delivers the subagent's final report when its turn ends. If a subagent needs to send progress, a blocker, or a question to the Commander through `send_agent_prompt`, it must pass `notifyOnFinish: false`. Acknowledgements and closing messages without a new task end the exchange.

In v0.5.4, subagent prompts and the live roster recognize dotted label keys wrapped in quotes by Lazy MCP hosts such as Antigravity. When neither a role label nor role metadata is present, a child title starting with `[advisor]` or another role ID supplies the role for prompt injection.

## Full-stack team (default)

The built-in `default-fullstack` preset has seven roles. Backend (`backend`), Frontend (`frontend`), Advisor (`advisor`), and DevOps and Deployment (`devops`, 运维与部署) are Core roles (常驻) and start enabled. Reviewer (`reviewer`), QA (`qa`), and Explorer (`explorer`) are On-demand roles (按需), available when a task or user calls for them.

| Role | Provider and model | Thinking | Mode | Parallel limit |
| --- | --- | --- | --- | --- |
| Backend | Codex Astra 6.3 or later, then Sol | `xhigh` when supported | Inherited | 2 |
| Frontend | `auto` host-adaptive | host-adaptive | Inherited | 2 |
| Advisor | Latest Codex Astra (such as `codex/gpt-6.3-astra`), then `antigravity/gemini-4-carbon` | Astra prefers `max`, then `xhigh`, then `high`. Carbon prefers `high`, then `medium`. | Inherited | 2 |
| DevOps and Deployment | Latest Codex Astra 6.3+, then latest Sol | `medium`, then `high`, then `xhigh` | Inherited | 1 |
| Reviewer | Codex Astra 6.3 or later, then Sol | `xhigh` when supported | Inherited | 2 |
| QA | Codex Astra 6.3 or later, then Sol | `xhigh` when supported | Inherited | 1 |
| Explorer | `auto` host-adaptive | host-adaptive | Inherited | 3 |

Team Manager v0.5.8 keeps `gpt-6.3-astra` as the default Codex model for Backend, Reviewer, and QA. On the same Plus or Pro plan or an eligible Business seat, the included usage available at Standard speed is about 3× as much with GPT-6.3 Astra as with GPT-6.2 Astra. [OpenAI Work and Codex usage guidance](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex)

The default preset stores `provider: "auto"` and resolves each role against the host's ready provider catalog. Versioned preferences choose the highest selectable version in the preferred family across direct and `auto/` routes. When Codex has no selectable Astra 6.3 or later, the primary Codex roles try the `gpt-6.2-sol` family. Frontend prefers Antigravity Neon, and Explorer prefers Antigravity Hydrogen or Argon, or Luna or Terra on Codex. Ordinary automatic matching filters out Fable and Astra versions older than 6.3 or unknown, even when one is the provider default. On-demand roles can be made Core in team settings.

DevOps and its aliases (`ops`, `sre`, `deploy`, `release`, `infra`) choose the latest Codex Astra 6.3+ across direct and `auto/` routes, even when Luna or Terra is available. Older hosts fall back to the latest Codex Sol, such as `auto/gpt-6.2-sol`. If Codex has no eligible model, DevOps tries the regular catalog default from Claude, then Antigravity, then another ready provider. DevOps no longer gives Luna, Terra, Haiku, Hydrogen or Argon priority. A supported explicit thinking level takes precedence over `medium` → `high` → `xhigh`. Automatic matching leaves permissions to the host and adds `service_tier: "default"` only when supported.

DevOps builds, packages, releases, and deploys after explicit acceptance and a deployment target are provided. Its default limit of one keeps deployments serial within each Commander session.

## Blender 3D modeling team

Choose **3D 建模团队** (`default-3d-modeling`) in the Composer or run `/team preset default-3d-modeling`. New installations list `default-fullstack` first and keep it as the default. All seven Blender roles use `auto`. The table lists their preferred models and thinking levels when available.

| Role | Activation | Responsibility | Preferred models and thinking | Parallel limit |
| --- | --- | --- | --- | --- |
| `modeler` | Core | Build geometry, topology and geometry nodes with `bpy` | Codex Astra 6.3+, then Sol · `xhigh` | 2 |
| `lookdev` | Core | Set up UVs, PBR materials, lighting and renders | Codex Astra 6.3+ or Sol · `xhigh`, with Antigravity Neon or Carbon · `high` as candidate 2 | 2 |
| `art-director` | Core | Review proportions, silhouettes, lighting and composition read-only | Latest Codex Astra · `max` → `xhigh` → `high`, with Antigravity Carbon · `high` as candidate 2 | 2 |
| `exporter` | Core | Clean up, check budgets, pack textures and validate exports | Codex Luna → Terra → Sol → Astra 6.3+ · `high`, then Claude Haiku or Antigravity Hydrogen / Argon | 1 |
| `rigger` | On demand | Rig, weight and animate the model or camera | Codex Astra 6.3+, then Sol · `xhigh` | 1 |
| `concept` | On demand | Prepare reference views, proportions and color palettes | Antigravity Neon, then Carbon · `high` | 2 |
| `scene-scout` | On demand | Inspect data-blocks, hierarchy, textures and face counts read-only | Antigravity Hydrogen / Argon · `medium`, then Claude Haiku or Codex Luna / Terra | 3 |

`lookdev` and its aliases (`shading`, `lighting`, `material`, `render`, `renderer`) prefer `codex/gpt-6.3-astra` or newer with `xhigh` thinking and `service_tier: "default"` when supported. On older hosts, the Codex slot skips high-cost Astra 6.2 and tries `gpt-6.2-sol`. The second slot prefers `antigravity/gemini-4-neon`, then `gemini-4-carbon`, with `high` thinking. If only one slot matches, it becomes the sole model. If neither matches, the role accepts any regular catalog match without a warning.

`exporter` and its aliases (`tech-artist`, `export`, `asset-qa`, `packaging`) keep an independent lightweight policy. They prefer Codex Luna with `high` thinking. If Codex is unavailable, they try Claude Haiku, then Antigravity Hydrogen or Argon. Thinking falls back from `high` to `medium` to `xhigh`.

**Only one writer may touch the same live Blender scene or `.blend` file at a time.** The Commander schedules modeling and material edits in sequence. Parallel writers produce separate `bpy` scripts or asset files for sequential integration with Append or Link. The read-only roles can review renders and inspect data-blocks in parallel. These instructions guide dispatch. The plugin does not lock Blender or its files.

After each key modeling, material or lighting change, render multiple angles or capture viewport screenshots for `art-director` to review. Its pool follows the Advisor's legacy Astra exception and the same high-cost limit. Once acceptance and the delivery target are clear, `exporter` applies transforms, checks normals and face counts, packs textures and tests the requested GLB, FBX, OBJ or STL export.

## Optional desktop control with Freefall MCP

**v0.7.0 sends one complete acceptance scenario to one QA session.** Connect Freefall on the host and set the host team setting `enableFreefallMcp` to `true`. It defaults to `false`, including for existing v8 settings. With it off, prompts and roster results stay unchanged, no desktop tool is attached and no lock timer runs.

1. The Commander checks `team_get_roster` for live capacity, `desktopQa` occupancy and `desktopQaDispatch`. Reuse a matching idle QA or create one when a slot is available. Give that QA the entire flow for one target and authorization scope. Include the app and page, synthetic marker and data, prerequisites, ordered actions, side effects, checkpoints, visible evidence, prohibitions, stop conditions and cleanup.
2. A child with a trusted operator label or metadata uses `team_desktop_qa_lock`. All teams and workspaces on one Paseo host share one FIFO queue. Call `acquire`, wait via `status` at `retryAfterMs` if queued, then `renew` every 30 seconds while working. Leases last 120 seconds. Frontend and DevOps may observe only isolated targets and must yield to active tasks.
3. Discover the direct `freefall_*` tools or Magpie’s `freefall__freefall_*` tools, including named routes through `run_code`. Check `freefall_tasks` for idle state before `freefall_observe`. Require background mode, Private mode bound to the test app and a matching synthetic marker. Web tests require a dedicated browser app with only the selected test tab. Stop on a wrong, blank, private or inaccessible frame. Never save or relay unrelated content.
4. Use `prepare_submit` once. It consumes the permit before returning `freefallRunTaskParams`. Pass just `mode: "background"` and the complete `text` to `freefall_run_task`. This keeps the host’s Terra planner and Luna decider. Bind the numeric task ID immediately with `bind_task`. An unknown response consumes the permit. Never resubmit automatically or direct individual clicks.
5. Poll `freefall_task_status` after 2, 3, 5, 8 and then 10 seconds up to a fixed deadline. On timeout or a target change, refresh the task list and call `check_stop`. Stop only the sole matching task when authorized. User takeover freezes automation. After diagnosing a block, one retry may include only confirmed unexecuted, safe steps in the same scope.
6. Obtain a fresh final frame and verify visible assertions with `freefall_decide` or equivalent evidence. Each intermediate checkpoint needs its own evidence. Always `release` on completion, failure or cancellation. Attach a redacted `report` for checkpoint verdicts, coverage and separate native Freefall, isolated-browser and simulated scores. Clean up only resources created for this run and restore mode and focus when safe.

The lock coordinates cooperating agents in one host plugin instance. QA calls Freefall directly. Other processes can still operate the desktop, so each new owner must independently verify idle state. The plugin never stops another task on lease expiry or unload.

**Verification.** Run `npm run typecheck`, `npm test` and `git diff --check`. The automated suite covers 11 scenarios — single-QA dispatch, single submission, cross-workspace exclusion, missing tools, wrong targets, invisible background tabs, timeout, safe cancellation, user takeover, false success and retries without duplicate side effects. These tests use synthetic inputs. A live FixtureApp run requires an isolated device target.

**Rollback.** Finish or safely cancel the current QA task and confirm Freefall is idle. Disable `enableFreefallMcp` and reopen the sessions to remove the tool and instructions. To roll back the package, reinstall v0.6.3 and reload the plugin with the switch off. Both versions use settings v8.

## Settings migration

v0.7.0 keeps settings schema **v8**. The v7 → v8 migration appends `default-3d-modeling` once if its ID is missing, ignoring case. It preserves the selected default, preset order, customized members, parallel limits, model pools and session override fingerprints. A DevOps role removed in v7 stays removed. Deleting the Blender preset after upgrading to v8 also persists.

Earlier settings still run their original migrations first. The v6 → v7 step adds DevOps only to `default-fullstack` teams missing both `devops` and `ops`. When presets were implicit before v6, the full-stack team keeps its historical limit of one per role. The Blender team always starts with the limits above.

## Ordered model pools

An explicitly configured role can save up to six models. It stores its primary in `provider` and `model` and up to five candidates in `additionalModels`. Each entry has its own thinking option, permission mode, and provider features. Entries can share a provider and must have distinct provider and model pairs. The roster lists the resolved entries in order. If the primary has no usable match, the first resolved candidate becomes the effective primary. Candidates are available for rate limits, unavailability, deeper analysis, or a second opinion from a different model. Same-model parallel work uses the effective primary for each instance.

The Advisor gives independent, read-only second opinions on architecture, trade-offs, and root causes. Its automatic pool lists the newest Codex Astra first with `max` thinking and `service_tier: "default"` when supported, then Carbon with `high` thinking when supported. The Advisor's preferred pool can still use Astra 6.2 and older on a legacy host. A host with one preferred model uses it alone. A host with neither chooses a regular catalog model without a fallback warning.

An unavailable versioned manual slot can use the highest selectable model in the same family from its configured provider. Direct and `auto/` routes can substitute for one another, and custom routes prefer their own prefix before either standard route. For example, `codex/auto/gpt-6.2-astra` can resolve to `codex/gpt-6.3-astra`, and an older host can resolve in the other direction. Each replacement clears the saved permission mode, retains a supported thinking option, and validates features using the replacement model's catalog controls when available. If multiple slots resolve to the same provider and model, the exact slot wins, followed by the first replacement in pool order. A retained replacement produces a `fallback-host` warning with the affected model IDs.

In the role editor, large host catalogs open in a dedicated model picker modal backed by a scrollable `FlatList` with live search by display name or full model ID. Multi-model pool slots already using a same-provider model are marked as occupied to prevent duplicate entries, re-selecting the current model keeps existing thinking and feature settings intact, and offline or empty catalogs fall back cleanly to manual text input.

Each role supports a `maxConcurrency` limit from 1 to 6. The earlier v5 → v6 migration fills missing limits with `1` and preserves explicit values. Role IDs must be unique within a preset, ignoring case. For legacy duplicates, migration keeps the first occurrence and gives the others stable, unused suffixes. Changing capacity updates the team sync fingerprint and preserves session model overrides.

Auto-match and fallback inherit Paseo's session permission defaults. When the catalog is available, the plugin applies an explicit preset mode only if the selected model's provider supports it.

The create and open hooks wait for a valid settings snapshot and retain the last valid one through transient settings errors. The global team switch gates all injection. On Paseo 0.18.x, the create hook scopes policy by workspace ID so workspaces sharing a directory can have independent overrides. Paseo 0.17.1 uses directory policy when the request has no workspace ID. Creation defaults require explicit role metadata and an enabled scope. A supplied model must match a slot to receive its defaults. A role session can inherit enablement from its parent Commander unless it explicitly opts out.

The host provider catalog caches up to 32 directory scopes and invalidates them when providers change. Automatic selection filters retired Gemini Flash entries and foreign models in Antigravity. When a role has no resolved model, the Commander receives instructions to discover one through `list_providers` and `list_models`.

## Parallel dispatch and worktrees

The Commander prompt and `team_get_roster` show the configured parallel limit for every Core and On-demand role, including roles limited to one instance. Before dispatching, the Commander checks the live roster for remaining slots and sync plans. `running` and `initializing` instances of the same role count toward its limit across models and worktrees. Reused and newly created instances together must fit within the role's remaining slots. When a role is at capacity, the Commander must wait for a completion callback before assigning more work.

Healthy, reusable `idle` subagents keep their context and are retained by default. They occupy no parallel slots and need no archiving after each task. The Commander archives or destroys them only when the user explicitly requests it. It prefers idle instances whose provider, model, and workspace match the task, gives each instance one task per batch, and names additional instances like `[backend] #2 API tests`.

Read-only roles can share the current workspace. Roles that write files can share it if their writable paths are strictly disjoint and builds, dependencies, and commits do not conflict. Subagents must avoid concurrent commits or dependency installation. For overlapping files, build or test locks, or competing implementations, the Commander creates a separate worktree and reviews the changes before merging.

Commander instructions apply a soft limit of one concurrent high-cost instance across roles. Fable and Astra versions older than 6.3 or unknown count toward this limit. Astra 6.3 and later may run in parallel up to each role's configured limit. Multiple high-cost instances require an explicit request in the current turn and remain subject to their role limits.

## Changing models in an existing Commander session

Ask a Commander to change a member's model by saying “Switch backend to `codex/gpt-6.3-astra`.” The Commander uses `team_update_member_model` to save an override that locks the role to one model for that session. Clearing the override restores the role's full preset pool.

Starting in v0.3.1, editing a role's model configuration or restoring its defaults in Settings supersedes a session override saved against a different configuration. Overrides from v0.3.0 stay active until reset or rewritten. On the next task, an existing Commander reads the latest roster before dispatching. When a Commander opens or resumes, its instructions also include any detected sync plans for its existing subagents. Paseo 0.17.1's reload API can interrupt a turn, so active sessions get freshness through the live roster.

The Commander checks the live roster before assigning work. An existing session is compared with its exact model in the pool. If that model is unavailable and its provider has another candidate, the Commander waits for the session to become idle before using native `update_agent` to sync it. Both team tools report drift for busy instances as deferred and omit executable sync parameters. When a different provider is needed, the Commander creates replacements only for actual tasks, hands off a context summary, and keeps the original sessions available.

Model updates preserve existing session permission modes. A new agent can inherit an explicitly configured mode from the exact provider/model slot, including a candidate slot. Automatic matching, fallback and sync plans leave permission mode selection to Paseo or the user. When a controlled feature is cleared, an in-place sync restores its catalog default if the current value differs and the target model's catalog describes that control.

The workspace state RPC includes live direct children of local Commanders in other worktrees. It returns their actual workspace IDs and directories, marks them with `isExternalWorktree`, and computes drift against their parent Commander's plan. A panel scoped to an active local Commander loads that Commander's external children. A workspace-wide view loads them for all active local Commanders, excluding unrelated external agents. When the workspace has exactly one active Commander, the RPC includes its `activeCommanderId` and session overrides. The `team.clear_session_overrides` RPC clears one role or all overrides and serializes the write with `team_update_member_model` for that Commander.

## Roster timeline details

In v0.5.3, the shared roster card parser recognizes Lazy MCP `call_mcp_tool` wrappers used by hosts such as Antigravity CLI. It handles both shell entries (`MCP Tool team_get_roster`) and structured tool input, as well as direct names such as Oh My Pi's `paseo / team_get_roster`. JSON-encoded output uses the same snapshot and text extraction as object output. Plain text is preserved.

The roster card can render embedded output from `team_get_roster`. Otherwise, the read-only `team.roster_call_detail` RPC looks up the snapshot by agent and timestamp. Each recorded snapshot can bind to one call ID and serve repeat views of that call. If there is no reliable match, including after a daemon restart, the RPC returns the current roster with a live fallback label. Call snapshots and bindings are kept in a bounded, in-memory cache. Timeline data stays at version 1. Older snapshots receive schema defaults for the new capacity and worktree fields.

The Commander instructions now say to follow the host's MCP calling convention. For lazy-loaded tools, use `call_mcp_tool` with `ServerName="paseo"` and use the tool names the host exposes instead of guessing `mcp_paseo_*` names. If Better Paseo also handles the timeline, allow `team_get_roster` in its `passThroughTools` so Team Manager can render the roster card.

## Installation

Install the published GitHub source with:

```bash
paseo plugin add git:kogekiplay/paseo-team-manager
```

For local development, clone the repository and install the local plugin directory:

```bash
git clone https://github.com/kogekiplay/paseo-team-manager.git
paseo plugin install /absolute/path/to/paseo-team-manager
```

## Development

From the repository root, install development dependencies and run the checks:

```bash
npm install
npm run typecheck
npm test
```

The plugin uses Paseo-provided runtime libraries and does not require a build command or runtime dependency installation beyond the development dependencies used for typechecking and tests.

## License

Paseo Team Manager is released under the MIT License. See [LICENSE](LICENSE).
