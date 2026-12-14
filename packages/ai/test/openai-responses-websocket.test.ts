import type { ResponseCreateParamsStreaming, ResponsesClientEvent } from "openai/resources/responses/responses.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type OpenAIResponsesOptions, stream, streamSimple } from "../src/api/openai-responses.ts";
import { openAISteerInput, planWebsocketContinuation } from "../src/api/openai-responses-websocket-request.ts";
import type { LiveSteeringContinuation, Model, SimpleStreamOptions, Tool, UserMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-responses"> = {
	id: "gpt-6.2-sol",
	name: "GPT-6.2 Sol",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 1024,
	compat: { supportsMidConvoEffort: true, supportsMidConvoSystemMessages: true },
};

const prompt: UserMessage = { role: "user", content: "Make a plan", timestamp: 0 };
const correction: UserMessage = { role: "user", content: "Keep it brief", timestamp: 1 };
const tool: Tool = { name: "get_status", description: "Get project status", parameters: { type: "object" } };
const toolCall = {
	type: "function_call",
	id: "fc_called",
	call_id: "call_status",
	name: tool.name,
	arguments: "{}",
	status: "completed",
};

class FakeSocket extends EventTarget {
	static instances: FakeSocket[] = [];
	readonly sent: ResponsesClientEvent[] = [];
	readonly url: string;
	readonly headers: Headers;
	readyState = 0;

	constructor(url: string, init: { headers: Headers }) {
		super();
		this.url = url;
		this.headers = init.headers;
		FakeSocket.instances.push(this);
	}

	open() {
		this.readyState = 1;
		this.dispatchEvent(new Event("open"));
	}

	send(text: string) {
		this.sent.push(JSON.parse(text));
	}

	close() {
		this.readyState = 3;
		this.dispatchEvent(new Event("close"));
	}

	receive(frame: object) {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
	}

	created(id: string, previous_response_id?: string | null) {
		this.receive({ type: "response.created", response: { id, previous_response_id } });
	}

	accepted(parent = "resp_parent", id = "steer_one") {
		this.receive({ type: "response.steer.accepted", steer: { id, previous_response_id: parent } });
	}

	failed(parent: string, id?: string) {
		this.receive({
			type: "response.steer.failed",
			steer: { id, previous_response_id: parent },
			error: { code: "steering_not_supported" },
		});
	}

	pending(requiredInput: unknown[] = [{ type: "function_call_output", call_id: toolCall.call_id }]) {
		this.receive({
			type: "response.steer.pending",
			steer: { id: "steer_one", previous_response_id: "resp_parent" },
			reason: "waiting_for_required_input",
			required_input: requiredInput,
		});
	}

	terminal(id: string, status = "completed", reason?: string) {
		this.receive({
			type: `response.${status}`,
			response: { id, status, incomplete_details: reason ? { reason } : undefined },
		});
	}

	text(text: string, id = "msg_parent") {
		this.receive({
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "message",
				id,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text, annotations: [] }],
			},
		});
	}
}

const forbiddenFetch = vi.fn<typeof fetch>(async () => {
	throw new Error("Unexpected HTTP request");
});

function options(overrides: SimpleStreamOptions = {}): SimpleStreamOptions {
	return {
		apiKey: "sk-fake",
		transport: "websocket",
		enableLiveSteering: true,
		reasoning: "medium",
		env: { NO_PROXY: "api.openai.com" },
		maxRetries: 0,
		...overrides,
	};
}

function steering() {
	const confirm = vi.fn();
	const reject = vi.fn();
	const uncertain = vi.fn();
	const reservation = Promise.withResolvers<{
		message: UserMessage;
		confirm: typeof confirm;
		reject: typeof reject;
		uncertain: typeof uncertain;
	}>();
	const offer = vi.fn<(continuation: LiveSteeringContinuation) => void>();
	return {
		confirm,
		reject,
		uncertain,
		offer,
		reserve: vi.fn(() => reservation.promise),
		admit: () => reservation.resolve({ message: correction, confirm, reject, uncertain }),
	};
}

async function openSocket(index = 0): Promise<FakeSocket> {
	const socket = await vi.waitFor(() => {
		const socket = FakeSocket.instances[index];
		expect(socket).toBeDefined();
		return socket;
	});
	socket.open();
	await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
	return socket;
}

async function beginSteer(onPayload?: SimpleStreamOptions["onPayload"], tools: Tool[] = []) {
	const liveSteering = steering();
	const original = streamSimple(
		model,
		normalizeContext({ systemPrompt: "Work carefully", messages: [prompt], tools }),
		options({ liveSteering, onPayload }),
	);
	const socket = await openSocket();
	expect(liveSteering.reserve).not.toHaveBeenCalled();
	socket.created("resp_parent");
	liveSteering.admit();
	await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
	return { original, liveSteering, socket };
}

function sseFetch() {
	return vi.fn<typeof fetch>(
		async () =>
			new Response(
				`data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_sse", status: "completed" } })}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			),
	);
}

beforeEach(() => {
	FakeSocket.instances = [];
	forbiddenFetch.mockClear();
	vi.stubGlobal("WebSocket", FakeSocket);
	vi.stubGlobal("fetch", forbiddenFetch);
});

afterEach(() => {
	for (const socket of FakeSocket.instances) socket.close();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("compares finalized call status without weakening the earlier input prefix", () => {
	const steer = openAISteerInput(correction)!;
	const parent = {
		type: "response.create",
		model: model.id,
		input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Original" }] }],
	} satisfies Parameters<typeof planWebsocketContinuation>[0];
	const call = { ...toolCall, type: "function_call", status: "completed" } as const;
	const { status: _status, ...withoutStatus } = call;
	const output = { type: "function_call_output", call_id: call.call_id, output: "Done" } as const;
	const correctionInput = { role: "user" as const, content: [{ type: "input_text" as const, text: "Keep it brief" }] };
	for (const replay of [call, withoutStatus]) {
		const next = {
			...parent,
			input: [...parent.input, replay, output, correctionInput],
		};
		expect(planWebsocketContinuation(parent, [call], steer, next, "tool-results", undefined).kind).toBe(
			"tool-results",
		);
	}
	const changedHistory = {
		...parent,
		input: [
			{ ...parent.input[0], content: [{ type: "input_text" as const, text: "Changed" }] },
			call,
			output,
			correctionInput,
		],
	};
	expect(planWebsocketContinuation(parent, [call], steer, changedHistory, "tool-results", undefined).kind).toBe(
		"mismatch",
	);
	const incomplete = {
		...parent,
		input: [...parent.input, { ...call, status: "incomplete" as const }, output, correctionInput],
	};
	expect(planWebsocketContinuation(parent, [call], steer, incomplete, "tool-results", undefined).kind).toBe(
		"mismatch",
	);
});

describe("public OpenAI Responses WebSocket", () => {
	it.each(["terminal ciphertext", "item ciphertext", "empty completion"] as const)(
		"adopts the successor after append: %s",
		async (boundary) => {
			const steered = boundary !== "empty completion";
			const ciphertextInDone = boundary === "item ciphertext";
			const onPayload = vi.fn((body: unknown) => ({
				...(body as object),
				tools: [{ type: "web_search" }],
				max_output_tokens: 72,
			}));
			const { original, liveSteering, socket } = await beginSteer(onPayload);
			expect(socket.url).toBe("wss://api.openai.com/v1/responses");
			expect(socket.headers.get("authorization")).toBe("Bearer sk-fake");
			expect(socket.sent[0]).toMatchObject({
				type: "response.create",
				model: model.id,
				store: false,
				tools: [{ type: "web_search" }],
				max_output_tokens: 72,
				input: [
					{ role: "developer", content: "Work carefully" },
					{ role: "user", content: [{ type: "input_text", text: "Make a plan" }] },
					{ type: "configuration_update", reasoning: { effort: "medium" } },
				],
			});
			expect(socket.sent[0]).not.toHaveProperty("stream");
			expect(socket.sent[1]).toEqual({
				type: "response.steer",
				previous_response_id: "resp_parent",
				input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Keep it brief" }] }],
			});
			socket.accepted();
			expect(liveSteering.confirm).not.toHaveBeenCalled();
			const reasoning = {
				type: "reasoning",
				id: "rs_parent",
				summary: [{ type: "summary_text", text: "Plan first" }],
			};
			const doneReasoning = { ...reasoning, ...(ciphertextInDone ? { encrypted_content: "encrypted" } : {}) };
			const terminalReasoning = {
				...reasoning,
				status: "completed",
				...(!ciphertextInDone ? { encrypted_content: "encrypted" } : {}),
			};
			const search = {
				type: "web_search_call",
				id: "ws_parent",
				status: "completed",
				action: { type: "search", query: "project plan" },
			};
			const message = {
				type: "message",
				id: "msg_parent",
				role: "assistant",
				phase: steered ? "commentary" : "final_answer",
				status: "completed",
				content: [
					{ type: "output_text", text: "Original ", logprobs: [], annotations: [] },
					{
						type: "output_text",
						text: "plan",
						annotations: [
							{
								type: "url_citation",
								url: "https://example.test/plan",
								title: "Project plan",
								start_index: 9,
								end_index: 13,
							},
						],
					},
				],
			};
			const finalized = steered ? [doneReasoning, search, message] : [search, message];
			for (const [output_index, item] of finalized.entries()) {
				socket.receive({ type: "response.output_item.done", output_index, item });
			}
			if (!steered) {
				socket.receive({
					type: "response.completed",
					response: { id: "resp_parent", status: "completed", output: [] },
				});
			} else {
				socket.receive({
					type: "response.incomplete",
					response: {
						id: "resp_parent",
						status: "incomplete",
						incomplete_details: { reason: "steered" },
						output: [terminalReasoning, search, message],
					},
				});
			}
			const assistant = await original.result();
			expect(assistant).toMatchObject({
				stopReason: "stop",
				...(steered ? { rawStopReason: "incomplete.steered" } : {}),
				content: [
					...(steered ? [{ type: "thinking", thinking: "Plan first" }] : []),
					{ type: "webSearch", item: search },
					{ type: "text", text: "Original plan" },
				],
			});
			if (steered) {
				const signature = assistant.content.find((block) => block.type === "thinking")?.thinkingSignature;
				expect(JSON.parse(signature ?? "null")).toEqual({ ...terminalReasoning, encrypted_content: "encrypted" });
			}
			const continuation = liveSteering.offer.mock.calls[0][0];
			expect(continuation.kind).toBe("automatic");
			socket.created("resp_successor", null); // The nullable field does not always carry lineage.
			socket.text("Brief plan", "msg_successor");
			socket.terminal("resp_successor");
			await expect(continuation.ready).resolves.toBe(true);
			expect(liveSteering.confirm).toHaveBeenCalledOnce();
			const append = Promise.withResolvers<boolean>();
			const observed = vi.fn();
			const ready = vi.fn(() => append.promise);
			const successor = streamSimple(
				model,
				normalizeContext({ systemPrompt: "Work carefully", messages: [prompt, assistant, correction], tools: [] }),
				options({
					liveSteeringContinuation: continuation,
					onLiveSteeringReady: ready,
					onProviderStreamEvent: observed,
					websocketConnectTimeoutMs: 200,
					onPayload,
				}),
			);
			const first = successor[Symbol.asyncIterator]().next();
			await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
			expect(observed).not.toHaveBeenCalled();
			append.resolve(true);
			await expect(first).resolves.toMatchObject({ value: { type: "start" } });
			await expect(successor.result()).resolves.toMatchObject({
				responseId: "resp_successor",
				content: [{ type: "text", text: "Brief plan" }],
			});
			expect(observed.mock.calls.map(([event]) => event.type)).toEqual([
				"response.created",
				"response.output_item.done",
				"response.completed",
			]);
			expect(onPayload).toHaveBeenCalledTimes(2);
			expect(socket.sent).toHaveLength(2);
			expect(FakeSocket.instances).toHaveLength(1);
			expect(forbiddenFetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ done: "incomplete", terminal: undefined },
		{ done: "incomplete", terminal: "incomplete" },
		{ done: "completed", terminal: "incomplete" },
		{ done: "incomplete", terminal: "completed" },
	])("does not publish an executable call at a steered boundary: %j", async ({ done, terminal }) => {
		const { original, liveSteering, socket } = await beginSteer(undefined, [tool]);
		const toolEnds: string[] = [];
		const consume = (async () => {
			for await (const event of original) {
				if (event.type === "toolcall_end") toolEnds.push(event.toolCall.id);
			}
		})();
		socket.accepted();
		const message = {
			type: "message",
			id: "msg_parent",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: "Original plan", annotations: [] }],
		};
		socket.receive({ type: "response.output_item.done", output_index: 0, item: message });
		socket.receive({ type: "response.output_item.done", output_index: 1, item: { ...toolCall, status: done } });
		socket.receive({
			type: "response.incomplete",
			response: {
				id: "resp_parent",
				status: "incomplete",
				incomplete_details: { reason: "steered" },
				output: terminal ? [message, { ...toolCall, status: terminal }] : [],
			},
		});
		await consume;
		const assistant = await original.result();
		expect(toolEnds).toEqual([]);
		expect(assistant).toMatchObject({
			rawStopReason: "incomplete.steered",
			stopReason: "stop",
			content: [{ type: "text", text: "Original plan" }],
		});
		const continuation = liveSteering.offer.mock.calls[0][0];
		expect(continuation.kind).toBe("automatic");
		socket.created("resp_successor", "resp_parent");
		socket.text("Correction applied", "msg_successor");
		socket.terminal("resp_successor");
		await expect(continuation.ready).resolves.toBe(true);
		const successor = streamSimple(
			model,
			normalizeContext({ systemPrompt: "Work carefully", messages: [prompt, assistant, correction], tools: [tool] }),
			options({
				liveSteeringContinuation: continuation,
				onLiveSteeringReady: async () => true,
				websocketConnectTimeoutMs: 200,
			}),
		);
		await expect(successor.result()).resolves.toMatchObject({ responseId: "resp_successor" });
		expect(socket.sent).toHaveLength(2);
		expect(FakeSocket.instances).toHaveLength(1);
		expect(forbiddenFetch).not.toHaveBeenCalled();
	});

	it.each(["done", "snapshot", "enriched", "changed result", "new model"] as const)(
		"uses exact file search output for successor adoption: %s",
		async (mode) => {
			const onPayload = (body: unknown) => ({
				...(body as ResponseCreateParamsStreaming),
				tools: [{ type: "file_search", vector_store_ids: ["vs_fixture"] }],
				include: ["file_search_call.results"],
			});
			const { original, liveSteering, socket } = await beginSteer(onPayload);
			const search = {
				type: "file_search_call",
				id: "fs_parent",
				status: "completed",
				queries: ["project plan"],
				results: [{ file_id: "file_plan", filename: "plan.txt", score: 0.9, text: "Project plan" }],
			};
			const message = {
				type: "message",
				id: "msg_parent",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "Original plan", annotations: [] }],
			};
			socket.accepted();
			if (mode !== "done") {
				socket.receive({
					type: "response.output_item.added",
					output_index: 0,
					item: { ...search, status: "in_progress", queries: [], results: undefined },
				});
			}
			if (mode !== "snapshot") {
				socket.receive({
					type: "response.output_item.done",
					output_index: 0,
					item: mode === "done" ? search : { ...search, results: undefined },
				});
			}
			socket.receive({ type: "response.output_item.done", output_index: 1, item: message });
			socket.receive({
				type: "response.incomplete",
				response: {
					id: "resp_parent",
					status: "incomplete",
					incomplete_details: { reason: "steered" },
					output: mode === "done" ? [] : [search, message],
				},
			});
			const assistant = await original.result();
			expect(assistant.content).toMatchObject([
				{ type: "fileSearch", item: search },
				{ type: "text", text: "Original plan" },
			]);
			const continuation = liveSteering.offer.mock.calls[0][0];
			expect(continuation.kind).toBe("automatic");
			socket.created("resp_successor", "resp_parent");
			socket.text("Brief plan", "msg_successor");
			socket.terminal("resp_successor");
			await expect(continuation.ready).resolves.toBe(true);
			const prepare = vi.fn((body: unknown) => {
				const payload = onPayload(body);
				if (mode === "new model") {
					expect(payload.input).not.toEqual(
						expect.arrayContaining([expect.objectContaining({ type: "file_search_call" })]),
					);
				} else {
					expect(payload.input).toEqual(expect.arrayContaining([search]));
				}
				if (mode === "changed result" && Array.isArray(payload.input)) {
					payload.input = payload.input.map((item) =>
						item.type === "file_search_call" ? { ...item, results: [] } : item,
					);
				}
				return payload;
			});
			const successor = streamSimple(
				mode === "new model" ? { ...model, id: "gpt-6.2-luna" } : model,
				normalizeContext({ systemPrompt: "Work carefully", messages: [prompt, assistant, correction], tools: [] }),
				options({
					liveSteeringContinuation: continuation,
					onLiveSteeringReady: async () => true,
					onPayload: prepare,
					websocketConnectTimeoutMs: 200,
				}),
			);
			if (mode === "changed result" || mode === "new model") {
				const fresh = await openSocket(1);
				expect(fresh.sent[0]).not.toHaveProperty("previous_response_id");
				fresh.created("resp_fresh");
				fresh.terminal("resp_fresh");
				await expect(successor.result()).resolves.toMatchObject({ responseId: "resp_fresh" });
			} else {
				await expect(successor.result()).resolves.toMatchObject({
					responseId: "resp_successor",
					content: [{ type: "text", text: "Brief plan" }],
				});
				expect(FakeSocket.instances).toHaveLength(1);
			}
			expect(prepare).toHaveBeenCalledOnce();
			expect(socket.sent).toHaveLength(2);
			expect(forbiddenFetch).not.toHaveBeenCalled();
		},
	);

	it.each(["none", "matching tool output", "unsupported approval"] as const)(
		"uses finalized calls and actual server requirements (pending notification: %s)",
		async (pending) => {
			const { original, liveSteering, socket } = await beginSteer(undefined, [tool]);
			socket.accepted();
			socket.receive({ type: "response.output_item.done", output_index: 0, item: toolCall });
			socket.receive({
				type: "response.output_item.added",
				output_index: 1,
				item: {
					...toolCall,
					id: "fc_partial",
					call_id: "call_partial",
					arguments: '{"unfinished":',
					status: "in_progress",
				},
			});
			if (pending === "unsupported approval") {
				socket.pending([{ type: "mcp_approval_response", approval_request_id: "mcp_fixture" }]);
			}
			socket.terminal("resp_parent", "incomplete", "steered");
			if (pending === "matching tool output") socket.pending();
			const assistant = await original.result();
			expect(assistant.stopReason).toBe("toolUse");
			expect(assistant.content).toEqual([
				{ type: "toolCall", id: "call_status|fc_called", name: "get_status", arguments: {} },
			]);
			const continuation = liveSteering.offer.mock.calls[0][0];
			expect(continuation.kind).toBe("tool-results");
			const prepared = vi.fn();
			const ready = vi.fn(async () => true);
			const successor = streamSimple(
				model,
				normalizeContext({
					systemPrompt: "Work carefully",
					messages: [
						prompt,
						assistant,
						{
							role: "toolResult",
							toolCallId: "call_status|fc_called",
							toolName: tool.name,
							content: [{ type: "text", text: "Complete" }],
							isError: false,
							timestamp: 1,
						},
						correction,
					],
					tools: [tool],
				}),
				options({ liveSteeringContinuation: continuation, onLiveSteeringReady: ready, onPayload: prepared }),
			);
			if (pending === "unsupported approval") {
				await expect(successor[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true });
				expect(liveSteering.reject).toHaveBeenCalledOnce();
				expect(liveSteering.uncertain).not.toHaveBeenCalled();
				expect(ready).not.toHaveBeenCalled();
				expect(socket.sent).toHaveLength(2);
				expect(forbiddenFetch).not.toHaveBeenCalled();
				return;
			}
			await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
			expect(socket.sent[2]).toMatchObject({
				type: "response.create",
				previous_response_id: "resp_parent",
				input: [{ type: "function_call_output", call_id: "call_status", output: "Complete" }],
			});
			expect(ready).not.toHaveBeenCalled();
			socket.created("resp_successor", "resp_parent");
			socket.text("Finished", "msg_successor");
			socket.terminal("resp_successor");
			await expect(successor.result()).resolves.toMatchObject({
				responseId: "resp_successor",
				content: [{ type: "text", text: "Finished" }],
			});
			expect(prepared).toHaveBeenCalledOnce();
			expect(ready).toHaveBeenCalledOnce();
			expect(liveSteering.confirm).toHaveBeenCalledOnce();
			expect(forbiddenFetch).not.toHaveBeenCalled();
		},
	);

	it.each([false, true])(
		"does not send an unconfirmed tool preview on refusal (pending proof: %s)",
		async (pending) => {
			const { original, liveSteering, socket } = await beginSteer(undefined, [tool]);
			socket.accepted();
			socket.receive({ type: "response.output_item.done", output_index: 0, item: toolCall });
			socket.terminal("resp_parent");
			if (pending) socket.pending();
			const assistant = await original.result();
			const ready = vi.fn(async () => true);
			const declined = vi.fn();
			const preview = streamSimple(
				model,
				normalizeContext({
					systemPrompt: "Changed prompt",
					messages: [prompt, assistant, correction],
					tools: [tool],
				}),
				options({
					liveSteeringContinuation: liveSteering.offer.mock.calls[0][0],
					onLiveSteeringReady: ready,
					onLiveSteeringDeclined: declined,
				}),
			);
			await expect(preview[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true });
			expect(declined).toHaveBeenCalledOnce();
			expect(ready).not.toHaveBeenCalled();
			expect(liveSteering.reject).toHaveBeenCalledTimes(pending ? 1 : 0);
			expect(liveSteering.uncertain).toHaveBeenCalledTimes(pending ? 0 : 1);
			expect(socket.sent).toHaveLength(2);
			expect(forbiddenFetch).not.toHaveBeenCalled();
		},
	);

	it.each(["unsent", "rejected"] as const)(
		"leaves a mid-response 1006 retryable when the correction is %s",
		async (disposition) => {
			const liveSteering = steering();
			const result = streamSimple(
				model,
				normalizeContext({ messages: [prompt], tools: [tool] }),
				options({ liveSteering, maxRetries: 3 }),
			);
			const socket = await openSocket();
			socket.created("resp_dropped");
			await vi.waitFor(() => expect(liveSteering.reserve).toHaveBeenCalledOnce());
			if (disposition === "rejected") {
				liveSteering.admit();
				await vi.waitFor(() => expect(socket.sent[1]).toMatchObject({ type: "response.steer" }));
				socket.accepted("resp_dropped");
				socket.failed("resp_dropped", "steer_one");
				expect(liveSteering.reject).toHaveBeenCalledOnce();
			}
			socket.receive({ type: "response.output_item.done", output_index: 0, item: toolCall });
			socket.readyState = 3;
			socket.dispatchEvent(new CloseEvent("close", { code: 1006 }));

			const failed = await result.result();
			expect(failed).toMatchObject({
				stopReason: "error",
				responseId: "resp_dropped",
				errorMessage: "OpenAI WebSocket disconnected (close code 1006): no close frame received",
			});
			expect(failed.retryDisposition).toBeUndefined();
			expect(liveSteering.uncertain).not.toHaveBeenCalled();
			expect(FakeSocket.instances).toHaveLength(1);
			expect(forbiddenFetch).not.toHaveBeenCalled();
		},
	);

	it.each(["unacknowledged", "acknowledged"] as const)(
		"reports the close code after a socket error without resending an %s correction",
		async (acknowledgement) => {
			const { original, liveSteering, socket } = await beginSteer();
			if (acknowledgement === "acknowledged") socket.accepted();
			socket.dispatchEvent(Object.assign(new Event("error"), { error: new Error("Transport reset") }));
			socket.readyState = 3;
			socket.dispatchEvent(new CloseEvent("close", { code: 1006 }));
			await expect(original.result()).resolves.toMatchObject({
				stopReason: "error",
				errorMessage: "OpenAI WebSocket disconnected (close code 1006): no close frame received; Transport reset",
				retryDisposition: "no-replay",
			});
			expect(liveSteering.uncertain).toHaveBeenCalledOnce();
			expect(forbiddenFetch).not.toHaveBeenCalled();
		},
	);

	it("reports a server close reason without persisting the bearer credential or terminal controls", async () => {
		const { original, liveSteering, socket } = await beginSteer();
		socket.readyState = 3;
		socket.dispatchEvent(new CloseEvent("close", { code: 1008, reason: "Policy rejected sk-fake\n\x1b" }));
		await expect(original.result()).resolves.toMatchObject({
			stopReason: "error",
			errorMessage: "OpenAI WebSocket disconnected (close code 1008); Policy rejected [redacted]",
			retryDisposition: "no-replay",
		});
		expect(liveSteering.uncertain).toHaveBeenCalledOnce();
	});

	it("ignores wrong-parent and stale steer events, treating an uncorrelated successor as unknown", async () => {
		const { original, liveSteering, socket } = await beginSteer();
		socket.accepted("resp_wrong");
		socket.failed("resp_wrong");
		socket.accepted();
		socket.failed("resp_parent", "steer_wrong");
		socket.failed("resp_parent");
		socket.created("resp_parent");
		socket.terminal("resp_parent");
		await original.result();
		socket.created("resp_successor", "resp_wrong");
		await expect(liveSteering.offer.mock.calls[0][0].ready).resolves.toBe(false);
		expect(liveSteering.confirm).not.toHaveBeenCalled();
		expect(liveSteering.reject).not.toHaveBeenCalled();
		expect(liveSteering.uncertain).toHaveBeenCalledOnce();
	});

	it.each([false, true])("lets the endpoint reject steering definitively (after acceptance: %s)", async (accepted) => {
		const liveSteering = steering();
		const original = streamSimple(
			{ ...model, id: "gpt-5.6-sol" },
			normalizeContext({ messages: [prompt], tools: [] }),
			options({
				liveSteering,
				onPayload: (body) => ({
					...(body as object),
					access_programs: { cyber: "standard" },
					background: false,
					input: "Make a plan",
					stream_options: { include_obfuscation: false },
					tools: [{ type: "file_search", vector_store_ids: ["vs_fixture"] }],
				}),
			}),
		);
		const socket = await openSocket();
		expect(socket.sent[0]).toMatchObject({
			model: "gpt-5.6-sol",
			access_programs: { cyber: "standard" },
			background: false,
			input: "Make a plan",
			stream_options: { include_obfuscation: false },
			tools: [{ type: "file_search", vector_store_ids: ["vs_fixture"] }],
		});
		socket.created("resp_parent");
		liveSteering.admit();
		await vi.waitFor(() => expect(socket.sent[1]).toMatchObject({ type: "response.steer" }));
		if (accepted) socket.accepted();
		socket.failed("resp_parent", accepted ? "steer_one" : undefined);
		socket.text("Original response");
		socket.terminal("resp_parent");
		await expect(original.result()).resolves.toMatchObject({
			stopReason: "stop",
			diagnostics: [
				{
					type: "openai_live_steering_unavailable",
					details: {
						message: "OpenAI rejected live steering for this request (steering_not_supported); keeping it queued",
					},
				},
			],
		});
		expect(liveSteering.reject).toHaveBeenCalledOnce();
		expect(liveSteering.uncertain).not.toHaveBeenCalled();
		expect(liveSteering.offer).not.toHaveBeenCalled();
	});

	it.each(["append refused", "settings changed", "extra input", "successor disconnected"] as const)(
		"fences an automatic successor before publication: %s",
		async (failure) => {
			const { original, liveSteering, socket } = await beginSteer();
			socket.accepted();
			socket.text("Original response");
			socket.terminal("resp_parent");
			const assistant = await original.result();
			socket.created("resp_successor", "resp_parent");
			if (failure === "successor disconnected") socket.close();
			else {
				socket.text("Private buffered response", "msg_successor");
				socket.terminal("resp_successor");
			}
			const ready = vi.fn(async () => failure !== "append refused");
			const declined = vi.fn();
			const observe = vi.fn();
			const prepare = vi.fn((body: unknown) => {
				if (failure === "settings changed") return { ...(body as object), temperature: 0.1 };
				if (failure === "extra input") {
					const request = body as ResponseCreateParamsStreaming;
					if (!Array.isArray(request.input)) throw new Error("Expected an itemized request");
					// The replay ends with the correction and the current reasoning configuration.
					request.input.splice(-2, 0, { role: "developer", content: "Private hook instructions" });
					return request;
				}
			});
			const successor = streamSimple(
				model,
				normalizeContext({ systemPrompt: "Work carefully", messages: [prompt, assistant, correction], tools: [] }),
				options({
					liveSteeringContinuation: liveSteering.offer.mock.calls[0][0],
					onLiveSteeringReady: ready,
					onLiveSteeringDeclined: declined,
					onProviderStreamEvent: observe,
					onPayload: prepare,
				}),
			);
			if (failure === "append refused") {
				await expect(successor[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true });
				expect(declined).toHaveBeenCalledOnce();
				expect(observe).not.toHaveBeenCalled();
				expect(FakeSocket.instances).toHaveLength(1);
			} else {
				const fresh = await openSocket(1);
				expect(fresh.sent[0]).not.toHaveProperty("previous_response_id");
				fresh.created("resp_fresh");
				fresh.terminal("resp_fresh");
				await expect(successor.result()).resolves.toMatchObject({
					responseId: "resp_fresh",
					diagnostics: [
						{
							type: "openai_live_steering_unavailable",
							details: {
								message: `${
									{
										"settings changed": "The prepared request settings changed",
										"extra input":
											"The prepared input has extra items before the correction (developer message at input item 5)",
										"successor disconnected":
											"The confirmed OpenAI successor failed or disconnected before adoption",
									}[failure]
								}; starting a fresh request with the recorded correction`,
							},
						},
					],
				});
				expect(observe.mock.calls[0][0]).toMatchObject({ response: { id: "resp_fresh" } });
			}
			expect(ready).toHaveBeenCalledOnce();
			expect(prepare).toHaveBeenCalledOnce();
			expect(liveSteering.confirm).toHaveBeenCalledOnce();
			expect(socket.readyState).toBe(3);
		},
	);

	it("does not replay a possibly effective create even with retries enabled", async () => {
		const source = streamSimple(
			model,
			normalizeContext({ messages: [prompt], tools: [] }),
			options({ maxRetries: 3 }),
		);
		const socket = await openSocket();
		socket.readyState = 3;
		socket.dispatchEvent(new CloseEvent("close", { code: 1006 }));
		await expect(source.result()).resolves.toMatchObject({ stopReason: "error", retryDisposition: "no-replay" });
		expect(FakeSocket.instances).toHaveLength(1);
		expect(forbiddenFetch).not.toHaveBeenCalled();
	});

	it.each(["upgrade", "proxy", "rejected create"] as const)(
		"reuses the built body over SSE on a definitive %s failure",
		async (stage) => {
			const fetch = sseFetch();
			vi.stubGlobal("fetch", fetch);
			const onPayload = vi.fn((body: unknown) => ({ ...(body as object), tools: [{ type: "web_search" }] }));
			const liveSteering = steering();
			const source = streamSimple(
				model,
				normalizeContext({ messages: [prompt], tools: [] }),
				options({
					onPayload,
					liveSteering,
					...(stage === "proxy" ? { env: { HTTP_PROXY: "https://secret-name:secret-password@proxy.test" } } : {}),
				}),
			);
			if (stage === "upgrade") {
				await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
				FakeSocket.instances[0].dispatchEvent(new Event("error"));
			} else if (stage === "rejected create") {
				const socket = await openSocket();
				socket.receive({
					type: "error",
					status: 400,
					error: {
						type: "invalid_request_error",
						code: "unsupported_value",
						param: "tools",
						message: "Tool unavailable over WebSocket",
					},
				});
			}
			const reason = {
				upgrade: "The OpenAI WebSocket upgrade failed: no close event reported",
				proxy: "OpenAI WebSocket cannot use the configured proxy",
				"rejected create": "OpenAI rejected the parameter tools over WebSocket (unsupported_value)",
			}[stage];
			await expect(source.result()).resolves.toMatchObject({
				responseId: "resp_sse",
				diagnostics: [{ type: "openai_live_steering_unavailable", details: { message: `${reason}; using SSE` } }],
			});
			if (stage === "proxy") expect(FakeSocket.instances).toHaveLength(0);
			expect(onPayload).toHaveBeenCalledOnce();
			expect(fetch).toHaveBeenCalledOnce();
			expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
				stream: true,
				tools: [{ type: "web_search" }],
			});
			expect(liveSteering.reserve).not.toHaveBeenCalled();
		},
	);

	it.each([
		{
			name: "disableContinuation",
			overrides: { disableContinuation: true },
			reason: "Live steering requires continuation, which is disabled by disableContinuation",
		},
		{
			name: "hosted tool",
			overrides: {
				onPayload: (body: unknown) => ({
					...(body as object),
					tools: [{ type: "mcp", server_label: "fixture", server_url: "https://example.test/mcp" }],
				}),
			},
			reason: "Live steering cannot abandon a successor that contacts a remote MCP server",
		},
		{
			name: "server conversation",
			overrides: { onPayload: (body: unknown) => ({ ...(body as object), conversation: "conv_fixture" }) },
			reason: "Live steering cannot abandon a successor appended to a server conversation",
		},
		{
			name: "custom fetch",
			overrides: { fetch: sseFetch() },
			reason: "OpenAI WebSocket cannot use the configured fetch transport",
		},
	])("keeps the effective request on SSE for $name", async ({ overrides, reason }) => {
		const fetch = overrides.fetch ?? sseFetch();
		vi.stubGlobal("fetch", overrides.fetch ? forbiddenFetch : fetch);
		const liveSteering = steering();
		const source = streamSimple(
			model,
			normalizeContext({ messages: [prompt], tools: [] }),
			options({ liveSteering, ...overrides }),
		);
		await expect(source.result()).resolves.toMatchObject({
			responseId: "resp_sse",
			diagnostics: [{ type: "openai_live_steering_unavailable", details: { message: `${reason}; using SSE` } }],
		});
		expect(fetch).toHaveBeenCalledOnce();
		expect(FakeSocket.instances).toHaveLength(0);
		expect(liveSteering.reserve).not.toHaveBeenCalled();
	});

	it.each(["acknowledgement", "automatic successor", "tool-results successor"] as const)(
		"times out a missing %s even when unrelated frames keep arriving",
		async (stage) => {
			vi.useFakeTimers();
			const withTools = stage === "tool-results successor";
			const tools = withTools ? [tool] : [];
			const { original, liveSteering, socket } = await beginSteer(undefined, tools);
			if (stage === "acknowledgement") {
				// No terminal or acknowledgement; valid activity must not extend the steer deadline.
				socket.receive({ type: "response.web_search_call.searching", item_id: "ws_parent", output_index: 0 });
			} else {
				socket.accepted();
				// Do not start a successor deadline while the parent is still generating.
				await vi.advanceTimersByTimeAsync(11_000);
				expect(socket.readyState).toBe(1);
				if (withTools) socket.receive({ type: "response.output_item.done", output_index: 0, item: toolCall });
				socket.terminal("resp_parent", "incomplete", "steered");
			}

			let result: Promise<unknown>;
			if (stage === "acknowledgement") {
				result = expect(original.result()).resolves.toMatchObject({
					stopReason: "error",
					errorMessage: "OpenAI did not acknowledge the steering correction",
					retryDisposition: "no-replay",
				});
			} else {
				const assistant = await original.result();
				const continuation = liveSteering.offer.mock.calls[0][0];
				if (continuation.kind === "automatic") {
					result = expect(continuation.ready).resolves.toBe(false);
				} else {
					socket.pending();
					// Waiting for local tool work is not waiting for OpenAI.
					await vi.advanceTimersByTimeAsync(11_000);
					expect(socket.readyState).toBe(1);
					const next = streamSimple(
						model,
						normalizeContext({
							systemPrompt: "Work carefully",
							messages: [
								prompt,
								assistant,
								{
									role: "toolResult",
									toolCallId: "call_status|fc_called",
									toolName: tool.name,
									content: [{ type: "text", text: "Complete" }],
									isError: false,
									timestamp: 1,
								},
								correction,
							],
							tools,
						}),
						options({ liveSteeringContinuation: continuation, onLiveSteeringReady: async () => true }),
					);
					await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
					result = expect(next[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true });
				}
			}
			for (let seconds = 0; seconds < 9; seconds++) {
				await vi.advanceTimersByTimeAsync(1_000);
				socket.accepted("resp_stale");
			}
			expect(socket.readyState).toBe(1);
			await vi.advanceTimersByTimeAsync(1_000);
			await result;
			expect(socket.readyState).toBe(3);
			expect(liveSteering.uncertain).toHaveBeenCalledOnce();
			expect(liveSteering.confirm).not.toHaveBeenCalled();
			expect(liveSteering.reject).not.toHaveBeenCalled();
			expect(FakeSocket.instances).toHaveLength(1);
			expect(forbiddenFetch).not.toHaveBeenCalled();
		},
	);

	it.each([{}, { transport: "websocket" }] satisfies OpenAIResponsesOptions[])(
		"keeps ordinary requests on SSE (%j)",
		async (overrides) => {
			const fetch = sseFetch();
			const result = stream(model, normalizeContext({ messages: [prompt], tools: [] }), {
				apiKey: "sk-fake",
				fetch,
				...overrides,
			});
			await expect(result.result()).resolves.toMatchObject({ responseId: "resp_sse" });
			expect(FakeSocket.instances).toHaveLength(0);
		},
	);
});
