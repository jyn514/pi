import {
	type ClientIdentity,
	createInitialSystemMessage,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	type ImageContent,
	type LiveSteeringRetry,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingBudgets,
	type Transport,
	toToolDeclaration,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { runAgentLoop, runAgentLoopContinue } from "./agent-loop.ts";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type {
	AfterToolCallContext,
	AfterToolCallResult,
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentLoopTurnUpdate,
	AgentMessage,
	AgentState,
	AgentSteeringReservation,
	AgentTool,
	BeforeToolCallContext,
	BeforeToolCallResult,
	FinishTurn,
	PrepareNextTurnContext,
	PrepareRequest,
	QueueMode,
	StreamFn,
	ToolExecutionMode,
} from "./types.ts";

export type { QueueMode } from "./types.ts";

function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return messages.filter(
		(message) =>
			message.role === "system" ||
			message.role === "user" ||
			message.role === "assistant" ||
			message.role === "toolResult",
	);
}

function cloneUserMessage(message: UserMessage): UserMessage {
	return {
		...message,
		content: typeof message.content === "string" ? message.content : message.content.map((part) => ({ ...part })),
	};
}

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const DEFAULT_MODEL = {
	id: "unknown",
	name: "unknown",
	api: "unknown",
	provider: "unknown",
	baseUrl: "",
	reasoning: false,
	input: [],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 0,
	maxTokens: 0,
} satisfies Model<any>;

type MutableAgentState = Omit<AgentState, "isStreaming" | "streamingMessage" | "pendingToolCalls" | "errorMessage"> & {
	isStreaming: boolean;
	streamingMessage?: AgentMessage;
	pendingToolCalls: Set<string>;
	errorMessage?: string;
};

/** Initial state for {@link Agent}. `systemPrompt` and `tools` become the leading system message unless `messages` already starts with one. */
export type AgentInitialState = Partial<
	Omit<AgentState, "pendingToolCalls" | "isStreaming" | "streamingMessage" | "errorMessage">
>;

function createMutableAgentState(initialState?: AgentInitialState): MutableAgentState {
	let tools = initialState?.tools?.slice() ?? [];
	let messages = initialState?.messages?.slice() ?? [];
	const initialMessage = createInitialSystemMessage(initialState?.systemPrompt, tools.map(toToolDeclaration));
	if (messages[0]?.role !== "system" && initialMessage) messages.unshift(initialMessage);

	return {
		get systemPrompt() {
			return getCurrentSystemPrompt(messages);
		},
		model: initialState?.model ?? DEFAULT_MODEL,
		thinkingLevel: initialState?.thinkingLevel ?? "off",
		get tools() {
			return tools;
		},
		set tools(nextTools: AgentTool<any>[]) {
			tools = nextTools.slice();
		},
		get messages() {
			return messages;
		},
		set messages(nextMessages: AgentMessage[]) {
			messages = nextMessages.slice();
		},
		isStreaming: false,
		streamingMessage: undefined,
		pendingToolCalls: new Set<string>(),
		errorMessage: undefined,
	};
}

/** Options for constructing an {@link Agent}. */
export interface AgentOptions {
	initialState?: AgentInitialState;
	convertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	streamFn: StreamFn;
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	onPayload?: SimpleStreamOptions["onPayload"];
	onResponse?: SimpleStreamOptions["onResponse"];
	onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
	afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>;
	finishTurn?: FinishTurn;
	prepareRequest?: PrepareRequest;
	prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
	sessionId?: string;
	thinkingBudgets?: ThinkingBudgets;
	transport?: Transport;
	maxRetryDelayMs?: number;
	toolExecution?: ToolExecutionMode;
	/**
	 * How requests identify the app to providers, merged field by field over `DEFAULT_AGENT_IDENTITY`
	 * (`{ attribution: PI_ATTRIBUTION }`). Pass `{ attribution: null }` to send no attribution headers.
	 */
	identity?: ClientIdentity;
}

/** An admitted queue occurrence. Its ID is independent of the message's content and object identity. */
export type QueuedInput = {
	id: string;
	message: AgentMessage;
};

/** A live-steering occurrence recoverable separately from ordinary queue work. */
export type QuarantinedInput = {
	id: string;
	message: UserMessage;
	disposition: "unknown" | "confirmed";
};

type QueueLane = "steering" | "followUp";

type RetainedInput = QueuedInput & {
	lane: "initial" | QueueLane;
	state: "queued" | "selected" | "reserved" | "live-selected";
	liveSteeringBlock?: { reason: string; observed: boolean };
};

class PendingMessageQueue {
	private messages: RetainedInput[] = [];
	private readonly preferUserMessages: boolean;
	public mode: QueueMode;

	constructor(mode: QueueMode, preferUserMessages = false) {
		this.mode = mode;
		this.preferUserMessages = preferUserMessages;
	}

	enqueue(message: RetainedInput): void {
		this.messages.push(message);
	}

	hasItems(): boolean {
		return this.messages.some(({ state }) => state === "queued");
	}

	queuedInputs(): RetainedInput[] {
		return this.messages.filter(({ state }) => state === "queued");
	}

	peekFirst(): RetainedInput | undefined {
		return (
			(this.mode === "one-at-a-time" && this.preferUserMessages
				? this.messages.find(({ state, message }) => state === "queued" && message.role === "user")
				: undefined) ?? this.messages.find(({ state }) => state === "queued")
		);
	}

	peek(): RetainedInput[] {
		if (this.mode === "all") return this.queuedInputs();
		const next = this.peekFirst();
		return next ? [next] : [];
	}

	drain(): RetainedInput[] {
		const drained = this.peek();
		if (this.mode === "all") this.clear();
		else if (drained.length > 0) this.remove(drained[0]);
		return drained;
	}

	remove(input: RetainedInput): void {
		const index = this.messages.indexOf(input);
		if (index !== -1) this.messages.splice(index, 1);
	}

	clear(): void {
		this.messages = this.messages.filter(({ state }) => state === "reserved");
	}
}

type ActiveRun = {
	promise: Promise<void>;
	resolve: () => void;
	abortController: AbortController;
	quarantinedSteering: boolean;
	steeringRetry?: { id: string; failure: LiveSteeringRetry };
	explicitlyEnded?: true;
	steeringFallbacks?: string[];
};

/**
 * Stateful wrapper around the low-level agent loop.
 *
 * `Agent` owns the current transcript, emits lifecycle events, executes tools,
 * and exposes queueing APIs for steering and follow-up messages.
 */
export class Agent {
	private _state: MutableAgentState;
	private readonly listeners = new Set<(event: AgentEvent, signal: AbortSignal) => Promise<void> | void>();
	private readonly steeringQueue: PendingMessageQueue;
	private readonly followUpQueue: PendingMessageQueue;
	private retainedInputs: RetainedInput[] = [];
	private readonly quarantinedInputs = new Map<string, QuarantinedInput>();
	private readonly inputIdPrefix = crypto.getRandomValues(new Uint32Array(4)).join("-");
	private nextInputId = 0;
	private inputBatches = new WeakMap<AgentMessage[], RetainedInput[]>();
	private emittingInput?: { message: AgentMessage; input: RetainedInput; isMessageEnd: boolean };
	private steeringReservation?: { input: RetainedInput; admitted: UserMessage; reservation: AgentSteeringReservation };
	private readonly steeringWaiters = new Set<() => void>();

	public convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	public transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	public streamFunction: StreamFn;
	public getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	public onPayload?: SimpleStreamOptions["onPayload"];
	public onResponse?: SimpleStreamOptions["onResponse"];
	public onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	/** Synchronous, non-throwing observer of changes to queued and in-flight steering visibility. */
	public onSteeringQueueChanged?: () => void;
	public beforeToolCall?: (
		context: BeforeToolCallContext,
		signal?: AbortSignal,
	) => Promise<BeforeToolCallResult | undefined>;
	public afterToolCall?: (
		context: AfterToolCallContext,
		signal?: AbortSignal,
	) => Promise<AfterToolCallResult | undefined>;
	public finishTurn?: FinishTurn;
	public prepareRequest?: PrepareRequest;
	public prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	public prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	private activeRun?: ActiveRun;
	/** Session identifier forwarded to providers for cache-aware backends. */
	public sessionId?: string;
	/** Optional per-level thinking token budgets forwarded to the stream function. */
	public thinkingBudgets?: ThinkingBudgets;
	/** Preferred transport forwarded to the stream function. */
	public transport: Transport;
	/** Optional cap for provider-requested retry delays. */
	public maxRetryDelayMs?: number;
	/** Tool execution strategy for assistant messages that contain multiple tool calls. */
	public toolExecution: ToolExecutionMode;
	/** Request identity forwarded to the stream function, over `DEFAULT_AGENT_IDENTITY`. */
	public identity?: ClientIdentity;

	constructor(options: AgentOptions) {
		// Older compiled consumers may omit options or streamFn even though the current API requires them.
		const runtimeOptions: Partial<AgentOptions> = options ?? {};
		this._state = createMutableAgentState(runtimeOptions.initialState);
		this.convertToLlm = runtimeOptions.convertToLlm ?? defaultConvertToLlm;
		this.transformContext = runtimeOptions.transformContext;
		this.streamFunction = runtimeOptions.streamFn ?? getDefaultStreamFn();
		this.getApiKey = runtimeOptions.getApiKey;
		this.onPayload = runtimeOptions.onPayload;
		this.onResponse = runtimeOptions.onResponse;
		this.onProviderStreamEvent = runtimeOptions.onProviderStreamEvent;
		this.beforeToolCall = runtimeOptions.beforeToolCall;
		this.afterToolCall = runtimeOptions.afterToolCall;
		this.finishTurn = runtimeOptions.finishTurn;
		this.prepareRequest = runtimeOptions.prepareRequest;
		this.prepareNextTurn = runtimeOptions.prepareNextTurn;
		this.prepareNextTurnWithContext = runtimeOptions.prepareNextTurnWithContext;
		this.steeringQueue = new PendingMessageQueue(runtimeOptions.steeringMode ?? "one-at-a-time", true);
		this.followUpQueue = new PendingMessageQueue(runtimeOptions.followUpMode ?? "one-at-a-time");
		this.sessionId = runtimeOptions.sessionId;
		this.thinkingBudgets = runtimeOptions.thinkingBudgets;
		this.transport = runtimeOptions.transport ?? "auto";
		this.maxRetryDelayMs = runtimeOptions.maxRetryDelayMs;
		this.toolExecution = runtimeOptions.toolExecution ?? "parallel";
		this.identity = runtimeOptions.identity;
	}

	/**
	 * Subscribe to agent lifecycle events.
	 *
	 * Listener promises are awaited in subscription order and are included in
	 * the current run's settlement. Listeners also receive the active abort
	 * signal for the current run.
	 *
	 * `agent_end` is the final emitted event for a run, but the agent does not
	 * become idle until all awaited listeners for that event have settled.
	 */
	subscribe(listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Current agent state.
	 *
	 * Assigning `state.tools` or `state.messages` copies the provided top-level array.
	 */
	get state(): AgentState {
		return this._state;
	}

	/** Controls how queued steering messages are drained. */
	set steeringMode(mode: QueueMode) {
		this.steeringQueue.mode = mode;
		this.notifySteeringWaiters();
	}

	get steeringMode(): QueueMode {
		return this.steeringQueue.mode;
	}

	/** Controls how queued follow-up messages are drained. */
	set followUpMode(mode: QueueMode) {
		this.followUpQueue.mode = mode;
	}

	get followUpMode(): QueueMode {
		return this.followUpQueue.mode;
	}

	/** Queue a steering occurrence and return its ID. Pass a reason to require ordinary delivery. */
	steer(message: AgentMessage, options?: { blockLiveSteering?: string }): string {
		const input = this.retainInput(message, "steering");
		if (options?.blockLiveSteering !== undefined) {
			input.liveSteeringBlock = { reason: options.blockLiveSteering, observed: false };
		}
		this.steeringQueue.enqueue(input);
		this.notifySteeringWaiters();
		return input.id;
	}

	/** Queue a message to run when the agent would otherwise stop and return its occurrence ID. */
	followUp(message: AgentMessage): string {
		const input = this.retainInput(message, "followUp");
		this.followUpQueue.enqueue(input);
		return input.id;
	}

	/** Remove ordinary queued and selected steering inputs, preserving live reservations. */
	clearSteeringQueue(): void {
		this.steeringQueue.clear();
		this.retainedInputs = this.retainedInputs.filter(
			(input) => input.lane !== "steering" || input.state === "reserved" || input.state === "live-selected",
		);
	}

	/** Remove all queued follow-up messages. */
	clearFollowUpQueue(): void {
		this.followUpQueue.clear();
		this.retainedInputs = this.retainedInputs.filter((input) => input.lane !== "followUp");
	}

	/** Clear ordinary steering and follow-up work. Live reservations and recovery records are retained. */
	clearAllQueues(): void {
		this.clearSteeringQueue();
		this.clearFollowUpQueue();
	}

	/**
	 * Inspect still-queued messages of every role without consuming them.
	 * Omit queue to inspect both lanes. Selected and live-reserved inputs are not queued.
	 */
	hasQueuedMessages(queue?: QueueLane): boolean {
		if (queue === "steering") return this.steeringQueue.hasItems();
		if (queue === "followUp") return this.followUpQueue.hasItems();
		return this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
	}

	/** Preview the messages selected for the next turn without consuming them. */
	peekQueuedMessages(): AgentMessage[] {
		const steering = this.steeringQueue.peek();
		return (steering.length > 0 ? steering : this.followUpQueue.peek()).map(({ message }) => message);
	}

	/** List ordinary, restorable inputs in admission order for one lane. */
	getQueuedInputs(lane: QueueLane): QueuedInput[] {
		const queue = lane === "steering" ? this.steeringQueue : this.followUpQueue;
		return queue.queuedInputs().map(({ id, message }) => ({ id, message }));
	}

	/** Remove one occurrence if it is still queued and restorable. */
	removeQueuedInput(id: string): AgentMessage | undefined {
		const input = this.retainedInputs.find((candidate) => candidate.id === id && candidate.state === "queued");
		if (!input || input.lane === "initial") return undefined;
		const queue = input.lane === "steering" ? this.steeringQueue : this.followUpQueue;
		queue.remove(input);
		this.retainedInputs = this.retainedInputs.filter((candidate) => candidate !== input);
		if (input.lane === "steering") this.notifySteeringWaiters();
		return input.message;
	}

	/** Snapshot the admitted correction until it is requeued, committed, or quarantined. Not restorable. */
	getInFlightSteering(): UserMessage | undefined {
		const active = this.steeringReservation;
		if (
			active &&
			(active.input.state === "reserved" || active.input.state === "live-selected") &&
			this.retainedInputs.includes(active.input)
		) {
			return cloneUserMessage(active.admitted);
		}
		return undefined;
	}

	/** Inspect recovery records retained here independently of queues and conversation history. */
	getQuarantinedInputs(): QuarantinedInput[] {
		return Array.from(this.quarantinedInputs.values(), (input) => ({
			...input,
			message: cloneUserMessage(input.message),
		}));
	}

	/** During agent_end, return the correction the caller may commit before retrying this run. */
	getSteeringRetryInput(): { input: QuarantinedInput; failure: LiveSteeringRetry } | undefined {
		const run = this.activeRun;
		const retry = run?.steeringRetry;
		if (!retry || (retry.failure.kind === "interrupted-handoff" && run.explicitlyEnded)) return undefined;
		const input = this.quarantinedInputs.get(retry.id);
		return input
			? { failure: retry.failure, input: { ...input, message: cloneUserMessage(input.message) } }
			: undefined;
	}

	/** Retire an occurrence after a durable recovery write or an explicit discard. */
	removeQuarantinedInput(id: string): void {
		this.quarantinedInputs.delete(id);
	}

	/** True for retained initial/selected inputs, excluding still-queued and reserved entries. */
	hasUnrecordedInputs(): boolean {
		return this.retainedInputs.some(({ state }) => state === "selected" || state === "live-selected");
	}

	/** Return the exact admitted occurrence ID while its message_start or message_end event is emitted. */
	getEmittingInputId(): string | undefined {
		return this.emittingInput?.input.id;
	}

	/** True while the normal message lifecycle records a confirmed live correction. */
	isEmittingLiveSteering(): boolean {
		return this.emittingInput?.input.state === "live-selected";
	}

	/**
	 * Acknowledge only the current message_end occurrence after its transcript entry is buffered.
	 * Repeated acknowledgments and default completion cannot retire another occurrence.
	 */
	markInputRecorded(message: AgentMessage): void {
		if (!this.emittingInput?.isMessageEnd || this.emittingInput.message !== message) return;
		const { input } = this.emittingInput;
		const index = this.retainedInputs.indexOf(input);
		if (index === -1) return;
		this.retainedInputs.splice(index, 1);
		if (input.state === "live-selected") this.onSteeringQueueChanged?.();
	}

	/**
	 * Transfer all retained pending input in source-lane order, regardless of queue mode.
	 * Includes initial and selected-but-unrecorded input. Does not transfer recovery records.
	 * Requires a stopped run.
	 */
	takeQueuedMessages(): {
		initial: AgentMessage[];
		steering: AgentMessage[];
		followUp: AgentMessage[];
		steeringMode: QueueMode;
		followUpMode: QueueMode;
	} {
		if (this.activeRun)
			throw new Error("Agent is already processing. Wait for completion before transferring inputs.");
		const messagesIn = (lane: RetainedInput["lane"]) =>
			this.retainedInputs
				.filter((input) => input.lane === lane && (input.state === "queued" || input.state === "selected"))
				.map(({ message }) => message);
		const pending = {
			initial: messagesIn("initial"),
			steering: messagesIn("steering"),
			followUp: messagesIn("followUp"),
			steeringMode: this.steeringMode,
			followUpMode: this.followUpMode,
		};
		this.steeringQueue.clear();
		this.followUpQueue.clear();
		this.retainedInputs = [];
		this.inputBatches = new WeakMap();
		return pending;
	}

	/** Active abort signal for the current run, if any. */
	get signal(): AbortSignal | undefined {
		return this.activeRun?.abortController.signal;
	}

	/** Abort the current run, if one is active. */
	abort(): void {
		this.activeRun?.abortController.abort();
	}

	/**
	 * Resolve when the current run and all awaited event listeners have finished.
	 *
	 * This resolves after `agent_end` listeners settle.
	 */
	waitForIdle(): Promise<void> {
		return this.activeRun?.promise ?? Promise.resolve();
	}

	/** Clear conversation state and queues, retaining the replayed prompt/tool baseline and recovery records. */
	reset(): void {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before resetting.");
		}

		const baseline = getCurrentSystemMessage(this._state.messages);
		this._state.messages = baseline ? [baseline] : [];
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this._state.errorMessage = undefined;
		this.clearFollowUpQueue();
		this.clearSteeringQueue();
		this.retainedInputs = [];
		this.inputBatches = new WeakMap();
	}

	/** Start a new prompt from text, a single message, or a batch of messages. */
	async prompt(message: AgentMessage | AgentMessage[]): Promise<void>;
	async prompt(input: string, images?: ImageContent[]): Promise<void>;
	async prompt(input: string | AgentMessage | AgentMessage[], images?: ImageContent[]): Promise<void> {
		if (this.activeRun) {
			throw new Error(
				"Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}
		const messages = this.normalizePromptInput(input, images);
		await this.runPromptMessages(messages.map((message) => this.retainInput(message, "initial")));
	}

	/** Continue from the current transcript. The last message must be a user or tool-result message. */
	async continue(): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before continuing.");
		}

		const lastMessage = this._state.messages[this._state.messages.length - 1];
		if (!lastMessage || this._state.messages.every((message) => message.role === "system")) {
			throw new Error("No messages to continue from");
		}

		if (lastMessage.role === "assistant") {
			const queuedSteering = this.drainSteeringQueue();
			if (queuedSteering.length > 0) {
				await this.runPromptMessages(queuedSteering, { skipInitialSteeringPoll: true });
				return;
			}

			const queuedFollowUps = this.followUpQueue.drain();
			if (queuedFollowUps.length > 0) {
				await this.runPromptMessages(queuedFollowUps);
				return;
			}

			throw new Error("Cannot continue from message role: assistant");
		}

		await this.runContinuation();
	}

	private normalizePromptInput(
		input: string | AgentMessage | AgentMessage[],
		images?: ImageContent[],
	): AgentMessage[] {
		if (Array.isArray(input)) {
			return input;
		}

		if (typeof input !== "string") {
			return [input];
		}

		const content: Array<TextContent | ImageContent> = [{ type: "text", text: input }];
		if (images && images.length > 0) {
			content.push(...images);
		}
		return [{ role: "user", content, timestamp: Date.now() }];
	}

	private retainInput(message: AgentMessage, lane: RetainedInput["lane"]): RetainedInput {
		const input: RetainedInput = {
			id: `${this.inputIdPrefix}-${this.nextInputId++}`,
			message,
			lane,
			state: "queued",
		};
		this.retainedInputs.push(input);
		return input;
	}

	private selectInputs(inputs: RetainedInput[]): AgentMessage[] {
		for (const input of inputs) input.state = input.state === "reserved" ? "live-selected" : "selected";
		const messages = inputs.map(({ message }) => message);
		this.inputBatches.set(messages, inputs);
		return messages;
	}

	private drainSteeringQueue(): RetainedInput[] {
		const drained = this.steeringQueue.drain();
		if (drained.length > 0) this.notifySteeringWaiters();
		return drained;
	}

	private notifySteeringWaiters(): void {
		for (const wake of this.steeringWaiters) wake();
	}

	private async reserveSteering(signal: AbortSignal): Promise<AgentSteeringReservation | undefined> {
		const run = this.activeRun;
		if (!run) return undefined;
		const runSignal = run.abortController.signal;
		while (this.activeRun === run && !signal.aborted && !runSignal.aborted) {
			if (!this.steeringReservation) {
				const candidate = this.steeringQueue.peekFirst();
				const message = candidate?.message;
				// Use the same candidate as ordinary steering. An ineligible candidate blocks this lane.
				if (
					candidate &&
					message?.role === "user" &&
					(typeof message.content === "string" ||
						(message.content.length > 0 && message.content.every((part) => part.type === "text")))
				) {
					const block = candidate.liveSteeringBlock;
					if (!block) return this.reserveInput(candidate, message, run);
					if (!block.observed) {
						block.observed = true;
						run.steeringFallbacks ??= [];
						run.steeringFallbacks.push(block.reason);
					}
				}
			}
			await new Promise<void>((resolve) => {
				const wake = () => {
					this.steeringWaiters.delete(wake);
					signal.removeEventListener("abort", wake);
					runSignal.removeEventListener("abort", wake);
					resolve();
				};
				this.steeringWaiters.add(wake);
				signal.addEventListener("abort", wake, { once: true });
				runSignal.addEventListener("abort", wake, { once: true });
			});
		}
		return undefined;
	}

	private reserveInput(input: RetainedInput, message: UserMessage, run: ActiveRun): AgentSteeringReservation {
		// Provider preparation and message observers can rewrite their copies. Recovery retains the admitted text.
		const admitted = cloneUserMessage(message);
		input.state = "reserved";
		let state: AgentSteeringReservation["state"] = "reserved";
		let closed = false;
		const quarantine = (disposition: QuarantinedInput["disposition"]) => {
			this.steeringQueue.remove(input);
			this.retainedInputs = this.retainedInputs.filter((candidate) => candidate !== input);
			this.quarantinedInputs.set(input.id, { id: input.id, message: admitted, disposition });
			run.quarantinedSteering = true;
			this.onSteeringQueueChanged?.();
		};
		const reservation: AgentSteeringReservation = {
			message: cloneUserMessage(admitted),
			get state() {
				return state;
			},
			reject: () => {
				if (closed || state !== "reserved") return;
				state = "rejected";
				input.state = "queued";
				this.onSteeringQueueChanged?.();
			},
			uncertain: (failure) => {
				if (closed || state !== "reserved") return;
				state = "uncertain";
				if (failure) run.steeringRetry = { id: input.id, failure };
				quarantine("unknown");
			},
			confirm: () => {
				if (closed || state !== "reserved") return;
				state = "confirmed";
			},
			select: () => {
				if (closed || state !== "confirmed" || input.state !== "reserved") return [];
				this.steeringQueue.remove(input);
				const batch = this.selectInputs([input]);
				batch[0] = cloneUserMessage(admitted);
				return batch;
			},
			close: () => {
				if (closed) return;
				if (state === "reserved") reservation.uncertain();
				else if (state === "confirmed" && this.retainedInputs.includes(input)) quarantine("confirmed");
				closed = true;
				if (this.steeringReservation?.reservation === reservation) {
					this.steeringReservation = undefined;
					this.notifySteeringWaiters();
				}
			},
		};
		this.steeringReservation = { input, admitted, reservation };
		this.onSteeringQueueChanged?.();
		return reservation;
	}

	private async runPromptMessages(
		inputs: RetainedInput[],
		options: { skipInitialSteeringPoll?: boolean } = {},
	): Promise<void> {
		await this.runWithLifecycle(async (signal) => {
			await runAgentLoop(
				this.selectInputs(inputs),
				this.createContextSnapshot(),
				this.createLoopConfig(options),
				(event, source) => this.processEvents(event, source),
				signal,
				this.streamFunction,
			);
		});
	}

	private async runContinuation(): Promise<void> {
		await this.runWithLifecycle(async (signal) => {
			await runAgentLoopContinue(
				this.createContextSnapshot(),
				this.createLoopConfig(),
				(event, source) => this.processEvents(event, source),
				signal,
				this.streamFunction,
			);
		});
	}

	private createContextSnapshot(): AgentContext {
		return {
			messages: this._state.messages.slice(),
			tools: this._state.tools.slice(),
		};
	}

	private createLoopConfig(options: { skipInitialSteeringPoll?: boolean } = {}): AgentLoopConfig {
		let skipInitialSteeringPoll = options.skipInitialSteeringPoll === true;
		const finishTurn = this.finishTurn;
		return {
			model: this._state.model,
			reasoning: this._state.thinkingLevel === "off" ? undefined : this._state.thinkingLevel,
			sessionId: this.sessionId,
			onPayload: this.onPayload,
			onResponse: this.onResponse,
			onProviderStreamEvent: this.onProviderStreamEvent,
			transport: this.transport,
			thinkingBudgets: this.thinkingBudgets,
			maxRetryDelayMs: this.maxRetryDelayMs,
			identity: this.identity,
			toolExecution: this.toolExecution,
			beforeToolCall: this.beforeToolCall,
			afterToolCall: this.afterToolCall,
			finishTurn: finishTurn
				? async (turn, signal) => {
						const decision = await finishTurn(turn, signal);
						if (decision?.action === "end" && this.activeRun) this.activeRun.explicitlyEnded = true;
						return decision ?? undefined;
					}
				: undefined,
			prepareRequest: this.prepareRequest,
			prepareNextTurn:
				this.prepareNextTurnWithContext || this.prepareNextTurn
					? async (context) => {
							if (this.prepareNextTurnWithContext) {
								return await this.prepareNextTurnWithContext(context, this.signal);
							}
							return await this.prepareNextTurn?.(this.signal);
						}
					: undefined,
			convertToLlm: this.convertToLlm,
			transformContext: this.transformContext,
			getApiKey: this.getApiKey,
			getSteeringMessages: async () => {
				if (skipInitialSteeringPoll) {
					skipInitialSteeringPoll = false;
					return [];
				}
				return this.selectInputs(this.drainSteeringQueue());
			},
			getFollowUpMessages: async () => this.selectInputs(this.followUpQueue.drain()),
			reserveSteering: (signal) => this.reserveSteering(signal),
		};
	}

	private async runWithLifecycle(executor: (signal: AbortSignal) => Promise<void>): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing.");
		}

		const abortController = new AbortController();
		let resolvePromise = () => {};
		const promise = new Promise<void>((resolve) => {
			resolvePromise = resolve;
		});
		const run: ActiveRun = { promise, resolve: resolvePromise, abortController, quarantinedSteering: false };
		this.activeRun = run;

		this._state.isStreaming = true;
		this._state.streamingMessage = undefined;
		this._state.errorMessage = undefined;

		try {
			await executor(abortController.signal);
		} catch (error) {
			this.steeringReservation?.reservation.close();
			await this.handleRunFailure(error, run);
		} finally {
			this.finishRun();
		}
	}

	private async handleRunFailure(error: unknown, run: ActiveRun): Promise<void> {
		const failureMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: this._state.model.api,
			provider: this._state.model.provider,
			model: this._state.model.id,
			usage: EMPTY_USAGE,
			stopReason: run.abortController.signal.aborted ? "aborted" : "error",
			...(run.quarantinedSteering && { retryDisposition: "no-replay" as const }),
			errorMessage: error instanceof Error ? error.message : String(error),
			timestamp: Date.now(),
		} satisfies AgentMessage;
		await this.processEvents({ type: "message_start", message: failureMessage });
		await this.processEvents({ type: "message_end", message: failureMessage });
		await this.processEvents({ type: "turn_end", message: failureMessage, toolResults: [] });
		await this.processEvents({ type: "agent_end", messages: [failureMessage] });
	}

	private finishRun(): void {
		this.steeringReservation?.reservation.close();
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this.activeRun?.resolve();
		this.activeRun = undefined;
		this.notifySteeringWaiters();
	}

	/**
	 * Reduce internal state for a loop event, then await listeners.
	 *
	 * `agent_end` only means no further loop events will be emitted. The run is
	 * considered idle later, after all awaited listeners for `agent_end` finish
	 * and `finishRun()` clears runtime-owned state.
	 */
	private async processEvents(event: AgentEvent, source?: { messages: AgentMessage[]; index: number }): Promise<void> {
		const run = this.activeRun;
		if (!run) throw new Error("Agent listener invoked outside active run");
		const signal = run.abortController.signal;
		// Provider callbacks can poll concurrently with a loop event. Report blocked inputs on
		// the loop's event path so listeners never run concurrently with message persistence.
		const fallbacks = run.steeringFallbacks;
		if (fallbacks) {
			run.steeringFallbacks = undefined;
			for (const reason of fallbacks) {
				const fallback = { type: "live_steering_fallback", reason } as const;
				for (const listener of this.listeners) await listener(fallback, signal);
			}
		}
		const input = source && this.inputBatches.get(source.messages)?.[source.index];
		let undoLiveAppend: (() => void) | undefined;
		switch (event.type) {
			case "message_start":
				this._state.streamingMessage = event.message;
				break;

			case "message_update":
				this._state.streamingMessage = event.message;
				break;

			case "message_end":
				this._state.streamingMessage = undefined;
				this._state.messages.push(event.message);
				if (input?.state === "live-selected") {
					undoLiveAppend = () => {
						const messages = this._state.messages;
						const index = messages.indexOf(event.message);
						if (index !== -1) messages.splice(index, 1);
					};
				}
				break;

			case "tool_execution_start": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.add(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "tool_execution_end": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.delete(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "turn_end":
				if (event.message.role === "assistant" && event.message.errorMessage) {
					this._state.errorMessage = event.message.errorMessage;
				}
				break;

			case "agent_end":
				this._state.streamingMessage = undefined;
				break;
		}

		this.emittingInput =
			input && (event.type === "message_start" || event.type === "message_end")
				? { message: event.message, input, isMessageEnd: event.type === "message_end" }
				: undefined;
		try {
			for (const listener of this.listeners) {
				await listener(event, signal);
			}
			// Standalone Agents commit only after every observer succeeds. Session owners
			// may acknowledge earlier, at their buffering boundary, even if a write fails.
			if (event.type === "message_end") this.markInputRecorded(event.message);
		} catch (error) {
			if (input?.state === "live-selected" && this.steeringReservation?.input === input) {
				// A failed append cannot leave this occurrence in the transcript or pending until settlement.
				if (this.retainedInputs.includes(input)) undoLiveAppend?.();
				this.steeringReservation.reservation.close();
			}
			throw error;
		} finally {
			this.emittingInput = undefined;
		}
	}
}
