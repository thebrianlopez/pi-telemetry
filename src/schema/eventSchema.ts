/**
 * Vendored snapshot of the canonical automation-metrics event schema.
 *
 * Source of truth: `core/schemas/event-schema.yaml` (symlinked as
 * `~/.claude/event-schema.yaml`). This file mirrors ONLY the event types this
 * package writes or correlates against, including context snapshots and
 * compaction lifecycle events.
 *
 * Why vendored instead of parsed at runtime (TDD F-007 §Rationale):
 * Alpine ASG instances and CI have no `core` checkout, so a runtime YAML read
 * would couple emission to a filesystem layout that does not exist on the
 * deployment target. Drift risk is accepted here and closed by the schema
 * parity test in F-012 / EPIC-255.
 *
 * When the canonical schema advances, bump SCHEMA_VERSION and update this table
 * in the same commit.
 */

/**
 * Contract version of the canonical schema document.
 *
 * NOTE the two conventions in play, verified against the live bus:
 *   - `core/schemas/event-schema.yaml` declares the full document version.
 *   - Some producers write the major version only; Pi writes this pinned
 *     minor version. Both validate because compatibility checks compare majors.
 *   - Additive minor revisions do not invalidate historical events.
 */
export const SCHEMA_VERSION = "2.19";

/** Major component of a schema version string: "2.18" -> "2". */
export function majorVersion(v: string): string {
	return v.split(".")[0];
}

export const SCHEMA_MAJOR = majorVersion(SCHEMA_VERSION);

/** Layer vocabulary from the canonical schema's `layers:` block. */
export const LAYERS = [
	"cloud_llm",
	"fish",
	"go_cli",
	"go_lib",
	"topology",
	"interactive_shell",
	"claude_code",
	"orchestration",
] as const;

export type EventLayer = (typeof LAYERS)[number];

/** Primitive kinds this validator distinguishes. */
export type FieldKind =
	| "string"
	| "number"
	| "boolean"
	| "object"
	| "string_or_null"
	| "number_or_null"
	| "boolean_or_null";

export interface FieldRule {
	kind: FieldKind;
	/** Permitted values. `null` is allowed independently via `*_or_null` kinds. */
	enum?: readonly string[];
	/**
	 * Whether the KEY must be present. Defaults to true.
	 *
	 * Distinct from nullability: a field may be required-but-nullable, meaning
	 * the key must exist and may hold null.
	 */
	required?: boolean;
}

export interface EventRule {
	/** The layer this event MUST carry. */
	layer: EventLayer;
	/** Metadata keys that must be present, with their type/enum contract. */
	metadata?: Record<string, FieldRule>;
}

// --- Shared enums ------------------------------------------------------------

export const HARNESSES = ["claude_code", "pi", "manual", "other"] as const;

export const PI_EVENT_TYPES = [
	"agent_start",
	"agent_end",
	"tool_execution_start",
	"tool_execution_end",
	"model_select",
] as const;

export const BOUNDARY_ACTIONS = [
	"claim",
	"handoff",
	"suspend",
	"resume",
	"release",
] as const;

export const ERROR_CLASSES = [
	"permission_denied",
	"timeout",
	"not_found",
	"validation_error",
	"network_error",
	"hook_blocked",
	"resource_exhausted",
	// Registered in core schema v2.21.
	"command_exit_nonzero",
	"syntax_error",
	"vendor_auth_required",
	"vendor_unavailable",
	"user_rejected",
	"unknown",
] as const;

export const ROUTING_LAYERS = ["fish", "go_cli", "cloud_llm"] as const;

export const APPROVALS = ["approved", "rejected", "unknown"] as const;

export const TASK_CATEGORIES = [
	"dispatch",
	"exploration",
	"bugfix",
	"code_review",
	"discovery",
	"planning",
	"configuration",
	"documentation",
	"confirmation",
	"other",
] as const;

// --- Common field contract ---------------------------------------------------

/**
 * Common fields, mirroring the canonical schema's `common_fields:` block.
 *
 * Only `timestamp`, `layer`, `event_type`, and `command` are marked
 * `required: true` there. Everything else is optional or nullable — including
 * `harness` and `agent_runtime`, which were added in v2.9 as OPTIONAL fields
 * (Registry EPIC-162 M2) precisely so pre-existing writers stay valid.
 *
 * An earlier revision of this table required harness/agent_runtime/session_id/
 * cwd and omitted `command` entirely. That would have rejected all 2,829
 * events currently on the bus, every future fish-emitted event, and the whole
 * Herdr observer surface — while silently tolerating a missing `command`.
 *
 * This validator checks CANONICAL validity. Requirements specific to this
 * package (pi harness identity on every emission) are asserted separately by
 * RG-1, which is the correct place for package policy.
 */
export const COMMON_FIELDS: Record<string, FieldRule> = {
	// required: true in the canonical schema
	timestamp: { kind: "string" },
	event_type: { kind: "string" },
	layer: { kind: "string", enum: LAYERS },
	command: { kind: "string" },

	// present in the canonical envelope but optional / nullable
	schema_version: { kind: "string", required: false },
	session_id: { kind: "string_or_null", required: false },
	agent: { kind: "string_or_null", required: false },
	cwd: { kind: "string_or_null", required: false },
	harness: { kind: "string_or_null", enum: HARNESSES, required: false },
	agent_runtime: { kind: "string_or_null", required: false },
	metadata: { kind: "object", required: false },
};

/** Compact UTC form used across the bus: YYYYMMDDTHHMMSSZ. */
export const TIMESTAMP_PATTERN = /^\d{8}T\d{6}Z$/;

// --- Event table -------------------------------------------------------------

export const EVENT_RULES: Record<string, EventRule> = {
	// ── Pi harness lifecycle (orchestration) ──
	agent_lifecycle: {
		layer: "orchestration",
		metadata: {
			pi_event_type: { kind: "string", enum: PI_EVENT_TYPES },
			session_file: { kind: "string_or_null" },
			task_id: { kind: "string_or_null" },
			// Present only on the "agent_start" lifecycle event: process.uptime()
			// in ms at session_start, covering CLI launch through extension/MCP/
			// runtime init. Optional per the validator's presence rule, so it does
			// not reject historical or non-Pi "agent_start" events that lack it.
			// Canonical: core/schemas/event-schema.yaml v2.19.
			startup_duration_ms: { kind: "number", required: false },
		},
	},
	task_boundary: {
		layer: "orchestration",
		metadata: {
			task_id: { kind: "string" },
			boundary_action: { kind: "string", enum: BOUNDARY_ACTIONS },
			from_harness: { kind: "string_or_null", enum: HARNESSES },
			to_harness: { kind: "string_or_null", enum: HARNESSES },
			reason: { kind: "string_or_null" },
			concurrent_billing_risk: { kind: "boolean" },
		},
	},
	model_routing_decision: {
		layer: "orchestration",
		metadata: {
			classification: { kind: "string" },
			model_selected: { kind: "string" },
			confidence: { kind: "number" },
			override: { kind: "boolean" },
			session_id_ref: { kind: "string_or_null" },
			baseline_model: { kind: "string_or_null" },
		},
	},

	// ── Prompt layer (cloud_llm) ──
	prompt_submit: {
		layer: "cloud_llm",
		metadata: {
			input_tokens: { kind: "number" },
			output_tokens: { kind: "number" },
		},
	},

	// ── Pi context observability (claude_code) ──
	context_snapshot: {
		layer: "claude_code",
		metadata: {
			turn_index: { kind: "number" },
			provider: { kind: "string_or_null" },
			model: { kind: "string_or_null" },
			context_tokens: { kind: "number_or_null" },
			context_window_tokens: { kind: "number_or_null" },
			utilization_pct: { kind: "number_or_null" },
			codemode_enabled: { kind: "boolean_or_null" },
			codemode_calls_session_total: { kind: "number" },
		},
	},
	context_compaction: {
		layer: "claude_code",
		metadata: {
			phase: { kind: "string", enum: ["start", "success", "failed"] },
			reason: { kind: "string", enum: ["manual", "threshold", "overflow"] },
			tokens_before: { kind: "number_or_null" },
			tokens_after: { kind: "number_or_null" },
			will_retry: { kind: "boolean" },
			aborted: { kind: "boolean_or_null" },
			from_extension: { kind: "boolean_or_null" },
			operation_id: { kind: "string_or_null" },
		},
	},

	// ── Tool + session lifecycle (claude_code) ──
	tool_use: {
		layer: "claude_code",
		metadata: {
			tool_name: { kind: "string" },
			source: { kind: "string" },
			first_word: { kind: "string" },
		},
	},
	tool_result: {
		layer: "claude_code",
		metadata: {
			tool_name: { kind: "string" },
			source: { kind: "string" },
			phase: { kind: "string", enum: ["post"] },
			exit_code: { kind: "string" },
			tool_use_id: { kind: "string" },
			first_word: { kind: "string" },
			graduation_candidate: { kind: "boolean" },
		},
	},
	tool_failure: {
		layer: "claude_code",
		metadata: {
			tool_name: { kind: "string" },
			error_class: { kind: "string", enum: ERROR_CLASSES },
			error_message: { kind: "string" },
			tool_use_id: { kind: "string" },
		},
	},
	session_summary: {
		layer: "claude_code",
		metadata: {
			tool_events: { kind: "number" },
			prompt_count: { kind: "number" },
			tool_distribution: { kind: "object" },
			model_distribution: { kind: "object" },
			input_tokens: { kind: "number" },
			output_tokens: { kind: "number" },
			total_tokens: { kind: "number" },
			turns: { kind: "number" },
			codemode_calls: { kind: "number", required: false },
			signal_source: { kind: "string" },
			// F2 (model-attribution-gap POMO, 2026-11-18): present and `true`
			// only when total_tokens > 0 and model_distribution is empty.
			// Absent (not `false`) otherwise — additive, non-breaking.
			attribution_incomplete: { kind: "boolean", required: false },
		},
	},

	// ── Routing observability (topology) ──
	layer_routing_decision: {
		layer: "topology",
		metadata: {
			recommended_layer: { kind: "string", enum: ROUTING_LAYERS },
			actual_layer: { kind: "string", enum: ROUTING_LAYERS },
			confidence: { kind: "number" },
			task_type: { kind: "string" },
			override: { kind: "boolean" },
		},
	},

	// ── Herdr observer transitions (fish) ──
	pi_session_complete: {
		layer: "fish",
		metadata: {
			workspace_id: { kind: "string" },
			pane_id: { kind: "string" },
			working_duration_s: { kind: "number_or_null" },
		},
	},
	dispatch_abandoned: {
		layer: "fish",
		metadata: {
			workspace_id: { kind: "string" },
			pane_id: { kind: "string" },
			dispatch_dir: { kind: "string" },
			claimed_sentinel: { kind: "string" },
			idle_duration_s: { kind: "number_or_null" },
		},
	},
	workspace_idle: {
		layer: "fish",
		metadata: {
			workspace_id: { kind: "string" },
			pane_count: { kind: "number" },
		},
	},
	agent_status_stalled: {
		layer: "fish",
		metadata: {
			workspace_id: { kind: "string" },
			pane_id: { kind: "string" },
			stall_duration_s: { kind: "number" },
		},
	},
};

/** Every event type covered by this snapshot. */
export const KNOWN_EVENT_TYPES = Object.keys(EVENT_RULES);
