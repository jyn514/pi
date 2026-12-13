import type {
	ResponseCreateParamsStreaming,
	ResponseInput,
	ResponseInputItem,
	ResponseOutputItem,
	ResponseSteerInputItemList,
	ResponseSteerRequiredInput,
	ResponsesClientEvent,
	Tool,
} from "openai/resources/responses/responses.js";
import type { UserMessage } from "../types.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";

type CreateEvent = ResponsesClientEvent.ResponseCreate;
export type ToolOutput = Extract<ResponseInputItem, { type: "function_call_output" | "custom_tool_call_output" }>;

/** Snapshot the effective body; WS streams events without the SSE switch. */
export function websocketCreate(params: ResponseCreateParamsStreaming): CreateEvent {
	const { stream: _stream, ...body } = params;
	return JSON.parse(JSON.stringify({ ...body, type: "response.create" }));
}

/** Those fields change the behavior of the request if translated into Pi's single WS lane. */
export function websocketIncompatibility(params: ResponseCreateParamsStreaming): string | undefined {
	if (params.background || params.background_options != null) return "Background requests require HTTP";
	if (params.stream !== true) return "The effective request does not select streaming with stream: true";
	const ws = params as CreateEvent;
	if (ws.stream_id !== undefined) return "Live steering owns one unnamed WebSocket lane; remove stream_id";
	if (ws.generate === false) return "Live steering requires a generated response; remove generate: false";
}

/** A successor can start before Pi adopts it, so exclude effects that closing the lane cannot undo. */
export function steeringIncompatibility(params: CreateEvent): string | undefined {
	if (params.conversation != null) return "Live steering cannot abandon a successor appended to a server conversation";
	if (params.previous_response_id != null)
		return "Live steering cannot compare the history behind previous_response_id";
	if (params.context_management?.length) return "Live steering cannot compare context changed by context_management";
	if (params.prompt != null)
		return "Live steering cannot inspect the tools or context supplied by a hosted prompt template";
	if (params.store !== false) return "Live steering cannot abandon a stored successor; use store: false";
	for (const tool of params.tools ?? []) {
		const reason = toolEffectIncompatibility(tool);
		if (reason) return reason;
	}
	if (!Array.isArray(params.input)) return;
	for (const item of params.input) {
		if (item.type !== "additional_tools" && item.type !== "tool_search_output") continue;
		for (const tool of item.tools ?? []) {
			const reason = toolEffectIncompatibility(tool);
			if (reason) return reason;
		}
	}
}

function toolEffectIncompatibility(tool: Tool): string | undefined {
	switch (tool.type) {
		case "mcp":
			// An MCP server is external to the lane. Even listing tools contacts it.
			return "Live steering cannot abandon a successor that contacts a remote MCP server";
		case "code_interpreter":
		case "programmatic_tool_calling":
			return `Live steering cannot abandon server-side execution by ${tool.type}`;
		case "image_generation":
			return "Live steering cannot abandon an image that the server generates or edits before adoption";
		case "shell":
			if (tool.environment?.type !== "local") return "Live steering cannot abandon a hosted shell execution";
			return;
		case "function":
		case "custom":
		case "web_search":
		case "web_search_preview":
		case "web_search_preview_2025_03_11":
		case "file_search":
		case "tool_search":
		case "namespace":
		case "computer":
		case "computer_use_preview":
		case "local_shell":
		case "apply_patch":
			// These read data or request an operation that stays client-owned until adoption.
			return;
		default:
			// Payload hooks can supply a tool type not known to this SDK.
			return "Live steering cannot determine the effects of an unrecognized tool type";
	}
}

/** Encode the admitted message exactly as the regular Responses user-message converter does. */
export function openAISteerInput(message: UserMessage): ResponseSteerInputItemList.Message[] | undefined {
	const content =
		typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
	if (!content.length || content.some((part) => part.type !== "text")) return undefined;
	return [
		{
			type: "message",
			role: "user",
			content: content.flatMap((part) =>
				part.type === "text" ? [{ type: "input_text", text: sanitizeSurrogates(part.text) }] : [],
			),
		},
	];
}

type ContinuationPlan =
	| { kind: "automatic" }
	| { kind: "tool-results"; outputs: ToolOutput[] }
	| { kind: "mismatch"; reason: string };

/** Identify actions Pi cannot safely synthesize even when their calls are in the prepared history. */
export function unhandledClientAction(item: ResponseOutputItem): string | undefined {
	switch (item.type) {
		case "computer_call":
		case "shell_call":
		case "local_shell_call":
		case "apply_patch_call":
		case "mcp_approval_request":
			return item.type;
		case "tool_search_call":
			return item.execution === "client" ? item.type : undefined;
	}
}

/** Compare effective bodies, ignoring only representation differences and the documented tool/steer order. */
export function planWebsocketContinuation(
	parent: CreateEvent,
	finalized: ResponseOutputItem[],
	correction: NonNullable<ReturnType<typeof openAISteerInput>>,
	next: CreateEvent,
	kind: "automatic" | "tool-results",
	required: ResponseSteerRequiredInput[] | undefined,
): ContinuationPlan {
	const mismatch = (reason: string): ContinuationPlan => ({ kind: "mismatch", reason });
	const { input: previousInput, ...previousSettings } = parent;
	const { input: nextInput, ...nextSettings } = next;
	if (!Array.isArray(previousInput) || !Array.isArray(nextInput)) {
		return mismatch("Pi could not compare the effective input with the socket history");
	}
	for (const item of finalized) {
		const action = unhandledClientAction(item);
		if (action) return mismatch(`Pi cannot supply the result or approval for ${action}`);
	}
	const replay = finalized.map(replayOutputItem);
	const prefix = [...previousInput, ...replay];
	const nextReplay = nextInput.slice(previousInput.length, prefix.length).map((item) => {
		if (item.type !== "function_call" || item.status !== "completed") return item;
		const { status: _status, ...call } = item;
		return call;
	});
	// Completed function-call status may be present or omitted on replay. Compare it
	// only for the finalized output, leaving both the historical prefix and wire input unchanged.
	if (!sameJson(previousInput, nextInput.slice(0, previousInput.length)) || !sameJson(replay, nextReplay)) {
		return mismatch("The prepared input does not match the socket history and finalized output");
	}
	const suffix = nextInput.slice(prefix.length);
	// Pi's converter ends every thought-level-aware request with the current configuration update.
	// The socket already has that setting, so replay can repeat it but adoption cannot change it.
	const newConfiguration = suffix.at(-1);
	if (newConfiguration?.type === "configuration_update") {
		const oldConfiguration = previousInput.findLast((item) => item.type === "configuration_update");
		if (!sameJson(newConfiguration, oldConfiguration))
			return mismatch("The prepared reasoning configuration changed");
		suffix.pop();
	}
	const nextCorrection = suffix.splice(-correction.length);
	if (
		!sameJson(
			correction.map(({ type: _type, ...message }) => message),
			nextCorrection,
		)
	) {
		return mismatch("The prepared correction differs from the submitted text");
	}
	if (kind === "automatic") {
		if (suffix.length !== 0) {
			// Report only item labels and one-based positions, never the hook's input contents.
			const extras = suffix.slice(0, 3).map((item, index) => {
				const type = item.type ?? "message";
				const label = /^[a-z_]{1,48}$/.test(type) ? type : "unrecognized item";
				const role = "role" in item ? item.role : undefined;
				const name =
					label === "message" &&
					(role === "developer" || role === "system" || role === "user" || role === "assistant")
						? `${role} message`
						: label;
				return `${name} at input item ${prefix.length + index + 1}`;
			});
			if (suffix.length > extras.length) extras.push(`${suffix.length - extras.length} more`);
			return mismatch(`The prepared input has extra items before the correction (${extras.join(", ")})`);
		}
		if (!sameJson(previousSettings, nextSettings)) return mismatch("The prepared request settings changed");
		return { kind };
	}
	const calls = finalized.flatMap((item) => {
		if (item.type === "function_call") return [{ type: "function_call_output", call_id: item.call_id }];
		if (item.type === "custom_tool_call") return [{ type: "custom_tool_call_output", call_id: item.call_id }];
		return [];
	});
	if (!calls.length || !suffix.every(isToolOutput)) {
		return mismatch("The prepared continuation does not contain only the required new tool outputs");
	}
	const callKey = (item: { type: string; call_id?: string | null }) => `${item.type}:${item.call_id}`;
	const expected = new Set(calls.map(callKey));
	if (
		expected.size !== calls.length ||
		suffix.length !== expected.size ||
		!suffix.every((item) => expected.delete(callKey(item)))
	) {
		return mismatch("The prepared tool outputs do not match the finalized call IDs");
	}
	if (required !== undefined) {
		const supplied = new Set(suffix.map(callKey));
		if (
			required.length !== supplied.size ||
			!required.every(
				(item) =>
					(item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
					supplied.delete(callKey(item)),
			)
		)
			return mismatch("The prepared tool outputs do not match the server's required input");
	}
	return { kind, outputs: suffix };
}

function isToolOutput(item: ResponseInput[number]): item is ToolOutput {
	return item.type === "function_call_output" || item.type === "custom_tool_call_output";
}

function replayOutputItem(item: ResponseOutputItem): unknown {
	if (item.type !== "function_call" && item.type !== "custom_tool_call") return item;
	const { caller, async: asynchronous, namespace, ...call } = item;
	if (asynchronous || caller?.type === "program") return item;
	if (call.type === "custom_tool_call") return { ...call, namespace: namespace ?? undefined };
	const { status, ...fn } = call;
	// Compare completed calls without status or JSON formatting differences.
	if (status !== "completed" && status !== undefined) return item;
	try {
		return { ...fn, namespace: namespace ?? undefined, arguments: JSON.stringify(JSON.parse(fn.arguments)) };
	} catch {
		return item;
	}
}

export function sameJson(left: unknown, right: unknown): boolean {
	const sorted = (_key: string, value: unknown): unknown =>
		value !== null && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: value;
	return JSON.stringify(left, sorted) === JSON.stringify(right, sorted);
}
