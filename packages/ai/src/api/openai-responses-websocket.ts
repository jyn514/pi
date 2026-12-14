import type {
	ResponseOutputItem,
	ResponseSteerPendingEvent,
	ResponseStreamEvent,
	ResponsesClientEvent,
	ResponsesServerEvent,
} from "openai/resources/responses/responses.js";
import type {
	LiveSteeringContinuation,
	LiveSteeringRequest,
	LiveSteeringReservation,
	LiveSteeringRetry,
	ProviderEnv,
} from "../types.ts";
import { EventStream } from "../utils/event-stream.ts";
import { resolveHttpProxyUrlForTarget } from "../utils/node-http-proxy.ts";
import { finalizedReasoningItem, interruptedFunctionCallIds } from "./openai-responses-shared.ts";
import {
	openAISteerInput,
	planWebsocketContinuation,
	sameJson,
	unhandledClientAction,
} from "./openai-responses-websocket-request.ts";

type CreateEvent = ResponsesClientEvent.ResponseCreate;
type CreatedEvent = Extract<ResponsesServerEvent, { type: "response.created" }>;
type TerminalEvent = Extract<
	ResponsesServerEvent,
	{ type: "response.completed" | "response.incomplete" | "response.failed" }
>;
type FailureFrame = Extract<ResponsesServerEvent, { type: "error" }>;
type SocketEvent = { kind: "frame"; frame: ResponsesServerEvent; chars: number } | { kind: "failure"; error: Error };
type SteerInput = NonNullable<ReturnType<typeof openAISteerInput>>;

const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 120_000;
const STEERING_TIMEOUT_MS = 10_000;
const MAX_BUFFERED_CHARS = 32 * 1024 * 1024;
const PUBLIC_RESPONSES_SOCKET = "wss://api.openai.com/v1/responses";
const SAFE_INITIAL_WS_REJECTIONS = new Set([
	"unsupported_model",
	"unsupported_parameter",
	"unsupported_value",
	"websocket_connection_limit_reached",
	"websocket_not_supported",
	"websocket_stream_limit_reached",
]);

export class OpenAIResponsesSocketError extends Error {
	readonly fallbackReason?: string;
	readonly closeCode?: number;

	constructor(message: string, fallbackReason?: string, closeCode?: number) {
		super(message);
		this.fallbackReason = fallbackReason;
		this.closeCode = closeCode;
	}
}

class ResponseTurn {
	request: CreateEvent;
	readonly started = Promise.withResolvers<boolean>();
	readonly events = new EventStream<SocketEvent>(
		() => false,
		(event) => event,
	);
	readonly finalized = new Map<number, ResponseOutputItem>();
	id?: string;
	terminal?: TerminalEvent;
	unavailable?: string;
	failure?: Error;

	constructor(request: CreateEvent) {
		this.request = request;
	}

	get requiresToolOutputs(): boolean {
		return this.replayOutput.some(
			(item) => item.type === "function_call" || item.type === "custom_tool_call" || unhandledClientAction(item),
		);
	}

	get replayOutput(): ResponseOutputItem[] {
		const response = this.terminal?.response;
		const terminal = response?.output;
		// A nonempty terminal snapshot can enrich items. An empty snapshot can follow
		// finalized item events on the wire and does not erase those items.
		const output = terminal?.length
			? terminal.map((item, index) =>
					item.type === "reasoning" ? finalizedReasoningItem(item, this.finalized.get(index)) : item,
				)
			: [...this.finalized.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
		const detail = response?.incomplete_details as { reason?: unknown } | null | undefined;
		if (response?.status !== "incomplete" || detail?.reason !== "steered") return output;
		const interrupted = interruptedFunctionCallIds(this.finalized.values(), terminal ?? []);
		const finalized = new Set([...this.finalized.values()].map((item) => item.id));
		return output.filter((item) => {
			if (item.type === "function_call") {
				return !interrupted.has(item.call_id) && (item.status === "completed" || finalized.has(item.id));
			}
			if (item.type === "custom_tool_call") return finalized.has(item.id);
			return true;
		});
	}
}

interface SteerSubmission {
	turn: ResponseTurn;
	parentId: string;
	reservation: LiveSteeringReservation;
	input: SteerInput;
	ready: PromiseWithResolvers<boolean>;
	disposition: "waiting" | "confirmed" | "rejected" | "uncertain";
	id?: string;
	required?: ResponseSteerPendingEvent["required_input"];
	create?: CreateEvent;
	successor?: ResponseTurn;
}

interface SocketOptions {
	signal?: AbortSignal;
	connectMs?: number;
	idleMs?: number;
	env?: ProviderEnv;
}

type WSRequest = { lane: OpenAIResponsesLane; turn: ResponseTurn };
type ResumeResult = { kind: "declined" } | { kind: "fresh"; reason: string } | ({ kind: "adopted" } & WSRequest);

/** An in-memory handoff; callers outside this module only see the public continuation interface. */
class OpenAIResponsesContinuation implements LiveSteeringContinuation {
	readonly kind: LiveSteeringContinuation["kind"];
	readonly ready?: Promise<boolean>;
	readonly lane: OpenAIResponsesLane;
	readonly submission: SteerSubmission;
	used = false;
	retired = false;

	constructor(kind: LiveSteeringContinuation["kind"], lane: OpenAIResponsesLane, submission: SteerSubmission) {
		this.kind = kind;
		this.lane = lane;
		this.submission = submission;
		if (kind === "automatic") this.ready = submission.ready.promise;
	}

	close(): void {
		if (this.retired) return;
		this.retired = true;
		this.lane.close();
	}
}

/** Start one non-multiplexed public Responses conversation; no reconnects or hidden creates. */
export async function startOpenAIResponsesSocket(
	request: CreateEvent,
	headers: Headers,
	steering: LiveSteeringRequest | undefined,
	options: SocketOptions,
): Promise<WSRequest> {
	const turn = new ResponseTurn(request);
	const payload = JSON.stringify(request);
	let lane: OpenAIResponsesLane;
	try {
		lane = new OpenAIResponsesLane(turn, headers, options, steering);
		await lane.opened;
	} catch (error) {
		if (error instanceof OpenAIResponsesSocketError) throw error;
		throw new OpenAIResponsesSocketError(
			"OpenAI WebSocket failed to initialize",
			"OpenAI WebSocket failed to initialize before sending the request",
		);
	}
	try {
		if (!lane.canSend()) {
			throw new OpenAIResponsesSocketError(
				"OpenAI WebSocket closed before sending",
				"OpenAI WebSocket closed before sending the request",
			);
		}
		lane.send(payload);
		if (!(await turn.started.promise))
			throw turn.failure ?? new Error("OpenAI WebSocket closed before response.created");
		return { lane, turn };
	} catch (error) {
		lane.close();
		throw error;
	}
}

/** Decide adoption before exposing even response.created to the stream or its observer. */
export async function resumeOpenAIResponsesSocket(
	token: LiveSteeringContinuation,
	request: CreateEvent | undefined,
	headers: Headers,
	steering: LiveSteeringRequest | undefined,
	signal: AbortSignal | undefined,
	ready: (() => Promise<boolean>) | undefined,
	canSendStaged: (() => boolean | Promise<boolean>) | undefined,
): Promise<ResumeResult> {
	if (!(token instanceof OpenAIResponsesContinuation)) {
		token.close();
		return { kind: "declined" };
	}
	const { lane, submission } = token;
	if (token.used || token.retired) return { kind: "declined" };
	token.used = true;
	lane.bindSignal(signal);
	let keepSocket = false;
	try {
		if (
			token.kind === "tool-results" &&
			submission.disposition === "waiting" &&
			request &&
			lane.sameHeaders(headers)
		) {
			await lane.submitToolOutputs(submission, request, canSendStaged);
		} else if (token.kind === "automatic") {
			await token.ready;
		}
		if (submission.disposition !== "confirmed" || token.retired || signal?.aborted || !ready || !(await ready())) {
			return { kind: "declined" };
		}
		if (signal?.aborted || token.retired) return { kind: "declined" };
		const successor = submission.successor;
		if (!successor || !lane.canPublish(successor)) {
			return { kind: "fresh", reason: "The confirmed OpenAI successor failed or disconnected before adoption" };
		}
		if (!request) return { kind: "fresh", reason: "The prepared request no longer uses live steering" };
		if (!lane.sameHeaders(headers)) {
			return { kind: "fresh", reason: "The prepared request headers changed" };
		}
		const plan = lane.plan(submission, request, token.kind);
		if (plan.kind === "mismatch") return { kind: "fresh", reason: plan.reason };
		lane.adopt(successor, request, steering);
		keepSocket = true;
		return { kind: "adopted", lane, turn: successor };
	} finally {
		token.retired = true;
		if (!keepSocket) lane.close();
	}
}

class OpenAIResponsesLane {
	readonly #socket: WebSocket;
	readonly #headers: Headers;
	readonly #opened = Promise.withResolvers<void>();
	readonly #idleMs: number;
	readonly #seenResponseIds = new Set<string>();
	#turn: ResponseTurn;
	#steering?: LiveSteeringRequest;
	#submission?: SteerSubmission;
	#timer?: ReturnType<typeof setTimeout>;
	#steeringTimer?: ReturnType<typeof setTimeout>;
	#signal?: AbortSignal;
	#closed = false;
	#upgraded = false;
	#closeAfterError?: ReturnType<typeof setTimeout>;
	#socketErrorDetail = "";
	#bufferedChars = 0;

	constructor(turn: ResponseTurn, headers: Headers, options: SocketOptions, steering?: LiveSteeringRequest) {
		options.signal?.throwIfAborted();
		this.#turn = turn;
		this.#headers = headers;
		this.#steering = steering;
		this.#idleMs = options.idleMs ?? IDLE_TIMEOUT_MS;
		if (typeof WebSocket !== "function" || typeof process === "undefined" || !process.versions?.node) {
			throw this.#connectionError("This runtime does not provide an authenticated OpenAI WebSocket");
		}
		// Pi's HTTP dispatcher can fall back to HTTP_PROXY for HTTPS, still on port 443.
		// A scoped provider override must not defeat a proxy used by global fetch.
		const usesProxy = (env?: ProviderEnv) =>
			resolveHttpProxyUrlForTarget("https://api.openai.com/v1/responses", env) ||
			resolveHttpProxyUrlForTarget("http://api.openai.com:443/v1/responses", env);
		let proxy: URL | undefined;
		try {
			proxy = usesProxy() || (options.env && usesProxy(options.env));
		} catch {
			throw this.#connectionError("OpenAI WebSocket cannot use the configured proxy");
		}
		if (proxy) throw this.#connectionError("OpenAI WebSocket cannot use the configured proxy");
		// Node's native constructor accepts authenticated upgrade headers; the DOM type does not.
		const NodeWebSocket = WebSocket as unknown as new (url: string, init: { headers: Headers }) => WebSocket;
		this.#socket = new NodeWebSocket(PUBLIC_RESPONSES_SOCKET, { headers });
		this.#socket.addEventListener("open", this.#onOpen);
		this.#socket.addEventListener("message", this.#onMessage);
		this.#socket.addEventListener("close", this.#onClose);
		this.#socket.addEventListener("error", this.#onError);
		this.#scheduleTimeout(options.connectMs ?? CONNECT_TIMEOUT_MS, "The OpenAI WebSocket upgrade timed out");
		this.bindSignal(options.signal);
	}

	get opened(): Promise<void> {
		return this.#opened.promise;
	}

	bindSignal(signal: AbortSignal | undefined): void {
		if (this.#closed) return;
		this.#signal?.removeEventListener("abort", this.#onAbort);
		this.#signal = signal;
		if (signal?.aborted) this.#onAbort();
		else signal?.addEventListener("abort", this.#onAbort, { once: true });
	}

	sameHeaders(headers: Headers): boolean {
		return sameJson([...this.#headers], [...headers]);
	}

	canSend(): boolean {
		return !this.#closed && this.#socket.readyState === 1;
	}

	send(payload: string): void {
		if (!this.canSend()) throw new Error("OpenAI WebSocket is not open");
		this.#socket.send(payload);
	}

	canPublish(successor: ResponseTurn): boolean {
		return successor.terminal !== undefined ? successor.terminal.type !== "response.failed" : !this.#closed;
	}

	adopt(successor: ResponseTurn, request: CreateEvent, steering: LiveSteeringRequest | undefined): void {
		successor.request = request;
		this.#submission = undefined;
		this.#steering = steering;
		this.#turn = successor;
		this.#startReservation(successor);
	}

	/** Finish a stream leg, transferring ownership only when a live submission remains. */
	finish(turn: ResponseTurn, steering: LiveSteeringRequest | undefined): "offered" | "uncertain" | "settled" {
		const submission = this.#submission;
		if (!steering || submission?.turn !== turn || !["waiting", "confirmed"].includes(submission.disposition)) {
			this.close();
			return submission?.disposition === "uncertain" ? "uncertain" : "settled";
		}
		const kind = turn.requiresToolOutputs || submission.required !== undefined ? "tool-results" : "automatic";
		steering.offer(new OpenAIResponsesContinuation(kind, this, submission));
		return "offered";
	}

	plan(submission: SteerSubmission, request: CreateEvent, kind: LiveSteeringContinuation["kind"]) {
		const { turn, input, required } = submission;
		return planWebsocketContinuation(turn.request, turn.replayOutput, input, request, kind, required);
	}

	async submitToolOutputs(
		submission: SteerSubmission,
		request: CreateEvent,
		canSendStaged: (() => boolean | Promise<boolean>) | undefined,
	): Promise<void> {
		if (submission.disposition === "waiting" && !submission.id) {
			// Reuse the lane's ordering. Acceptance wakes the wait; close/failure wakes it too.
			await this.#waitForAcceptance(submission);
		}
		if (submission.disposition !== "waiting" || this.#closed) return;
		const requiredBeforeGuard = submission.required;
		let plan = this.plan(submission, request, "tool-results");
		if (plan.kind !== "tool-results" || (canSendStaged && !(await canSendStaged()))) return;
		if (!this.canSend() || this.#signal?.aborted || submission.disposition !== "waiting") return;
		// Pending may arrive while the caller checks that the staged request is still valid.
		if (requiredBeforeGuard !== submission.required) {
			plan = this.plan(submission, request, "tool-results");
			if (plan.kind !== "tool-results") return;
		}
		submission.create = request;
		this.#scheduleSteeringTimeout("OpenAI did not open a steering successor after Pi sent the tool results");
		try {
			this.send(JSON.stringify({ ...request, previous_response_id: submission.parentId, input: plan.outputs }));
		} catch {
			this.close(new Error("Unable to send OpenAI tool results"));
		}
		await submission.ready.promise;
	}

	#acceptance = Promise.withResolvers<void>();

	async #waitForAcceptance(submission: SteerSubmission): Promise<void> {
		await Promise.race([this.#acceptance.promise, submission.ready.promise]);
	}

	async *read(
		turn: ResponseTurn,
		observe?: (event: unknown) => void | Promise<void>,
	): AsyncIterable<ResponseStreamEvent> {
		for await (const event of turn.events) {
			if (event.kind === "failure") throw event.error;
			this.#bufferedChars -= event.chars;
			await observe?.(event.frame);
			const frame = event.frame;
			if (frame.type === "error") throw socketFrameError(frame, !turn.id);
			if (
				frame.type !== "response.steer.accepted" &&
				frame.type !== "response.steer.pending" &&
				frame.type !== "response.steer.failed"
			) {
				// SDK WS events extend the SSE stream events with transport metadata.
				yield frame;
			}
		}
	}

	close(error = new Error("OpenAI WebSocket closed")): void {
		if (this.#closed) return;
		this.#closed = true;
		clearTimeout(this.#closeAfterError);
		clearTimeout(this.#timer);
		clearTimeout(this.#steeringTimer);
		this.#signal?.removeEventListener("abort", this.#onAbort);
		this.#signal = undefined;
		const submission = this.#submission;
		const turn = this.#turn;
		if (submission?.disposition === "waiting") {
			const disposition = submission.required !== undefined && !submission.create ? "rejected" : "uncertain";
			// If we lost the socket after the parent finished, its response and any
			// committed tool results still belong in the fresh request.
			const retry: LiveSteeringRetry | undefined =
				error instanceof OpenAIResponsesSocketError && error.closeCode === 1006
					? {
							kind: turn.terminal ? "interrupted-handoff" : "interrupted-response",
							errorMessage: error.message,
						}
					: undefined;
			this.#settle(submission, disposition, retry);
		}
		this.#opened.reject(error);
		if (!turn.terminal) {
			turn.failure = error;
			turn.started.resolve(false);
			turn.events.push({ kind: "failure", error });
			turn.events.end();
		}
		this.#socket.removeEventListener("open", this.#onOpen);
		this.#socket.removeEventListener("message", this.#onMessage);
		this.#socket.removeEventListener("close", this.#onClose);
		this.#socket.removeEventListener("error", this.#onError);
		this.#socket.close();
	}

	#onOpen = () => {
		this.#upgraded = true;
		this.#opened.resolve();
		this.#scheduleIdleTimeout();
	};

	#onAbort = () => this.close(new Error("Request was aborted"));
	#onClose: NonNullable<WebSocket["onclose"]> = (event) => {
		const phase = this.#upgraded ? "OpenAI WebSocket disconnected" : "The OpenAI WebSocket upgrade failed";
		const code = Number.isInteger(event.code) ? ` (close code ${event.code})` : "";
		const detail = this.#safeSocketDetail(event.reason ?? "") || this.#socketErrorDetail;
		const reason = event.code === 1006 ? ": no close frame received" : "";
		this.close(this.#connectionError(`${phase}${code}${reason}${detail ? `; ${detail}` : ""}`, event.code));
	};
	#onError = (event: Event) => {
		// Runtimes can provide a plain Event instead of an ErrorEvent.
		if ("message" in event && typeof event.message === "string") {
			this.#socketErrorDetail = this.#safeSocketDetail(event.message);
		}
		if (!this.#socketErrorDetail && "error" in event && event.error instanceof Error) {
			this.#socketErrorDetail = this.#safeSocketDetail(event.error.message);
		}
		// Node dispatches error before close. Keep the listener for the close code,
		// but don't wait indefinitely if a WebSocket implementation only emits error.
		this.#closeAfterError ??= setTimeout(() => {
			const phase = this.#upgraded ? "OpenAI WebSocket connection failed" : "The OpenAI WebSocket upgrade failed";
			const detail = this.#socketErrorDetail;
			this.close(this.#connectionError(`${phase}: no close event reported${detail ? `; ${detail}` : ""}`));
		}, 100);
	};

	#safeSocketDetail(detail: string): string {
		const bearer = this.#headers.get("authorization")?.replace(/^Bearer /i, "");
		const redacted = bearer ? detail.replaceAll(bearer, "[redacted]") : detail;
		return redacted
			.replace(/\p{C}+/gu, " ")
			.trim()
			.slice(0, 256);
	}

	#connectionError(message: string, closeCode?: number): OpenAIResponsesSocketError {
		return new OpenAIResponsesSocketError(message, this.#upgraded ? undefined : message, closeCode);
	}

	#scheduleTimeout(ms: number, message: string): void {
		clearTimeout(this.#timer);
		if (ms > 0) this.#timer = setTimeout(() => this.close(this.#connectionError(message)), ms);
	}

	#scheduleIdleTimeout(): void {
		this.#scheduleTimeout(this.#idleMs, "OpenAI WebSocket response timed out");
	}

	#scheduleSteeringTimeout(message: string): void {
		clearTimeout(this.#steeringTimer);
		this.#steeringTimer = setTimeout(() => this.close(new Error(message)), STEERING_TIMEOUT_MS);
	}

	#waitForAutomaticSuccessor(submission: SteerSubmission): void {
		// An accepted steer still lets the parent run. Start the successor deadline
		// only when the parent ends, or when we send the required tool results.
		if (submission.required === undefined && !submission.turn.requiresToolOutputs) {
			this.#scheduleSteeringTimeout("OpenAI did not open a steering successor after the parent response ended");
		}
	}

	#onMessage = (event: MessageEvent) => {
		try {
			if (typeof event.data !== "string") throw new Error("Expected a text frame from OpenAI WebSocket");
			const value: unknown = JSON.parse(event.data);
			if (value === null || typeof value !== "object" || !("type" in value) || typeof value.type !== "string") {
				throw new Error("Expected a typed event from OpenAI WebSocket");
			}
			this.#scheduleIdleTimeout();
			this.#receive(value as ResponsesServerEvent, event.data.length);
		} catch (error) {
			this.close(error instanceof Error ? error : new Error("Invalid event from OpenAI WebSocket"));
		}
	};

	#receive(frame: ResponsesServerEvent, chars: number): void {
		if (frame.stream_id !== undefined) throw new Error("Unexpected named lane on OpenAI WebSocket");
		if (frame.type === "response.created") {
			this.#onCreated(frame, chars);
			return;
		}
		if (
			frame.type === "response.steer.accepted" ||
			frame.type === "response.steer.failed" ||
			frame.type === "response.steer.pending"
		) {
			this.#onSteerEvent(frame, chars);
			return;
		}
		const turn = this.#turn;
		if (frame.type === "error") {
			const error = socketFrameError(frame, !turn.id && this.#seenResponseIds.size === 0);
			if (turn.id && !turn.terminal) this.#enqueue(turn, frame, chars);
			this.close(error);
			return;
		}
		if (!turn.id || turn.terminal) return;
		if (frame.type === "response.output_item.done") turn.finalized.set(frame.output_index, frame.item);
		if (
			frame.type === "response.completed" ||
			frame.type === "response.incomplete" ||
			frame.type === "response.failed"
		) {
			if (frame.response.id !== turn.id) return;
			this.#enqueue(turn, frame, chars);
			turn.terminal = frame;
			const submission = this.#submission;
			if (submission?.turn === turn && submission.disposition === "waiting" && submission.id) {
				this.#waitForAutomaticSuccessor(submission);
			}
			turn.events.end();
			return;
		}
		this.#enqueue(turn, frame, chars);
	}

	#onCreated(frame: CreatedEvent, chars: number): void {
		const id = frame.response?.id;
		if (typeof id !== "string" || id.length === 0) throw new Error("OpenAI response.created has no response ID");
		if (this.#seenResponseIds.has(id)) return;
		let turn = this.#turn;
		if (turn.id) {
			const submission = this.#submission;
			const parent = frame.response.previous_response_id;
			const topLevelParent = (frame as CreatedEvent & { previous_response_id?: unknown }).previous_response_id;
			if (
				!submission ||
				submission.turn !== turn ||
				submission.disposition !== "waiting" ||
				!submission.id ||
				!turn.terminal ||
				(parent != null && parent !== turn.id) ||
				(topLevelParent != null && topLevelParent !== turn.id) ||
				(!submission.create && (submission.required !== undefined || turn.requiresToolOutputs))
			)
				throw new Error("Unable to correlate OpenAI steering successor");
			turn = new ResponseTurn(submission.create ?? submission.turn.request);
			this.#turn = turn;
			this.#steering = undefined;
			submission.successor = turn;
			this.#settle(submission, "confirmed");
		}
		turn.id = id;
		this.#seenResponseIds.add(id);
		this.#enqueue(turn, frame, chars);
		turn.started.resolve(true);
		this.#startReservation(turn);
	}

	#onSteerEvent(frame: Extract<ResponsesServerEvent, { type: `response.steer.${string}` }>, chars: number): void {
		const submission = this.#submission;
		if (
			!submission ||
			submission.disposition !== "waiting" ||
			frame.steer?.previous_response_id !== submission.parentId
		)
			return;
		if (frame.type === "response.steer.accepted") {
			if (submission.id || typeof frame.steer.id !== "string" || !frame.steer.id) return;
			submission.id = frame.steer.id;
			clearTimeout(this.#steeringTimer);
			if (submission.turn.terminal) this.#waitForAutomaticSuccessor(submission);
			this.#acceptance.resolve();
		} else if (frame.type === "response.steer.failed") {
			if (submission.id !== frame.steer.id) return;
			const code = frame.error?.code;
			const reason =
				code === "steering_not_supported"
					? "OpenAI rejected live steering for this request (steering_not_supported)"
					: code === "response_already_completed" || code === "response_not_active"
						? "The OpenAI response was no longer active when steering arrived"
						: "OpenAI could not apply the submitted correction";
			submission.turn.unavailable = `${reason}; keeping it queued`;
			this.#settle(submission, "rejected");
		} else if (
			submission.id === frame.steer.id &&
			submission.id &&
			frame.reason === "waiting_for_required_input" &&
			Array.isArray(frame.required_input) &&
			frame.required_input.length > 0
		) {
			submission.required ??= frame.required_input;
			if (!submission.create) clearTimeout(this.#steeringTimer);
		}
		if (!submission.turn.terminal) this.#enqueue(submission.turn, frame, chars);
	}

	#startReservation(turn: ResponseTurn): void {
		if (!this.#steering || this.#closed || turn.terminal || !turn.id) return;
		const parentId = turn.id;
		void this.#steering
			.reserve()
			.then((reservation) => {
				if (!reservation) return;
				const input = openAISteerInput(reservation.message);
				if (this.#closed || this.#turn !== turn || turn.terminal || !input || this.#socket.readyState !== 1) {
					reservation.reject();
					return;
				}
				const submission: SteerSubmission = {
					turn,
					parentId,
					reservation,
					input,
					ready: Promise.withResolvers<boolean>(),
					disposition: "waiting",
				};
				this.#acceptance = Promise.withResolvers<void>();
				this.#submission = submission;
				this.#scheduleSteeringTimeout("OpenAI did not acknowledge the steering correction");
				try {
					const frame: ResponsesClientEvent = { type: "response.steer", previous_response_id: parentId, input };
					this.send(JSON.stringify(frame));
				} catch {
					this.close(new Error("Unable to send OpenAI live steering"));
				}
			})
			.catch(() => this.close(new Error("Unable to reserve OpenAI live steering input")));
	}

	#settle(
		submission: SteerSubmission,
		disposition: "confirmed" | "rejected" | "uncertain",
		retry?: LiveSteeringRetry,
	): void {
		clearTimeout(this.#steeringTimer);
		submission.disposition = disposition;
		submission.ready.resolve(disposition === "confirmed");
		if (disposition === "confirmed") submission.reservation.confirm();
		else if (disposition === "rejected") submission.reservation.reject();
		else submission.reservation.uncertain(retry);
	}

	#enqueue(turn: ResponseTurn, frame: ResponsesServerEvent, chars: number): void {
		this.#bufferedChars += chars;
		if (this.#bufferedChars > MAX_BUFFERED_CHARS)
			throw new Error("OpenAI WebSocket receive buffer exceeded its limit");
		turn.events.push({ kind: "frame", frame, chars });
	}
}

function socketFrameError(frame: FailureFrame, beforeCreated: boolean): OpenAIResponsesSocketError {
	const protocol = frame as Partial<ResponsesServerEvent.ResponseWsError>;
	const streaming = frame as Partial<ResponsesServerEvent.ResponseWsStreamingError>;
	const code = protocol.error?.code ?? streaming.code;
	const message = protocol.error?.message ?? streaming.message ?? "OpenAI WebSocket returned an error";
	const incompatible =
		beforeCreated &&
		protocol.status === 400 &&
		protocol.error?.type === "invalid_request_error" &&
		code &&
		SAFE_INITIAL_WS_REJECTIONS.has(code);
	const param = protocol.error?.param;
	const field = param && /^[\w.[\]-]{1,80}$/.test(param) ? ` parameter ${param}` : " request";
	return new OpenAIResponsesSocketError(
		code ? `${code}: ${message}` : message,
		incompatible ? `OpenAI rejected the${field} over WebSocket (${code})` : undefined,
	);
}
