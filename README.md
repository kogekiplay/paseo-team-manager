# Paseo Team Manager

Paseo Team Manager v0.24.4 gives top-level and nested Commanders independent team rosters. Both the Paseo daemon and app require `>=0.22.0`. The plugin pins the development SDK to `0.22.3` and declares zero third-party runtime dependencies. It supports Paseo desktop, web, iOS, and Android clients, including light and dark themes and English and Simplified Chinese interfaces.

Starting in v0.22.1, collaboration text on the same Paseo host's Swarm board preserves web and API routes and local file paths. Swarm still redacts secrets such as keys, passwords, URLs with embedded credentials and internal tickets. Private fields remain outside shared projections, and board visibility still enforces strict isolation between Roots on the same host.

Doorbell suppresses stale `TASK_BLOCKED` alerts after a blocker is resolved. Reading `events` without a kind filter advances the read cursor over the contiguous visible events actually returned.
Doorbell groups independent task completions for the Commander and schedules an immediate update when all tasks finish. A Lead gets a summary when all its Helpers finish.

During cold recovery, Swarm checks host records outside locks. It accepts only `null` or a not-found error identifying the exact resource type and ID as proof of absence. Before retiring claims, it verifies twice that the workspace is missing, the old Root is archived or missing, every associated member and ancestor Lead is archived, closed or missing, and there are no unexpired reservations or unsettled dispatches for that workspace. Swarm then retires the missing workspace’s claims in the old Root’s saved snapshot, preserves claims for other workspaces and rebuilds the index from disk. A missing target workspace, an inconclusive or failed host lookup, or a failed write returns `CLAIM_INDEX_UNAVAILABLE`.

## Features

- **Built-in teams** — The default full-stack team and the Blender 3D modeling team match roles to the host's available models and inherit its permission mode. In v0.10.1, DevOps prefers Gemini Helium with Codex Astra as its second choice. Explorer, `scene-scout` and `exporter` prefer Helium when using Antigravity.
- **Optional desktop control** — [Delegate desktop tasks to QA](#optional-desktop-control) using tools available on the Paseo host. This feature is off by default.
- **Automatic Commander instructions** — Enabled top-level and nested Commanders receive the workspace context, role limits, model parameters and shared `create_agent` instructions.
- **Direct-edit boundary**: The default Commander policy forbids direct changes to project business source files. The Commander researches, plans, delegates, reviews diffs, validates tests, and reports results.
- **Live roster and sync plans**: `team_get_roster` shows each role's model pool, dispatch capacity, and drift for the Commander's live children, including those in other worktrees.
- **[True Swarm](#true-swarm)** — Plan batches across worktrees, claim files, review completed work and delegate from Leads to Helpers. Each Root manages up to 128 slots. While Swarm is active, new members go through `team_swarm_plan` by default.
- **[Swarm dashboard](#follow-a-run)** — Open `/team dashboard` to follow tasks, search messages, see which other sessions share the pool and trace communication between members.
- **[Project teams and AI Planner](#project-teams-and-ai-planner)** — Review a shared team file or draft a team with an existing Paseo session, then save the roles you choose as a preset.
- **Native Paseo collaboration** — The Commander uses Paseo's native `create_agent` and `send_agent_prompt` tools, with persistent subscriptions for completion reports and the native Subagents track.
- **Role isolation and configuration fallback** — Role labels and metadata receive member-specific defaults for model, mode, thinking level, and provider options. Team members receive role instructions and, during a Swarm run, guidance for their assigned tasks.
- **Cross-platform controls**: A sidebar entry, settings screen, live host provider and model catalog, searchable scrollable model picker modal, Composer team selector, `/team` shortcuts, and a `⌘K` Command Center entry provide configuration and status access.
- **Workspace policy**: Global settings, workspace or directory overrides, per-session metadata, and excluded directories determine whether team coordination applies.
- **Optional session renaming** — [Let a Commander update its own title](#commander-session-titles) when you switch tasks. A manual rename pauses automatic changes.

In v0.5.8 the Commander prompt lists shared labels and title formats once. Roles with identical primary model settings can refer to the first matching role and keep their own candidates. If several Core roles need model discovery, the prompt groups them by status and target provider and gives one `list_providers / list_models` instruction per group. A host substitution still shows the affected role's reason and replacement parameters. Outside Swarm, if a saved model is unavailable and neither the host nor the caller provides a fallback, the Commander prompt and roster creation parameters ask for a new provider and model and omit the saved settings.

Before dispatch, the Commander checks `team_get_roster` for each role's full creation parameters, available slots and sync plan. Its structured output now uses `presetId`, `presetName` and one `members` list. The timeline can also read older results with `preset` or `resolvedMembers`.

## Busy members and queued messages in v0.13.0

Combine instructions for a busy member. If messages are already waiting, avoid another `steer`. When a goal is obsolete or urgent damage control is needed, check for desktop locks, external work and waiting human input. Once it is safe to change direction, send a single native `send_agent_prompt` with `activeTurnBehavior` set to `"interrupt"`. After a progress report, members leave new long tasks for another turn. If a decision or change of direction is pending, they end the current turn first.

`team_get_roster` reports queued messages, the direct Commander's share, human input, the oldest known wait and any pause. It omits the line for an unpaused queue with no pending messages. A missing queue API, timeout or host error shows up as an unknown queue state. Capacity, sync plans and desktop lock protection stay independent of the counts.

The roster and `team.workspace_state` expose a read-only `agents[].messageQueue` summary for running or initializing direct team members with a role label or role metadata. A title such as `[qa] #3` alone grants no access. Team mode must be enabled. The workspace request must identify a valid Commander or have exactly one local Commander to infer. In A → B → C, only Commander B can inspect C.

An absent field means no sample was requested or the data predates this feature. `null` means the sample was unavailable. A summary with `queuedCount: 0` confirms no pending messages at sampling time. Recorded roster details preserve the original sample. Message content, attachments, sender details, message IDs and raw queue errors stay out of results and logs. The plugin adds no MCP tools and never changes the queue or interrupts a turn.

## Nested Commanders and subscriptions

To delegate a separate team, use Paseo's native `create_agent` from the parent. Include these fields alongside your chosen provider and initial prompt. Paseo supplies the parent ID. The preset label is optional.

```json
{
  "title": "Release coordination",
  "labels": {
    "paseo-team-manager.kind": "commander",
    "paseo-team-manager.preset": "default-fullstack"
  }
}
```

Omit the role label, role metadata and any `[role]` title prefix. Combining a role with the explicit Commander marker creates an identity conflict and disables team tools. A custom member role called `commander` remains a normal role. A different workspace, a title containing “Commander” or an old team toggle cannot promote a child. A roleless child with both a saved enabled flag and preset stays protected from cleanup pending confirmation.

Starting in v0.22.1, title-based role detection skips the built-in `[Handoff]` and `[Committee]` skill prefixes. A child created by `paseo-handoff` or `paseo-committee` stays unmanaged when it has no explicit role or Commander marker, and an explicit Commander marker can identify it as a nested Commander without a false `role-and-commander-conflict`. Explicit role labels retain priority over role metadata, and both take priority over title-based roles.

Each Commander uses its own workspace, directory and model overrides. The global switch gates all teams. A session choice takes priority over workspace ID, directory overrides and exclusions. Otherwise nested Commanders default to enabled and roots follow `autoApplyToNewTopLevelAgents`. The Commander checks session metadata, the preset label, the workspace override and the default in order, using the first valid preset. If A delegates to Commander B and B dispatches C, only B counts C in capacity, drift and cleanup.

For a single session, `team.session_state` refreshes the target and may read its direct parent's title. `team.set_session_mode` accepts `auto`, `off`, `preset`, `enable_nested_commander`, `disable_nested_commander` and `reload_if_idle`. Confirm an unmanaged child with `enable_nested_commander`. Turning it off preserves its identity. Only metadata-managed Commanders can relinquish that identity. Use `off` for label-managed Commanders. Starting in v0.22.7, a team mode change or a manual reload can reopen the affected session after a fresh check confirms that it is idle or closed and unarchived. The Reload button is available for both states. For a busy session, `pendingReload` stays set until the matching configuration opens. To apply it later, call `team.set_session_mode` with `{ agentId, action: "reload_if_idle" }`. The server checks the current status without changing metadata. A busy session returns `agent-busy`. A failed launch returns `reload-failed` and preserves the pending change even if the open hook ran. Providers can limit tools or prompt injection independently.

Only a parent subscribes to its direct children. Attaching a child defaults to `subscribe=true`. Before reusing a child, call `subscribe_agent`. Sending a message leaves subscriptions unchanged. Dispatch a batch, end the turn and wait for Paseo to deliver final reports. Children may use `send_agent_prompt` for progress, blockers or questions. Avoid polling, reverse subscriptions and acknowledgement messages.

Use the injected roster and `team_get_roster` for dispatch. Skip `list_profiles`. With Swarm active, [plan the batch](#plan-and-dispatch-a-batch) and use the returned creation parameters for any manual items. For regular dispatch outside Swarm, build the title with `recommendedTitlePrefix` and pass only the supported creation fields to `create_agent`. The full roster template contains extra fields.

When calling `create_agent` or `update_agent`, omit unused optional fields such as `settings`, `settings.features`, `settings.modeId` and `labels`. Never send `null` for these fields. Paseo validates the call before the plugin's creation hook runs, so `"features": null` fails before the plugin can supply defaults.

In v0.5.4, subagent prompts and the live roster recognize dotted label keys wrapped in quotes by Lazy MCP hosts such as Antigravity. When neither a role label nor role metadata is present, a child title starting with `[advisor]` or another role ID supplies the role for prompt injection.

## Settings and session panel

Team Manager settings have four tabs. **Orchestration** groups presets and roles. **Swarm** controls parallelism, automatic dispatch and peer notifications. **Desktop QA** holds automation settings. **General** groups host preferences and cleanup actions. Two-line role cards keep the roster compact. Expand details as needed.

Open `/team` in a Commander session to see its status first. The panel combines the team summaries and refreshes the current title and manual rename protection together.

### Project teams and AI Planner

Open `/team settings` and select **Team orchestration**.

- **Project Teams** looks in `.agents/teams/*.team.json` under the selected project's root. Discover files, preview the roles and model availability, then confirm the import to create a new preset. The importer treats files as untrusted data. Each role starts with local automatic model selection and one slot. You can opt into a model hint that the host catalog verifies. Descriptions and purposes stay in the preview. Role instructions come from local templates.
- To share a preset, copy the JSON or explicitly export a new file. Use `expectedContentDigest` to bind the export to the exact JSON you reviewed. A mismatch returns `CONTENT_CHANGED`. Export checks model hints against the full project catalog and omits them when the catalog is unavailable. A failed write can leave a partial file. Overwriting requires confirmation, a matching file digest and a host that supports atomic conditional replacement. On `WRITE_UNSUPPORTED`, copy the safe JSON or choose a new filename. The portable format excludes Commander rules, system prompts, permissions and private model pools.
- **AI Planner** uses your goal, team size and the host's available models. High-cost choices are opt-in. Select a workspace and session, generate the prompt, then copy it or insert it into the composer. You decide when to send it. The planner adds **zero extra API billing**. The turn uses your existing session's normal quota. Read the matching assistant reply from the timeline or paste its JSON. Review the validated roles, models and concurrency before saving a new preset.

### Commander session titles

The global plugin setting `allowCommanderSessionRename` defaults to `false`. Turn it on to let eligible Commanders rename their sessions as tasks change. The first confirmed rename saves a title for comparison. A session you turn off in the team panel stays off even if you switch the global setting off and back on.

Use the team panel to enable or resume renaming for one session. This saves the current title without changing it. With the global setting on, the session follows that setting. Turning it off globally immediately stops inherited renames. Sessions enabled individually while the global setting was off and existing v0.11.0 grants keep their authorization.

| State | What it means |
| --- | --- |
| `disabled` | The session is opted out, or it has no applicable authorization. |
| `active` | The session inherits permission with no saved title yet, or its title matches the saved one. Team mode and the host CLI must be available. |
| `paused_external` | A manual or external change differs from the saved title. Renaming pauses even with the global setting on. Resume in the panel to accept the new title. |

An authorized interactive top-level or nested Commander gets `team_rename_session`. It accepts a title for its own session and allows one successful change per turn. The tool description carries the guidance for choosing a title, so the Commander prompt stays byte-for-byte unchanged.

The host adapter in [server/session-title.ts](server/session-title.ts) checks that the Paseo CLI connects to the session's daemon before allowing a rename. An explicit workspace opt-out blocks authorization even if the session has team mode on. You can still revoke access when team mode is off or the CLI is unavailable. After a change, the plugin reloads the session only if it confirms the session is still idle. Otherwise, reopen it when convenient to refresh the available tools.

## Full-stack team (default)

The built-in `default-fullstack` preset has seven roles. Backend (`backend`), Frontend (`frontend`), Advisor (`advisor`), and DevOps and Deployment (`devops`, 运维与部署) are Core roles (常驻) and start enabled. Reviewer (`reviewer`), QA (`qa`), and Explorer (`explorer`) are On-demand roles (按需), available when a task or user calls for them.

| Role | Provider and model | Thinking | Mode | Parallel limit |
| --- | --- | --- | --- | --- |
| Backend | Codex Astra 6.3 or later, then Sol | `xhigh` when supported | Inherited | 2 |
| Frontend | `auto` host-adaptive | host-adaptive | Inherited | 2 |
| Advisor | Latest Codex Astra (such as `codex/gpt-6.3-astra`), then `antigravity/gemini-4-carbon` | Astra prefers `max`, then `xhigh`, then `high`. Carbon prefers `high`, then `medium`. | Inherited | 2 |
| DevOps and Deployment | `antigravity/gemini-helium`, then `codex/gpt-6.3-astra` or newer (Sol on older hosts) | Helium `high` → `medium` → `low`. Codex `medium` → `high` → `xhigh`. | Inherited | 1 |
| Reviewer | Codex Astra 6.3 or later, then Sol | `xhigh` when supported | Inherited | 2 |
| QA | Codex Astra 6.3 or later, then Sol | `xhigh` when supported | Inherited | 3 |
| Explorer | Antigravity Helium → Argon, then Claude Haiku or Codex Luna / Terra | `medium` → `low` → `high` | Inherited | 3 |

Team Manager v0.5.8 keeps `gpt-6.3-astra` as the default Codex model for Backend, Reviewer, and QA. On the same Plus or Pro plan or an eligible Business seat, the included usage available at Standard speed is about 3× as much with GPT-6.3 Astra as with GPT-6.2 Astra. [OpenAI Work and Codex usage guidance](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex)

The default preset stores `provider: "auto"` and resolves each role against the host's ready provider catalog. Versioned preferences choose the highest selectable version in the preferred family across direct and `auto/` routes. When Codex has no selectable Astra 6.3 or later, the primary Codex roles try the `gpt-6.2-sol` family. Frontend prefers Antigravity Neon. A Helium preference checks `gemini-helium` first, then versioned models such as `gemini-4-helium`. Ordinary automatic matching filters out Fable and Astra versions older than 6.3 or unknown, even when one is the provider default. On-demand roles can be made Core in team settings.

DevOps and its aliases (`ops`, `sre`, `deploy`, `release`, `infra`) use an ordered pool. The primary model is `antigravity/gemini-helium` at `high`. Candidate 2 is `codex/gpt-6.3-astra` or newer at `medium`, with `service_tier: "default"` when supported. This Codex slot falls back to the latest Sol, such as `auto/gpt-6.2-sol`. A supported explicit thinking level takes precedence in either slot.

DevOps keeps only the available slots. For example, a host with Neon, Carbon and Astra but no Helium uses Astra alone. If neither slot matches, DevOps tries the regular catalog default from Codex, Claude, Antigravity and then any other ready provider, in that order.

DevOps builds, packages, releases, and deploys after explicit acceptance and a deployment target are provided. Its default limit of one keeps deployments serial within each Commander session.

## Blender 3D modeling team

Choose **3D 建模团队** (`default-3d-modeling`) in the Composer or run `/team preset default-3d-modeling`. New installations list `default-fullstack` first and keep it as the default. All seven Blender roles use `auto`. The table lists their preferred models and thinking levels when available.

| Role | Activation | Responsibility | Preferred models and thinking | Parallel limit |
| --- | --- | --- | --- | --- |
| `modeler` | Core | Build geometry, topology and geometry nodes with `bpy` | Codex Astra 6.3+, then Sol · `xhigh` | 2 |
| `lookdev` | Core | Set up UVs, PBR materials, lighting and renders | Codex Astra 6.3+ or Sol · `xhigh`, with Antigravity Neon or Carbon · `high` as candidate 2 | 2 |
| `art-director` | Core | Review proportions, silhouettes, lighting and composition read-only | Latest Codex Astra · `max` → `xhigh` → `high`, with Antigravity Carbon · `high` as candidate 2 | 2 |
| `exporter` | Core | Clean up, check budgets, pack textures and validate exports | Codex Luna → Terra → Sol → Astra 6.3+ · `high`, then Claude Haiku or Antigravity Helium → Argon | 1 |
| `rigger` | On demand | Rig, weight and animate the model or camera | Codex Astra 6.3+, then Sol · `xhigh` | 1 |
| `concept` | On demand | Prepare reference views, proportions and color palettes | Antigravity Neon, then Carbon · `high` | 2 |
| `scene-scout` | On demand | Inspect data-blocks, hierarchy, textures and face counts read-only | Same as Explorer. Antigravity Helium → Argon · `medium`, then Claude Haiku or Codex Luna / Terra | 3 |

`lookdev` and its aliases (`shading`, `lighting`, `material`, `render`, `renderer`) prefer `codex/gpt-6.3-astra` or newer with `xhigh` thinking and `service_tier: "default"` when supported. On older hosts, the Codex slot skips high-cost Astra 6.2 and tries `gpt-6.2-sol`. The second slot prefers `antigravity/gemini-4-neon`, then `gemini-4-carbon`, with `high` thinking. If only one slot matches, it becomes the sole model. If neither matches, the role accepts any regular catalog match without a warning.

Explorer and `scene-scout` try Claude Haiku if Antigravity has neither Helium nor Argon. They then try Codex Luna, Terra, Sol and Astra 6.3+ before accepting a provider's regular default.

`exporter` and its aliases (`tech-artist`, `export`, `asset-qa`, `packaging`) prefer Codex Luna with `high` thinking. If Codex is unavailable, they try Claude Haiku, then Antigravity `gemini-helium` at `high`, then `gemini-4-argon`. Thinking falls back from `high` to `medium` to `xhigh`.

**Only one writer may touch the same live Blender scene or `.blend` file at a time.** The Commander schedules modeling and material edits in sequence. Parallel writers produce separate `bpy` scripts or asset files for sequential integration with Append or Link. The read-only roles can review renders and inspect data-blocks in parallel. These instructions guide dispatch. The plugin does not lock Blender or its files.

After each key modeling, material or lighting change, render multiple angles or capture viewport screenshots for `art-director` to review. Its pool follows the Advisor's legacy Astra exception and the same high-cost limit. Once acceptance and the delivery target are clear, `exporter` applies transforms, checks normals and face counts, packs textures and tests the requested GLB, FBX, OBJ or STL export.

## Optional desktop control

**v0.8.1 gives new full-stack teams three QA slots.** Check `team_get_roster` for available slots and `desktopQa.hostPlatform`. A typical team can run a browser test, a direct emulator test and a desktop flow together. Keep each complete flow for one target and authorization scope with a single QA session.

The connected Paseo host supplies its OS at runtime for session prompts, the roster and settings previews. A browser or React Native client without a host platform uses the generic guidance. Verify tool availability and permissions before dispatch. If no suitable runner is installed, report the task as blocked.

| Host | Shared desktop GUI, exclusive lock | Direct mobile testing, no desktop lock |
| --- | --- | --- |
| macOS (`darwin`) | Freefall MCP | iOS Simulator via `xcrun simctl` with XCUITest, Maestro or Appium. Android via `adb`, Maestro or Appium |
| Windows (`win32`) | Windows UI Automation with WinAppDriver, FlaUI or pywinauto, or an installed desktop MCP | Android emulator or device via `adb` with UI Automator, Maestro or Appium |
| Linux (`linux`) | AT-SPI, X11, Wayland or an installed desktop MCP | Android emulator or device via `adb` with UI Automator, Maestro or Appium |
| Unknown or offline (`other`) | Confirm the host and its installed desktop automation first | Android via `adb`. Confirm a Mac host before scheduling iOS |

On every host, isolated web tests with `bsk` or Playwright and local unit or API tests can run alongside the desktop. Windows and Linux cannot run the iOS Simulator or macOS Freefall locally. For iOS, use a remote Mac. Use Android only if the test scope allows it. On a Mac, Freefall visual control of the simulator shares the desktop lock. Finish the desktop flow before switching targets or queue in FIFO order. On Linux, independent Xvfb sessions can run in parallel when their targets are isolated.

`desktopQA.maxDesktopConcurrency` stays fixed at `1`. For shared desktop work, acquire `team_desktop_qa_lock`, wait for the lease, renew it at `renewAfterMs` and release it on every exit. Windows and Linux QA use available local tools under this lease. Keep evidence and scores separate for the host desktop, isolated browser, mobile simulator or emulator, and simulated tests. The macOS Freefall workflow below has its own verification protocol.

The host setting `desktopQA.enabled` defaults to `false`. With it off, prompts contain no Freefall instructions, the roster keeps its original shape, and the plugin creates no coordinator, desktop tool, timer or workflow store. A loading or invalid settings snapshot also freezes desktop work. Reopen sessions after enabling the feature to attach the instructions and tool.

### Freefall desktop QA in v0.14.0

Use `team.desktop_qa_status` with an optional `workspaceId` for cached health, lock occupancy and aggregate timings. When disabled it returns only `{ "enabled": false }` without probing the host. When enabled it exposes no keys, screenshots, raw logs, task IDs or lease tokens. A working MCP route alone does not prove the desktop client is connected. Background mode, a verified private target, actual frames, accessibility and screen access are required. Microphone and talk-shortcut warnings are informational.

Set `detailVersion: 2` for client, CLI and core versions, permission freshness, restart and upgrade signals, model health, execution layers, frame diagnosis and counters. A new health generation invalidates the old route, frame, window and task binding. Reconcile in-flight work before another submission. Use `team.desktop_qa_refresh` with `scope: "diagnostics"` to refresh local evidence. Status and diagnostic reads never request a paid model check.

| Freefall release | Compatibility |
| --- | --- |
| v0.3.1 | Nine official tools, background launch, redacted typing, repeated-action stops, protected windows and confirmation pauses |
| v0.3.0 | Same tool discovery and state/outcome checks. New signals are optional |
| v0.2.0 | Five-field terminal lookup enters legacy verification. An initial five-field reply alone leaves the version unknown |

Use `device_acquire` with `channel` set to `ios-simulator-device` or `android-emulator-device` and a concrete `deviceId` for direct mobile tests. Repeat to poll or renew. After abnormal exit, inspect the device for idle state before sending `idleConfirmed: true` on a recovering lease. Use `device_release` with its token when finished. For visual desktop control of that device, pass both fields to `acquire` to reserve both resources together. Web and separate devices can run in parallel.

#### Choosing a strategy on macOS

| Requested strategy | Execution |
| --- | --- |
| `explore` | Submit the authorized flow once with `freefall_run_task` in background mode. Freefall handles planning and waits internally. |
| `fast` | Run semantic batches through a trusted, session-bound accessibility (AX) adapter. A valid semantic plan and batch permission are required. Fall back to Explore when available. |
| `hybrid` (default) | Use Fast only for a verified workflow matching the scope, application version and page. Explore unfamiliar or invalidated flows. |

`executionPath` is `official-table`, `verified-pixel`, `explore` or `blocked`. The legacy `axAdapterAvailable` flag covers only the official table. Freefall through v0.3.1 supplies neither a trusted same-session table nor a complete capture binding. Local AX can identify semantic controls, but its indices cannot be sent as Freefall `#N` handles. Pixel batches require a trusted executor with verified private capture geometry, window identity and an unobstructed target. The stock integration falls back to Explore when these guarantees are unavailable. It requires no Freefall modification.

The server reads the current QA turn’s canonical Paseo tool records. Use direct Freefall or Magpie calls with inspectable arguments, results and observation images. Missing records, a route change or only `run_code` text leave the task unverified. The plugin hashes frames in memory and excludes image data from reports and workflows.

1. The Commander checks `team_get_roster` for live slots, the anonymous `desktopQa` occupancy and policy summary, and `desktopQaDispatch`. Give a single QA the app and page, authorization, synthetic data, prerequisites, ordered actions, side effects, checkpoints, final assertions, prohibitions, recovery and cleanup. Frontend and DevOps only observe isolated targets and yield when busy.
2. Call `acquire`, wait via `status` at `retryAfterMs` if queued, and `renew` every 30 seconds. The 120-second lease and FIFO queue span workspaces within one host plugin instance. Other processes and the user can still control the desktop.
3. Discover real tools under the same route and session. Check `freefall_tasks` for idle state, then `freefall_observe` for a private background app, page and synthetic marker. For Freefall observation of a web page, use a dedicated browser with just the selected test tab. Stop on missing permissions, unrelated content or user takeover. Call `prepare_plan` with the scenario, discovery, preflight and optional semantic plan or workflow target. The result includes the effective strategy, fallback reason and verification questions. A missing safe route blocks execution. For an authorized, stopped private app, request `launchIfNeeded: true`. Submit the returned `open` line alone once. Recheck the PID, launch time, window, page and synthetic marker before input. A running app skips launch. Stop after 5 seconds or on target loss. Never bring the target to the foreground.
4. In Explore, `prepare_submit` consumes the permit. Call `freefall_run_task` once with the exact `freefallRunTaskParams`, then `bind_task` with its opaque decimal `task_id`. If submission fails without an ID, call `sync_task` for the original receipt and reconcile the target. Poll `freefall_task_status` after 2, 3, 5, 8 and then 10 seconds until the deadline. Use `sync_task` after each lookup. Keep IDs as decimal strings and convert only exact safe integers for official MCP calls. On `unknown task`, disconnection or contradictory state, inspect the target and reconcile before any new work. Never automatically resubmit. For cancellation, refresh tasks and use `check_stop`. Only stop the sole freshly matched active task when authorized. User takeover freezes input and cancellation.
5. In Fast, `prepare_batch` resolves the current controls and a trusted adapter executes the bound lines once. Call `record_batch` with its batch ID. Static heartbeats do not reset the stable window or prove expected changes. Recover can relocate a safe unexecuted step once, preserving completed checkpoints. A missing acknowledgement freezes uncertain side effects. Stop on denied, refused, skipped, simulated or Private Drive errors. Never approve prompts, resend commands or switch to Drive to bypass a restriction.
6. Freefall v0.3.1 and v0.3.0 require checking both state and outcome. Only `done + completed` advances to verification. Pause on `needs_input` for a real user answer. A stopped task cannot pass. A v0.2.0 five-field terminal status or task list enters legacy verification. The initial run response alone cannot establish compatibility or completion.
7. Request `prepare_verification`. Only after a permit, observe a fresh frame, submit the returned predicates together to `freefall_decide`, then observe again. Give `verify` redacted business assertions and frame references. Both verification and `release` use the same server-side outcome and visual checks. A local checker cannot establish independent visual success. For new workflows include a matching semantic plan and complete ordered `stepEvidence`. Always `release` on exit. Report queue, task, operation-to-visible, verification and total elapsed times separately. Overlapping intervals must never be summed.

#### Interpreting QA results

| `resultStatus` | Action |
| --- | --- |
| `passed`, `failed` | Inspect final assertions, execution evidence and independent visual checks. Only verified real runs earn native credit |
| `needs_user_input`, `blocked_by_confirmation` | Preserve verified checkpoints and wait. Reconcile unknown tasks. A refused confirmation ends work |
| `blocked_by_permission`, `blocked_by_quota`, `target_unavailable` | Resolve the reported prerequisite before retrying |
| `execution_completed_unverified` | Execution finished with missing or insufficient visual proof, local fallback, exhausted verification quota or a masked assertion |
| `stopped_no_progress`, `cancelled` | Stop and inspect the last business transition or takeover |

Repeated inputs, drawings and completed steps, or three fully refused rounds, stop the flow. A changing video or a new frame cannot establish progress. Verify scroll position on the target, allow at most one relocation and require boundary evidence for `at_end`. A black region alone has no diagnostic meaning. Keep password-manager masking enabled. Duplicate sends, repeated messages, credentials, signatures, payments, sensitive fields and other risky actions can enter `paused-confirmation`. Never approve or replay them automatically.

The host shares model health across workspaces, keyed by service, provider and model. A rate limit uses Retry-After or exponential backoff. Explicit upstream quota exhaustion and authentication failures block automatic retries. After restoring service, explicitly request `team.desktop_qa_refresh` with `scope: "model_recheck"`. A pending check permits one subsequent authorized verification on the active decider. When `prepare_plan` returns `recheckPending`, use `prepare_verification`, observe the isolated page, ask the returned question once, observe again and call `sync_task`. This `healthOnly` check grants zero execution credit. Repeat the preflight before submission. Only a matching remote Answer confirms recovery. The public interface offers no independent planner probe. A generic control failure leaves model health unknown. Decision, risk-check and settle timeouts have separate counters. Missing metrics carry `{ value: null, source: "unavailable" }`.

### Host policy

Use `resolveDesktopQaSettings(settings)` to read policy and `applyDesktopQaPatch(settings, patch)` to update it. Both are exported by `shared/desktop-qa-settings.ts`.

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled`, `strategy` | `false`, `hybrid` | Host opt-in and requested strategy |
| `mode`, `maxDesktopConcurrency` | `background`, `1` | Fixed execution mode and desktop capacity |
| `preferPrivateMode`, `preferAccessibility` | `true`, `true` | Prefer private capture and AX. Isolated target checks always apply. |
| `batchActions`, `planOnce`, `reuseWorkflows` | `true`, `true`, `true` | Batch eligibility, single-plan preference and local workflow caching |
| `settleMs`, `adaptiveWait` | `350`, `true` | Stable window of 0–2,000 ms and adaptive final polling interval |
| `framePollMs`, `frameTimeoutMs` | `80`, `3000` | Poll every 50–100 ms. Timeout must be 500–30,000 ms and exceed the stable window. |
| `maxStepRetries`, `batchVerification` | `1`, `true` | Zero or one recovery attempt and batched predicates. Fast always requires Luna evidence. |
| `planner`, `decider` | `inherit`, `inherit` | Only `freefall_run_task` accepts an explicit decider. Missing Gemini configuration can retain the active backend. An unauthorized switch is blocked. |
| `requireOutcomeCheck`, `requireVisualVerification`, `allowLocalRecovery` | `true`, `true`, `true` | Local recovery can be disabled. A passing score always needs outcome and independent evidence. |
| `performanceReport` | `true` | Include source-tagged timings and counts. Unavailable values are null. |

The optional `desktopQADeciderPolicy` defaults to fallback disabled with empty provider and authorization lists. Switching requires explicit opt-in, a listed and authorized provider, local configuration and Freefall permission. The allowlist contains `openai:gpt-6-luna` and `gemini:gemini-decision-2`. The stock host verifies the exact running Freefall model name. An additional egress grant requires a trusted host adapter. Only a new `freefall_run_task` accepts a decider override. `freefall_decide` always uses the running backend.

Reusable flows live in `<paseoHome>/plugin-data/paseo-team-manager/v3/workflows.v1.json` with file mode `0600`. The store keeps up to 100 semantic workflows, scoped by workspace and authorization. It excludes runtime parameters, numbered handles, screenshots and raw task fields. Turning off reuse stops workflow reads and writes. The file stays on the host. v1/v2 stores are read-only fallbacks. Parameterized steps use `valueRef` (legacy `parameterRef`), `sensitive`, `expectedState` and `endsBatch`. Supply fresh synthetic parameters at execution. Sensitive steps require a trusted runtime resolver. Redacted markers such as `[typed 1 char: text]` cannot supply values. Missing references pause execution.

## Settings migration

v0.22.0 keeps `SETTINGS_VERSION = 9` and resolves the optional worker-pool settings at runtime. The four inactive golden prompts remain byte-for-byte identical. The `team_swarm_plan` and `team_swarm_board` schemas stay under 4096 UTF-8 bytes in both JSON Schema drafts. The plan measures 3994 B in draft-7 and 3999 B in draft 2020-12. The board measures 3861 B and 3866 B, respectively.

v0.20.0 keeps `SETTINGS_VERSION = 9`. Existing v9 settings load directly, including those without `swarmMode.fixedExpiresAt` or `swarmMode.enforceSwarmDispatch`. The optional host setting `swarmMode` defaults to off when absent. Older configurations default to `maxDepth: 2`, `providers: []` and `providerPolicy: "filter"` for missing fields. Swarm-only dispatch defaults to on during an active window. Team and member sync fingerprints exclude Swarm preferences, timestamps and the global rename preference.

With Swarm off, opening a session adds zero Swarm tools or prompt text. A completed run can still have interrupted permission withdrawals (`retract` or `unacked`). Once settings are ready, the first available host context starts bounded background cleanup of those records. Plugin disposal stops the cleanup immediately. With cleanup complete and no run draining, Swarm has zero timers.

The v0.19.1 Commander prompt includes the idle subagent naming rule across all modes. The backend prompt retains its v0.16.1 golden SHA-256 hash. Turning Swarm off during a run puts the board into `draining`. Owners can still read the board and submit final updates with evidence, then the Root can close the run. During draining the service records returning sends and checks existing message IDs against host queues on board reads and closure. It records unresolved deliveries as `DELIVERY_UNKNOWN` after a bounded check. Agent creation and task dispatch retries require an active run. Permission alerts continue during draining.

Settings **v9** retain `enableFreefallMcp` as a compatibility mirror. The v8 → v9 step initializes `desktopQA.enabled` from a legacy true value only when the new object is absent. Explicit `desktopQA` takes precedence, including false. This step leaves presets, roles, model pools, permissions, concurrency, workspace overrides and excluded directories intact. Removing Blender or DevOps in v8 persists. Earlier versions first run the original migrations through v8, including the v7 addition of a missing Blender preset.

v0.10.0 keeps the strict v0.9.0 `desktopQA` shape and its `inherit` placeholders. The optional top-level `desktopQAOptions` holds `planner`, `decider`, `requireOutcomeCheck`, `requireVisualVerification` and `allowLocalRecovery`. The settings reader promotes inline extensions and gives explicit top-level options precedence. Store model identifiers only.

### Offline rollback from v0.22 to v0.21.2 or v0.21.0

Finish the runs and settle worker leases, execution claims, deliveries and withdrawals, proposals, reviews and returned worktrees. Stop the host and back up settings and all Swarm snapshots together. Run `preflightSwarmRootV022ToV021` from `server/swarm-snapshot-compat.ts` on every parsed Root snapshot. Pass the exact target version. The default is `"0.21.2"`. Target `"0.21.0"` also rejects private fields introduced in v0.21.1.

Once every preflight passes, use `downgradeSwarmRootV022ToV021` with the same target and `downgradeTeamSettingsV022ToV021` from `shared/settings.ts`. Stage and validate the converted files together before replacing the originals while the host is stopped. The snapshot conversion projects settled collaboration evidence into the older single-owner format and stops if that evidence cannot be represented. If preflight reports issues, settle them under v0.22 or restore a matching backup of the target version.

### Offline rollback from v0.21 to v0.20

Stop the host and back up settings and Swarm snapshots together. Using v0.21.2, run `preflightSwarmRootV021ToV020` from `server/swarm-snapshot-compat.ts` on each parsed Root snapshot. Check `ok` and `issues`. v0.20 accepts at most 128 KiB of private state, 32 wake attempts and 12 tasks per plan receipt or digest. A job containing `stagedDeadlineMs` also requires v0.21. The preflight reports frozen deliveries (`UNSETTLED_DELIVERY`), pending dispatch jobs (`UNSETTLED_DISPATCH`) and unexpired reservations (`UNSETTLED_RESERVATION`) separately.

Two additional checks introduced in v0.21.1 continue to apply in v0.21.2.

- `UNSETTLED_PARENT_ALERTS` blocks rollback while a parent alert awaits reconciliation, a record retains an unconsumed `frozenOverflowCount`, or `parentAlertOverflows` contains any rows.
- `V0211_PRIVATE_FIELDS` flags any of the four private arrays `parentAlerts`, `parentAlertOverflows`, `parentAlertDedupKeys` and `capacityDeferrals`. New writes omit each empty array before measuring private state. Previously saved fields, including `parentAlertOverflows: []` and deduplication keys from settled alerts, still block rollback. An explicit `peerWakeRequired` on a pending notification or retained critical alert also triggers this check.

If any check fails, finish the run under v0.21.2, allow the snapshot to retire and repeat the preflight, or restore a matching v0.20 backup.

Once all snapshots pass, run `downgradeTeamSettingsV021ToV020` from `shared/settings.ts` on a copy of the settings. Verify that the projection removes `swarmMode.dispatchStyle` and preserves version 9. Install the projected settings offline before starting v0.20.

### Offline rollback from v0.20 to v0.19.x

Stop the host and back up the settings and Swarm data together. In the v0.20 checkout, run the helper on a copy of the parsed settings, either the values alone or the full `{ version: 9, values }` envelope.

```ts
import { downgradeTeamSettingsV020ToV019 } from "./shared/settings.ts"

const settingsForV019 = downgradeTeamSettingsV020ToV019(settings)
```

Verify that only `swarmMode.enforceSwarmDispatch` was removed. The activation window, `autoDispatch`, `peerWake` and `fixedExpiresAt` carry over. Save the projected settings offline and start v0.19.x with the existing v1 run snapshots. The dashboard projection is read-only and built on demand. To restore v0.20, stop the host and restore the matching backup.

### Offline rollback from v0.19 to v0.18.x

1. Keep v0.19 running while you resolve uncertain dispatches, settle returned worktrees, finish outstanding deliveries and close each run with `complete_run`. Stop the host and back up the complete settings envelope and `<paseoHome>/plugin-data/paseo-team-manager/swarm-v1/` together with the sibling `swarm-v1.claims-v1/` integrity markers. Keep the original directory identities for a v0.19 restore.
2. In the v0.19 checkout, project copies of the settings and every Root JSON file. The following helper accepts parsed JSON values.

```ts
import { downgradeTeamSettingsV019ToV018 } from "./shared/settings.ts"
import { downgradeSwarmRootV019ToV018 } from "./server/swarm-snapshot-compat.ts"

function projectForV018(settings: unknown, roots: unknown[]) {
  const snapshots = roots.map(raw => {
    const result = downgradeSwarmRootV019ToV018(raw)
    if (!result.ok) throw new Error(result.issues.join(", "))
    return result.snapshot
  })
  return { settings: downgradeTeamSettingsV019ToV018(settings), snapshots }
}
```

3. The projector requires `completed` for every run, including runs that entered `draining`. When checking a newer snapshot, `downgradeSwarmRootV019ToV018` reports `PENDING_PARENT_ALERTS` for outstanding parent alerts, unconsumed frozen counts or a nonempty `parentAlertOverflows` table. Resolve reported issues with the original files and the version that wrote them, then repeat the projection. Verify that settings retain version 9 and the activation window, with `autoDispatch`, `peerWake` and `fixedExpiresAt` removed. The v1 snapshots lose private delivery and launch state. The projection removes `toTaskId` from both messages and journal events. Task-directed messages retain their frozen recipients, `blocker` becomes `finding`, and history through the last `peer_wake` is evicted. Older cursors require a fresh board.
4. After all files pass, replace the settings and each snapshot offline, preserving filenames, ownership and permissions. Install v0.18.x and restart the host. To undo the rollback, stop the host and restore v0.19 with the matching settings and snapshot backup.

### Offline rollback from v0.17 to v0.16.x or earlier

1. Finish any active Swarm run with `complete_run`, finish or safely cancel any QA task, confirm that Freefall is idle, stop the host and back up its team settings.
2. Export the settings to `team-v9.json` as a JSON values object or a `{ version: 9, values }` envelope. Run the command below in the **v0.17.0** checkout with a Node runtime supporting TypeScript stripping. The default writes `team-v016.json` for **v0.16.x**. For earlier releases set `target` to `"v015"`, `"v014"`, `"v013"`, `"v090"` or `"v8"`.

```sh
node --experimental-strip-types --input-type=module <<'JS'
import { readFile, writeFile } from "node:fs/promises"
import { downgradeTeamSettingsV014ToV013, downgradeTeamSettingsV010ToV090, downgradeTeamSettingsV9ToV8 } from "./shared/desktop-qa-settings.ts"
import { downgradeTeamSettingsV017ToV016, downgradeTeamSettingsV016ToV015, downgradeTeamSettingsV015ToV014 } from "./shared/swarm-mode.ts"
const target = "v016"
function project(settings) {
  const v016 = downgradeTeamSettingsV017ToV016(settings)
  if (target === "v016") return v016
  const v015 = downgradeTeamSettingsV016ToV015(v016)
  if (target === "v015") return v015
  const v014 = downgradeTeamSettingsV015ToV014(v015)
  if (target === "v014") return v014
  if (target === "v013") return downgradeTeamSettingsV014ToV013(v014)
  if (target === "v090") return downgradeTeamSettingsV010ToV090(v014)
  if (target === "v8") return downgradeTeamSettingsV9ToV8(v014)
  throw new Error("Unknown rollback target")
}
const output = project(JSON.parse(await readFile("team-v9.json", "utf8")))
await writeFile(`team-${target}.json`, JSON.stringify(output, null, 2), { mode: 0o600, flag: "wx" })
JS
```

3. For v0.16.x, verify that `downgradeTeamSettingsV017ToV016` removed only `swarmMode.maxDepth`. The projection preserves version 9, the activation window, provider scope and policy. Restore the projected settings offline, install the target release and restart the host. Keep the original backup to recover higher role limits and Swarm preferences later.

For v0.15.0, `downgradeTeamSettingsV016ToV015` also removes `swarmMode.providers` and `swarmMode.providerPolicy`. An active window then applies to all providers. The v0.14.0 projection removes `swarmMode`, caps every saved `presets[].members[].maxConcurrency` above 6 at 6 and keeps version 9. For v0.13.0 verify that `desktopQADeciderPolicy` is also removed. Leave v3 workflows separate from the previous cache. For v0.9.0 check that the envelope stays at version 9, `desktopQAOptions` is absent and both model placeholders are `inherit`. For v0.7.0 check version 8 and the absence of both desktop objects. In each case `enableFreefallMcp` must match the original enable switch.

Run `npm run typecheck`, `npm test` and `git diff --check`. The 16 cases in `server/__tests__/freefall-v030-acceptance.test.ts` replay contract fixtures through the real tool and coordinator with a synthetic host timeline, temporary storage and injected adapters. Live acceptance needs an isolated target.

## Ordered model pools

An explicitly configured role can save up to six models. It stores its primary in `provider` and `model` and up to five candidates in `additionalModels`. Each entry has its own thinking option, permission mode, and provider features. Entries can share a provider and must have distinct provider and model pairs. The roster lists the resolved entries in order. If the primary has no usable match, the first resolved candidate becomes the effective primary. Candidates are available for rate limits, unavailability, deeper analysis, or a second opinion from a different model. Same-model parallel work uses the effective primary for each instance.

The Advisor gives independent, read-only second opinions on architecture, trade-offs, and root causes. Its automatic pool lists the newest Codex Astra first with `max` thinking and `service_tier: "default"` when supported, then Carbon with `high` thinking when supported. The Advisor's preferred pool can still use Astra 6.2 and older on a legacy host. A host with one preferred model uses it alone. A host with neither chooses a regular catalog model without a fallback warning.

For each saved slot, the plugin first looks for a selectable model with the exact ID, then a unique alias from the same provider. An alias uses the model’s current ID and display name, keeps supported options and counts as an exact match. If two models share an alias, the plugin continues with the usual family matching.

An unavailable versioned manual slot can use the highest selectable model in the same family from its configured provider. Direct and `auto/` routes can substitute for one another, and custom routes prefer their own prefix before either standard route. For example, `codex/auto/gpt-6.2-astra` can resolve to `codex/gpt-6.3-astra`, and an older host can resolve in the other direction. Each replacement clears the saved permission mode, retains a supported thinking option, and validates features using the replacement model's catalog controls when available. If multiple slots resolve to the same provider and model, the exact slot wins, followed by the first replacement in pool order. A retained replacement produces a `fallback-host` warning with the affected model IDs.

If a role loses all its configured choices, including candidates and same-family matches, Swarm checks the host catalog again before dispatch. If the model is still missing, a new plan returns `UNRESOLVED_MODEL` with the affected roles and models. Existing tasks stay queued and the Commander gets an alert. Refresh the model list or choose another model for the role. An explicit [provider override](#capacity-and-provider-scope) can still select a model from the providers you chose.

In the role editor, large host catalogs open in a dedicated model picker modal backed by a scrollable `FlatList` with live search by display name or full model ID. Multi-model pool slots already using a same-provider model are marked as occupied to prevent duplicate entries, re-selecting the current model keeps existing thinking and feature settings intact, and offline or empty catalogs fall back cleanly to manual text input.

Each role supports an integer `maxConcurrency` of 1–128. In preset order, the default limits are `2/2/2/1/2/3/3` for full-stack and `2/2/2/1/1/2/3` for Blender. The earlier v5 → v6 migration fills missing limits with `1` and preserves explicit values. Role IDs must be unique within a preset, ignoring case. For legacy duplicates, migration keeps the first occurrence and gives the others stable, unused suffixes. Editing a saved role limit updates the team sync fingerprint and preserves session model overrides.

Roster auto-match and fallback leave the permission mode unset. When the catalog is available, the plugin applies an explicit preset mode only if the selected model's provider supports it. Swarm checks whether a cross-provider launch can inherit unattended access when it dispatches the task.

The create and open hooks wait for the initial settings read. The cache retains the last valid snapshot through transient errors for existing sessions and ordinary role prompts. The global team switch gates all injection. The create hook scopes policy by workspace ID so workspaces sharing a directory can have independent overrides. Creation defaults require explicit role metadata and an enabled scope. A supplied model must match a slot to receive its defaults. Unless a member explicitly opts out, it can inherit enablement from its direct Commander. Both the member prompt and session state choose the first valid preset from the member’s label, saved metadata, direct Commander (up to 500 ms even across workspaces), workspace and default. Desktop QA requires a host-confirmed turn, trusted role label or metadata and a live, enabled direct Commander. The tool checks the operator’s live assignment before and after reading the parent. Revoking permission still allows lease release.

The host provider catalog caches up to 32 directory scopes and invalidates them when providers change. Automatic selection excludes `gemini-3.8-flash` and all Gemini Hydrogen versions, including `gemini-hydrogen` and `gemini-4-hydrogen`. Antigravity also excludes foreign models from automatic selection. An explicit pin remains valid while the host still offers that model. When a role has no resolved model, the Commander receives instructions to discover one through `list_providers` and `list_models`.

## Parallel dispatch and worktrees

The Commander prompt and `team_get_roster` show the effective parallel limit for every Core and On-demand role, including roles limited to one instance. Before dispatching, the Commander checks the live roster for remaining slots and sync plans. `running` and `initializing` instances of the same role count toward its limit across models and worktrees. Reused and newly created instances together must fit within the role's remaining slots. When a role is at capacity, the Commander must wait for a completion callback before assigning more work.

The roster's **待命** count (`idleCount`) shows idle instances available for potential reuse. **剩余槽位** (`availableSlots`) estimates the role's remaining direct slots. Swarm plans also account for reservations, Helpers and pending wakeups. The Commander prefers an idle instance whose provider, model and workspace match the task, assigns one task per instance in each batch, and names parallel copies like `[backend] #2 API tests`. It keeps the latest healthy idle context per role and calls `archive_agent` for eligible excess copies and closed helpers. After reviewing and merging a worktree, the Commander explicitly archives its eligible idle session.

For an `update-in-place` session, the Commander first synchronizes the settings that changed. Starting in v0.19.1, the Commander prompt also calls for renaming an idle subagent when assigning a new task. For example, it calls Paseo’s native `update_agent(agentId, name: "[backend] Validate API responses")`. Follow-up questions and rework on the same task keep the original title. The separate `team_rename_session` tool controls the Commander's own title.

Read-only roles can share the current workspace. Roles that write files can share it if their writable paths are strictly disjoint and builds, dependencies, and commits do not conflict. Subagents must avoid concurrent commits or dependency installation. For overlapping files, build or test locks, or competing implementations, the Commander creates a separate worktree and reviews the changes before merging.

When `create_workspace` uses `isolation: "worktree"`, the default `mode: "branch-off"` takes `branchName` for the new branch and `baseBranch` for its starting point. Use `branch` only with `mode: "checkout-branch"` to check out an existing branch.

Outside Swarm mode, Commander instructions apply a soft limit of one concurrent high-cost instance across roles. Fable and Astra versions older than 6.3 or unknown count toward this limit. Astra 6.3 and later may run in parallel up to each role's configured limit. Multiple high-cost instances require an explicit request in the current turn and remain subject to their role limits.

### True Swarm

#### Commander and resident worker collaboration in v0.22.6

When Swarm is active, the guidance encourages Commanders to link implementation and review with `dependsOn`. Commanders and resident workers record shared agreements as board contracts and coordinate directly through targeted mentions using `toTaskId` or `toRoleId`.

Workers use `post_tasks` to add downstream reviews or follow-up work within the scope of their claim and `propose_tasks` when approval is needed. Use `claimMode: "collaborative"` to bring multiple perspectives to a review or investigate a problem together on one task.

#### Shared task and worker pools in v0.22.0

The Root and its Leads enqueue work in a shared task pool. Resident workers are provisioned against per-role targets and can take multiple tasks in one session. Each execution receives a short-lived `Claim` with its own `claimId` and version. A worker can pull ready work with `claim_next`. It can also submit evidence with `status: "done", next: true` to finish one claim, release its file locks and acquire the next eligible claim in one atomic update. When no eligible next task can be granted, the completion can still commit on its own.

Static `writePaths` take effect when a worker claims the task. Tasks with overlapping paths can enter the pool together and wait for the lock holder to finish. The event-driven scheduler rechecks dependencies, approvals, capacity and physical checkout identity before granting work. It rotates idle workers that reach their consecutive-claim limit or whose checkout cannot serve queued work. [Scheduler and lock order](DESIGN.md#v0220-共享任务池与常驻工人池)

The worker-pool protocol uses verified host creation and claim handoffs. A launch that cannot be verified stays blocked or reports the failure at the pool boundary. It never falls back automatically to a plaintext `ptm_swarm` ticket. Cross-provider launches use `server/swarm-mode-ceiling.ts` to compare sandbox scope, writable roots, network access, tool grants and approval behavior against the applicable Root and Lead ceilings. Host control probes have an 8-second ceiling and coalesce concurrent probes within the same authorization scope.

Use `claimMode: "collaborative"` when two to eight workers should contribute to one task. Choose `all` to collect all required submissions, `quorum` to finish at the configured threshold, or `review` to have an authorized reviewer settle the task. The 2A contract allows shared-workspace read-only collaboration or isolated worktrees for writing. File locks follow each `claimId`. With `send_back`, target one seat by `claimId` or return the whole task and start a new attempt.

The default 3A policy, `workerPosting: "scoped"`, lets workers use `post_tasks` for follow-up work within the source claim’s scope. They can use `propose_tasks` for review. Quota usage survives worker rotation and restarts. Swarm checks dependencies and explicit waits together, including when a worker posts work and asks to wait for it, so a task cannot wait on a chain that leads back to itself.

Swarm withdraws stale reminders after events such as an archive or `drop_task`. A board read while the Commander is busy preserves a queued failure alert. Reopening a dropped task by its original title with no explicit `taskId` allocates a fresh ID, and retries reuse that ID.

The full run snapshot has a 2 MiB limit, including up to 512 KiB of private state. As the snapshot grows, Swarm shortens long goals, progress notes and evidence on finished tasks. It marks excerpts with `[Swarm 已精简]` and reserves space for workers to finish. If a Commander sees `snapshotWarning` on a board read, collect outstanding results and finish the run before starting a new one.

#### Swarm stability in v0.22.2

- Resident worker dispatch uses `stableGeneration` with `catalogVersion: null` so a catalog refresh leaves the pool configuration generation intact. Provider control reads use `controlTimeoutMs = 5000` (5 seconds). A refresh timeout no longer strands workers in `awaiting_authorization`. Approve or deny genuine authorization requests directly on the dashboard’s **Members** tab.
- Swarm derives `workspaceManage` from the Paseo host’s `tools` and `disabledTools` at session open. With the required host permissions, automatic dispatch can create an isolated worktree using those fields alone.
- Deterministic dispatch failures stop retrying for the same `(root, role, revision, poolVersion)` and surface a specific error code. The dashboard shows an `agentId` only for workers with a created session.
- On restart, Swarm reads and verifies the active snapshot directly so a transient `status: "closed"` no longer triggers a false `SWARM_LAUNCH_MISMATCH` for a resident worker.
- Scaling down frees slots held by idle workers and workers awaiting authorization with no assignment or message in flight. Swarm rotates idle workers to serve tasks in existing worktrees.
- If a claim holder has exited, use `cancel_task` to cancel the task or `reassign_task` for a pool task. Both actions clear the corresponding `workerPool` binding.

#### Resident worker titles in v0.22.3

Swarm creates each resident worker with a readable session title based on a pending task for its role. If there is no usable task title, it uses a role-based label, with seat numbers for additional workers. These titles replace raw worker UUIDs. Once a worker claims a task, Swarm updates the session title asynchronously to show the current task.

Swarm also names the worktrees it creates. When a resident worker claims another task, the worktree title follows that task. Swarm keeps the last task title while the worker is idle and preserves manual renames. For resident workers, generated branch names include the task ID when possible and a short worker ID. Set `branchName` to choose your own.

#### macOS APFS restart recovery in v0.22.3

When a macOS restart renumbers an APFS volume's `st_dev`, Swarm verifies that the directory's `inode` and same-volume boundary still match. It automatically migrates the Swarm storage ledger directory and records the verified reboot device-number alias. Board reads and writes, the Swarm Dashboard, and access to resident workers and returned worktrees from before the restart resume automatically. Recovery fails closed if the directory was replaced or the volume boundary changed.

#### Dispatch settings and legacy runs

In v0.21, `swarmMode.dispatchStyle` controls how the Commander and Leads divide work. The default `balanced` style groups related work. Use `aggressive` for high fan-out across independent modules, tests or reviews. Check `team_get_roster` for running, reserved and pending wake-up counts before planning. Both styles share the same capacity and write restrictions.

Open `/team settings` and select **Swarm** to set the capacity, provider scope, expiry and delegation depth for the host. Each Commander is the Root of an independent run. The Root and its Leads use one task board and one pool across worktrees. A nested Commander starts a separate pool.

**Enforce Swarm-only dispatch** (`swarmMode.enforceSwarmDispatch`) defaults to on while Swarm is active, including windows opened before the upgrade. The server's `agent.open.before` hook blocks direct `create_agent` calls from a team-enabled Commander or Lead with `SWARM_PLAN_REQUIRED`, even if the child has role or preset labels. Call `team_swarm_plan` first. In legacy runs, the server creates automatic items. For legacy manual items, use only the returned nonempty `dispatches` and keep each ticket intact. The server rejects forged, expired or replayed tickets.

You can still open a top-level human session, create an [explicit nested Commander](#nested-commanders-and-subscriptions), run background tasks or reuse an existing child with `send_agent_prompt`. A nested Commander applies the policy to its own team. To allow direct creation, turn off **Enforce Swarm-only dispatch** under the advanced Swarm options in Settings or the team panel.

If a local parent lookup times out, the server checks the host directory. If it still cannot verify the parent or a Lead's ticket binding, it stops the launch with `SWARM_DISPATCH_VERIFICATION_UNAVAILABLE`. Retry after the host or run storage recovers.

Paseo 0.22.x removes `paseo.parent-agent-id` for legacy `relationship: { kind: "detached" }` creation. Composer can open a top-level Commander without a parent by setting or clearing the exact, unquoted key `metadata["paseo-team-manager.presetId"]`. When enforcement applies to the workspace, directory or session, the server checks role, preset and Swarm markers in `labels`, team keys in `metadata` (`paseo-team-manager.role`, `preset`, quoted `presetId`, `swarm-*` and `swarmUnverified`), and manual tickets. These checks also apply when a session explicitly enables team mode in a disabled workspace. An explicit Commander may select a preset. A conflicting role, an unverified dispatch marker or a record of stripped dispatch fields overrides that exemption.

The server checks quoted keys in both labels and metadata. For a new foreground session it injects Swarm tools and instructions only from a verified settings snapshot. If settings recover or change during the open hook, the server rechecks dispatch authorization before injection.

A detached request with neither a parent ID nor team markers looks identical to a human top-level session in `agent.open.before`. Distinguishing those requests requires a trusted `callerAgentId` or `source` from the host.

Automatic member creation (`swarmMode.autoDispatch`) and peer wake-ups (`swarmMode.peerWake`) also default to on. In the legacy dispatch protocol, turning off automatic creation selects manual tickets for planned tasks. Each switch persists across activations and keeps the current expiry time. All three features stop when Swarm expires or you turn it off.

An existing v0.19.0 run can resume automatic dispatch with `autoDispatch` and `peerWake` omitted if the activation window, team configuration, capacity, provider selection, delegation depth and catalog version still match. Explicit changes to those two settings can require renewed approval (`MODE_REAPPROVAL_REQUIRED`).

Set `swarmMode.maxDepth` to `1` for direct dispatch by the Root alone or `2` (default) for **Lead → Helper** delegation. The Root can set `allowLeadSpawn: true` on a depth-1 task. Its owner stays a `team-member` and can plan up to eight concurrent depth-2 Helpers once it claims the task and the host confirms native `create_agent` access. Without that capability, ask the parent to dispatch. An authorized Lead can read `remainingHelperSlots` on the board. Helpers report to their Lead. Dispatch at depth 3 or deeper is forbidden.

Changing depth preserves the activation window but changes the configuration fingerprint used by `computeSwarmGeneration`. When the Root starts the next run, unbound tickets from the previous run expire. Already bound sessions still count toward capacity.

#### Capacity and provider scope

The roster reports the saved role limit in `baseMaxConcurrency` and the effective role limit in `maxConcurrency`.

- **Shared target** (`target`) sets a pool of 1–128 slots (default 16). Each eligible role can use the entire pool. Other roles keep their regular limits and draw from the same pool.
- **Multiplier** (`multiplier`) scales each eligible role by 2–16 (default 4), up to 128 per role. A two-slot backend role gets eight slots at ×4. The Root pool sums the effective limits of dispatchable roles (including on-demand roles with concrete models) up to 128 slots.

Check the live roster or the panel’s `swarmBoard.authoritativeCapacity` for dispatch capacity. The Root computes `available = max(0, totalCap - R - P - W)`. It counts each agent once, in order of precedence.

| Count | What occupies a slot |
| --- | --- |
| R · `totalRunning` | Foreground descendants in `running` or `initializing`, including Helpers, unlabelled children and roles from previous presets |
| P · `totalReserved` | Active reservations awaiting a host session, including bindings pending host visibility |
| W · `totalPendingWakeup` | Confirmed pending wakeups, such as queued work for an idle member |

With 16 slots, nine running members, two outstanding reservations and one pending wakeup, four slots remain across the team. Each role is also subject to its own remaining limit. If capacity is unknown or exhausted, wait for a callback and refresh before planning another batch.

When an authoritative Swarm snapshot is available, `team_get_roster` and the active Commander's `team.workspace_state` report `swarmCapacity` for the entire Root pool, including second-level Helpers. Both target and multiplier modes can produce this projection. It includes `totalCap`, `totalRunning`, `totalIdle`, `totalAvailableSlots`, `capacityKnown`, `reservedCount`, `pendingWakeupCount` and `authoritative: true`. Without an authoritative snapshot, an active target pool falls back to a direct-child summary. The roster and its snapshots include `swarmExpiresAt` with the ISO 8601 deadline for a timed pool or `null` for manual shutdown.

If a child scan fails or is canceled, the roster reports `agentListError: "agent-list-unavailable"`, marks occupancy as unknown and sets every role’s `availableSlots` to zero in all modes. Only an active `target` pool eligible for the direct-child fallback retains its cap with `capacityKnown` set to `false` and zero placeholders for the counts. In `multiplier` mode, a failed scan sets every role’s `availableSlots` to zero and the response omits `swarmCapacity`. Query again before dispatching.

Select up to 32 provider IDs in `swarmMode.providers`, for example `["codex"]`. The empty list covers all providers and uses the regular model pools. A scoped pool requires at least one role whose primary provider the current catalog confirms as eligible. If verification fails, the roster omits `swarmCapacity` and uses regular limits. With a selection, `swarmMode.providerPolicy` controls how roles qualify.

- **`filter` (default)** applies the selected mode to roles whose resolved primary model uses a selected provider. A role using Antigravity keeps its usual limit when only Codex is selected, even if it has a Codex candidate.
- **`override`** temporarily narrows each role's pool to matching models in their existing order. DevOps can promote its own Codex candidate to primary. Roles without a match use a ready model from the selected providers, with a high-cost model eligible as a last resort. If the catalog has no suitable model, the role keeps its regular resolution. The roster marks a temporary primary switch with `swarmProviderOverridden: true`. Presets and saved session overrides retain their original models.

Swarm supports three expiry modes in v0.19.1.

- **Duration** starts a 2, 6, 12 or 24 hour window when you turn Swarm on. The default is 24 hours. Changing the duration starts a fresh window.
- **Until** sets an absolute deadline (`fixedExpiresAt`, an integer from 1 to 8,640,000,000,000,000 Unix milliseconds). Changing the deadline during an active window preserves its start time and run generation. A deadline at or before the current time expires immediately.
- **Manual** keeps Swarm active until you turn it off. Choosing manual shutoff (`durationHours: null`) or a duration clears the fixed deadline.

Turning Swarm off saves the expiry preference. If the saved deadline has passed, choose a future deadline or another mode before turning it back on. Once a window expires, editing preferences leaves it expired until you explicitly turn Swarm on again.

The next `team_get_roster` call reflects activation, expiry or manual shutoff even in a running Commander session. Expiry and manual shutoff restore each role's usual models and limits. Existing tasks finish normally. A role with three busy instances and a base limit of two has zero slots until only one remains busy.

The Swarm banner lifts the usual one-instance high-cost limit for eligible providers during the active window. Commanders can distribute independent modules, files, tests and reviews in parallel, isolate conflicting writes in worktrees and review diffs before merging. Freefall still allows one desktop operator per host, and operations on the same mobile device run serially.

#### Optional Brief approval

The Root can include a `brief` with the first plan. To require explicit approval, first call `team_swarm_board` with `action: "set_brief"`, an `operationId`, the current board revision as `expectedVersion` (`0` for a fresh board), `brief` and `briefApproval: "required"`. Add `briefAcceptance`, `briefNonGoals` and `briefWritePaths` as needed. A write boundary applies to both static paths and dynamic claim scopes.

Review the Brief in `/team dashboard` and confirm or cancel it. The Root remembers required approval across restarts and runs. Until the user confirms, `team_swarm_plan` returns `BRIEF_CONFIRMATION_REQUIRED` before reserving slots. For a new interactive child, `agent.open.before` (`reason: "create"`) follows the host’s trusted `paseo.parent-agent-id` to the local Root. The same approval check runs before the provider starts, even when intermediate sessions have no role labels. If a Brief awaits approval and the host cannot verify ancestry, retry after `BRIEF_VERIFICATION_UNAVAILABLE`. Background sessions, independent nested Commanders and resumed sessions are exempt. After confirmation, plan in the same run with a fresh `operationId`. Cancellation closes the empty run. Approval applies only to that run.

#### Plan and dispatch a batch

Dashboard and board reads can refresh the directory without interrupting a plan. Even the first plan counts pending wakeups seen by a newer dashboard read. When a concurrent write, binding or session closure invalidates a scan, the server can rescan up to three times and recheck dispatch permissions each time. If planning fails, follow the [retry guidance](#coordinate-through-the-shared-board) in the response.

Call `team_swarm_plan` with an `operationId` and either `tasks` or `fanout` for **1–32 tasks per call**. An optional top-level `goal` precedes each task’s own instructions. Each explicit task needs `roleId`, `title` and `goal`. Give tasks a `taskId` to reference them in `dependsOn`. For repeated work, set `fanout.count` to the number of distinct `targets` and use `{scope}` or `{index}` in the template.

For the v0.22 worker-pool path, include `pool: [{ roleId, count }]` to set resident worker targets. The plan validates the task graph and constraints, then enqueues the batch. The scheduler reserves write paths as claims are granted.

To select a model, set `candidate` on a task, a collaborative slot or the entire `fanout` batch. Use the numbers in the role’s live roster. The primary model is `1` and the first alternative is `2`. A slot inherits the task’s selection unless it specifies its own number. For example, on a collaborative Advisor task, `slots: [{ candidate: 1 }, { candidate: 2 }]` asks two different models to review the same work.

Paseo runs workspace setup in the background. A verified workspace can accept a session while setup is running or even if a setup script failed. If setup is blocked because the source needs approval, approve it in Paseo before trying again. For `BASE_BRANCH_NOT_FOUND`, specify an existing `baseBranch` or omit it to use the default. For `UNKNOWN_BRANCH`, check both the requested branch and its base.

Each task can carry up to 64 notes per field in `blueprintRefs`, `decisions`, `acceptance` and `forbidden`, with up to 1,500 characters per note. Private handoff notes accept absolute references and technical terms such as `nonce`. The planner trims each note and rejects blank entries, NUL, bidirectional text controls and credentials. Public summaries and events omit the notes. Authorized workers can read the original paths in their handoffs.

```json
{
  "operationId": "review-api-and-store",
  "fanout": {
    "roleId": "backend",
    "count": 2,
    "targets": ["api", "store"],
    "titlePrefix": "Review",
    "goalTemplate": "Review {scope} and report missing tests"
  }
}
```

#### Legacy ticket-based dispatch

In legacy runs, the planner checks the dependency graph (DAG) for missing links and cycles, then checks `writePaths` and exclusive `resources` against the batch and active work. For overlapping paths, serialize the tasks or use `isolation: "worktree"`. You can specify `branchName` and `baseBranch` or let the planner generate a branch name. Shared desktop locks still apply across worktrees. The Root and an eligible Lead can each register tasks and reserve the entire batch atomically. A Lead can dispatch Helpers only under its assigned task. Only the Root can start a new run.

In v0.19.2, when a member has no explicit permission mode and uses a different provider, Swarm can carry unattended access across providers. The caller and, for a Helper, the Root must each have verified unattended access. The target provider must advertise exactly one unattended mode. Swarm checks that mode's live controls against both permission limits before launch. For example, a verified Antigravity Commander with full access can launch a Codex Worker in `full-access`.

If an automatically created Worker needs approval, Swarm queues an alert for its direct parent, even before task claim and with teammate wake turned off. Alerts contain verified identifiers, request types and action choices. Check `list_pending_permissions` for full details and use `respond_to_permission(agentId, requestId, actionId)` or ask the user to decide. The Root can take over before Swarm selects a recipient if the Lead is unavailable. On a first delivery, an explicit Lead refusal also permits fallback once a queue check confirms this message ID is absent. Other messages can still fill the queue. Uncertain sends and restored requests stay with the original recipient. Manually created agents use Paseo’s native subscription.

After a restart, Swarm checks the Root’s live status before restoring alerts. A failed read defers recovery. If the Root closed while the plugin was offline, Swarm pauses delivery and withdraws queued alerts from both the Lead and the Root. While an active or draining run has outstanding approvals or delivery records, Watchdog checks them every 15 seconds. If the request is still pending when the Root reopens, Swarm resumes delivery to the same Lead or Root with the same message ID.

Each approval has one private record. Swarm writes `pending` before sending and `settled` after confirmation. It uses `retract` for a known outcome and `unacked` when a message could still arrive late. After a Root closure, `standby` keeps the original recipient for an outstanding approval. All five states take seven bytes. At the 256-record limit, new alerts wait for a slot.

Paseo v0.22.3 offers no RPC to look up a send receipt or cancel a send in flight. Within a plugin process, each message ID stays reserved until the SDK send settles, even after the 30-second local deadline. If the approval ends during the send, Swarm tries to withdraw the message as soon as the send settles.

For `unacked`, a successful withdrawal or confirmation that the recipient is missing, closed or archived ends cleanup. Otherwise Swarm requires five consecutive checks on the same host. Each must return `withdrawn: false` and a queue listing without that message ID. After the first check, Swarm waits 250 ms, 1 s, 3 s and 10 s between checks. A failed read or a host change resets the count. This gives late messages about 14.25 seconds to arrive before Swarm frees a slot for an already consumed or unsent alert. A message arriving after this window can escape withdrawal.

With automatic dispatch enabled, the service checks the caller’s live tool access, permission mode, provider, model and controls before creating each child. During creation it records that the opening session received the board tool and Swarm instructions. After registration it verifies the actual child. A pinned mode must match exactly. When the SDK request omits the mode, the actual mode must match the catalog default. Codex alone may resolve `auto-review` to `auto` if both the catalog and the live session list `auto` and it requires supervision. Every candidate must meet the Root and Lead permission limits. A drift failure stops dispatch and returns `LAUNCH_POLICY_DRIFT` with a diagnostic hint. Just before sending the first task message it rechecks both the caller and the child, including the physical checkout. Paseo accepts an unconditional send, so permissions or placement can still change between the last check and host acceptance. A bound child waits for prerequisites and accepted contracts. Use `results` to track each attempt, including `waiting_dependency`, `queued`, `started`, `manual` and failures. Each server-created member has one parent delivery path. Leave creation and subscription to the service for these entries. The first message ID must have host acceptance or matching queue evidence before ordinary notifications start. A claim by the assigned member advances the accepted task to `started`. A failed item can be handled separately from successful siblings. Closing a parent leaves uncertain host operations in `outcome_unknown` with their targets reserved for reconciliation. Check the original operation and queue before redispatching. If a worktree finishes after the local deadline, the service records its ID and closes the interrupted assignment with `WORKSPACE_RECOVERED`. To reuse it, reassign the task and provide the recovered `existingWorkspaceId`.

To use an existing checkout, set `isolation: "worktree"` and `existingWorkspaceId` on a single task in `tasks`. The checkout must be a verified linked worktree belonging to the same project and parent workspace. The service checks the branch and physical directory, including empty worktrees. Each workspace ID may appear only once per batch.

Before reuse, Swarm checks archived sessions that are still closing for active work, including sessions using the checkout through another workspace. It also checks archived session queues in the target workspace. Closed archives in other workspaces stay outside the scan budget so more than 2,000 unrelated sessions cannot hide a writer.

Pass `autoDispatch: false` for manual creation in this batch. If SDK dispatch exceeds the caller’s permissions or the host cannot verify a capability, check `fallbackReason` and `hint`. A manual item uses the host’s own permission checks. Its compact `ptm_swarm` ticket is tied to the parent, role, workspace and attempt. The initial prompt directs the child to read the board for the full assignment.

For `inherit`, the SDK starts the Worker at the verified workspace root even when the caller works in a subdirectory. Missing workspace evidence or a tool or sandbox restriction the SDK cannot enforce leads to manual dispatch. If permissions change during creation, the opening hook can reject the Worker before the provider starts.

Each manual dispatch carries its own `expiresAtMs`. The service rechecks live dispatch permissions after queuing and just before saving the batch. It saves each known manual ticket’s digest together with its task, reservation and operation receipt. If a ticket expires before delivery, the service omits it from `dispatches` and releases its slot. In mixed batches, automatic dispatch progress renews the leases of manual items awaiting delivery. If a committed batch is cancelled during fallback, check `results` for cancelled items and `existingReservations` on replay for released slots.

The SDK rotates between Roots and admits up to eight jobs per Root and 16 per host. New worktrees use a subset of four per Root and eight per host. Automatic worktree jobs can wait up to 300 seconds to start. Older snapshots default to 90 seconds. The overall creation deadline is 480 seconds. Planning reserves room for future delivery and binding records at a soft limit of 384 KiB, with a 512 KiB private state limit.

Each host tracks a digest of file and workspace claims per Root. Roots in different checkouts can publish concurrently. The same physical checkout uses one lock. A missing, corrupt or externally changed claim snapshot blocks publication with `CLAIM_INDEX_UNAVAILABLE`.

Tickets for `inherit` last **90 seconds**. Tickets for `worktree` last **5 minutes (300 seconds)**, including the time spent creating the workspace. The plugin waits up to 3 seconds for the host to return the worktree's branch and parent workspace for verification. At the deadline an unused ticket expires and Watchdog reports `reservation_timeout`. An unresolved SDK operation continues to occupy capacity until host evidence settles it, including across a restart.

Execute only the entries in a nonempty `dispatches` array through native Paseo MCP.

1. Use an assigned `workspaceId` directly. For a new `kind: "worktree"` checkout, call `create_workspace` with `createWorkspaceParams`. Copy its actual `workspaceId` into `createAgentParams`.
2. Call `create_agent` with the generated `createAgentParams`. Keep its dispatch labels and omit unused fields. The generated parameters contain zero `null` values.
3. Replace `$createdAgentId` in `subscribeAgentParams` with the returned agent ID, then call `subscribe_agent`. End the turn after the batch so Paseo can deliver completion reports to each direct parent.

A plan issues executable parameters at most once. Replaying the same `operationId` and payload returns `replayed: true`, `dispatches: []` and read-only `existingReservations`. If the first response was lost or creation failed, use `reassign_task` on the unclaimed task to retire the ticket, or wait for it to expire. Plan the same `taskId` with a new `operationId` to get fresh executable parameters.

Both Swarm tools return the same public JSON in `structuredContent` and after the blank line in `text`. A text-only host can parse the JSON to obtain dispatch parameters, board data or an error's redacted `hint`.

#### Coordinate through the shared board

Use `team_swarm_board` with `action: "read"` to see tasks, contracts and messages. The Root gets a compact index of open tasks, plus any paused members and pending worker approvals. Add `includeCompleted: true` for completed and failed tasks. Pass a `taskId` for the details of one visible task, even after it finishes.

A worker reading its own task sees the results, branches and relevant messages from direct dependencies. If a result is marked `evidenceTruncated`, read that dependency by `taskId` for its full saved evidence. Directed messages still respect their original audience.

The default page includes up to 40 revisions and targets 16 KiB for messages and contracts. An explicit `limit` selects up to 256 revisions by count. Each page keeps messages and contracts from the same revision together. `totalMessages` counts retained messages in that view. When `hasOlderMessages` is true, check `omittedOlderMessages` and `omittedOlderContracts`. Contracts can outlive their proposals in the 256-message history.

Set `beforeRevision` to `firstReturnedRevision` to fetch the preceding page, including any older contracts. A backward page sets `nextRevision` to the last revision it returned. An empty backward page sets `firstReturnedRevision` to `null` and `nextRevision` to `0`. To read forward, pass `nextRevision` as `sinceRevision`. Choose one cursor per request. With neither cursor, the page contains the latest revisions. If `sinceRevision` predates the message ring, `needsResync` is true and the page still starts with the earliest retained revisions after that cursor. Keep paging forward with `nextRevision` to read retained contracts and messages in order. Refresh the current view to account for missing messages.

When a Swarm tool returns an error, check `hint` and any field-level `issues`. The `retry` field tells the caller how to proceed.

- `same` means repeat the original request with the same `operationId`.
- `read` means check the latest state first. For a stale version, use the current version and a new `operationId` if the change is still needed. To find the current run, omit `runId` and `generation` from the read.
- `no` means stop retrying that request and address the reported problem.

Board writes use an `operationId`. For `post`, only contracts require `expectedVersion`. Other board writes require the version for the object being changed.

- Resident workers use `claim_next` with the worker version. Use `claimId` and the claim version for `update`, `post_tasks` and `propose_tasks`. In a legacy run, use `claim` and `update` with the task ID and task version. Report a blocker or `waitingOn` for `blocked` and provide `evidence` for `done`.
- Use `post` for findings, mentions, blockers, evidence or a versioned contract (`messageKind: "contract"`, `contractKey`, `contractValue`). The board rejects sensitive content and keeps a redacted ring of 256 messages. The Root or an authorized Lead can `resolve` a contract, unblock or reassign work, and record worktree integration. Accept a proposal with its contract version. Use the board revision to settle a returned worktree.
- Only the Root can `complete_run` with the current board revision after owners finish, or `reset_corrupted` with `expectedVersion: 0` to start fresh after a corrupt snapshot. When the service removes an eligible completed snapshot after 24 hours, it retains the last generation for that host and Root. The next run advances from that generation.

#### Resident worker scheduling in v0.22.5

Healthy resident workers continue claiming tasks after unrelated team settings change during an active run, such as adding a candidate model for another role. Those edits no longer leave ready tasks idle or cause a false “Waiting for resources” status. Reloading or resuming an active run automatically wakes idle workers to claim ready tasks. Approving authorization or adjusting worker counts on the Members tab also refreshes the configuration generation.

When a task is sent back for revision and the only worker in its role is ineligible to reclaim it, Swarm automatically replaces that worker so a new session can claim the next attempt.

#### Peer notifications and idle runs

For a `mention`, choose exactly one of `toAgentId`, `toTaskId` or `toRoleId`. Role targeting expands to current members at write time, up to eight recipients for a member and 32 for the Root. Doorbell allows 64 deliveries per run per minute. Each minute the Root can send 32 directed mentions and each other sender can send eight. A directed `blocker` can identify the task that needs to act. The parent receives a separate redacted alert while the original text stays within its audience. Members see authorized messages and events for their current binding.

Doorbell merges notifications for 500 ms. A completed turn or a Desktop QA release triggers another delivery check. The shared Watchdog rechecks persistent busy conditions every 8 seconds. After saving a message, Doorbell checks the live session, queue and Desktop QA lock again immediately before sending. A local deferral preserves the sender’s rate allowance.

During a pause, Swarm saves pending alerts and completion notices. It delivers those that still apply when the session resumes.

- **Failed turn.** Automatic notifications resume after the next successful turn. Send a message to the session to get it moving again.
- **Manual stop.** Send a message yourself in that session and let the turn finish successfully. If another turn was already starting when the previous one was interrupted, Swarm follows the new turn.
- **Failed start.** Paseo may have put the message back in a paused queue. Open the session and send a message. To replace a worker, archive its session. If it already claimed a task, wait for any other claimants to exit and finish any child tasks. The Commander can then use `resolve` with `reassign_task` to put the task back in the queue.

In v0.22.4, Doorbell deduplicates repeated `suppressed` wake events for the same pause or rate-limit condition. Rechecks while the Swarm Dashboard is open avoid duplicate activity entries and journal writes. When a member reaches a terminal state, Doorbell prunes stale pending notifications for that member.

Reading the board or an event page acknowledges only the consecutive visible events covered by the response from the previous read position. A skipped page or truncated result leaves gaps unread. When older events have expired, page forward from `afterSeq` equal to `evictedThroughSeq` to cover the retained history. For an uncertain send, the service checks the host queue first and reuses the same ID, redacted text and authorized source for a retry. Each item in a retry must still be authorized under the current peer wake setting. A queue-confirmed mention keeps its unread position even when peer wake is off. If the original payload or authorization is unavailable and the queue stays unreadable, Doorbell makes up to three further checks before recording `DELIVERY_UNKNOWN` and moving on. Members can act on useful information without sending acknowledgment messages. Watch `peer_wake` in the activity feed for delivery outcomes, even when the task revision stays the same.

After 180 seconds without task progress, Stall checks the current run’s members and their live queues. It prioritizes the oldest unread directed request, then a bound Worker ready to claim, an idle Worker with unblocked work, a Lead ready to summarize completed Helpers, and finally the Root for approvals, failures, dispatch or integration. Active turns, pending permissions, background work, held queues, in-flight dispatches and Desktop QA owners or waiters suppress reminders. Temporary exclusions trigger another check after 30 seconds when a reminder is due. If nobody can act safely, the dashboard receives a redacted reminder. Swarm issues up to three reminders per progress cycle while tasks are open and at most one review reminder once all tasks end. Review the dashboard when reminders pause. New business progress resets the count.

#### Parent alerts and recovery in v0.21.1

Swarm host scans now exclude archived sessions by default. Swarm calls `ref.refresh()` on demand for missing callers, their ancestors and Desktop QA lock holders or waiters. This cuts daemon list traffic and prevents host-wide `HOST_UNAVAILABLE` errors when archived sessions push the total past the former 2,000-session limit.

When the Root is the only member who can act on a stall, it can receive its own reminder. During an active run, Swarm also routes critical alerts from automatically dispatched members to their direct parent even with `peerWake` off. If a Helper’s Lead is unreachable or paused, an available Root takes over. Routine teammate notifications still require `peerWake`.

- Swarm reports a task failure once per attempt. It also alerts the parent when a turn fails, is canceled, or ends with a recognized provider error despite a `completed` status. For example, a reply consisting of `request failed (code 503)` triggers an error alert. Swarm classifies the error as `upstream_5xx` and keeps the original output private.
- Before releasing an exiting member’s binding, Swarm records unfinished work, including exits before claim. It checks whether any bound siblings still have work so the parent can wrap up when the last one exits. If a Lead exits with active Helpers, the Root receives a single alert covering the unfinished children.
- A stale provider catalog triggers a refresh and another capacity check. Swarm retries deferred wake-ups and escalates prolonged waits as `capacity_starved`. The parent can inspect the roster and board to decide whether to free capacity or reassign work.

Swarm persists parent alerts and their message IDs in the Root snapshot before sending. After a cold restart, it checks the host queue for uncertain deliveries before retrying. Saved deduplication keys prevent a repeated event from sending the same alert again.

When the 256 alert slots fill, Swarm groups excess alerts by recipient and wake policy. `parentAlertOverflows` holds up to 256 buckets keyed by `(recipientId, peerWakeRequired)`. Each recipient can have one exempt bucket (`false`) and one gated bucket (`true` or a missing flag in an older row). Gated summaries wait while `peerWake` is off. Compaction preserves outstanding buckets within the 512 KiB private state budget.

When Swarm freezes the message text, `frozenOverflowCount` records how many alerts the text already summarizes. Later arrivals accumulate separately in `overflowCount`. Only confirmed queue acceptance consumes the frozen count. If a board read settles the alert before enqueueing or delivery fails, Swarm restores that count for a follow-up.

#### Claim files and review work

For files selected during implementation, declare a relative scope such as `"claimScopes": ["src/api"]` in the plan. The owner first claims the task, then calls `claim_files` with concrete `paths`, `taskId`, `attempt`, `expectedVersion` and `operationId` before editing. Use `release_files` with the latest task version when finished. Each request takes up to 16 paths. A scope defines where a member may claim files. Only a successful claim reserves them.

In a worker-pool run, the workspace coordinator ties file occupancy to the active `claimId`. For `claim_files` and `release_files`, continue to pass the current task version as `expectedVersion`. Claim status updates use the claim version.

Two Roots on the same host cannot claim overlapping paths in the same physical workspace or nested checkouts. Missing snapshots or a changed storage directory block new claims with `CLAIM_INDEX_UNAVAILABLE` until the index can be verified. A conflict rejects the entire batch. For a claim held by another Root, the response identifies the holder only by `rootRef`, `taskId` and `roleId`. Independently verified worktrees can use the same relative path.

- **Return work for revision.** The Root or the direct Lead can `send_back` a `done` task with its current `attempt`, version and `feedback` before acceptance, merge or downstream execution. If the goal or delivery evidence has been shortened, create a new task with full instructions. In the worker pool, another eligible worker can take the new attempt. In a legacy run, replan the same `taskId` with a new operation and a new agent. The old ticket retires and the handoff includes feedback and the Brief. The new session’s working directory must resolve inside its assigned workspace and outside any protected worktree. After reviewing the old worktree, the Root uses `resolve` with `resolution: "settle_returned_worktree"`, the returned attempt and current board revision to release its protection.
- **Drop an orphan.** The Root or direct Lead can use `resolve` with `resolution: "drop_task"` on a pending task or one whose owner has exited. A newly bound session has 30 seconds to register. A missing directory entry during startup cannot establish exit. After registration, a fresh scan or a host close or archive event can confirm exit. A successful drop records a redacted blocker, marks just that task `failed` and releases its claims and reservations.

#### Follow a run

Open `/team dashboard` for the full-width, Antigravity-style Swarm Dashboard. In v0.22.0 its four tabs share a live view of the selected Root’s task and worker pools. Starting in v0.22.7, the dashboard shows an empty board or the existing run snapshot even when the workspace's unarchived Root session is closed.

The dashboard reconnects as needed when the app or browser returns to the foreground. If it still cannot sync, the dashboard and event drawer explain why the board may be out of date. Select **Retry** to refresh it.

| Tab | What you can do |
| --- | --- |
| **Overview** | See ready and waiting tasks, progress, dependencies, blockers, contracts and recent activity. Use authorized quick actions for tasks and proposals, or confirm or cancel a pending Brief. |
| **Board** | Read up to 50 recent message cards, expand long messages, search literal text or filter by kind, audience or participant, and follow `#N` references to messages and tasks. Inspect file occupancy by `claimId`. |
| **Members** | Adjust worker counts, review claims and open sessions across worktrees. Workers marked **Stopped** show a reason and next step. Retired workers and other off-board subagents appear separately. |
| **Graph** | Trace the hierarchy, directed message counts and arrowless co-participation edges in a stable React Native layout. Focus a member to inspect connections or filter the Board. |

If a worker needs approval, open **Members** to see whether settings changed or Swarm could not verify permissions. Review the current settings and select **Allow** to check again. Swarm uses the current preset and model, then continues automatically if the check passes. If the role was removed, select **Deny**.

Three RPCs support the dashboard. `team.swarm_pool_mutate` handles task and pool changes, `team.swarm_pool_decide` handles proposal and authorization decisions, and `team.swarm_pool_detail` reads participant and submission history. The server checks caller identity and the selected host, workspace and Root. Writes also check the requested run and versions.

Other active subagents (`otherAgents`) share the Root's [capacity pool](#capacity-and-provider-scope) and contribute to occupancy when running, initializing or awaiting wake-up. Only tasks on the board contribute to progress. Even before the first run, a verified Root with Swarm active can see these sessions and the authoritative pool totals update live.

For a compact view, open `/team` and expand **Tree / Tasks / Feed** (成员树 / 任务 / 动态). Select a dependency to locate its task or an available owner to open the session. The left sidebar shows live workspace badges for running members, attention items and draining runs. The event-driven Watchdog shares one timer for the next deadline across all Roots, with zero continuous polling. It recognizes `waitingOn`, pending approvals and desktop locks so a Lead waiting on a Helper avoids a false stall warning.

The visible panel subscribes to `team.swarm_updates` when team mode is enabled, a workspace is selected and Swarm is active or the board is active or draining. Each subscription and reconnect starts with a `sync` event carrying the board revision, journal cursor and current counts. A workspace subscription with no active Root receives `rootCommanderId: null` and zero counts. Expanding a missing board or refreshing it fetches `team.swarm_board_detail` on demand with `workspaceId` and `rootCommanderId`. Hiding the panel releases the subscription.

The structured event journal uses its own sequence, independent of board revisions and chat messages. Call `team_swarm_board` with `action: "events"` to read visible events, optionally filtered by `taskId` or `kind`. Use `afterSeq` for updates or `beforeSeq` for older history. The journal retains up to 512 events within 192 KiB per Root. Refresh the board when `needsResync` is true.

#### Dashboard protocol in v0.20.0

The v0.22 server adds separate `poolProjectionVersion: 1` negotiation for live pool fields and events. Existing clients that omit it keep their strict legacy real-time payloads and cursor semantics while the server runs v0.22. Clients that negotiate it receive worker, task, participation and file-claim details.

When `team.workspace_state` advertises `dashboardVersion: 1`, the dashboard requests that version on `team.swarm_board_detail` and `team.swarm_changes`. It also subscribes to `team.swarm_directory_updates` for the workspace and Root. The subscription shares the workspace badge directory stream, so renames and membership changes refresh the view without continuous polling. Older servers receive the original board requests and use `team.swarm_updates` alone.

The v0.20.0 server supports v0.19.1 and v0.19.2 clients. Both `team.workspace_state` and `team.preview_prompt` keep the strict `swarmMode` format and return the configured dispatch preference in the optional top-level `swarmEnforceDispatch` field. When clients omit `dashboardVersion`, `team.swarm_board_detail` and `team.swarm_changes` keep the legacy responses for active runs, missing runs and runs draining after expiry. The v0.19.0 decoder predates `swarmMode.fixedExpiresAt` and the board fields `agentTitles`, `removedAgentTitleIds` and `agentTitlesAuthoritative` introduced in v0.19.1. It rejects responses containing those fields.

The workspace summary, V1 detail and V1 changes include up to 1,500 characters of each message, including directed messages, contracts and messages without a separate summary. Swarm checks the entire body for secrets before applying the length limit and replaces a flagged body with `[REDACTED]`.

The optional `dashboard.otherAgentsActiveCount` counts each verified off-board session once if its status is `running` or `initializing`, or if `pendingWakeup: true`. The server counts these sessions before applying display limits. The graph includes only edges between displayed members. Message routes retain historical recipients.

V1 detail returns `ok: true`, `found: false`, `board: null` and `dashboard.runId: null` for a verified empty run, with `authoritativeCapacity` and titles at the top level. A failed lookup returns `ok: false`. For a live run, join `dashboard.messageRoutes` to `recentMessages` by `messageId`. Graph counts cover up to 256 retained messages, so they can include messages outside the Board's 50-card window.

V1 detail and change responses carry `agentTitles` at the top level. The workspace summary and legacy detail carry them inside the board. Each entry pairs an `agentId` with a single-line session title of up to 160 characters. The server checks the current directory, the verified host’s title cache and then the SDK within a shared 30 ms lookup budget. After checking the revision, replace the title map only for a complete board with `agentTitlesAuthoritative: true`. For a partial board or any incremental update, merge the returned titles and clear the IDs in `removedAgentTitleIds`. These IDs represent confirmed empty, invalid or sensitive titles. Keep the previous title when a lookup times out or fails.

#### v0.19.1 client interfaces

| Interface | Scope and validation |
| --- | --- |
| `team.swarm_runtime_status`, `team.swarm_runtime_status_updates` (subscription) | Read the host’s latest automatic dispatch fallback or policy rejection with its reason code and timestamp. The subscription sends the current value immediately and follows changes. A successful dispatch, shutdown, expiry or new activation clears the warning. |
| `team.swarm_events`, `team.swarm_changes` | Read event pages and board changes for a verified workspace, Root, run and generation. |
| `team.swarm_brief_decide` | Confirm or cancel a pending Brief from the user interface. The server checks the board revision and Brief version. |
| `team.workspace_badges` (subscription), `team.workspace_badges_snapshot` | Share counts by workspace. `swarmRootCommanderIds` lists up to 32 active or draining Roots with team mode enabled. `swarmRunning` counts running or initializing members bound to those runs across worktrees. A snapshot restores the cursor after a gap. If run storage is unavailable, an incomplete snapshot retains directory counts such as running sessions and attention requests. |
| `team.project_teams_list`, `team.project_team_preview`, `team.project_team_export` | Discover project files, verify the selected file and digest, or export a saved preset under the project root. |
| `team.planning_prepare`, `team.planning_validate` | Bind model keys to a session and request, then check the proposal against those keys and the live catalog. |

## Changing models in an existing Commander session

Ask a Commander to change a member's model by saying “Switch backend to `codex/gpt-6.3-astra`.” The Commander uses `team_update_member_model` to save an override that locks the role to one model for that session. Clearing the override restores the role's full preset pool.

Starting in v0.3.1, editing a role's model configuration or restoring its defaults in Settings supersedes a session override saved against a different configuration. Overrides from v0.3.0 stay active until reset or rewritten. On the next task, an existing Commander reads the latest roster before dispatching. When a Commander opens or resumes, its instructions also include any detected sync plans for its existing subagents. Paseo 0.17.1's reload API can interrupt a turn, so active sessions get freshness through the live roster.

The Commander checks the live roster before assigning work. A session using a recognized alias matches the same pool entry as one using the current model ID. If that model is unavailable and its provider has another candidate, the Commander waits for the session to become idle before using native `update_agent` to sync it. Both team tools report drift for busy instances as deferred and omit executable sync parameters. When a different provider is needed, the Commander creates replacements only for actual tasks, hands off a context summary, and archives the previous session once its replacement takes over.

Model updates preserve existing session permission modes. A new agent can inherit an explicitly configured mode from the exact provider/model slot, including a candidate slot. Automatic matching, fallback and sync plans leave permission mode selection to Paseo or the user. When a controlled feature is cleared, an in-place sync restores its catalog default if the current value differs and the target model's catalog describes that control.

The workspace state RPC includes live direct children of local Commanders in other worktrees. It returns their actual workspace IDs and directories, marks them with `isExternalWorktree`, and computes drift against their parent Commander's plan. A panel scoped to an active local Commander loads that Commander's external children. A workspace-wide view loads them for all active local Commanders, excluding unrelated external agents. Only local Commanders participate in automatic selection. A unique Commander supplies its `activeCommanderId`, effective preset, resolved members and session overrides. A selected agent’s own directory takes precedence over a workspace path. The `team.clear_session_overrides` RPC clears one role or all overrides and serializes the write with `team_update_member_model` for that Commander.

## Archiving stale subagents

Starting in v0.9.0, `autoArchiveStaleSubagents` defaults to `true` for new and existing v9 settings. Set it to `false` to disable automatic scans. This setting leaves model overrides and sync fingerprints intact. An enabled Commander opening or resuming and a confirmed member or unmanaged child finishing a turn trigger background scans. Nested Commanders never trigger their own parent’s scan on turn completion. Each Commander gets one scan at a time and a 30-second cooldown after it finishes. Changing team mode cancels that Commander's current automatic scan.

**Only leaf sessions are eligible.** Paseo 0.22.1 can recursively archive descendants in the same workspace or detach descendants with an open tab or a different workspace. The roster and cleanup therefore protect every session with an unarchived child, including background and closed children. Before archiving, the server checks the target and its children again in the same per-session queue used for promotions and mode changes.

- **Closed sessions** become eligible five minutes after their last update, including helpers without a role. A missing or invalid timestamp counts as old. The next scan handles them. Archiving a conversation leaves Git worktree files intact.
- **Idle sessions** with a role label or role metadata compete within their Commander's workspace. Each role keeps one session, preferring an in-sync instance, then one that can update in place, then an unresolved or old-provider instance. Within each group the newest wins. A lone old-provider instance stays available for handoff.
- **Four layers of archive protection** cover nested Commanders, conflicting identities, unconfirmed historical teams and ancestors of protected descendants. The plugin also skips running, initializing, errored and background agents, idle agents in other worktrees, and idle agents identified only by title. The roster lists up to eight eligible IDs with reasons and the total when manual cleanup has candidates.

Swarm cleanup runs in two stages. First it selects eligible Helper leaves. A fresh host scan must confirm their removal before the Lead can qualify. Cleanup combines desktop lock holders and waiters with Swarm protection for active task owners, reservations, pending wakeups, Watchdog references and their ancestors. Active file claims, unmerged worktrees and returned worktrees awaiting settlement also block cleanup.

For immediate cleanup without the five-minute grace period, use General & maintenance for the whole host or the team panel for one Commander. Both call `team.archive_stale_subagents`.

| Input | Scope |
| --- | --- |
| `{ commanderId: "…" }` | One Commander's direct children and eligible Swarm Helpers |
| `{}` or `{ includeAllCommanders: true }` | All workspaces on the host, grouped by parent. The empty object is retained for compatibility. |

Unknown keys, `includeAllCommanders: false` without an ID, and an ID combined with `includeAllCommanders: true` are rejected before scanning.

Host-wide manual cleanup reaches closed children even when their parent is closed or missing. A targeted cleanup requires an active Commander. Only active, team-enabled Commanders participate in idle cleanup. The server refreshes each closed or idle candidate, checks its ownership and QA locks, and skips unavailable or changed snapshots. Refresh and archive are separate host operations, so a turn can still begin between them.

The response includes `ok`, `archivedCount`, `keptWarmCount`, `skippedBusyCount`, `skippedWorktreeCount`, `failedCount` and nullable `error`. A page read failure stops the scan before any archive. Individual archive failures let the batch continue and return `ok: false` with the first error and the actual counts.

## Reloading idle sessions across the host

v0.8.2 adds the `team.reload_idle_sessions` RPC for an explicit action in global Team Manager Settings. Call it with `{}` to reopen idle sessions with the current configuration across **all workspaces on the connected host**. This includes sessions outside the current team. Saving settings alone does not trigger a reload.

The server skips archived, background, closed and errored sessions. It counts running and initializing sessions as busy and rechecks each idle candidate just before reloading it. If a refresh is unavailable, fails or returns no snapshot, the server uses the listed state. Paseo checks and reloads in separate calls, so a turn that starts in between could still be interrupted.

The response gives `reloadedCount`, `skippedRunningCount` and `failedCount`. Individual failures leave the remaining sessions eligible and return `ok: false` with the first message in `error`. A listing failure returns `ok: false` and zero counts before any reload. A successful scan with no idle sessions returns `ok: true` and `reloadedCount: 0`.

## Team and Swarm tool timeline

In v0.22.3, calls to `team_swarm_board`, `team_swarm_plan`, `team_rename_session`, `team_update_member_model`, and `team_desktop_qa_lock` appear as compact, single-line timeline entries in English and Simplified Chinese. Each collapsed row uses a localized tool label and summarizes actions, resolutions, statuses, and errors. Expand it to see the call details.

In v0.22.4, compact tool rows align with Paseo's native thinking and command execution rows. A single 12 px icon sits at the left edge, text starts 22 px from that edge, and the collapsed row uses the host's base text size.

## Roster timeline details

The `roster-timeline` v1 snapshot can include `swarmProgress` with the run ID and revision, Lead and Helper counts, task totals by status, reservations, warnings, errors and the current bottleneck. Older cards render without this optional summary.

In v0.5.3, the shared roster card parser recognizes Lazy MCP `call_mcp_tool` wrappers used by hosts such as Antigravity CLI. It handles both shell entries (`MCP Tool team_get_roster`) and structured tool input, as well as direct names such as Oh My Pi's `paseo / team_get_roster`. JSON-encoded output uses the same snapshot and text extraction as object output. Plain text is preserved.

The roster card can render embedded output from `team_get_roster`. Otherwise, the read-only `team.roster_call_detail` RPC looks up the snapshot by agent and timestamp. Each recorded snapshot can bind to one call ID and serve repeat views of that call. If there is no reliable match, including after a daemon restart, the RPC returns the current roster with a live fallback label. Call snapshots and bindings are kept in a bounded, in-memory cache. Timeline data stays at version 1. Older snapshots receive schema defaults for the new capacity and worktree fields.

The Commander instructions now say to follow the host's MCP calling convention. For lazy-loaded tools, use `call_mcp_tool` with `ServerName="paseo"` and use the tool names the host exposes instead of guessing `mcp_paseo_*` names. If Better Paseo also handles the timeline, allow `team_get_roster` in its `passThroughTools` so Team Manager can render the roster card.

## Swarm recovery and task handoffs in v0.23.0

- **Resume a run.** If Swarm expires or you disable Swarm or the team, re-enable it within 30 minutes. Unfinished work resumes automatically with the same assignments.
- **Adjust concurrency.** You can lower the limit below the number of resident workers. For example, with eight workers and a limit of three, an idle worker can take the next ready task when fewer than three members are busy.
- **Keep working while teammates sleep.** Swarm wakes a sleeping resident worker when a matching task is ready. Members can deliver results while the top-level Commander or a Lead sleeps. Swarm wakes the supervisor to receive the update. You can still approve requests from the dashboard.
- **Recover after a restart.** Paseo has five minutes to resume interrupted assignments. The Commander gets one exit alert for each that stays interrupted. Reopening the worker cancels any pending alert for that interruption.
- **Follow progress.** Idle sessions receive alerts, mentions and the first message for a new assignment even while background commands run. Swarm groups completion notices for independent tasks assigned directly by the Commander into five-minute windows. When all tasks finish, the Commander gets an immediate update.
- **Reopen a conversation.** After a plugin update or reload, you can open workers from finished runs as regular team members and send them messages.
- **Read messages and handoffs.** The dashboard’s **Board** tab and the workspace overview show message text by default. Expand long messages on the Board to read them in full. Only suspected secrets trigger `[REDACTED]`. Authorized teammates can read task instructions, contracts and handoffs as written once they pass validation, including file paths, patches and error messages.
- **Find the right worktree.** A new worktree takes its name from the first task its worker actually claims. The title follows later assignments unless you rename it yourself.
- **Track dashboard changes.** The dashboard redraws only what changed to reduce lag and shows when you’re offline or reconnecting. It includes Chinese role names, wraps text on narrow screens and uses accent colors where they provide enough contrast.
- **Review proposed changes.** The Commander checks the evidence independently and makes the final decision on blockers and rework. The default Reviewer and Advisor instructions distinguish reproducible blockers in normal use from hypothetical cases and optional safeguards. Settings upgrade to v10 automatically, updating the previous default prompts and preserving custom text.

## Fixes in v0.23.1

- **Review reminders.** Once all tasks end, Stall sends at most one review reminder for the current progress cycle and skips failures from earlier cycles. Swarm saves the pause immediately when the Commander reads the full board, reads the latest progress or Stall event (even across a gap in the read cursor), or submits a plan that only shrinks the pool. A new plan commits the tasks and the updated progress sequence together. The Watchdog restarts and Doorbell discards unsent reminders from the previous cycle.
- **Deleted worktrees.** After verifying an archived pool run, Swarm revokes claims for the missing checkout, records `WORKSPACE_RETIRED` in each affected task’s participation history, and releases the corresponding workers and leases. Collaborators and idle workers in other checkouts keep their seats. Each recovery can retire up to 256 missing workspaces and has a separate retry budget for concurrent writes. This lets other Commanders claim work again after a deleted checkout caused `CLAIM_INDEX_UNAVAILABLE`.
- **Managed workspaces without a project.** If an older Paseo server cannot read the session, the composer’s team pill shows a read-only label, the local role when available, and **Retry**. The session stays usable. The pill still requests session state, so team controls return automatically after upgrading to a Paseo version that supports these workspaces.

## Structured review rulings in v0.24.0

During an active Swarm run, the root Commander can accept or reject a blocker or finding. A Lead can use the board tool for tasks they manage. Authors cannot rule on their own reports. Every decision, including a change of ruling, requires a reason.

- **Dashboard.** For worker pools, open **Overview → Review Rulings** to see pending blockers and findings from Reviewers and Advisors alongside earlier decisions. In runs with or without a pool, **Board** cards show the current status, decision maker and reason. You can rule or change a ruling inline. **Activity** records each decision and shows the reason only when it matches that revision. The sidebar feed shows the latest outcome.
- **Write a ruling.** Use MCP `team_swarm_board(action:"resolve", resolution:"rule_finding")` with `decision` set to `accepted` or `rejected`, or RPC `team.swarm_pool_decide(decision:"accept_finding"|"reject_finding")`. Supply `messageId`, `reason`, `operationId` and `expectedVersion = ruling?.revision ?? revision` from the message. The RPC also takes the workspace and root Commander IDs. Each successful write emits a `finding_ruled` audit event. A stale version returns `VERSION_CONFLICT`. Read the latest ruling before submitting a new decision. Retry an unconfirmed write with the same operation ID and version.
- **Reminders.** Doorbell retires the pending alert for the ruled blocker. It withdraws a queued batch only when every reminder in it has been read or is stale. After a restart, it keeps multi-item batches and withdraws a stale blocker only when the receipt identifies that single event.
- **Compatibility with v0.23.1.** Check `team.workspace_state.reviewRulingsSupported === true` before sending `includeReviewRulings: true` to `team.swarm_board_detail`, `team.swarm_changes` or `team.swarm_events`. Omit the flag on older servers. The embedded workspace board and requests without this opt-in retain the earlier message and event formats, including for clients that request `poolProjectionVersion: 1`.

## Improvements in v0.24.1

- **Swarm Dashboard.** With one main pane, the dashboard opens on the right at about one third of the workspace width (`0.33`). With multiple main panes, it reuses the rightmost one and preserves your pane widths. If an older host rejects the requested placement, the plugin tries `beside` and then a main pane.
- **Native desktop support.** The Swarm shortcut detects split panes on Electron, the web and Paseo's native GPUI clients for macOS, Linux and Windows (`react-native-gpui`). Native macOS and iOS clients use Menlo for monospaced text. Board cards measure text at scale `1` if `PixelRatio.getFontScale()` is unavailable or returns an invalid value. Both `requirements.paseo` and `requirements.app` stay at `>=0.22.0` for full backward compatibility with the Electron client (Paseo 0.23.2) and the iOS and Android apps.

## Fixes in v0.24.2

- **Native desktop layout.** The embedded Swarm Board now sizes itself to its messages in GPUI. Removing `flex: 1` from children of auto-height columns also keeps narrow panel headers, the project workspace selector and Desktop QA notices visible.
- **Worker recovery.** If a launch fails after creating a session, Swarm checks the unassigned worker's session before releasing its slot. A confirmed close, archive or deletion lets the same plan start a replacement and lets the Commander finish the run. A live session or an inconclusive check keeps the slot reserved.
- **Worktree claims.** Deleting an archived worktree outside Paseo could leave other teams stuck on `CLAIM_INDEX_UNAVAILABLE`. Swarm now invalidates the cached index, verifies the deletion and archive with the host, and releases stale claims.

## Fixes in v0.24.3

- **Resident scheduling.** Swarm skips workers that Paseo reports as waiting (`waitingOn` or `localWaitingOn`) or running background commands (`backgroundWork`). If a wait flag is the only blocker for 60 consecutive seconds and a ready task has no other eligible worker, Swarm can replace the pool slot within capacity limits. The original session stays available.
- **Manual turns and reminders.** Swarm rechecks for a new manual turn under the run lock before replacing a worker. A wait flag on an otherwise idle, unassigned worker no longer suppresses stall reminders for the team.
- **Restart recovery.** After a Paseo restart or plugin reload, Swarm resumes pending wakeups for workers with active assignments while the top-level Commander stays asleep. Pauses on the Commander or worker still apply.

## Swarm model selection and cancellation in v0.24.4

- **Multi-model reviews.** The Commander can choose a roster candidate for each task, collaborative slot or fan-out batch. Direct dispatch also honors the selection. For an alternative model, the pool records the provider and model at enqueue time. The selection survives roster reordering, restarts and launch approval. If the model goes offline, its work waits while other ready tasks proceed.
- **Worker matching.** Swarm matches claims to the selected model and fills uncovered slots as capacity becomes available. A full pool can rotate out an unassigned worker using an unavailable model or one whose only activity has been waiting for at least 60 seconds.
- **Cooperative cancellation.** When the Commander cancels a pool task, Doorbell asks each online claimant to stop and return the claim, even with peer wakeups off. Returning a claim withdraws that worker’s queued notice and frees the worker for another task. A pending notice can still be delivered after a restart if its cancellation event has rolled out of the journal.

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

From the repository root, install the locked dependencies and run the checks.

```bash
npm ci
npm run typecheck
npm test
npm run version:check
```

The plugin uses runtime libraries supplied by Paseo. You can load it directly from the source tree.

- `npm run version:set -- <version>` updates the release number in the package manifest, lockfile, plugin manifest and documentation. Supply a semantic version without the leading `v`. Run `npm run version:check` to verify that all release numbers match.
- `npm run test:scale` uses a simulated host to check that 128 resident workers each claim and finish a separate task. It also checks host calls, storage writes, snapshot size and board response sizes.
- GitHub Actions runs `npm ci`, type checking, the full test suite and the version check on Ubuntu and macOS for pull requests and pushes to `main`. Pushes to `main` also run the scale test on Ubuntu.

## License

Paseo Team Manager is released under the MIT License. See [LICENSE](LICENSE).
