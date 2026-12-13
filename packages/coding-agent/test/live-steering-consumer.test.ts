import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getModel } from "@earendil-works/pi-ai/compat";
import { type TObject, Type } from "typebox";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestUiContext, getMessageText } from "./suite/harness.ts";

const examplePath = fileURLToPath(new URL("../examples/extensions/openai-live-steering.ts", import.meta.url));
const hostedSearch = { type: "web_search", search_context_size: "medium" };

const prompt = "Make a plan";
const correction = "Keep it brief";
const apiKey = "sk-fake";
const oauthToken = "fake-chatgpt-access";
const call = {
	type: "function_call",
	id: "fc_called",
	call_id: "call_lookup",
	name: "lookup",
	arguments: "{}",
	status: "completed",
};
const resultText = "Found the status";
const resultInput = { type: "function_call_output", call_id: call.call_id, output: resultText };

class FakeSocket extends EventTarget {
	static instances: FakeSocket[] = [];
	readonly sent: unknown[] = [];
	readonly url: string;
	readonly headers: Headers;
	onSend?: () => void;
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
		this.onSend?.();
		this.sent.push(JSON.parse(text));
	}

	close(code = 1000) {
		this.readyState = 3;
		this.dispatchEvent(new CloseEvent("close", { code }));
	}

	receive(frame: object) {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
	}
}

function assistantItem(id: string, text?: string) {
	return {
		type: "message",
		id,
		role: "assistant",
		status: text === undefined ? "in_progress" : "completed",
		content: text === undefined ? [] : [{ type: "output_text", text, annotations: [] }],
	};
}

function persistedMessages(manager: SessionManager) {
	const path = manager.getSessionFile();
	if (!path) throw new Error("Expected a file-backed session");
	return SessionManager.open(path)
		.getEntries()
		.flatMap((entry) => (entry.type === "message" && entry.message.role !== "system" ? [entry.message] : []));
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	FakeSocket.instances = [];
});

describe("AgentSession with public OpenAI Responses live steering", () => {
	it.each([
		["automatic", "api_key", "gpt-6.2-sol", "tui"],
		["automatic", "oauth", "gpt-6-luna", "tui"],
		["tool-results", "api_key", "gpt-6.2-sol", "rpc"],
	] as const)(
		"records the correction before publishing its %s successor with %s auth on %s",
		async (kind, authType, modelId, mode) => {
			vi.stubGlobal("WebSocket", FakeSocket);
			vi.stubEnv("no_proxy", "api.openai.com");
			const fetch = vi.fn<typeof globalThis.fetch>(async () => {
				throw new Error("Unexpected HTTP request");
			});
			vi.stubGlobal("fetch", fetch);
			const cwd = mkdtempSync(join(tmpdir(), "pi-live-steering-consumer-"));
			onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
			const manager = SessionManager.create(cwd, cwd);
			const auth = AuthStorage.inMemory();
			await auth.modify("openai", async () =>
				authType === "oauth"
					? { type: "oauth", access: oauthToken, refresh: "fake-refresh", expires: Date.now() + 3_600_000 }
					: { type: "api_key", key: apiKey },
			);
			const registry = await createInMemoryModelRegistry(auth);
			const modelRuntime = getModelRuntime(registry);
			const diskAtSuccessorStart: string[][] = [];
			const onPayload = vi.fn((payload: unknown) => ({
				...(payload as object),
				...(authType === "api_key" ? { max_output_tokens: 72 } : {}),
				...(kind === "automatic" ? { tools: [hostedSearch] } : {}),
			}));
			const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: resultText }], details: {} }));
			const tool = {
				name: call.name,
				label: "Lookup",
				description: "Produce a fixed status",
				parameters: Type.Object({}),
				execute,
			};
			const settingsManager = SettingsManager.inMemory({
				transport: "sse",
				cacheWarming: "off",
				retry: { enabled: false, maxRetries: 0 },
			});
			const agentDir = join(cwd, "agent");
			const resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				additionalExtensionPaths: [examplePath],
				extensionFactories: [
					(pi) => {
						pi.on("before_provider_request", ({ payload }) => onPayload(payload));
						pi.on("provider_stream_event", ({ data }) => {
							if (
								data &&
								typeof data === "object" &&
								"type" in data &&
								data.type === "response.created" &&
								"response" in data &&
								data.response &&
								typeof data.response === "object" &&
								"id" in data.response &&
								data.response.id === "resp_successor"
							) {
								diskAtSuccessorStart.push(persistedMessages(manager).map(getMessageText));
							}
						});
					},
				],
			});
			await resourceLoader.reload();
			const model = getModel("openai", modelId);
			if (!model) throw new Error(`Missing built-in model ${modelId}`);
			expect(registry.isUsingOAuth(model)).toBe(authType === "oauth");
			const { session, extensionsResult } = await createAgentSession({
				cwd,
				agentDir,
				model,
				thinkingLevel: "medium",
				sessionManager: manager,
				settingsManager,
				modelRuntime,
				resourceLoader,
				tools: kind === "tool-results" ? [tool.name] : [],
				customTools: kind === "tool-results" ? [tool] : [],
			});
			onTestFinished(() => session.dispose());
			expect(extensionsResult.errors).toEqual([]);
			const extensionErrors = vi.fn();
			await session.bindExtensions({ mode, uiContext: createTestUiContext(), onError: extensionErrors });
			const originalDelta = vi.fn();
			session.subscribe((event) => {
				if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
					originalDelta(event.assistantMessageEvent.delta);
				}
			});
			const run = session.prompt(prompt);
			void run.catch(() => {});
			try {
				const socket = await Promise.race([
					run.then(() => {
						throw new Error(`Session stopped before opening a WebSocket: ${session.agent.state.errorMessage}`);
					}),
					vi.waitFor(() => {
						const socket = FakeSocket.instances[0];
						expect(socket).toBeDefined();
						return socket;
					}),
				]);
				expect(socket.url).toBe("wss://api.openai.com/v1/responses");
				expect(socket.headers.get("authorization")).toBe(`Bearer ${authType === "oauth" ? oauthToken : apiKey}`);
				socket.open();
				await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
				expect(socket.sent[0]).toMatchObject({ type: "response.create", model: modelId });
				if (authType === "oauth") expect(socket.sent[0]).not.toHaveProperty("max_output_tokens");
				else expect(socket.sent[0]).toHaveProperty("max_output_tokens", 72);
				if (kind === "automatic") expect(socket.sent[0]).toHaveProperty("tools", [hostedSearch]);
				socket.receive({ type: "response.created", response: { id: "resp_parent" } });
				socket.receive({ type: "response.output_item.added", output_index: 0, item: assistantItem("msg_parent") });
				socket.receive({
					type: "response.output_text.delta",
					output_index: 0,
					content_index: 0,
					delta: "Original plan",
				});
				await vi.waitFor(() => expect(originalDelta).toHaveBeenCalledWith("Original plan"));
				expect(session.isStreaming).toBe(true);

				await session.prompt(correction, { streamingBehavior: "steer" });
				await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
				expect(socket.sent[1]).toEqual({
					type: "response.steer",
					previous_response_id: "resp_parent",
					input: [{ type: "message", role: "user", content: [{ type: "input_text", text: correction }] }],
				});
				socket.receive({
					type: "response.steer.accepted",
					steer: { id: "steer_one", previous_response_id: "resp_parent" },
				});
				socket.receive({
					type: "response.output_item.done",
					output_index: 0,
					item: assistantItem("msg_parent", "Original plan"),
				});
				if (kind === "tool-results") {
					socket.receive({ type: "response.output_item.done", output_index: 1, item: call });
					socket.receive({
						type: "response.output_item.added",
						output_index: 2,
						item: {
							...call,
							id: "fc_partial",
							call_id: "call_partial",
							arguments: '{"unfinished":',
							status: "in_progress",
						},
					});
					socket.receive({
						type: "response.output_item.done",
						output_index: 3,
						item: {
							...call,
							id: "fc_interrupted",
							call_id: "call_interrupted",
							status: "incomplete",
						},
					});
				}
				socket.receive({
					type: "response.incomplete",
					response: { id: "resp_parent", status: "incomplete", incomplete_details: { reason: "steered" } },
				});
				if (kind === "tool-results") {
					await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
					expect(execute).toHaveBeenCalledOnce();
					expect(persistedMessages(manager).map(getMessageText)).toEqual([prompt, "Original plan", resultText]);
					expect(onPayload.mock.calls[1][0]).toMatchObject({
						input: expect.arrayContaining([
							resultInput,
							{ role: "user", content: [{ type: "input_text", text: correction }] },
						]),
					});
					expect(socket.sent[2]).toMatchObject({
						type: "response.create",
						previous_response_id: "resp_parent",
						max_output_tokens: 72,
						input: [resultInput],
					});
				}
				socket.receive({
					type: "response.created",
					response: { id: "resp_successor", previous_response_id: "resp_parent" },
				});
				socket.receive({
					type: "response.output_item.done",
					output_index: 0,
					item: assistantItem("msg_successor", "Brief plan"),
				});
				socket.receive({ type: "response.completed", response: { id: "resp_successor", status: "completed" } });
				await run;

				const resultEntries = kind === "tool-results" ? [["toolResult", resultText]] : [];
				expect(diskAtSuccessorStart).toEqual([
					[prompt, "Original plan", ...resultEntries.map(([, text]) => text), correction],
				]);
				expect(persistedMessages(manager).map((message) => [message.role, getMessageText(message)])).toEqual([
					["user", prompt],
					["assistant", "Original plan"],
					...resultEntries,
					["user", correction],
					["assistant", "Brief plan"],
				]);
				expect(session.pendingMessageCount).toBe(0);
				expect(onPayload).toHaveBeenCalledTimes(2);
				expect(socket.sent).toHaveLength(kind === "tool-results" ? 3 : 2);
				expect(FakeSocket.instances).toHaveLength(1);
				expect(fetch).not.toHaveBeenCalled();
				expect(extensionErrors).not.toHaveBeenCalled();
			} finally {
				for (const socket of FakeSocket.instances) socket.close();
				await session.abort();
				await Promise.allSettled([run]);
			}
		},
	);

	it.each([
		["keeps the recorded correction across another drop", "repeat-drop"],
		["retries without rerunning the committed tool", "committed-tool"],
		["retries with the terminal parent preserved", "terminal-parent"],
		["keeps committed tool results after the staged request drops", "staged-results"],
		["does not retry when retries are disabled", "disabled"],
		["leaves the correction recoverable when backoff is cancelled", "cancelled"],
		["honors a tool's explicit end of turn", "finish-turn"],
		["ends the retry if the correction cannot be saved", "write-error"],
	] as const)("%s after a 1006", async (_label, scenario) => {
		const shouldRetry = !["disabled", "cancelled", "finish-turn", "write-error"].includes(scenario);
		const committedTool = scenario === "committed-tool";
		const terminalParent = scenario === "terminal-parent";
		const stagedResults = scenario === "staged-results";
		const finishTurn = scenario === "finish-turn";
		const maxRetries = scenario === "repeat-drop" ? 2 : 1;
		vi.stubGlobal("WebSocket", FakeSocket);
		vi.stubEnv("no_proxy", "api.openai.com");
		const fetch = vi.fn<typeof globalThis.fetch>(async () => {
			throw new Error("Unexpected HTTP request");
		});
		vi.stubGlobal("fetch", fetch);
		const cwd = mkdtempSync(join(tmpdir(), "pi-live-steering-drop-"));
		onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
		const manager = SessionManager.create(cwd, cwd);
		const auth = AuthStorage.inMemory();
		await auth.modify("openai", async () => ({ type: "api_key", key: apiKey }));
		const registry = await createInMemoryModelRegistry(auth);
		const settingsManager = SettingsManager.inMemory({
			transport: "sse",
			cacheWarming: "off",
			retry: { enabled: scenario !== "disabled", maxRetries, baseDelayMs: 1 },
		});
		const agentDir = join(cwd, "agent");
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			additionalExtensionPaths: [examplePath],
		});
		await resourceLoader.reload();
		const model = getModel("openai", "gpt-6.2-sol");
		if (!model) throw new Error("Missing built-in model gpt-6.2-sol");
		const execute = vi.fn<ToolDefinition<TObject, object>["execute"]>(async (_id, _params, _signal, _update, ctx) => {
			if (finishTurn) {
				FakeSocket.instances[0].close(1006);
				ctx.finishTurn("No more work");
			}
			return { content: [{ type: "text", text: resultText }], details: {} };
		});
		const { session, extensionsResult } = await createAgentSession({
			cwd,
			agentDir,
			model,
			sessionManager: manager,
			settingsManager,
			modelRuntime: getModelRuntime(registry),
			resourceLoader,
			tools: [call.name],
			customTools: [
				{ name: call.name, label: "Lookup", description: "Look up status", parameters: Type.Object({}), execute },
			],
		});
		onTestFinished(() => session.dispose());
		expect(extensionsResult.errors).toEqual([]);
		await session.bindExtensions({ mode: "tui", uiContext: createTestUiContext(), onError: vi.fn() });
		const diskUsers = () =>
			persistedMessages(manager)
				.filter((message) => message.role === "user")
				.map(getMessageText);
		const textDelta = vi.fn();
		const partialTool = vi.fn();
		const retryStarts: { attempt: number; maxAttempts: number; users: string[] }[] = [];
		const retryEnd = vi.fn();
		session.subscribe((event) => {
			if (event.type === "auto_retry_end") retryEnd(event);
			if (event.type === "auto_retry_start") {
				retryStarts.push({ attempt: event.attempt, maxAttempts: event.maxAttempts, users: diskUsers() });
				if (scenario === "cancelled") session.abortRetry();
			}
			if (event.type === "message_update") {
				if (event.assistantMessageEvent.type === "text_delta") textDelta(event.assistantMessageEvent.delta);
				if (event.assistantMessageEvent.type === "toolcall_delta") partialTool(event.assistantMessageEvent.delta);
			}
		});
		const run = session.prompt(prompt);
		const stoppedBefore = (operation: string) =>
			run.then(() => {
				throw new Error(`Session stopped before ${operation}: ${session.agent.state.errorMessage}`);
			});
		const waitForSocket = (index: number) =>
			Promise.race([
				stoppedBefore(`opening WebSocket ${index + 1}`),
				vi.waitFor(() => {
					const socket = FakeSocket.instances[index];
					expect(socket).toBeDefined();
					return socket;
				}),
			]);
		try {
			const initialSocket = await waitForSocket(0);
			initialSocket.open();
			await vi.waitFor(() => expect(initialSocket.sent).toHaveLength(1));
			expect(initialSocket.sent[0]).toMatchObject({ type: "response.create" });
			let socket = initialSocket;
			if (committedTool) {
				initialSocket.receive({ type: "response.created", response: { id: "resp_tool" } });
				initialSocket.receive({ type: "response.output_item.done", output_index: 0, item: call });
				initialSocket.receive({ type: "response.completed", response: { id: "resp_tool", status: "completed" } });
				socket = await waitForSocket(1);
				socket.open();
				await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
				expect(socket.sent[0]).toMatchObject({
					type: "response.create",
					input: expect.arrayContaining([resultInput]),
				});
				expect(execute).toHaveBeenCalledOnce();
			}
			socket.receive({ type: "response.created", response: { id: "resp_dropped" } });
			socket.receive({ type: "response.output_item.added", output_index: 0, item: assistantItem("msg_dropped") });
			socket.receive({
				type: "response.output_text.delta",
				output_index: 0,
				content_index: 0,
				delta: "Partial reply",
			});
			await vi.waitFor(() => expect(textDelta).toHaveBeenCalledWith("Partial reply"));
			const correctionInput = { role: "user", content: [{ type: "input_text", text: correction }] };
			await session.prompt(correction, { streamingBehavior: "steer" });
			await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
			expect(socket.sent[1]).toEqual({
				type: "response.steer",
				previous_response_id: "resp_dropped",
				input: [{ type: "message", ...correctionInput }],
			});
			if (committedTool || terminalParent || stagedResults || finishTurn) {
				socket.receive({
					type: "response.steer.accepted",
					steer: { id: "steer_dropped", previous_response_id: "resp_dropped" },
				});
			}
			expect(diskUsers()).toEqual([prompt]);
			const finishedParent = assistantItem("msg_dropped", "Parent plan");
			if (finishTurn || stagedResults) {
				if (stagedResults) {
					socket.receive({
						type: "response.steer.pending",
						steer: { id: "steer_dropped", previous_response_id: "resp_dropped" },
						reason: "waiting_for_required_input",
						required_input: [{ type: "function_call_output", call_id: call.call_id }],
					});
					socket.receive({ type: "response.output_item.done", output_index: 0, item: finishedParent });
				}
				socket.receive({ type: "response.output_item.done", output_index: 1, item: call });
				socket.receive({
					type: "response.incomplete",
					response: { id: "resp_dropped", status: "incomplete", incomplete_details: { reason: "steered" } },
				});
				if (stagedResults) {
					await vi.waitFor(() =>
						expect(socket.sent[2]).toMatchObject({
							type: "response.create",
							previous_response_id: "resp_dropped",
							input: [resultInput],
						}),
					);
				}
			} else if (terminalParent) {
				socket.receive({ type: "response.output_item.done", output_index: 0, item: finishedParent });
				socket.receive({
					type: "response.incomplete",
					response: { id: "resp_dropped", status: "incomplete", incomplete_details: { reason: "steered" } },
				});
				await vi.waitFor(() => {
					const parent = persistedMessages(manager).at(-1);
					expect(parent).toMatchObject({ role: "assistant", stopReason: "stop" });
					expect(parent && getMessageText(parent)).toBe("Parent plan");
				});
			} else {
				socket.receive({
					type: "response.output_item.added",
					output_index: 1,
					item: { ...call, id: "fc_partial", call_id: "call_partial", arguments: "", status: "in_progress" },
				});
				socket.receive({
					type: "response.function_call_arguments.delta",
					output_index: 1,
					delta: '{"unfinished":',
				});
				await vi.waitFor(() => expect(partialTool).toHaveBeenCalledWith('{"unfinished":'));
			}
			if (scenario === "write-error") {
				const appendMessage = manager.appendMessage.bind(manager);
				vi.spyOn(manager, "appendMessage").mockImplementation((message) => {
					if (message.role === "user" && getMessageText(message) === correction) {
						throw new Error("Correction write failed");
					}
					return appendMessage(message);
				});
			}
			if (!finishTurn) socket.close(1006);

			if (shouldRetry) {
				for (let attempt = 1; attempt <= maxRetries; attempt++) {
					const retrySocket = await waitForSocket(Number(committedTool) + attempt);
					const usersAtSend: string[][] = [];
					retrySocket.onSend = () => usersAtSend.push(diskUsers());
					retrySocket.open();
					await vi.waitFor(() => expect(retrySocket.sent).toHaveLength(1));
					expect(usersAtSend).toEqual([[prompt, correction]]);
					const request = retrySocket.sent[0] as { input: { role?: string; type?: string }[] };
					expect(request).toMatchObject({ type: "response.create", input: expect.any(Array) });
					expect(request).not.toHaveProperty("previous_response_id");
					const transcript = request.input.filter(
						({ role, type }) => role !== "developer" && type !== "configuration_update",
					);
					expect(transcript).toMatchObject([
						{ role: "user", content: [{ type: "input_text", text: prompt }] },
						...(terminalParent || stagedResults ? [finishedParent] : []),
						...(committedTool || stagedResults
							? [{ type: "function_call", call_id: call.call_id, name: call.name }, resultInput]
							: []),
						correctionInput,
					]);
					expect(retryStarts).toHaveLength(attempt);
					expect(retryStarts.at(-1)).toEqual({
						attempt,
						maxAttempts: maxRetries,
						users: attempt === 1 ? [prompt] : [prompt, correction],
					});
					const id = `resp_retry_${attempt}`;
					retrySocket.receive({ type: "response.created", response: { id } });
					if (attempt < maxRetries) {
						retrySocket.close(1006);
					} else {
						retrySocket.receive({
							type: "response.output_item.done",
							output_index: 0,
							item: assistantItem("msg_retried", "Brief plan"),
						});
						retrySocket.receive({ type: "response.completed", response: { id, status: "completed" } });
					}
				}
				await run;
				const final = persistedMessages(manager).at(-1);
				expect(final).toMatchObject({ role: "assistant", stopReason: "stop" });
				expect(final && getMessageText(final)).toBe("Brief plan");
				expect(diskUsers()).toEqual([prompt, correction]);
				for (const retrySocket of FakeSocket.instances.slice(1 + Number(committedTool))) {
					expect(retrySocket.sent).toHaveLength(1);
				}
			} else {
				if (scenario === "write-error") {
					await expect(run).rejects.toThrow("Correction write failed");
					expect(retryStarts).toHaveLength(1);
					expect(retryEnd).toHaveBeenCalledExactlyOnceWith({
						type: "auto_retry_end",
						success: false,
						attempt: 1,
						finalError: "Correction write failed",
					});
				} else if (scenario === "cancelled") {
					await run;
					expect(retryStarts).toHaveLength(1);
					expect(retryEnd).toHaveBeenCalledExactlyOnceWith({
						type: "auto_retry_end",
						success: false,
						attempt: 1,
						finalError: "Retry cancelled",
					});
				} else {
					await run;
					expect(retryStarts).toEqual([]);
					if (finishTurn) {
						expect(persistedMessages(manager).map(getMessageText)).toContain("No more work");
					} else {
						expect(session.agent.state.errorMessage).toContain("close code 1006");
					}
				}
				expect(diskUsers()).toEqual([prompt]);
				expect(session.getLatestSteeringRecovery()).toMatchObject({ text: correction, disposition: "unknown" });
			}
			expect(session.pendingMessageCount).toBe(0);
			expect(socket.sent).toHaveLength(stagedResults ? 3 : 2);
			expect(FakeSocket.instances).toHaveLength(1 + Number(committedTool) + (shouldRetry ? maxRetries : 0));
			expect(execute).toHaveBeenCalledTimes(committedTool || stagedResults || finishTurn ? 1 : 0);
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			for (const socket of FakeSocket.instances) socket.close();
			await session.abort();
			await Promise.allSettled([run]);
		}
	});
});
