import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import telemetry, {
	aggregateTurnUsage,
	classifyError,
	contentPlaneFields,
	contentText,
	creditModelTurn,
	dateFileName,
	emit,
	errorMessage,
	firstWord,
	formatTimestamp,
	freshState,
	opusPct,
	resolveAgent,
	resolveEventsDir,
	resolveFilePath,
	summaryMetadata,
	SCHEMA_VERSION,
	type SessionState,
} from "../extensions/telemetry.ts";

import { validateEvent } from "../src/schema/validate.ts";
import {
	assistantMessage,
	bashToolCall,
	bashToolResult,
	fileToolCall,
	userMessage,
} from "./fixtures/events.ts";

// --- Harness -----------------------------------------------------------------

/** Per-test scratch dir. Never touches the live ~/.automation-metrics bus. */
let dir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-telemetry-"));
	savedEnv.AUTOMATION_METRICS_EVENTS_DIR =
		process.env.AUTOMATION_METRICS_EVENTS_DIR;
	savedEnv.AUTOMATION_METRICS_AGENT = process.env.AUTOMATION_METRICS_AGENT;
	process.env.AUTOMATION_METRICS_EVENTS_DIR = dir;
	delete process.env.AUTOMATION_METRICS_AGENT;
});

afterEach(() => {
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmSync(dir, { recursive: true, force: true });
});

function readEvents(d = dir, date = new Date()): Record<string, unknown>[] {
	const path = join(d, dateFileName(date));
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
}

/**
 * Select emitted events by type.
 *
 * Prefer this over positional indexing: the extension also emits
 * `agent_lifecycle` around tool and session transitions, so absolute
 * positions are not stable and a test that indexes into the file is really
 * asserting on unrelated behavior.
 */
function eventsOfType(type: string, d = dir): any[] {
	return readEvents(d).filter((e) => e.event_type === type);
}

type Handler = (event: any, ctx?: unknown) => Promise<void> | void;

/** Minimal ExtensionAPI stand-in that captures registered handlers. */
function mountExtension() {
	const handlers = new Map<string, Handler[]>();
	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	};
	telemetry(pi as never);
	return async (
		event: string,
		payload: unknown = {},
		ctx: Record<string, unknown> = {},
	) => {
		for (const h of handlers.get(event) ?? []) await h(payload, ctx);
	};
}

// --- F6: Emitter -------------------------------------------------------------

describe("F6 emitter", () => {
	it("formatTimestamp produces YYYYMMDDTHHMMSSZ", () => {
		expect(formatTimestamp(new Date("2026-07-27T03:47:24.123Z"))).toBe(
			"20260727T034724Z",
		);
	});

	it("dateFileName produces YYYY-MM-DD.jsonl", () => {
		expect(dateFileName(new Date("2026-07-27T03:47:24.123Z"))).toBe(
			"2026-07-27.jsonl",
		);
	});

	it("emit creates the events dir when missing", () => {
		const nested = join(dir, "a", "b");
		emit({ event_type: "t" }, { dir: nested });
		expect(existsSync(nested)).toBe(true);
	});

	it("emit appends a valid JSON line per call", () => {
		emit({ event_type: "one" }, { dir });
		emit({ event_type: "two" }, { dir });
		const events = readEvents();
		expect(events).toHaveLength(2);
		expect(events.map((e) => e.event_type)).toEqual(["one", "two"]);
	});

	it("emit stamps schema_version and timestamp on every event", () => {
		const now = new Date("2026-07-27T03:47:24.000Z");
		emit({ event_type: "t" }, { dir, now });
		const [event] = readEvents(dir, now);
		expect(event.schema_version).toBe(SCHEMA_VERSION);
		expect(event.timestamp).toBe("20260727T034724Z");
	});

	it("emit never throws on an unwritable destination", () => {
		// A regular file stands where a directory is required -> ENOTDIR.
		// Do NOT probe /proc here: mkdirSync(recursive) under procfs blocks
		// forever on some kernels, and a synchronous block starves the event
		// loop so vitest's own timeouts never fire.
		const blocker = join(dir, "not-a-dir");
		writeFileSync(blocker, "");
		expect(() =>
			emit({ event_type: "t" }, { dir: join(blocker, "sub") }),
		).not.toThrow();
	});

	it("resolveEventsDir precedence: override > env > homedir", () => {
		expect(resolveEventsDir("/explicit")).toBe("/explicit");
		expect(resolveEventsDir()).toBe(dir);
		delete process.env.AUTOMATION_METRICS_EVENTS_DIR;
		expect(resolveEventsDir()).toMatch(/\.automation-metrics\/events$/);
	});
});

// --- F7: Agent identity ------------------------------------------------------

describe("F7 agent identity", () => {
	it("resolveAgent returns the env var when set", () => {
		process.env.AUTOMATION_METRICS_AGENT = "test-agent";
		expect(resolveAgent()).toBe("test-agent");
	});

	it("resolveAgent returns null when unset", () => {
		expect(resolveAgent()).toBeNull();
	});

	it("emitted events carry the resolved agent and harness", async () => {
		process.env.AUTOMATION_METRICS_AGENT = "test-agent";
		const fire = mountExtension();
		await fire("session_start");
		await fire("tool_call", bashToolCall("git status"));
		const [event] = readEvents();
		expect(event.agent).toBe("test-agent");
		expect(event.harness).toBe("pi");
		expect(event.agent_runtime).toBe("pi-coding-agent");
	});
});

// --- F8: Session lifecycle ---------------------------------------------------

describe("F8 session lifecycle", () => {
	it("accumulator resets on session_start", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("tool_call", bashToolCall("ls"));
		await fire("tool_result", bashToolResult("ls", "ok"));
		await fire("session_start");
		await fire("session_shutdown");
		const summary = readEvents().at(-1) as any;
		expect(summary.metadata.tool_events).toBe(0);
		expect(summary.metadata.tool_distribution).toEqual({});
	});

	it("accumulator totals tokens across multiple agent_end turns", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("agent_end", {
			messages: [assistantMessage({ input: 10, output: 5 })],
		});
		await fire("agent_end", {
			messages: [assistantMessage({ input: 4, output: 6, cacheRead: 2 })],
		});
		await fire("session_shutdown");
		const summary = readEvents().at(-1) as any;
		expect(summary.metadata.input_tokens).toBe(14);
		expect(summary.metadata.output_tokens).toBe(11);
		expect(summary.metadata.cache_read_tokens).toBe(2);
	});

	it("summaryMetadata computes duration_minutes by rounding", () => {
		const state = freshState();
		const { durationMs, metadata } = summaryMetadata(
			state,
			state.startedAt + 125_000,
		);
		expect(durationMs).toBe(125_000);
		expect(metadata.duration_minutes).toBe(2);
	});

	it("summaryMetadata computes opus_pct from model distribution", () => {
		const state: SessionState = {
			...freshState(),
			modelDistribution: { "claude-opus-4": 3, "claude-sonnet-4": 1 },
			turns: 4,
		};
		expect(summaryMetadata(state, state.startedAt).metadata.opus_pct).toBe(
			75,
		);
	});

	it("opusPct is 0 when no turns were recorded", () => {
		expect(opusPct(freshState())).toBe(0);
	});
});

// --- F9: Tool events ---------------------------------------------------------

describe("content plane", () => {
	it("resolves path, file_path, and notebook_path in precedence order", () => {
		expect(resolveFilePath({ path: "a" })).toBe("a");
		expect(resolveFilePath({ file_path: "b" })).toBe("b");
		expect(resolveFilePath({ notebook_path: "c" })).toBe("c");
		expect(resolveFilePath({ path: "a", file_path: "b" })).toBe("a");
	});

	it("returns null for non-file inputs", () => {
		expect(resolveFilePath({ command: "ls" })).toBeNull();
		expect(resolveFilePath({ path: "" })).toBeNull();
		expect(resolveFilePath(null)).toBeNull();
		expect(resolveFilePath("nope")).toBeNull();
	});

	it("never emits file contents, only a hash and a length", () => {
		const secret = "AKIAIOSFODNN7EXAMPLE";
		const f = contentPlaneFields({ path: "/tmp/a", content: secret });
		expect(JSON.stringify(f)).not.toContain(secret);
		expect(f.content_length).toBe(secret.length);
		expect(f.content_hash).toMatch(/^sha256:/);
	});

	it("suppresses the hash under capture mode off but keeps the path", () => {
		const f = contentPlaneFields({ path: "/tmp/a", content: "x" }, "off");
		expect(f.file_path).toBe("/tmp/a");
		expect(f.content_hash).toBeUndefined();
		expect(f.content_length).toBe(1);
	});

	it("hashes new_string in preference to content", () => {
		const f = contentPlaneFields({
			path: "/tmp/a",
			new_string: "post",
			content: "other",
		});
		expect(f.content_hash).toBe(
			contentPlaneFields({ path: "/tmp/a", content: "post" }).content_hash,
		);
	});
});

describe("F9 tool events", () => {
	it("tool_call emits tool_use with the bash first_word", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("tool_call", bashToolCall("  git status --short "));
		const [event] = eventsOfType("tool_use");
		expect(event).toBeDefined();
		expect(event.metadata.first_word).toBe("git");
	});

	it("tool_use carries file_path and a content hash for edits", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire(
			"tool_call",
			fileToolCall("edit", {
				path: "/tmp/x/a.ts",
				old_string: "before",
				new_string: "after",
			}),
		);
		const [event] = eventsOfType("tool_use");
		expect(event.metadata.file_path).toBe("/tmp/x/a.ts");
		expect(event.metadata.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(event.metadata.content_length).toBe(5);
	});

	it("tool_use omits content-plane fields for non-file tools", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("tool_call", bashToolCall("git status"));
		const [event] = eventsOfType("tool_use");
		expect(event.metadata.first_word).toBe("git");
		expect(event.metadata).not.toHaveProperty("file_path");
		expect(event.metadata).not.toHaveProperty("content_hash");
	});

	it("tool_result emits tool_result on the success path", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("tool_result", bashToolResult("git status", "clean"));
		const [event] = eventsOfType("tool_result");
		expect(event).toBeDefined();
		expect(event.metadata.first_word).toBe("git");
		expect(event.metadata.tool_use_id).toBe("tc-1");
	});

	it("tool_result emits tool_failure on the error path", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire(
			"tool_result",
			bashToolResult("cat nope", "cat: no such file or directory", true),
		);
		const [event] = eventsOfType("tool_failure");
		expect(event).toBeDefined();
		expect(event.metadata.error_class).toBe("not_found");
		expect(event.metadata.error_message).toContain("no such file");
	});

	it("error classification maps Pi errors to the schema enum", () => {
		const cases: [string, string][] = [
			["no such file or directory", "not_found"],
			["permission denied", "permission_denied"],
			["command timed out", "timeout"],
			["blocked by hook", "hook_blocked"],
			["something inexplicable", "unknown"],
		];
		for (const [text, expected] of cases) {
			expect(classifyError("bash", [{ type: "text", text }])).toBe(
				expected,
			);
		}
	});

	describe("classifyError taxonomy", () => {
		const cls = (text: string) =>
			classifyError("bash", [{ type: "text", text }]);

		it("keeps the original 8-class behaviour (regression)", () => {
			expect(cls("cat: x: No such file or directory")).toBe("not_found");
			expect(cls("EACCES: permission denied")).toBe("permission_denied");
			expect(cls("operation timed out")).toBe("timeout");
			expect(cls("blocked by hook")).toBe("hook_blocked");
			expect(cls("something inexplicable")).toBe("unknown");
			// old head-only precedence survives a tail that matches another class
			const long = `timeout waiting\n${"x".repeat(2000)}\nfile not found`;
			expect(cls(long)).toBe("timeout");
		});

		it("user_rejected: approval prompt turned down", () => {
			expect(
				cls(
					"stdin, but received empty or closed input; expected one of [ALLOW_ONCE, DENY_ONCE]\nCommand exited with code 1",
				),
			).toBe("user_rejected");
			expect(cls("The user rejected this tool call")).toBe("user_rejected");
		});

		it("syntax_error: JS, shell and CLI usage errors", () => {
			expect(cls("Script error: SyntaxError: Unexpected token ';'")).toBe(
				"syntax_error",
			);
			expect(cls('sh: 1: Syntax error: "(" unexpected')).toBe("syntax_error");
			expect(cls("unknown flag: --nope")).toBe("syntax_error");
		});

		it("vendor_auth_required and vendor_unavailable", () => {
			expect(cls("HTTP 401 Unauthorized")).toBe("vendor_auth_required");
			expect(cls("token expired")).toBe("vendor_auth_required");
			expect(cls("503 Service Unavailable")).toBe("vendor_unavailable");
			expect(cls("Google Calendar API has not been used in project 1")).toBe(
				"vendor_unavailable",
			);
		});

		it("command_exit_nonzero is the generic fallback, last", () => {
			expect(cls("(no output)\nCommand exited with code 2")).toBe(
				"command_exit_nonzero",
			);
			expect(cls("Command aborted")).toBe("command_exit_nonzero");
			// specific class wins over the generic exit line
			expect(cls("no such file\nCommand exited with code 1")).toBe(
				"not_found",
			);
		});

		it("classifies on head AND tail of long output", () => {
			const pad = "x".repeat(3000);
			expect(cls(`${pad}\nRequest failed: 401 unauthorized`)).toBe(
				"vendor_auth_required",
			);
			expect(cls(`Error: 503 service unavailable\n${pad}`)).toBe(
				"vendor_unavailable",
			);
			expect(cls(`${pad}\nCommand exited with code 1`)).toBe(
				"command_exit_nonzero",
			);
		});

		it("emits permission_denied and user_rejected as distinct classes", async () => {
			const fire = mountExtension();
			await fire("session_start");
			await fire(
				"tool_result",
				bashToolResult("rm x", "permission denied", true),
			);
			await fire(
				"tool_result",
				bashToolResult("y", "expected one of [ALLOW_ONCE, DENY_ONCE]", true),
			);
			const events = eventsOfType("tool_failure");
			expect(events.map((e) => e.metadata.error_class)).toEqual([
				"permission_denied",
				"user_rejected",
			]);
		});
	});

	it("contentText tolerates the shapes handlers may actually receive", () => {
		expect(contentText([{ type: "text", text: "a" }, { type: "image" }])).toBe(
			"a",
		);
		expect(contentText("raw")).toBe("raw");
		expect(contentText(undefined)).toBe("");
		expect(contentText(null)).toBe("");
	});

	it("firstWord handles empty and undefined commands", () => {
		expect(firstWord(undefined)).toBe("");
		expect(firstWord("   ")).toBe("");
	});
});

// --- F10: Prompt events ------------------------------------------------------

describe("F10 prompt events", () => {
	it("agent_end extracts tokens from assistant messages only", () => {
		const usage = aggregateTurnUsage([
			assistantMessage({ input: 10, output: 5, cacheRead: 2, cacheWrite: 1 }),
			userMessage(),
			assistantMessage({ input: 4, output: 6 }),
		]);
		expect(usage).toEqual({
			input: 14,
			output: 11,
			cacheRead: 2,
			cacheWrite: 1,
			turns: 2,
			modelTurns: {},
		});
	});

	it("agent_end suppresses prompt_submit when no output tokens", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("agent_end", { messages: [assistantMessage({ input: 10 })] });
		expect(eventsOfType("prompt_submit")).toHaveLength(0);
	});
});

describe("context and compaction telemetry", () => {
	it("emits one privacy-safe context snapshot with nullable estimates", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("turn_end", { turnIndex: 3 }, {
			model: { provider: "anthropic", id: "claude-sonnet-5-5" },
			getContextUsage: () => ({ tokens: null, contextWindow: 200000, percent: null }),
		});

		const [snapshot] = eventsOfType("context_snapshot");
		expect(snapshot.metadata).toMatchObject({
			turn_index: 3,
			provider: "anthropic",
			model: "claude-sonnet-5-5",
			context_tokens: null,
			context_window_tokens: 200000,
			utilization_pct: null,
			codemode_enabled: null,
			codemode_calls_session_total: 0,
		});
		expect(validateEvent(snapshot).valid).toBe(true);
		expect(JSON.stringify(snapshot)).not.toMatch(/prompt|tool output/i);
	});

	it("counts actual codemode tool calls without inferring availability", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("tool_call", { toolName: "codemode", toolCallId: "cm-1", input: {} });
		await fire("turn_end", { turnIndex: 0 }, {
			getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
		});
		await fire("session_shutdown");

		expect(eventsOfType("context_snapshot")[0].metadata).toMatchObject({
			codemode_enabled: null,
			codemode_calls_session_total: 1,
		});
		expect(eventsOfType("session_summary")[0].metadata.codemode_calls).toBe(1);
	});

	it.each([
		{ hook: "session_before_compact", phase: "start", payload: { reason: "overflow", willRetry: true, preparation: { tokensBefore: 199000 } } },
		{ hook: "session_compact", phase: "success", payload: { reason: "threshold", willRetry: false, fromExtension: false, compactionEntry: { tokensBefore: 180000 } } },
		{ hook: "session_compact_failed", phase: "failed", payload: { reason: "manual", willRetry: false, aborted: true, fromExtension: false } },
	])("records $phase compaction with reason and retry status", async ({ hook, phase, payload }) => {
		const fire = mountExtension();
		await fire("session_start");
		await fire(hook, payload, {
			getContextUsage: () => ({ tokens: 50000, contextWindow: 200000, percent: 25 }),
		});

		const [event] = eventsOfType("context_compaction");
		expect(event.metadata.phase).toBe(phase);
		expect(event.metadata.reason).toBe(payload.reason);
		expect(event.metadata.will_retry).toBe(payload.willRetry);
		expect(event.metadata.operation_id).toBeNull();
		expect(validateEvent(event).valid).toBe(true);
	});
});

// --- §5.3 Boundary -----------------------------------------------------------

describe("boundary conditions", () => {
	it("a session spanning midnight splits events across two date files", () => {
		const before = new Date("2026-07-27T23:59:59.000Z");
		const after = new Date("2026-07-28T00:00:01.000Z");
		emit({ event_type: "a" }, { dir, now: before });
		emit({ event_type: "b" }, { dir, now: after });
		expect(readEvents(dir, before)).toHaveLength(1);
		expect(readEvents(dir, after)).toHaveLength(1);
	});

	it("a session with zero tool calls still emits a summary", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("session_shutdown");
		const summary = readEvents().at(-1) as any;
		expect(summary.event_type).toBe("session_summary");
		expect(summary.metadata.tool_events).toBe(0);
		expect(summary.metadata.tool_distribution).toEqual({});
	});

	it("interleaved writers append without corrupting the file", () => {
		for (let i = 0; i < 50; i++) {
			emit({ event_type: "pi", i }, { dir });
			emit({ event_type: "claude", i }, { dir });
		}
		const events = readEvents();
		expect(events).toHaveLength(100);
		expect(events.every((e) => typeof e.event_type === "string")).toBe(true);
	});

	it("recreates the events dir if it is deleted mid-session", () => {
		emit({ event_type: "first" }, { dir });
		rmSync(dir, { recursive: true, force: true });
		emit({ event_type: "second" }, { dir });
		expect(readEvents()).toHaveLength(1);
	});

	it("truncates error_message to 200 chars", () => {
		const long = "x".repeat(500);
		expect(errorMessage([{ type: "text", text: long }])).toHaveLength(200);
	});
});

// --- F1: model_distribution from agent_end data (model-attribution-gap POMO) --

describe("F1 aggregateTurnUsage model attribution", () => {
	it("CT-1: returns modelTurns for two different models", () => {
		const usage = aggregateTurnUsage([
			assistantMessage({ input: 10, output: 5 }, "claude-opus-5"),
			assistantMessage({ input: 4, output: 6 }, "gpt-6-luna"),
		]);
		expect(usage.modelTurns).toEqual({ "claude-opus-5": 1, "gpt-6-luna": 1 });
	});

	it("CT-2: malformed model field is non-throwing, token totals unaffected", () => {
		const messages = [
			{
				role: "assistant" as const,
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
				model: 123, // non-string
			},
		];
		expect(() => aggregateTurnUsage(messages)).not.toThrow();
		const usage = aggregateTurnUsage(messages);
		expect(usage.modelTurns).toEqual({});
		expect(usage.input).toBe(10);
	});

	it("CT-3: non-array messages still safe", () => {
		expect(() => aggregateTurnUsage(null)).not.toThrow();
		const usage = aggregateTurnUsage(null);
		expect(usage.modelTurns).toEqual({});
	});

	it("BT-1: mixed-provider session", () => {
		const usage = aggregateTurnUsage([
			assistantMessage({ input: 1, output: 1 }, "claude-opus-5"),
			assistantMessage({ input: 1, output: 1 }, "gpt-6-luna"),
		]);
		expect(Object.keys(usage.modelTurns).sort()).toEqual([
			"claude-opus-5",
			"gpt-6-luna",
		]);
	});

	it("BT-2: zero assistant messages", () => {
		const usage = aggregateTurnUsage([]);
		expect(usage).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			turns: 0,
			modelTurns: {},
		});
	});

	it("CT: creditModelTurn dedups by key, does not double-count", () => {
		const dist: Record<string, number> = {};
		const seen = new Set<string>();
		creditModelTurn(dist, seen, "0:gpt-6-luna", "gpt-6-luna", 1);
		creditModelTurn(dist, seen, "0:gpt-6-luna", "gpt-6-luna", 1);
		expect(dist["gpt-6-luna"]).toBe(1);
	});

	it("BT-3: state.modelDistribution accumulates across multiple agent_end calls", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("agent_end", {
			messages: [assistantMessage({ input: 1, output: 1 }, "claude-opus-5")],
		});
		await fire("agent_end", {
			messages: [assistantMessage({ input: 1, output: 1 }, "claude-opus-5")],
		});
		await fire("session_shutdown");
		const summary = readEvents().at(-1) as any;
		expect(summary.metadata.model_distribution["claude-opus-5"]).toBe(2);
	});

	it("CT-4 / RG-1: model_distribution is populated even when model_select never fires", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("agent_end", {
			messages: [
				assistantMessage({ input: 100, output: 50 }, "gpt-6-luna"),
			],
		});
		// no model_select fired at all
		await fire("session_shutdown");
		const summary = readEvents().at(-1) as any;
		expect(summary.metadata.total_tokens).toBeGreaterThan(0);
		expect(summary.metadata.model_distribution).not.toEqual({});
		expect(summary.metadata.model_distribution["gpt-6-luna"]).toBe(1);
	});

	it("no double-count when model_select fires for the same turn ordinal as agent_end", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("agent_end", {
			messages: [assistantMessage({ input: 10, output: 5 }, "gpt-6-luna")],
		});
		await fire("model_select", {
			model: { id: "gpt-6-luna" },
			previousModel: undefined,
			source: "set",
		});
		await fire("session_shutdown");
		const summary = readEvents().at(-1) as any;
		expect(summary.metadata.model_distribution["gpt-6-luna"]).toBe(1);
	});

	it("RG-2: pre-2026-08-05 GPT zero-token pattern does not regress", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("agent_end", {
			messages: [
				assistantMessage({ input: 100, output: 50 }, "gpt-5.4-mini"),
			],
		});
		await fire("session_shutdown");
		const summary = readEvents().at(-1) as any;
		expect(summary.metadata.total_tokens).toBeGreaterThan(0);
	});
});

// --- F2: attribution completeness guard (model-attribution-gap POMO) --------

describe("F2 attribution_incomplete guard", () => {
	it("CT-1: flag set on true positive", () => {
		const state: SessionState = {
			...freshState(),
			inputTokens: 5000,
			modelDistribution: {},
		};
		const { metadata } = summaryMetadata(state, state.startedAt);
		expect(metadata.attribution_incomplete).toBe(true);
	});

	it("CT-2: flag absent on healthy session", () => {
		const state: SessionState = {
			...freshState(),
			inputTokens: 5000,
			modelDistribution: { "claude-opus-5": 3 },
		};
		const { metadata } = summaryMetadata(state, state.startedAt);
		expect("attribution_incomplete" in metadata).toBe(false);
	});

	it("CT-3: flag absent on zero-token session", () => {
		const state: SessionState = { ...freshState(), modelDistribution: {} };
		const { metadata } = summaryMetadata(state, state.startedAt);
		expect("attribution_incomplete" in metadata).toBe(false);
	});

	it("BT-1: end-to-end synthetic session emits the flag in the JSONL line", async () => {
		const fire = mountExtension();
		await fire("session_start");
		await fire("agent_end", {
			messages: [
				{
					role: "assistant" as const,
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
					// no model field at all
				},
			],
		});
		await fire("session_shutdown");
		const raw = readFileSync(join(dir, dateFileName(new Date())), "utf8");
		expect(raw).toContain('"attribution_incomplete":true');
	});

	it("RG-1: a regression that reintroduces empty model_distribution under nonzero tokens is caught", () => {
		const state: SessionState = {
			...freshState(),
			inputTokens: 1000,
			modelDistribution: {}, // simulates F1 silently regressing
		};
		const { metadata } = summaryMetadata(state, state.startedAt);
		expect(metadata.attribution_incomplete).toBe(true);
	});
});
