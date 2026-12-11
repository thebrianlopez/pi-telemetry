# pi-telemetry

Pi coding agent extension that emits structured JSONL telemetry to the automation-metrics event bus.

## Install

```bash
pi install git:github.com/thebrianlopez/pi-telemetry
```

## What it does

Hooks into Pi's extension lifecycle to emit events matching the canonical automation-metrics event schema:

| Pi Event | Emitted event_type |
|----------|-------------------|
| `session_start` | `agent_lifecycle` (`agent_start`), `task_boundary` (`claim` or `handoff`) |
| `tool_call` | `tool_use`, `agent_lifecycle` (`tool_execution_start`) |
| `tool_result` | `tool_result` or `tool_failure`, `agent_lifecycle` (`tool_execution_end`) |
| `turn_end` | `context_snapshot` |
| `session_before_compact` | `context_compaction` (`start`) |
| `session_compact` | `context_compaction` (`success`) |
| `session_compact_failed` | `context_compaction` (`failed`) |
| `agent_end` | `prompt_submit`, `agent_lifecycle` (`agent_end`) |
| `model_select` | `model_routing_decision`, `agent_lifecycle` (`model_select`) |
| `session_shutdown` | `layer_routing_decision`, `task_boundary` (`release` or `suspend`), `session_summary` |

The `tool_execution_start` / `tool_execution_end` pair is emitted only under lifecycle detail `full`; the shipped default is `session`.

### Model attribution coverage

`session_summary.metadata.model_distribution` (turn count per model) is populated from two
independent paths: directly from each `agent_end` event's assistant messages (primary, covers
every dispatch path that reaches `agent_end` at all), and from the `model_select` hook as a
confirming signal (historically unreliable -- see
`~/docs/pomo/AUTOMATION_20261118T130020Z_POMO_pi-telemetry-model-attribution-gap.md` for why
this extension no longer depends on `model_select` alone). If `total_tokens > 0` and
`model_distribution` is still empty at emission time, `session_summary.metadata.attribution_incomplete`
is set to `true` so the gap is visible in the data itself rather than requiring manual investigation.

`test/schema/pi-extension-api.test.ts` type-checks this extension's assumptions about Pi's own
extension-API event shapes against the real installed `@earendil-works/pi-coding-agent` / `pi-ai`
packages (`npm run typecheck`), and flags when the installed version has moved since last reviewed.
`.github/workflows/pi-version-watch.yml` runs this gate on a schedule and opens a PR when a new Pi
version is available.

## Pi and Herdr model display

The sibling `herdr-model` extension shows the active `provider/model` in Pi's footer. Inside a
Herdr pane it also publishes the expiring `pi_model` presentation token, updating it when Pi changes
or restores its model and clearing it on clean shutdown. Herdr failures never interrupt Pi, and no
report is attempted outside a Herdr pane.

Display it in Herdr's expanded Agent sidebar with:

```toml
[ui.sidebar.agents.rows_by_agent]
pi = [
  ["state_icon", "agent", "state_text"],
  ["$pi_model"],
  ["workspace", "tab"],
]
```

Herdr-launched panes use `HERDR_BIN_PATH`; set `HERDR_BIN` only as a fallback when launching Pi another way and `herdr` is not on `PATH`.

All events carry `harness: "pi"` and `agent_runtime: "pi-coding-agent"` to distinguish from Claude Code hook events.

Events append to `~/.automation-metrics/events/YYYY-MM-DD.jsonl`.

Context snapshots use Pi's own `ctx.getContextUsage()` estimate and contain no prompt or tool content. Values remain null when Pi cannot provide a trustworthy estimate, including immediately after compaction. Pi's public `ExtensionContext` does not expose effective active-tool availability, so `codemode_enabled` is emitted as null. Actual `codemode` tool calls are counted in each snapshot and session summary.

Compaction events record start and terminal outcomes. Pi does not provide a stable identity shared by failed-compaction events, so `operation_id` is null and consumers should not pair events by guesswork.

## Schema version and compatibility

`src/schema/eventSchema.ts` vendors the event contracts this package emits. This release updates the snapshot to **2.18** with `context_snapshot` and `context_compaction`. Validation compares the **major** version, so emission remains compatible across 2.x.

The canonical `core/schemas/event-schema.yaml` is **v2.18**. `test/schema/parity.test.ts` checks that vendored event types and layers exist in the canonical schema.

## Herdr pane footer

The bundled `herdr-pane-status` extension displays `herdr pane <HERDR_PANE_ID>` in Pi's
footer when running inside Herdr, making the pane ID easy to reference from other
workspaces. It stays hidden when the environment variable is absent and does not
change telemetry or Herdr lifecycle reporting. The label is display-only.

After installing or updating, run `/reload` in Pi. If you previously installed
`~/.config/pi/agent/extensions/herdr-pane-status.ts` separately, remove that
standalone copy to avoid loading the extension twice.

## Herdr integration boundary

This package does **not** emit Herdr events. `pi_session_complete`, `dispatch_abandoned`, `workspace_idle`, and `agent_status_stalled` are written by `core`'s observer (`core/functions/herdr-event-emitter.fish`). pi-telemetry models and validates them so both producers share one event contract.

## Agent identity

Set `AUTOMATION_METRICS_AGENT` to tag events with the agent name:

```bash
AUTOMATION_METRICS_AGENT=linkari-workspace-agent pi
```

Without this env var, events emit with `agent: null`.

## Dev

```bash
# Test locally without installing
pi -e ./extensions/telemetry.ts

# Verify events
jq . ~/.automation-metrics/events/$(date +%Y-%m-%d).jsonl | tail -5
```

### Seam checks

Two test suites compare literals hard-coded here against their source of truth
in `core`:

- `test/schema/parity.test.ts` - vendored schema snapshot vs `core/schemas/event-schema.yaml`
- `test/schema/dispatchContract.test.ts` - dispatch trigger contract vs `core/functions/dispatch_emit.fish`

Both **fail** when `core` cannot be found. That is deliberate: a suite that
skips the comparison and still reports green is indistinguishable from one that
verified it. Point `WS_ORG_CORE` (and optionally
`AUTOMATION_METRICS_SCHEMA_PATH`) at a checkout, or opt out explicitly:

```bash
SEAM_CHECKS_UNVERIFIED_I_ACCEPT_DRIFT_RISK=1 npm test
```

That variable appearing in a CI config or shell profile means drift from `core`
is undetected in that environment. Treat it as a finding, not a default.
