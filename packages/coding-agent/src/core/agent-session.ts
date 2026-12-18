/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	type AgentContext,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	type AgentToolCallOutcome,
	type AgentTurnContext,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	type PrepareNextTurnContext,
	runToolCall,
	type StreamFn,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
	contentText,
	getCurrentSystemMessage,
	getCurrentTools,
	getToolStateChanges,
	retryDelayMs,
	toToolDeclaration,
} from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	Model,
	ProviderHeaders,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { processImage } from "../utils/image-process.ts";
import { sleep } from "../utils/sleep.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import { generateBugReportSummary } from "./bug-report.ts";
import type { CacheWarmer, CacheWarmingStatus } from "./cache-warmer.ts";
import {
	type CompactionPreparation,
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateProjectedContextTokens,
	estimateTokens,
	generateBranchSummary,
	prepareCompaction,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type AgentActivityOutcome,
	type BoundaryContextPreview,
	type ContextUsage,
	type ExecuteToolOptions,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ReplacedSessionContext,
	type ResolvedSkillCommand,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionBoundaryDraft,
	type SessionCompactFailedEvent,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	type TreePreparation,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { type BeforeAgentStartTrigger, emitSessionShutdownEvent } from "./extensions/runner.ts";
import { planLiveSteeringRetry, type RetryPlan } from "./live-steering-retry.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import {
	type AssistantOutputMessage,
	type BashExecutionMessage,
	type CustomMessage,
	convertToLlm,
} from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { type NestedToolAccess, NestedToolCallRunner } from "./nested-tool-calls.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import { exportSessionToJsonl } from "./session-export.ts";
import {
	type BranchSummaryEntry,
	type CompactionEntry,
	type ContextEditEntry,
	getLatestCompactionEntry,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
} from "./session-manager.ts";
import {
	applyToolModifiers,
	type CacheWarmingMode,
	DEFAULT_TOOL_NAMES,
	type SettingsManager,
} from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo, isSyntheticPath, type SourceInfo } from "./source-info.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
	type SystemPromptModel,
} from "./system-prompt.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import { addUsageToTotals, combineUsage, createUsageTotals } from "./usage-totals.ts";
import {
	findLatestResponse,
	getBranchSelection,
	getVirtualModelState,
	isVirtualModel,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelStateData,
} from "./virtual-models.ts";

/**
 * Stream functions that resolve auth through a given ModelRuntime themselves, such as the one
 * createAgentSession installs. Summaries sent through them must not pass pre-resolved credentials:
 * the runtime would take them as an explicit API key instead of the stored OAuth login (#11520).
 */
const runtimeStreamFunctions = new WeakMap<StreamFn, ModelRuntime>();

/** Mark `streamFn` as resolving auth through `modelRuntime` on its own. */
export function markRuntimeStreamFunction(streamFn: StreamFn, modelRuntime: ModelRuntime): void {
	runtimeStreamFunctions.set(streamFn, modelRuntime);
}

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Tool execution events of calls a tool made through `ctx.executeTool()` carry `parentToolCallId`. */
type WithParentToolCallId<E> = E extends {
	type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end";
}
	? E & { parentToolCallId?: string }
	: E;

/** Session-specific events that extend the core AgentEvent */
export type PauseState = "unpaused" | "pausing" | "paused";

export type AgentSessionEvent =
	| WithParentToolCallId<Exclude<AgentEvent, { type: "agent_end" }>>
	| (Extract<AgentEvent, { type: "agent_end" }> & { willRetry: boolean })
	| { type: "agent_settled"; aborted: boolean }
	| { type: "pause_state_changed"; state: PauseState }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
			/** Display only; this correction cannot be restored from the queue. */
			steeringInFlight?: string;
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Keeps the prompt cache entry of the last session request warm. */
	cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/**
	 * Whether the initial tools come from the `defaultTools` setting. When true, a resumed session
	 * replaces them with the loadout its transcript records, with `defaultToolModifiers` applied, and
	 * reload activates tools newly added to the setting. Tools removed from it stay active.
	 */
	usesDefaultTools?: boolean;
	/**
	 * `+name`/`-name` entries applied on top of the `defaultTools` setting, from `--tools`. Reload
	 * applies them to the reloaded setting too, so a removed tool stays removed.
	 */
	defaultToolModifiers?: string[];
	/**
	 * Optional allowlist of tool names or patterns (`*` matches any characters). When provided, only
	 * matching tools are exposed. A non-empty list without `mcp__` entries also keeps MCP tools
	 * registered for codemode and tool_search; only tool_search can declare them. An empty list
	 * exposes no tools.
	 */
	allowedToolNames?: string[];
	/** Optional denylist of tool names or patterns. When provided, matching tools are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

export type QueuedInputDisposition = "handled" | "queued";
export type PromptDisposition = QueuedInputDisposition | "started";

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe how an accepted prompt was dispatched. Not called if the prompt is rejected. */
	preflightResult?: (disposition: PromptDisposition) => void;
	/** Internal hook used by RPC mode when preflight is cancelled before accepting the prompt. */
	preflightCancelled?: () => void;
}

/** Fresh input, either unprocessed text or already prepared extension content. */
export type SessionInput =
	| { kind: "raw"; text: string; options?: Omit<PromptOptions, "preflightResult" | "preflightCancelled"> }
	| {
			kind: "prepared";
			message: Pick<CustomMessage, "customType" | "content" | "display" | "details"> & { timestamp?: number };
			options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" };
	  };

export type InputAdmissionResult = { disposition: PromptDisposition } | { disposition: "rejected"; error: string };

export const STEERING_RECOVERY_ENTRY = "live-steering-recovery";

export interface SteeringRecovery {
	id: string;
	text: string;
	disposition: "unknown" | "confirmed";
}

export interface SessionHandoff {
	requestId: string;
	sessionId: string;
	sessionFile: string;
	leafId: string | null;
	wasActive: boolean;
	queueModes: { steering: Agent["steeringMode"]; followUp: Agent["followUpMode"] };
	pending: {
		/** Prepared initial-prompt inputs that never reached transcript ownership. */
		initial: AgentMessage[];
		steering: AgentMessage[];
		followUp: AgentMessage[];
		nextTurn: CustomMessage[];
		deferred: SessionInput[];
	};
}

/** A record remains owned here, including while asynchronous preflight is running. */
interface DeferredSessionInput {
	input: SessionInput;
	options?: PromptOptions;
	prepared?: SessionInput[];
	processing?: Promise<void>;
	processingActive?: boolean;
	/** A preprocessing failure retains ownership but must not automatically rerun the handler. */
	failed?: boolean;
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

/** Where the leaf moves when the tree is navigated to an entry. */
export interface TreeNavigationTarget {
	/** New leaf, or null for the root */
	newLeafId: string | null;
	/** Text of a selected user or custom message, put back in the editor */
	editorText?: string;
}

/**
 * Resolve where the leaf moves when navigating the tree to an entry. A user or custom message
 * moves the leaf to its parent and returns its text for the editor; any other entry becomes the leaf.
 */
export function resolveTreeNavigationTarget(entry: SessionEntry): TreeNavigationTarget {
	if (entry.type === "message" && entry.message.role === "user") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.message.content, "") };
	}
	if (entry.type === "custom_message") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.content, "") };
	}
	return { newLeafId: entry.id };
}

// ============================================================================
// AgentSession Class
// ============================================================================

/**
 * Index of the model to cycle to, or undefined when there is nothing to switch to.
 * When the current model is not in the list (currentIndex -1), forward picks the first
 * entry and backward the last, so a one-entry list still selects its only model.
 */
function getNextCycleIndex(
	currentIndex: number,
	length: number,
	direction: "forward" | "backward",
): number | undefined {
	if (length === 0) return undefined;
	if (currentIndex === -1) return direction === "forward" ? 0 : length - 1;
	if (length === 1) return undefined;
	return direction === "forward" ? (currentIndex + 1) % length : (currentIndex - 1 + length) % length;
}

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _isAgentRunActive = false;
	private _promptPreflightCount = 0;
	private _agentRunAbortRequested = false;
	private _stopAutomaticWork = false;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;
	private _pendingReload: (() => Promise<void>) | undefined;
	private _reloadPromise: Promise<void> | undefined;
	private _pauseState: PauseState = "unpaused";
	private _pauseWaitPromise: Promise<void> | undefined;
	private _resolvePauseWait: (() => void) | undefined;
	private _pauseCancellationGeneration = 0;

	/** IDs included in the last queue notification, not a second copy of the pending inputs. */
	private _displayedInputIds = new Set<string>();
	/** Queued user messages whose images are normalized when they are delivered. */
	private _queuedMessagesWithImages = new WeakSet<AgentMessage>();
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _manualCompactionStarting = false;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	private _overflowRecoveryAttempted = false;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	/**
	 * Failed response that the next request repeats, set by auto-retry and overflow recovery. The
	 * retry is routed with it as `failed`, since the context no longer contains it.
	 */
	private _failedResponse: AssistantMessage | undefined;
	private _retryAfterStop: RetryPlan | undefined;

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;
	private readonly _entryIdsByMessage = new WeakMap<object, string>();
	private readonly _boundaryDispatchedMessages = new WeakSet<object>();
	private _lastAssistantMessage: AssistantMessage | undefined;
	private _lastActivityOutcome: AgentActivityOutcome = "completed";
	private _isBeforeSettle = false;
	private _abortDuringBeforeSettle = false;
	private _isEmittingAgentSettled = false;
	private readonly _deferredSettledInputs: DeferredSessionInput[] = [];
	private _drainingSettledInputs = false;
	private readonly _deferredInputContext = new AsyncLocalStorage<DeferredSessionInput>();
	private _admissionsFenced = false;
	private _handoffInProgress = false;
	private _handoffFlushError?: { error: unknown };
	private _outstandingHandoff?: { requestId: string; result: Promise<SessionHandoff> };
	private readonly _handoffProgressWaiters = new Set<() => void>();

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	/**
	 * Tools of the restored or reloaded loadout that are not registered yet, such as tools of MCP
	 * servers that are still connecting. They are activated when they are registered, and dropped when
	 * `setActiveToolsByName()` deactivates a tool of that loadout or the next agent run starts.
	 */
	private _pendingToolNames = new Set<string>();
	/** The restored or reloaded loadout that `_pendingToolNames` belongs to. */
	private _restoredToolNames = new Set<string>();
	private _usesDefaultTools: boolean;
	private _defaultToolModifiers: string[];
	/** Matches the `--tools` entries: tool names or patterns. */
	private _allowedTools?: (name: string) => boolean;
	/**
	 * Whether the allowlist filters MCP tools: it is empty (`--no-tools`) or names an MCP tool
	 * (`mcp__*`). Otherwise it keeps MCP tools registered for codemode and tool_search.
	 */
	private _allowlistFiltersMcp = false;
	private _excludedTools?: (name: string) => boolean;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;
	// Set by bindExtensions(): reload() restarts extensions only if the host started them.
	private _extensionsBound = false;

	private _modelRuntime: ModelRuntime;
	private _cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	/** Created on the first `ctx.executeTool()` call. */
	private _nestedToolCalls: NestedToolCallRunner | undefined;
	private _pendingAssistantOutput: Array<{ toolCallId: string; message: string; finish: boolean }> = [];
	/** Declared tools whose declarations requests leave out, from `prepareLoadout` hooks. */
	private _hiddenDeclarations: ReadonlySet<string> = new Set();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	private _baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	/** Prompt options after before_agent_start mutations for the active run. */
	private _runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._cacheWarmer = config.cacheWarmer;
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = (entry) => this._emit({ type: "entry_appended", entry });
		}
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		if (config.allowedToolNames) {
			this._allowedTools = createToolNameMatcher(config.allowedToolNames);
			this._allowlistFiltersMcp =
				config.allowedToolNames.length === 0 || config.allowedToolNames.some((entry) => entry.startsWith("mcp__"));
		}
		this._excludedTools = config.excludedToolNames ? createToolNameMatcher(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();
		this._installAgentRequestProjection();
		this._installAgentBoundaryHooks();
		this._installHiddenDeclarationsProjection();
		this._installAgentForcedPromptProjection();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
		if (this._usesDefaultTools) this._restoreToolsFromTranscript(this._defaultToolModifiers);
		this.agent.onSteeringQueueChanged = () => this._emitQueueUpdate();
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(
		selectedModel: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		thinkingLevel: ThinkingLevel;
	}> {
		// Route a virtual model first: summaries size their input and output from the model they get.
		const { model, thinkingLevel } = isVirtualModel(selectedModel)
			? await this._modelRuntime.resolveModel(selectedModel, convertToLlm(this.messages), {
					reason: "direct",
					thinkingLevel: this.thinkingLevel,
					signal,
				})
			: { model: selectedModel, thinkingLevel: this.thinkingLevel };
		if (this.agent.streamFunction === streamSimple) {
			return { ...(await this._getRequiredRequestAuth(model, signal)), thinkingLevel };
		}
		if (runtimeStreamFunctions.get(this.agent.streamFunction) === this._modelRuntime) {
			return { model, thinkingLevel };
		}

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model, thinkingLevel };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
				thinkingLevel,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			return { model, thinkingLevel };
		}
	}

	/**
	 * The model whose limits apply to `message`, or undefined when the message came from another
	 * model. Under a virtual selection, that is the physical model that produced it.
	 */
	private _modelForMessage(message: AssistantMessage): Model<any> | undefined {
		const model = this.model;
		if (model && isVirtualModel(model)) return this._modelRuntime.getPhysicalModel(message.provider, message.model);
		return model?.provider === message.provider && model.id === message.model ? model : undefined;
	}

	/** Record the live model and thinking level on the current branch, so a resume restores them. */
	private _recordSelection(): void {
		const branch = this.sessionManager.getBranch();
		this._recordModelSelection(branch);
		this._recordThinkingLevel(branch);
	}

	/**
	 * Record the model on the current branch when the branch implies another one. Tree navigation
	 * can leave the latest `model_change` on another branch; responses cannot record a virtual
	 * selection because they name physical models. Responses do record a physical selection unless
	 * the branch holds a virtual one; checking a physical selection against responses would record
	 * it on every prompt while `prepareRequest` redirects to another model.
	 */
	private _recordModelSelection(branch: SessionEntry[]): void {
		const model = this.model;
		if (!model) return;
		const getModel = (provider: string, modelId: string) => this._modelRuntime.getModel(provider, modelId);
		const recorded = getBranchSelection(branch, getModel);
		if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
		const recordedModel = getModel(recorded.provider, recorded.modelId);
		if (!isVirtualModel(model) && !(recordedModel && isVirtualModel(recordedModel))) return;
		this.sessionManager.appendModelChange(model.provider, model.id);
	}

	/**
	 * Record the thinking level on the current branch when the branch implies another one (#11451).
	 * Tree navigation can leave the latest `thinking_level_change` on another branch. The recorded
	 * level is compared after clamping to the current model, so a level clamped on resume (e.g.
	 * `xhigh` running as `high`) is not recorded over the requested one.
	 */
	private _recordThinkingLevel(branch: SessionEntry[]): void {
		const recorded = branch.findLast((entry) => entry.type === "thinking_level_change");
		if (!recorded) return;
		const recordedLevel = recorded.thinkingLevel as ThinkingLevel;
		const availableLevels = this.getAvailableThinkingLevels();
		const effective = availableLevels.includes(recordedLevel)
			? recordedLevel
			: this._clampThinkingLevel(recordedLevel, availableLevels);
		if (effective === this.thinkingLevel) return;
		this.sessionManager.appendThinkingLevelChange(this.thinkingLevel);
	}

	/** The model whose limits apply to the conversation. */
	private _limitsModel(): Model<any> | undefined {
		return this.routedModel?.model ?? this.model;
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = (context) => this._beforeToolCall(context);
		this.agent.afterToolCall = (context) => this._afterToolCall(context);
	}

	/** `tool_call` handlers. `parentToolCallId` is set for calls another tool made. */
	private async _beforeToolCall(
		{ toolCall, args }: BeforeToolCallContext,
		parentToolCallId?: string,
	): Promise<BeforeToolCallResult | undefined> {
		const runner = this._extensionRunner;
		if (!runner.hasHandlers("tool_call")) {
			return undefined;
		}

		try {
			return await runner.emitToolCall({
				type: "tool_call",
				toolName: toolCall.name,
				toolCallId: toolCall.id,
				...(parentToolCallId ? { parentToolCallId } : {}),
				input: args as Record<string, unknown>,
			});
		} catch (err) {
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}
	}

	/** `tool_result` handlers and image normalization. `parentToolCallId` is set for calls another tool made. */
	private async _afterToolCall(
		{ toolCall, args, result, isError }: AfterToolCallContext,
		parentToolCallId?: string,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this._extensionRunner;
		const hookResult = runner.hasHandlers("tool_result")
			? await runner.emitToolResult({
					type: "tool_result",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					...(parentToolCallId ? { parentToolCallId } : {}),
					input: args as Record<string, unknown>,
					content: result.content,
					details: result.details,
					...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
					isError,
					usage: result.usage,
				})
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		const resizeOptions = this._limitsModel()?.inputLimits?.images?.resize;
		const normalizedContent = await normalizeToolResultImages(content, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
			...(resizeOptions ? { resizeOptions } : {}),
		});

		if (!hookResult && normalizedContent === content) {
			return undefined;
		}

		// The hook result already dropped structured content that replaced content no longer matches.
		return {
			content: normalizedContent,
			details: hookResult?.details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}

	/**
	 * Run a call that the tool call `parentToolCallId` made through `ctx.executeTool()`. It goes
	 * through the agent's tool pipeline with the session's hooks, against the callable tools.
	 */
	private async _executeNestedToolCall(
		parentToolCallId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
		access: NestedToolAccess,
	): Promise<AgentToolCallOutcome> {
		const getTools = (access: NestedToolAccess, name: string) => {
			if (access === "public") return this._getCallableTools();
			const tool = this._toolRegistry.get(name);
			return tool && this._getToolExposure(name) === "extension-only" ? [tool] : [];
		};
		this._nestedToolCalls ??= new NestedToolCallRunner({
			getTools,
			isSequential: () => this.agent.toolExecution === "sequential",
			runToolCall: async (toolCall, parentId, access, signal, onUpdate) => {
				const assistantMessage = this._findLastAssistantMessage();
				if (!assistantMessage) {
					return Promise.resolve({
						toolCall,
						result: { content: [{ type: "text", text: "No assistant message issued this call" }], details: {} },
						isError: true,
					});
				}
				const outcome = await runToolCall(toolCall, {
					tools: getTools(access, toolCall.name),
					assistantMessage,
					context: { messages: this.agent.state.messages, tools: this.agent.state.tools },
					beforeToolCall: (context) => this._beforeToolCall(context, parentId),
					afterToolCall: (context) => this._afterToolCall(context, parentId),
					signal,
					onUpdate,
				});
				if (outcome.isError) {
					this._pendingAssistantOutput = this._pendingAssistantOutput.filter(
						(output) => output.toolCallId !== toolCall.id && !output.toolCallId.startsWith(`${toolCall.id}/`),
					);
				}
				return outcome;
			},
			emit: async (event) => {
				await this._extensionRunner.emit(event);
				this._emit(event);
			},
		});
		return this._nestedToolCalls.execute(parentToolCallId, name, args, options, access);
	}

	/** Whether `projection`, the current session projection, exceeds the compaction threshold of `model`. */
	private _exceedsCompactionThreshold(model: Model<any>, projection: SessionProjection): boolean {
		if (model.contextWindow <= 0) return false;
		return shouldCompact(
			estimateProjectedContextTokens(projection, this.sessionManager.getBranch()).tokens,
			model.contextWindow,
			this.settingsManager.getCompactionSettings(this.model),
		);
	}

	private async _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext> {
		const projection = this.sessionManager.buildSessionProjection();
		// A virtual selection is checked in prepareRequest, against the model the request is routed to.
		const model = this.model;
		if (!model || isVirtualModel(model) || !this._exceedsCompactionThreshold(model, projection)) {
			return { ...context, messages: projection.messages };
		}
		await this._runAutoCompaction("threshold", false);
		return { ...context, messages: this.sessionManager.buildSessionProjection().messages };
	}

	private _canStageSteeringRequest(projection: SessionProjection, signal?: AbortSignal): boolean {
		const model = this.model;
		return (
			!signal?.aborted &&
			!this._admissionsFenced &&
			this._pauseState === "unpaused" &&
			!this._pendingReload &&
			!this._reloadPromise &&
			!this.isCompacting &&
			this._pendingCustomMessages.length === 0 &&
			model !== undefined &&
			!isVirtualModel(model) &&
			!this._exceedsCompactionThreshold(model, projection)
		);
	}

	private _steeringPreparationState(messages: AgentMessage[]) {
		return {
			messages: structuredClone(messages),
			model: structuredClone(this.agent.state.model),
			thinkingLevel: this.thinkingLevel,
			tools: this.agent.state.tools.map((tool) => ({
				declaration: structuredClone(toToolDeclaration(tool)),
				execute: tool.execute,
			})),
			hiddenDeclarations: new Set(this._hiddenDeclarations),
			promptOptions: structuredClone(this._runSystemPromptOptions ?? this._baseSystemPromptOptions),
			settings: this.settingsManager.getSettings(),
			requestOptions: structuredClone({
				transport: this.agent.transport,
				thinkingBudgets: this.agent.thinkingBudgets,
				maxRetryDelayMs: this.agent.maxRetryDelayMs,
				identity: this.agent.identity,
			}),
			runner: this._extensionRunner,
			flags: this._extensionRunner.getFlagValues(),
			handlers: this._resourceLoader
				.getExtensions()
				.extensions.map(({ handlers }) =>
					["context", "context_with_system", "before_provider_headers", "before_provider_request"].map((event) =>
						handlers.get(event)?.slice(),
					),
				),
			agentHooks: [
				this.agent.prepareNextTurnWithContext,
				this.agent.prepareRequest,
				this.agent.transformContext,
				this.agent.convertToLlm,
				this.agent.onPayload,
				this.agent.onResponse,
				this.agent.onProviderStreamEvent,
				this.agent.getApiKey,
				this.agent.streamFunction,
			],
		};
	}

	private _installAgentRequestProjection(): void {
		const previousPrepareRequest = this.agent.prepareRequest;
		this.agent.prepareRequest = async (request, signal) => {
			const staged = request.stagedSteering;
			if (staged) {
				const projection = this.sessionManager.buildSessionProjection();
				const messages = [...projection.messages, staged];
				if (!this._canStageSteeringRequest({ ...projection, messages }, signal)) {
					return { declineStagedSteering: true };
				}
				const context = { ...request.context, messages, tools: this.agent.state.tools.slice() };
				const model = this.agent.state.model;
				const thinkingLevel = this.thinkingLevel;
				const snapshot = this._steeringPreparationState(messages);
				const branchBeforeAppend = this.sessionManager.getBranch().map(({ id }) => id);
				const matchesPreview = (projection: SessionProjection, branch: string[]) =>
					isDeepStrictEqual(branchBeforeAppend, branch) &&
					this._canStageSteeringRequest(projection, signal) &&
					this._extensionRunner === snapshot.runner &&
					isDeepStrictEqual(snapshot, this._steeringPreparationState(projection.messages));
				const previous = await previousPrepareRequest?.({ ...request, context, model, thinkingLevel }, signal);
				if (previous?.model && isVirtualModel(previous.model)) return { declineStagedSteering: true };
				let readUnstagedSession = false;
				return {
					context,
					model,
					thinkingLevel,
					...previous,
					withStagedSteeringPreview: (run) =>
						snapshot.runner.withStagedSteeringPreview(
							() => {
								readUnstagedSession = true;
							},
							() => previous?.withStagedSteeringPreview?.(run) ?? run(),
						),
					canSendStagedSteering: async () => {
						if ((await previous?.canSendStagedSteering?.()) === false || readUnstagedSession) return false;
						const current = this.sessionManager.buildSessionProjection();
						// Payload hooks can request reload or change tools after request preparation.
						return matchesPreview(
							{ ...current, messages: [...current.messages, staged] },
							this.sessionManager.getBranch().map(({ id }) => id),
						);
					},
					validateStagedSteering: async () => {
						if ((await previous?.validateStagedSteering?.()) === false) return false;
						const finalized = this.sessionManager.buildSessionProjection();
						const recordedCorrection = finalized.messages.at(-1);
						const correctionEntryId = recordedCorrection && this._entryIdsByMessage.get(recordedCorrection);
						const finalizedBranch = this.sessionManager.getBranch().map(({ id }) => id);
						// Message hooks run only on real append and may publish changes visible to request hooks.
						return (
							correctionEntryId !== undefined &&
							finalizedBranch.at(-1) === correctionEntryId &&
							matchesPreview(finalized, finalizedBranch.slice(0, -1))
						);
					},
				};
			}

			const failed = this._failedResponse;
			this._failedResponse = undefined;
			let fenceLiveSteering = false;
			const prepare = async () => {
				// Also covers first requests of retries/continuations, and reloads queued
				// during virtual-model compaction below (after prepareNextTurn).
				if (await this._drainPendingReload()) {
					fenceLiveSteering = true;
					const messages = this.sessionManager.buildSessionProjection().messages;
					const update = this._preparePromptAndToolLoadout(
						this._runSystemPromptOptions ?? this._baseSystemPromptOptions,
						messages,
					);
					const changes = getToolStateChanges(
						getCurrentTools(messages),
						this.agent.state.tools.map(toToolDeclaration),
					);
					if (update || changes.toolsAdded.length || changes.toolsRemoved.length) {
						const message: SystemMessage = {
							...(update ?? { role: "system", content: "", timestamp: Date.now() }),
							...changes,
						};
						await this._handleAgentEvent({ type: "message_start", message });
						await this._handleAgentEvent({ type: "message_end", message });
						this._refreshFinalizedContext();
					}
				}
				const projection = this.sessionManager.buildSessionProjection();
				const canonicalContext = {
					...request.context,
					messages: projection.messages,
					// Messages declare the provider-visible loadout; context.tools keeps executable implementations.
					tools: this.agent.state.tools.slice(),
				};
				const previous = await previousPrepareRequest?.(
					{
						...request,
						context: canonicalContext,
						model: this.agent.state.model,
						thinkingLevel: this.agent.state.thinkingLevel,
					},
					signal,
				);
				return { previous, context: previous?.context ?? canonicalContext, projection };
			};
			let { previous, context, projection } = await prepare();
			if (this._admissionsFenced) {
				await this._waitForPauseBoundary(signal);
				signal?.throwIfAborted();
			}
			const model = previous?.model ?? this.agent.state.model;
			const thinkingLevel = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
			if (!isVirtualModel(model)) {
				return {
					...previous,
					context,
					model,
					thinkingLevel,
					fenceLiveSteering: fenceLiveSteering || previous?.fenceLiveSteering,
				};
			}

			// The selection stays in agent state; only this request uses the routed model. A routing
			// failure rejects, which ends the run with an error response. Only messages the user wrote
			// start a turn; extension messages can follow them, e.g. from before_agent_start.
			const lastResponse = context.messages.findLastIndex((message) => message.role === "assistant");
			const userTurn = context.messages.slice(lastResponse + 1).some((message) => message.role === "user");
			const state = getVirtualModelState(this.sessionManager.getBranch(), model.provider, model.id);
			const route = await this._modelRuntime.resolveModel(model, convertToLlm(context.messages), {
				reason: failed ? "retry" : userTurn ? "user" : "continuation",
				thinkingLevel,
				signal,
				failed,
				state,
			});
			if (route.state !== undefined && route.state !== state) {
				const data: VirtualModelStateData = { provider: model.provider, modelId: model.id, state: route.state };
				const entry = this.sessionManager.getEntry(
					this.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data),
				);
				if (entry) this._emit({ type: "entry_appended", entry });
			}
			// The route stands: the router already decided this request. The state entry does not change
			// the projection.
			if (this._exceedsCompactionThreshold(route.model, projection)) {
				fenceLiveSteering = true;
				await this._runAutoCompaction("threshold", false);
				({ previous, context } = await prepare());
			}
			if (this._admissionsFenced) {
				await this._waitForPauseBoundary(signal);
				signal?.throwIfAborted();
			}
			return {
				...previous,
				context,
				model: route.model,
				thinkingLevel: route.thinkingLevel,
				fenceLiveSteering: fenceLiveSteering || previous?.fenceLiveSteering,
			};
		};
	}

	private async _dispatchTurnEndBoundary(
		message: AssistantMessage,
		toolResults: ToolResultMessage[],
	): Promise<boolean> {
		this._lastActivityOutcome =
			message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
		const messageEntryId = this._findPersistedMessageEntryId(message);
		if (!this._extensionRunner.hasHandlers("turn_end")) return false;
		if (!messageEntryId) {
			this._extensionRunner.emitError({
				extensionPath: "<boundary>",
				event: "turn_end",
				error: "turn_end could not resolve the persisted assistant entry ID",
			});
			return false;
		}
		const toolResultEntryIds = toolResults.flatMap((result) => {
			const entryId = this._findPersistedMessageEntryId(result);
			return entryId ? [entryId] : [];
		});
		const boundary = await this._extensionRunner.emitBoundary(
			{
				type: "turn_end",
				turnIndex: this._turnIndex,
				message,
				toolResults,
				messageEntryId,
				toolResultEntryIds,
				outcome: this._lastActivityOutcome,
			},
			(entries) => this._buildBoundaryContext(entries, "turn_end"),
		);
		this._commitBoundaryDrafts(boundary.entries);
		if (boundary.continue && !this._buildBoundaryContext([], "turn_end").canContinue) {
			this._reportInvalidBoundaryContinuation("turn_end");
			return false;
		}
		return boundary.continue;
	}

	private _queueAssistantOutput(toolCallId: string, message: string, finish: boolean, signal?: AbortSignal): void {
		signal?.throwIfAborted();
		const assistantMessage = this._findLastAssistantMessage();
		if (
			!this.isStreaming ||
			!assistantMessage?.content.some(
				(block) => block.type === "toolCall" && (block.id === toolCallId || toolCallId.startsWith(`${block.id}/`)),
			)
		) {
			throw new Error("Assistant output requires an active tool call");
		}
		this._pendingAssistantOutput.push({ toolCallId, message, finish });
	}

	private async _flushAssistantOutput(turn: AgentTurnContext, signal?: AbortSignal): Promise<boolean> {
		const pending = this._pendingAssistantOutput;
		this._pendingAssistantOutput = [];
		if (signal?.aborted) return false;
		let finish = false;
		for (const output of pending) {
			const result = turn.toolResults.find(
				(result) =>
					result.toolCallId === output.toolCallId || output.toolCallId.startsWith(`${result.toolCallId}/`),
			);
			if (!result || result.isError) continue;
			if (output.message !== "") {
				const message: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: output.message }],
					api: turn.message.api,
					provider: turn.message.provider,
					model: turn.message.model,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				};
				const delivered: AssistantMessage | AssistantOutputMessage = output.finish
					? message
					: { ...message, outputFromToolCallId: result.toolCallId };
				await turn.appendMessage(delivered);
			}
			finish ||= output.finish;
		}
		return finish;
	}

	private _installAgentBoundaryHooks(): void {
		const previousFinishTurn = this.agent.finishTurn;
		this.agent.finishTurn = async (turn, signal) => {
			const finish = await this._flushAssistantOutput(turn, signal);
			this._boundaryDispatchedMessages.add(turn.message);
			const extensionContinue = await this._dispatchTurnEndBoundary(turn.message, turn.toolResults);
			const previousDecision = await previousFinishTurn?.(turn, signal);
			if (this._pauseState !== "unpaused") await this._waitForPauseBoundary();
			if (signal?.aborted) return { action: "end" };
			if (previousDecision?.action === "end") return previousDecision;
			if (extensionContinue || previousDecision?.action === "continue") return { action: "continue" };
			if (finish) return { action: "end" };
			return undefined;
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const staged = turn.stagedSteering;
			let context: AgentContext;
			let fenceLiveSteering = false;
			const branch = turn.liveSteering ? this.sessionManager.getBranch() : [];
			const latestCompaction = getLatestCompactionEntry(branch);
			const assistantEntryId = turn.liveSteering && this._findPersistedMessageEntryId(turn.message);
			const compactedAtBoundary =
				latestCompaction !== null &&
				branch.findIndex(({ id }) => id === latestCompaction.id) >
					branch.findIndex(({ id }) => id === assistantEntryId);
			if (staged) {
				const projection = this.sessionManager.buildSessionProjection();
				const messages = [...projection.messages, staged];
				if (compactedAtBoundary || !this._canStageSteeringRequest({ ...projection, messages }, signal)) {
					return { declineStagedSteering: true };
				}
				context = { ...turn.context, messages: projection.messages };
			} else {
				context = await this._compactBeforeNextAssistantResponse(turn.context);
				const reloaded = await this._drainPendingReload();
				fenceLiveSteering =
					turn.liveSteering === "automatic" &&
					(compactedAtBoundary ||
						reloaded ||
						getLatestCompactionEntry(this.sessionManager.getBranch())?.id !== latestCompaction?.id);
			}
			const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
			if (staged && (previousSnapshot?.declineStagedSteering || previousSnapshot?.messages?.length)) {
				return { declineStagedSteering: true };
			}
			const nextContext = previousSnapshot?.context ?? context;
			const runOptions = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
			const options = normalizeBuildSystemPromptOptions({
				...runOptions,
				selectedTools: this.getActiveToolNames(),
				toolSnippets: { ...this._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
				toolGuidelines: { ...this._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
			});
			const updateMessage = this._preparePromptAndToolLoadout(options, nextContext.messages);
			if (staged) {
				const changes = getToolStateChanges(
					getCurrentTools(nextContext.messages),
					this.agent.state.tools.map(toToolDeclaration),
				);
				// A system/loadout patch belongs to history, not to an uncommitted preview.
				if (updateMessage || changes.toolsAdded.length || changes.toolsRemoved.length) {
					return { declineStagedSteering: true };
				}
			}
			// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
			this._runSystemPromptOptions = options;

			return {
				...previousSnapshot,
				fenceLiveSteering: fenceLiveSteering || previousSnapshot?.fenceLiveSteering,
				context: {
					...nextContext,
					tools: this.agent.state.tools.slice(),
				},
				messages: updateMessage
					? [...(previousSnapshot?.messages ?? []), updateMessage]
					: previousSnapshot?.messages,
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	private _refreshFinalizedContext(): void {
		const projection = this.sessionManager.buildSessionProjection();
		for (const entry of projection.entries) {
			for (const message of entry.messages) this._entryIdsByMessage.set(message, entry.sourceEntry.id);
		}
		this.agent.state.messages = projection.messages;
	}

	private _applyBoundaryDrafts(manager: SessionManager, drafts: SessionBoundaryDraft[]): SessionEntry[] {
		const appended: SessionEntry[] = [];
		for (const draft of drafts) {
			let entryId: string;
			switch (draft.type) {
				case "custom":
					entryId = manager.appendCustomEntry(draft.customType, draft.data);
					break;
				case "custom_message":
					entryId = manager.appendCustomMessageEntry(
						draft.customType,
						draft.content,
						draft.display,
						draft.details,
					);
					break;
				case "context_edit":
					entryId = manager.appendContextEdit(draft.targetId, draft.replacement);
					break;
				case "compaction": {
					const tokensBefore = estimateProjectedContextTokens(
						manager.buildSessionProjection(),
						manager.getBranch(),
					).tokens;
					entryId = manager.appendCompaction(
						draft.summary,
						draft.firstKeptEntryId,
						tokensBefore,
						draft.details,
						true,
						draft.usage,
					);
					break;
				}
			}
			const entry = manager.getEntry(entryId);
			if (entry) appended.push(entry);
		}
		return appended;
	}

	private _createBoundaryPreviewManager(drafts: SessionBoundaryDraft[]): SessionManager {
		const header = this.sessionManager.getHeader();
		if (!header) throw new Error("Session header is missing");
		const manager = SessionManager.inMemory(this._cwd, undefined, [header, ...this.sessionManager.getBranch()]);
		this._applyBoundaryDrafts(manager, drafts);
		return manager;
	}

	private _getPendingBoundaryMessages(): AgentMessage[] {
		return [...this.agent.peekQueuedMessages(), ...this._pendingCustomMessages];
	}

	private _buildBoundaryContext(
		drafts: SessionBoundaryDraft[],
		boundary: "turn_end" | "agent_before_settle",
	): BoundaryContextPreview {
		const projection = this._createBoundaryPreviewManager(drafts).buildSessionProjection();
		const pendingMessages = this._getPendingBoundaryMessages();
		const llmMessages = convertToLlm(projection.messages);
		const finalRole = llmMessages[llmMessages.length - 1]?.role;
		const finalContextRole = projection.messages.at(-1)?.role;
		const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
		// A fresh Agent.continue() also checks the unconverted transcript's final role.
		const contextCanContinue =
			hasNonSystemContext &&
			finalRole !== "assistant" &&
			(boundary === "turn_end" || finalContextRole !== "assistant");
		const pendingCustomContext = this._pendingCustomMessages.length > 0;
		return {
			contextEntries: projection.entries,
			contextMessages: projection.messages,
			llmMessages,
			pendingMessages,
			canContinue:
				contextCanContinue ||
				pendingCustomContext ||
				(boundary === "turn_end"
					? this.agent.hasQueuedMessages()
					: finalContextRole === "assistant" && this.agent.hasQueuedMessages()),
		};
	}

	private _commitBoundaryDrafts(drafts: SessionBoundaryDraft[]): void {
		const appended = this._applyBoundaryDrafts(this.sessionManager, drafts);
		this._refreshFinalizedContext();
		for (const entry of appended) this._emit({ type: "entry_appended", entry });
	}

	private _reportInvalidBoundaryContinuation(event: "turn_end" | "agent_before_settle"): void {
		this._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event,
			error: `${event} requested continuation without runnable model context`,
		});
	}

	/** Input/lifecycle events can fail delivery; state notifications cannot undo ownership. */
	private _emit(event: AgentSessionEvent): void {
		for (const listener of this._eventListeners) {
			try {
				listener(event);
			} catch (error) {
				if (event.type !== "queue_update" && event.type !== "pause_state_changed") throw error;
				try {
					this._extensionRunner.emitError({
						extensionPath: "<observer>",
						event: event.type,
						error: error instanceof Error ? error.message : String(error),
					});
				} catch {
					// A failing diagnostic listener cannot reject an already-owned state change either.
				}
			}
		}
	}

	private _setPauseState(state: PauseState): void {
		if (this._pauseState === state) return;
		this._pauseState = state;
		this._notifyHandoffProgress();
		this._emit({ type: "pause_state_changed", state });
	}

	private _throwIfPausedForWork(): void {
		if (this._admissionsFenced || this._pauseState === "paused") {
			throw new Error("Session is paused; resume it before submitting work.");
		}
	}

	/** Check and commit together; the unpaused path must not yield. */
	private _admitWork(operationGeneration: number, commit: () => void): boolean | Promise<boolean> {
		if (operationGeneration !== this._pauseCancellationGeneration || this._admissionsFenced) return false;
		if (this._pauseState !== "unpaused") {
			return this._waitForResume().then(() => this._admitWork(operationGeneration, commit));
		}
		commit();
		return true;
	}

	private _queuedUserInputs(lane: "steering" | "followUp"): { id: string; text: string }[] {
		return this.agent
			.getQueuedInputs(lane)
			.flatMap(({ id, message }) =>
				message.role === "user" ? [{ id, text: contentText(message.content, "") }] : [],
			);
	}

	private _emitQueueUpdate(): void {
		const steering = this._queuedUserInputs("steering");
		const followUp = this._queuedUserInputs("followUp");
		const steeringInFlight = this.getInFlightSteeringText();
		this._displayedInputIds = new Set([...steering, ...followUp].map(({ id }) => id));
		this._emit({
			type: "queue_update",
			steering: steering.map(({ text }) => text),
			followUp: followUp.map(({ text }) => text),
			...(steeringInFlight !== undefined && { steeringInFlight }),
		});
	}

	private async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	private _resolveIdleWaitIfIdle(): void {
		this._notifyHandoffProgress();
		if (!this.isIdle || !this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	private async _emitAgentSettled(): Promise<void> {
		try {
			this._isAgentRunActive = false;
			this._isEmittingAgentSettled = true;
			try {
				try {
					this.recordSteeringRecovery();
				} catch (error) {
					this._extensionRunner.emitError({
						extensionPath: "<runtime>",
						event: "live_steering_recovery",
						error: error instanceof Error ? error.message : String(error),
					});
				}
				if (this._stopAutomaticWork) this._cacheWarmer?.cancel();
				else this._cacheWarmer?.onAgentSettled();
				const aborted = this._agentRunAbortRequested;
				const recovery = this.getPendingSteeringRecovery();
				await this._extensionRunner.emit({
					type: "agent_settled",
					aborted,
					...(recovery.length > 0 && { pendingSteeringRecovery: recovery }),
				});
				this._emit({ type: "agent_settled", aborted });
			} finally {
				this._isEmittingAgentSettled = false;
				this._notifyHandoffProgress();
			}

			await this._drainPendingReload();

			// A deferred run settles inside its caller's drain. That caller retains
			// ownership of the current record and must remain the only drain owner.
			if (this._drainingSettledInputs) return;
			this._drainingSettledInputs = true;
			try {
				while (
					!this._admissionsFenced &&
					!this._stopAutomaticWork &&
					!this.agent.hasUnrecordedInputs() &&
					this._deferredSettledInputs.length > 0
				) {
					if (this._pauseState !== "unpaused") {
						// Recorded inputs remain core-owned while paused. Handoff cancels
						// this wait without admitting or removing those inputs.
						const operationGeneration = this._pauseCancellationGeneration;
						await this._waitForResume();
						if (operationGeneration !== this._pauseCancellationGeneration) break;
						continue;
					}
					const record = this._deferredSettledInputs[0];
					if (record.failed) break;
					const input = record.input;
					record.processingActive = true;
					record.processing = this._deferredInputContext
						.run(record, () =>
							input.kind === "raw"
								? this._prompt(input.text, record.options ?? input.options, record)
								: this._sendPreparedInput(input, undefined, record),
						)
						.finally(() => {
							record.processingActive = false;
						});
					try {
						await record.processing;
					} catch (error) {
						record.failed = true;
						this._extensionRunner.emitError({
							extensionPath: "<runtime>",
							event: "deferred_input",
							error: error instanceof Error ? error.message : String(error),
						});
					} finally {
						record.processing = undefined;
					}
					if (this._deferredSettledInputs[0] === record) break;
				}
			} finally {
				this._drainingSettledInputs = false;
			}
		} finally {
			this._resolveIdleWaitIfIdle();
		}
	}

	private _removeDeferredInput(record: DeferredSessionInput): void {
		const index = this._deferredSettledInputs.indexOf(record);
		if (index !== -1) this._deferredSettledInputs.splice(index, 1);
	}

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		if (event.type === "agent_end") {
			this._pendingAssistantOutput = [];
			this._retryAfterStop = event.noAutomaticContinuation
				? planLiveSteeringRetry(this.agent, this._lastAssistantMessage)
				: undefined;
			if (event.noAutomaticContinuation) {
				this._stopAutomaticWork = true;
				// Agent state may already contain an emitted correction whose append rolled back.
				this._refreshFinalizedContext();
			}
		}
		// An abort requested while the run was starting, e.g. during before_agent_start, stops it
		// here. agent_start is awaited before the first request.
		if (event.type === "agent_start" && this._agentRunAbortRequested) this.agent.abort();
		// Record the calls a tool made through ctx.executeTool() and their usage on its result message.
		if (this._nestedToolCalls) {
			if (event.type === "message_start" && event.message.role === "toolResult") {
				const message = event.message;
				const summary = this._nestedToolCalls.takeRecord(message.toolCallId);
				if (summary?.calls) message.nestedCalls = summary.calls;
				if (summary?.usage) {
					message.usage = message.usage ? combineUsage(message.usage, summary.usage) : summary.usage;
				}
			} else if (event.type === "agent_end") {
				this._nestedToolCalls.clear();
			}
		}
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			const id = this.agent.getEmittingInputId();
			if (id !== undefined && this._displayedInputIds.has(id)) this._emitQueueUpdate();
		}
		// Prepared/replayed input uses custom messages, including initial and nextTurn input.
		// Normalize before events and persistence, with the model selected for this delivery (#11738).
		if (
			event.type === "message_start" &&
			(event.message.role === "user" || event.message.role === "custom") &&
			(event.message.role === "custom" || this._queuedMessagesWithImages.has(event.message))
		) {
			this._queuedMessagesWithImages.delete(event.message);
			await this._normalizeMessageImages(event.message);
		}

		// Keep the normal extension lifecycle, but don't render a confirmed correction until it is saved.
		const committingLiveSteering =
			(event.type === "message_start" || event.type === "message_end") && this.agent.isEmittingLiveSteering();
		await this._emitExtensionEvent(event);
		if (!committingLiveSteering) {
			this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);
		}

		// Handle session persistence
		if (event.type === "message_end") {
			let entryId: string | undefined;
			if (event.message.role === "custom") {
				entryId = this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
				);
			} else if (
				event.message.role === "system" ||
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				entryId = this.sessionManager.appendMessage(event.message);
			}
			// A rolled-back append leaves the emitting occurrence owned by the Agent.
			if (entryId !== undefined) {
				this._entryIdsByMessage.set(event.message, entryId);
				this.agent.markInputRecorded(event.message);
				if (committingLiveSteering) {
					this._emit({ type: "message_start", message: event.message });
					this._emit(event);
				}
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				this._lastAssistantMessage = assistantMsg;
				this._stopAutomaticWork ||= assistantMsg.retryDisposition === "no-replay";
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: assistantMsg.stopReason !== "aborted",
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			this._flushPendingCustomMessages();
		}
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this._agentRunAbortRequested) return false;
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._retryAttempt >= settings.maxRetries) return false;
		if (this._retryAfterStop) return true;
		if (this._stopAutomaticWork || event.noAutomaticContinuation) return false;

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this._isRetryableError(message as AssistantMessage);
			}
		}
		return false;
	}

	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		const mapped = this._entryIdsByMessage.get(message);
		if (mapped) return mapped;
		for (const entry of [...this.sessionManager.getBranch()].reverse()) {
			if (entry.type === "message" && entry.message === message) return entry.id;
		}

		const messageIndex = this.agent.state.messages.indexOf(message);
		if (messageIndex < 0) return undefined;
		const projection = this.sessionManager.buildSessionProjection();
		let projectedIndex = 0;
		for (const entry of projection.entries) {
			for (let i = 0; i < entry.messages.length; i++) {
				if (projectedIndex === messageIndex) {
					this._entryIdsByMessage.set(message, entry.sourceEntry.id);
					return entry.sourceEntry.id;
				}
				projectedIndex++;
			}
		}
		return undefined;
	}

	/**
	 * Persistently omit a failed attempt and its tool results from model context. Results are
	 * found in the projected context, so the pair stays together whether the attempt comes from
	 * the current run or a resumed session. An unpaired result fails the next request (#11227).
	 */
	private _omitRecoveryAttempt(message: AssistantMessage): void {
		const toolCallIds = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
		// A context edit replaces the projected copy, so match it by source entry as well.
		const entryId = this._findPersistedMessageEntryId(message);
		const messages = this.agent.state.messages;
		const index = messages.findIndex(
			(m) => m === message || (entryId !== undefined && this._entryIdsByMessage.get(m) === entryId),
		);
		const toolResults: AgentMessage[] = [];
		for (const m of index < 0 ? [] : messages.slice(index + 1)) {
			if (m.role === "assistant") break;
			if (m.role === "toolResult" && toolCallIds.has(m.toolCallId)) toolResults.push(m);
		}
		const targets = [message, ...toolResults];
		const targetIds = targets.map((target) => this._findPersistedMessageEntryId(target));
		const unresolvedProjectedTarget = targets.some(
			(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
		);
		if (unresolvedProjectedTarget) {
			throw new Error("Cannot persist recovery omission because a projected message has no source entry");
		}
		for (const targetId of targetIds) {
			if (!targetId) continue;
			const editId = this.sessionManager.appendContextEdit(targetId, null);
			const entry = this.sessionManager.getEntry(editId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		this._refreshFinalizedContext();
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "live_steering_fallback") {
			await this._extensionRunner.emit(event);
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			if (event.message.role === "assistant" && !this._boundaryDispatchedMessages.delete(event.message)) {
				await this._dispatchTurnEndBoundary(event.message, event.toolResults);
			}
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const noReplay = event.message.role === "assistant" && event.message.retryDisposition === "no-replay";
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
			// A message rewrite cannot turn an ambiguous provider request into a safe retry.
			if (noReplay && event.message.role === "assistant") event.message.retryDisposition = "no-replay";
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		this._outstandingHandoff = undefined;
		this._pendingReload = undefined;
		try {
			this._clearPause(true);
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		this._disconnectFromAgent();
		this.agent.onSteeringQueueChanged = undefined;
		this._eventListeners = [];
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = undefined;
			this._cacheWarmer.cancel();
		}
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Refresh the public finalized transcript from the canonical session projection. */
	refreshContext(): void {
		this._refreshFinalizedContext();
	}

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current cache-warming state and the policy inputs that produced it. */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}

	/** Persist the cache-warming mode and immediately reconcile active warming. */
	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Under a virtual selection, the physical model and thinking level of the latest successful response. */
	get routedModel(): { model: Model<any>; thinkingLevel?: ThinkingLevel } | undefined {
		if (!this.model || !isVirtualModel(this.model)) return undefined;
		const latest = findLatestResponse(this.agent.state.messages);
		const model = latest && this._modelRuntime.getPhysicalModel(latest.provider, latest.model);
		return model && { model, thinkingLevel: latest?.thinkingLevel };
	}

	/** Current cooperative pause state. */
	get pauseState(): PauseState {
		return this._pauseState;
	}
	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether the session has no active agent run, compaction, branch summary, retry, or queued continuation. */
	get isIdle(): boolean {
		return !this._isAgentRunActive && !this.isCompacting && !this._pendingReload && !this._reloadPromise;
	}

	/** Current effective system prompt, including changes not yet sent to the model. */
	get systemPrompt(): string {
		return buildSystemPrompt({
			...(this._runSystemPromptOptions ?? this._baseSystemPromptOptions),
			model: this._promptModel(),
		});
	}

	/** The model section's identity: always the model the next request goes to. */
	private _promptModel(): SystemPromptModel {
		const { id, name, provider } = this.agent.state.model;
		return { id, name, provider };
	}

	/**
	 * The live base prompt options, set to name the model the next request goes to. A model switch does not rebuild
	 * them, so `before_agent_start` and `getSystemPromptOptions()` would otherwise show the model of the last rebuild,
	 * and a prompt an extension builds from them would send it.
	 */
	private _currentBaseSystemPromptOptions(): NormalizedBuildSystemPromptOptions {
		this._baseSystemPromptOptions.model = this._promptModel();
		return this._baseSystemPromptOptions;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools, which are the tools declared to the model.
	 * Tools with `codemode` or `deferred` exposure are callable from other tools without being active.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/** Get the names of the tools that tools can call through `ctx.executeTool()`. */
	getCallableToolNames(): string[] {
		return this._getCallableTools().map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter and output schemas, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			outputSchema: definition.outputSchema,
			promptGuidelines: definition.promptGuidelines,
			exposure: this._getToolExposure(definition.name),
			...(definition.namespace ? { namespace: definition.namespace } : {}),
			...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
			...(definition.reachesTools ? { reachesTools: definition.reachesTools } : {}),
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown and hidden tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const previous = this.getActiveToolNames();
		this._setActiveTools(toolNames);
		// A loadout that deactivates a tool of the restored one replaces it, and its pending tools are
		// dropped. One that only adds tools, like activating tool_search, keeps them, and so does one
		// that only deactivates tools outside the restored loadout, such as an extension's own tool that
		// the restore or reload activated as newly registered.
		const active = new Set(this.getActiveToolNames());
		if (previous.some((name) => !active.has(name) && this._restoredToolNames.has(name))) {
			this._pendingToolNames.clear();
		}
	}

	private _setActiveTools(toolNames: string[]): void {
		const tools = this._applyToolLoadout(toolNames);
		for (const tool of tools) this._pendingToolNames.delete(tool.name);
		this._rebuildSystemPrompt(tools.map((tool) => tool.name));
	}

	/**
	 * Whether `--tools` and `--exclude-tools` keep the tool registered. MCP tools stay registered
	 * unless the allowlist filters them (see `_allowlistFiltersMcp`).
	 */
	private _isAllowedTool(name: string): boolean {
		if (this._excludedTools?.(name)) return false;
		if (!this._allowedTools || this._allowedTools(name)) return true;
		return !this._allowlistFiltersMcp && isMcpToolName(name);
	}

	/**
	 * Whether the tool may be active, which declares it to the model. MCP tools the allowlist keeps
	 * without matching them are only for codemode and tool_search: they may be declared only when
	 * tool_search can load them (non-`direct` exposure and tool_search registered). This also applies
	 * to tools restored from the transcript or set by extensions.
	 */
	private _isActivatable(name: string): boolean {
		if (!this._allowedTools || this._allowedTools(name) || !isMcpToolName(name)) return true;
		return this._getToolExposure(name) !== "direct" && this._toolRegistry.has("tool_search");
	}

	private _getToolExposure(name: string): ToolExposure {
		return this._toolDefinitions.get(name)?.definition.exposure ?? "direct";
	}

	/**
	 * Tools callable through `ctx.executeTool()`: the active `direct` tools and every registered
	 * `codemode` or `deferred` tool.
	 */
	private _getCallableTools(active: ReadonlySet<string> = new Set(this.getActiveToolNames())): AgentTool[] {
		return [...this._toolRegistry.values()].filter((tool) => {
			const exposure = this._getToolExposure(tool.name);
			return exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(tool.name));
		});
	}

	/**
	 * Set the agent's tools for the given active tool names and return them. The active tools are
	 * the registered, non-hidden ones; they are declared to the model. Active tools with a
	 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
	 * requests (see {@link _installHiddenDeclarationsProjection}).
	 *
	 * The active tools are a set: tools that stay active keep their current order and newly active
	 * ones are appended, so reordering the same names does not change the prompt (#11495).
	 */
	private _applyToolLoadout(toolNames: string[]): AgentTool[] {
		const requested = new Set(toolNames);
		const kept = this.getActiveToolNames().filter((name) => requested.has(name));
		const tools = [...new Set([...kept, ...requested])].flatMap((name) => {
			const tool = this._toolRegistry.get(name);
			const exposure = this._getToolExposure(name);
			return tool && exposure !== "hidden" && exposure !== "extension-only" && this._isActivatable(name)
				? [tool]
				: [];
		});
		const hooks = tools.flatMap((tool) => {
			const entry = this._toolDefinitions.get(tool.name);
			return entry?.definition.prepareLoadout ? [entry] : [];
		});
		const hidden = new Set<string>();
		let declared = tools;
		if (hooks.length > 0) {
			const loadout: ToolLoadout = {
				declared: tools,
				callable: this._getCallableTools(new Set(tools.map((tool) => tool.name))),
				registered: [...this._toolRegistry.values()],
				getExposure: (name) => this._getToolExposure(name),
				getNamespace: (name) => this._toolDefinitions.get(name)?.definition.namespace,
				getPromptGuidelines: (name) => this._toolPromptGuidelines.get(name) ?? [],
			};
			const descriptions = new Map<string, string>();
			for (const { definition, sourceInfo } of hooks) {
				try {
					const changes = definition.prepareLoadout?.(loadout);
					for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
						descriptions.set(name, description);
					}
					for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
				} catch (error) {
					this._extensionRunner.emitError({
						extensionPath: sourceInfo.path,
						event: "prepare_loadout",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				}
			}
			declared = tools.map((tool) => {
				const description = descriptions.get(tool.name);
				return description === undefined ? tool : { ...tool, description };
			});
		}
		this._hiddenDeclarations = hidden;
		this.agent.state.tools = declared;
		return declared;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): void {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		const advertisedDeferredTools: string[] = [];
		for (const name of this._toolRegistry.keys()) {
			const snippet = this._toolPromptSnippets.get(name);
			if (!snippet) continue;
			toolSnippets[name] = snippet;
			if (
				this._getToolExposure(name) === "deferred" &&
				this._toolDefinitions.get(name)?.definition.advertiseWhenDeferred
			) {
				advertisedDeferredTools.push(name);
			}
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			hiddenTools: [...this._hiddenDeclarations],
			model: this._promptModel(),
			toolSnippets,
			advertisedDeferredTools,
			toolGuidelines: Object.fromEntries(this._toolPromptGuidelines),
		});
	}

	/**
	 * Apply a prompt and tool loadout for the next request. Sets the executable tools and
	 * returns a system message patching the prompt sections the model currently has (replayed
	 * from `messages`), or undefined when the prompt is unchanged. Tool changes are declared by
	 * the agent loop before the request.
	 *
	 * A forced prompt does not affect the transcript: the structured sections are still diffed
	 * and persisted, and the forced text is projected onto the request by
	 * {@link _installAgentForcedPromptProjection}.
	 */
	private _preparePromptAndToolLoadout(
		options: NormalizedBuildSystemPromptOptions,
		messages: AgentMessage[] = this.agent.state.messages,
	): SystemMessage | undefined {
		options.selectedTools = this._applyToolLoadout(options.selectedTools).map((tool) => tool.name);
		// The tool list and rules must match the declarations the request carries.
		options.hiddenTools = [...this._hiddenDeclarations];
		// The model may have changed since the options were built (setModel, cycleModel, extensions).
		options.model = this._promptModel();
		const sections = diffSystemPromptSections(
			getCurrentSystemMessage(messages)?.sections ?? {},
			buildSystemPromptSections(options),
		);
		return sections ? { role: "system", content: "", sections, timestamp: Date.now() } : undefined;
	}

	/**
	 * Send a forced prompt as the provider's leading system prompt without recording it.
	 *
	 * A `before_agent_start` handler that returns `systemPrompt` needs that exact text at the
	 * head of the request; a mid-conversation system message would leave the original prompt
	 * in place. The forced text is a rendering of the current prompt, so the transcript keeps
	 * its structured sections and the request is projected instead: the system messages
	 * collapse into one head holding the forced text and the current tools. Runs after the
	 * `context` extension handlers.
	 */
	/**
	 * Remove the declarations that `prepareLoadout` hooks hide from every request. The whole
	 * transcript is filtered with the current set, so the projected declarations stay consistent
	 * across requests and only change when the loadout does.
	 */
	private _installHiddenDeclarationsProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const hidden = this._hiddenDeclarations;
			if (hidden.size === 0) return transformed;
			return transformed.map((message) => {
				if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
				const { toolsAdded, toolsRemoved, ...rest } = message;
				const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
				const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
				return {
					...rest,
					...(added.length > 0 ? { toolsAdded: added } : {}),
					...(removed.length > 0 ? { toolsRemoved: removed } : {}),
				};
			});
		};
	}

	private _installAgentForcedPromptProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const forced = this._runSystemPromptOptions?.forceSystemPrompt;
			if (forced === undefined) return transformed;
			const current = getCurrentSystemMessage(transformed);
			const head: SystemMessage = {
				role: "system",
				content: forced,
				...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
				timestamp: current?.timestamp ?? Date.now(),
			};
			return [head, ...transformed.filter((message) => message.role !== "system")];
		};
	}

	/**
	 * Restore the active tool loadout declared by the session transcript, if it declares one.
	 * Tools reachable only from other tools are never declared, but they do not depend on the active
	 * set, so the transcript's declarations are the whole loadout.
	 * @param modifiers `+name`/`-name` entries applied to the restored loadout.
	 */
	private _restoreToolsFromTranscript(modifiers: readonly string[] = []): void {
		this._pendingToolNames.clear();
		this._restoredToolNames.clear();
		// All system messages on the branch, including those before a compaction. Compaction snapshots
		// are derived from these, so replaying them gives the current loadout.
		const systemMessages = this.sessionManager
			.getBranch()
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "system" ? [entry.message] : []));
		// No recorded loadout: keep the current tools.
		if (systemMessages.length === 0) return;
		// Tools the branch ever added or removed. Removed tools stay inactive.
		const mentioned = new Set(
			systemMessages
				.flatMap((message) => [...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])])
				.map((tool) => tool.name),
		);
		// Extension tools the branch never mentioned were registered after it recorded its loadout, so
		// they are activated like newly registered tools. Built-in tools follow `defaultTools` instead.
		const newTools = [...this._toolRegistry.keys()].filter(
			(name) =>
				!mentioned.has(name) && !this._baseToolDefinitions.has(name) && this._isActivatedOnRegistration(name),
		);
		// The recorded loadout plus the new tools, with `--tools +name`/`-name` applied.
		const names = applyToolModifiers(
			[...getCurrentTools(systemMessages).map((tool) => tool.name), ...newTools],
			modifiers,
		);
		// Recorded tools that are not registered yet, such as MCP tools of servers still connecting, are
		// activated when they register. Excluded tools never register, so they are not kept pending.
		this._pendingToolNames = new Set(names.filter((name) => this._isAllowedTool(name)));
		this._restoredToolNames = new Set(
			applyToolModifiers(
				getCurrentTools(systemMessages).map((tool) => tool.name),
				modifiers,
			),
		);
		// Ignores names that are not registered.
		this._setActiveTools(names);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	/**
	 * Reserve a user/custom run before asynchronous preparation. Reservation is not provider
	 * admission: pause parks prepared startup before Agent.prompt, without surrendering its inputs.
	 * @param onStarted Called only after Agent retains the complete starting batch.
	 */
	private async _startRun(
		trigger: BeforeAgentStartTrigger,
		onStarted?: () => void,
		operationGeneration = this._pauseCancellationGeneration,
		record?: DeferredSessionInput,
		onCancelled?: () => void,
	): Promise<void> {
		// Do not yield when unpaused: admission and marking the run active must be atomic.
		if (this._pauseState !== "unpaused") {
			await this._waitForPauseBoundary(undefined, operationGeneration);
		}
		if (operationGeneration !== this._pauseCancellationGeneration || this._admissionsFenced) {
			onCancelled?.();
			return;
		}
		if (this._isAgentRunActive || this.agent.signal) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		this._agentRunAbortRequested = false;
		this._stopAutomaticWork = false;
		this._isAgentRunActive = true;
		let runStarted = false;
		try {
			const { messages, nextTurnCount } = await this._prepareRun(trigger, record);
			// While startup was reserved these messages could not split a tool call/result.
			// Preserve upstream's idle ordering: flush them before the starting batch.
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			// Compaction before the prompt may have scheduled a retry; this run replaces it.
			this._failedResponse = undefined;
			this._recordSelection();
			this._pendingToolNames.clear();

			if (this._pauseState !== "unpaused" || this._admissionsFenced) {
				// No low-level turn exists. Keep the reservation and prepared payload while
				// paused; handoff can cancel this wait without transferring their owners.
				await this._waitForPauseBoundary(undefined, operationGeneration);
				if (operationGeneration !== this._pauseCancellationGeneration || this._admissionsFenced) {
					onCancelled?.();
					return;
				}
			}
			// Agent.prompt retains the entire batch before its first await. Ordinary abort
			// during preparation still reaches Agent through the agent_start abort bridge.
			const running = this.agent.prompt(messages);
			runStarted = true;
			try {
				// agent_start may synchronously stage more asides. Consume only this prefix.
				this._pendingNextTurnMessages.splice(0, nextTurnCount);
				onStarted?.();
			} finally {
				await running;
			}
			while (!this._agentRunAbortRequested && !this.agent.hasUnrecordedInputs()) {
				if (operationGeneration !== this._pauseCancellationGeneration) break;

				const postRunContinuation = await this._handlePostAgentRun();
				if (
					operationGeneration !== this._pauseCancellationGeneration ||
					this._agentRunAbortRequested ||
					this._stopAutomaticWork
				)
					break;
				if (postRunContinuation === true) {
					if (this._pauseState !== "unpaused") await this._waitForPauseBoundary();
					if (operationGeneration !== this._pauseCancellationGeneration || this._agentRunAbortRequested) break;
					await this.agent.continue();
					continue;
				}

				const beforeSettleContinuation = await this._runBeforeSettleBoundary();
				if (
					operationGeneration !== this._pauseCancellationGeneration ||
					this._agentRunAbortRequested ||
					!beforeSettleContinuation
				) {
					break;
				}
				if (this._pauseState !== "unpaused") await this._waitForPauseBoundary();
				if (operationGeneration !== this._pauseCancellationGeneration || this._agentRunAbortRequested) break;
				await this.agent.continue();
			}
		} finally {
			this._failedResponse = undefined;
			this._retryAfterStop = undefined;
			this._runSystemPromptOptions = undefined;
			try {
				if (this._agentRunAbortRequested) this._finishCancelledRetry();
				this._flushPendingBashMessages();
				this._flushPendingCustomMessages();
			} finally {
				// Preparation, persistence and observers must not strand the reservation
				// or a handoff waiting for settlement that can never happen.
				try {
					if (this._pauseState === "pausing") this._setPauseState("paused");
				} finally {
					if (runStarted) {
						await this._emitAgentSettled();
					} else {
						// Preserve upstream: preparation failure/cancellation is not an
						// agent lifecycle, but its busy reservation must still be released.
						this._isAgentRunActive = false;
						await this._drainPendingReload();
						this._resolveIdleWaitIfIdle();
					}
				}
			}
		}
	}

	/**
	 * Prepare a reserved run: compact, emit before_agent_start, normalize the starting input,
	 * apply prompt/loadout options, and snapshot (but do not consume) nextTurn messages.
	 */
	private async _prepareRun(
		trigger: BeforeAgentStartTrigger,
		record?: DeferredSessionInput,
	): Promise<{ messages: AgentMessage[]; nextTurnCount: number }> {
		// The starting message is sent below, so do not continue an aborted response here.
		const lastAssistant = this._findLastAssistantMessage();
		if (lastAssistant) await this._checkCompaction(lastAssistant, false);

		const selectedToolsBefore = this._baseSystemPromptOptions.selectedTools;
		const result = await this._extensionRunner.emitBeforeAgentStart(trigger, this._currentBaseSystemPromptOptions());
		// Explicit edits win over setActiveTools(); otherwise the live loadout is authoritative.
		const handlerEditedTools =
			result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
			result.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);
		if (!handlerEditedTools) result.systemPromptOptions.selectedTools = this.getActiveToolNames();

		const messages: AgentMessage[] = [];
		if (trigger.messageType === "custom") {
			messages.push(trigger.message);
		} else {
			// Model selection by before_agent_start determines the image resize profile.
			const normalized = await this._normalizePromptImages(trigger.images);
			const text =
				normalized.hints.length > 0 ? `${trigger.prompt}\n\n${normalized.hints.join("\n")}` : trigger.prompt;
			messages.push({
				role: "user",
				content: [{ type: "text", text }, ...normalized.images],
				timestamp: Date.now(),
			});
		}
		// Preserve upstream ordering: starting input, nextTurn prefix, handler messages.
		const nextTurnCount = this._pendingNextTurnMessages.length;
		messages.push(...this._pendingNextTurnMessages);
		for (const msg of result.messages) {
			messages.push({
				role: "custom",
				customType: msg.customType,
				content: msg.content ?? [],
				display: msg.display,
				details: msg.details,
				timestamp: Date.now(),
			});
		}
		if (record) {
			// Keep transformed input/handler results without replaying their handlers.
			// Asides still belong to nextTurn until Agent retains the complete batch.
			record.prepared = messages.flatMap((message, index): SessionInput[] => {
				if (index > 0 && index <= nextTurnCount) return [];
				if (message.role !== "user" && message.role !== "custom") return [];
				return [
					{
						kind: "prepared",
						message:
							message.role === "custom"
								? message
								: {
										customType: "session-handoff-input",
										content: message.content,
										display: true,
										timestamp: message.timestamp,
									},
						options: { triggerTurn: true },
					},
				];
			});
		}
		const updateMessage = this._preparePromptAndToolLoadout(result.systemPromptOptions);
		this._runSystemPromptOptions = result.systemPromptOptions;
		if (updateMessage) messages.unshift(updateMessage);
		return { messages, nextTurnCount };
	}

	private async _handlePostAgentRun(): Promise<boolean | "cancelled"> {
		const message = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		const retryAfterStop = this._retryAfterStop;
		this._retryAfterStop = undefined;
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}

		const errorMessage = retryAfterStop?.errorMessage ?? message?.errorMessage ?? "Unknown error";
		const plan =
			retryAfterStop ??
			(message && this._isRetryableError(message) ? { errorMessage, failedResponse: message } : undefined);
		if (plan) {
			const retry = await this._prepareRetry(plan);
			if (retry === "cancelled") return "cancelled";
			if (retry) {
				if (this._agentRunAbortRequested) this._finishCancelledRetry();
				if (retryAfterStop) this._stopAutomaticWork = false;
				this._failedResponse = plan.failedResponse;
				return !this._agentRunAbortRequested;
			}
		}
		if (!message && !retryAfterStop) return !this._stopAutomaticWork && this.agent.hasQueuedMessages();
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}

		if (retryAfterStop || message?.stopReason === "error") this._finishFailedRetry(errorMessage);

		if (this._stopAutomaticWork) return false;
		if (message && (await this._checkCompaction(message))) {
			return !this._agentRunAbortRequested;
		}

		// The low-level loop drains both queues before agent_end. Messages queued by
		// agent_end handlers require a fresh run before pre-settlement handlers fire.
		return !this._agentRunAbortRequested && this.agent.hasQueuedMessages();
	}

	private async _runBeforeSettleBoundary(): Promise<boolean> {
		if (!this._extensionRunner.hasHandlers("agent_before_settle")) return this.agent.hasQueuedMessages();
		this._isBeforeSettle = true;
		this._abortDuringBeforeSettle = false;
		try {
			const result = await this._extensionRunner.emitBoundary(
				{ type: "agent_before_settle", outcome: this._lastActivityOutcome },
				(entries) => this._buildBoundaryContext(entries, "agent_before_settle"),
			);
			this._commitBoundaryDrafts(result.entries);
			this._flushPendingCustomMessages();
			const finalContext = this._buildBoundaryContext([], "agent_before_settle");
			if (this._abortDuringBeforeSettle) return false;
			const shouldContinue = result.continue || this.agent.hasQueuedMessages();
			if (shouldContinue && !finalContext.canContinue) {
				if (result.continue) this._reportInvalidBoundaryContinuation("agent_before_settle");
				return false;
			}
			return shouldContinue;
		} finally {
			this._isBeforeSettle = false;
		}
	}

	private async _runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		if (!this._extensionRunner.hasHandlers("input")) {
			return { text, images };
		}

		const inputResult = await this._extensionRunner.emitInput(text, images, source, streamingBehavior);
		if (inputResult.action === "handled") {
			return undefined;
		}
		if (inputResult.action === "transform") {
			return { text: inputResult.text, images: inputResult.images ?? images };
		}
		return { text, images };
	}

	private async _normalizePromptImages(
		images: ImageContent[] | undefined,
	): Promise<{ images: ImageContent[]; hints: string[] }> {
		if (!images) return { images: [], hints: [] };

		const normalizedImages: ImageContent[] = [];
		const hints: string[] = [];
		for (const image of images) {
			const processed = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
				resizeOptions: this._limitsModel()?.inputLimits?.images?.resize,
			});
			if (!processed.ok) {
				hints.push(processed.message);
				continue;
			}
			normalizedImages.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			hints.push(...processed.hints);
		}
		return { images: normalizedImages, hints };
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option,
	 *   also when another prompt starts a run while this one is being prepared
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		if (this._isEmittingAgentSettled) {
			// Control commands must not become deferred work: their handoff may
			// wait for that same record's preprocessing to finish.
			if ((options?.expandPromptTemplates ?? true) && text.startsWith("/")) {
				const execution = this._tryExecuteExtensionCommand(text);
				if (execution !== false) {
					await execution;
					options?.preflightResult?.("handled");
					return;
				}
			}
			const { preflightResult: _result, preflightCancelled: _cancelled, ...rawOptions } = options ?? {};
			this._deferredSettledInputs.push({ input: { kind: "raw", text, options: rawOptions }, options });
			return;
		}
		return this._prompt(text, options);
	}

	private async _prompt(text: string, options?: PromptOptions, record?: DeferredSessionInput): Promise<void> {
		const operationGeneration = this._pauseCancellationGeneration;
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		// Handle extension commands first (execute immediately, even during streaming)
		// Extension commands manage their own LLM interaction via pi.sendMessage()
		if (expandPromptTemplates && text.startsWith("/")) {
			const execution = this._tryExecuteExtensionCommand(text);
			if (execution !== false) {
				await execution;
				// Extension command executed, no prompt to send
				if (record) this._removeDeferredInput(record);
				preflightResult?.("handled");
				return;
			}
		}

		this._throwIfPausedForWork();

		if (this._compactionAbortController !== undefined || this._branchSummaryAbortController !== undefined) {
			throw new Error(
				"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
			);
		}

		// Reserve the context through async input hooks and auth checks so tree navigation cannot
		// start meanwhile (#9154).
		this._promptPreflightCount++;
		let promptPromise: Promise<void> | undefined;
		try {
			const prepared = await this._preparePrompt(text, options, record);
			if (!prepared) return;
			if (this.isStreaming) {
				let queued = false;
				const admission = this._admitWork(operationGeneration, () => {
					if (this.isStreaming) {
						this._queuePrompt(prepared.text, prepared.images, options, record);
						queued = true;
					}
				});
				if (!(typeof admission === "boolean" ? admission : await admission)) {
					options?.preflightCancelled?.();
					return;
				}
				if (queued) return;
			}
			await this._validateModelAndAuth();
			// Auth and admission may yield. Decide whether to queue or reserve a run
			// together, after admission, so another prompt cannot start between them.
			const admission = this._admitWork(operationGeneration, () => {
				if (this.isStreaming || this.agent.signal) {
					this._queuePrompt(prepared.text, prepared.images, options, record);
				} else {
					promptPromise = this._startRun(
						{ messageType: "user", prompt: prepared.text, images: prepared.images },
						() => {
							if (record) this._removeDeferredInput(record);
							preflightResult?.("started");
						},
						operationGeneration,
						record,
						options?.preflightCancelled,
					);
				}
			});
			if (!(typeof admission === "boolean" ? admission : await admission)) {
				options?.preflightCancelled?.();
				return;
			}
		} finally {
			this._promptPreflightCount--;
		}
		await promptPromise;
	}

	/**
	 * Run input hooks and expand skills and templates.
	 * Returns the expanded prompt, or undefined when an input handler handled it.
	 */
	private async _preparePrompt(
		text: string,
		options?: PromptOptions,
		record?: DeferredSessionInput,
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;

		const processedInput = await this._runInputHandlers(
			text,
			options?.images,
			options?.source ?? "interactive",
			this.isStreaming ? options?.streamingBehavior : undefined,
		);
		if (!processedInput) {
			if (record) this._removeDeferredInput(record);
			preflightResult?.("handled");
			return undefined;
		}
		const { text: currentText, images: currentImages } = processedInput;

		let expandedText = currentText;
		if (expandPromptTemplates) {
			expandedText = this._expandSkillCommand(expandedText);
			expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
		}
		if (record)
			record.prepared = [
				{
					kind: "prepared",
					message: {
						customType: "session-handoff-input",
						content: [{ type: "text", text: expandedText }, ...(currentImages ?? [])],
						display: true,
					},
					options: { triggerTurn: true, deliverAs: options?.streamingBehavior },
				},
			];
		if (record && this._admissionsFenced) return;
		return { text: expandedText, images: currentImages };
	}

	/** Throw when no model is selected or its provider has no usable auth. */
	private async _validateModelAndAuth(): Promise<void> {
		if (!this.model) {
			throw new Error(formatNoModelSelectedMessage());
		}

		const hasConfiguredAuth =
			this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
			(await this._modelRuntime.checkAuth(this.model.provider)) !== undefined;
		if (!hasConfiguredAuth) {
			const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
			if (isOAuth) {
				throw new Error(
					`Authentication failed for "${this.model.provider}". ` +
						`Credentials may have expired or network is unavailable. ` +
						`Run '/login ${this.model.provider}' to re-authenticate.`,
				);
			}
			throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
		}
	}

	/** Queue an expanded prompt into the active run by its streamingBehavior; throws without one. */
	private _queuePrompt(
		text: string,
		images: ImageContent[] | undefined,
		options: PromptOptions | undefined,
		record?: DeferredSessionInput,
	): void {
		if (!options?.streamingBehavior) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		if (options.streamingBehavior === "followUp") {
			this._queueFollowUp(text, images);
		} else {
			this._queueSteer(text, images);
		}
		if (record) this._removeDeferredInput(record);
		options.preflightResult?.("queued");
	}

	/**
	 * Unknown commands return false synchronously so settlement records raw input before yielding.
	 * Known commands resolve to true once their handler finishes.
	 */
	private _tryExecuteExtensionCommand(text: string): false | Promise<true> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;
		if ((this._admissionsFenced || this._pauseState !== "unpaused") && !command.allowedWhilePaused) {
			throw new Error("Session is paused; resume it before submitting work.");
		}

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		return (async () => {
			try {
				await command.handler(args, ctx);
			} catch (err) {
				// Emit error via extension runner
				this._extensionRunner.emitError({
					extensionPath: `command:${commandName}`,
					event: "command",
					error: err instanceof Error ? err.message : String(err),
				});
			}
			return true as const;
		})();
	}

	resolveSkillCommand(text: string): ResolvedSkillCommand | undefined {
		if (!text.startsWith("/skill:")) return undefined;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();
		const skill = this.resourceLoader.getSkills().skills.find((candidate) => candidate.name === skillName);
		return skill ? { skill: { ...skill }, args } : undefined;
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the original text when the command does not resolve or the skill cannot be read.
	 */
	private _expandSkillCommand(text: string): string {
		const invocation = this.resolveSkillCommand(text);
		if (!invocation) return text;
		const { skill, args } = invocation;

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	private async _queueUserInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
	): Promise<QueuedInputDisposition> {
		const operationGeneration = this._pauseCancellationGeneration;
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		const processedInput = await this._runInputHandlers(
			text,
			images,
			source,
			this.isStreaming ? behavior : undefined,
		);
		if (!processedInput) return "handled";

		let expandedText = this._expandSkillCommand(processedInput.text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		const admission = this._admitWork(operationGeneration, () => {
			if (behavior === "steer") {
				this._queueSteer(expandedText, processedInput.images);
			} else {
				this._queueFollowUp(expandedText, processedInput.images);
			}
		});
		if (!(typeof admission === "boolean" ? admission : await admission)) {
			throw new Error("Input cancelled before acceptance.");
		}
		return "queued";
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async steer(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		this._throwIfPausedForWork();
		return this._queueUserInput(text, images, "steer", options?.source ?? "interactive");
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async followUp(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		this._throwIfPausedForWork();
		return this._queueUserInput(text, images, "followUp", options?.source ?? "interactive");
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private _queueSteer(text: string, images?: ImageContent[]): void {
		// The live provider may send admitted text before request projection. Skill headers
		// can carry local paths that a context hook replaces, even if the header was typed.
		const blockLiveSteering =
			/^<skill name="[^"]+" location="[^"]+">\n/.test(text) &&
			(this._extensionRunner.hasHandlers("context") || this._extensionRunner.hasHandlers("context_with_system"))
				? "context hook may rewrite skill text"
				: undefined;
		this._queuePreparedMessages(
			[{ role: "user", content: [{ type: "text", text }, ...(images ?? [])], timestamp: Date.now() }],
			"steer",
			blockLiveSteering,
		);
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private _queueFollowUp(text: string, images?: ImageContent[]): void {
		this._queuePreparedMessages(
			[{ role: "user", content: [{ type: "text", text }, ...(images ?? [])], timestamp: Date.now() }],
			"followUp",
		);
	}

	private _queuePreparedMessages(
		messages: AgentMessage[],
		behavior: "steer" | "followUp",
		blockLiveSteering?: string,
	): void {
		for (const message of messages) {
			if (
				message.role === "user" &&
				Array.isArray(message.content) &&
				message.content.some((block) => block.type === "image")
			) {
				this._queuedMessagesWithImages.add(message);
			}
			if (behavior === "steer") this.agent.steer(message, { blockLiveSteering });
			else this.agent.followUp(message);
		}
		this._emitQueueUpdate();
	}

	/** Normalize delivered input images in place, retaining text and appending resize/conversion hints. */
	private async _normalizeMessageImages(message: UserMessage | CustomMessage): Promise<void> {
		if (typeof message.content === "string") return;
		const images = message.content.filter((block): block is ImageContent => block.type === "image");
		if (images.length === 0) return;
		const normalized = await this._normalizePromptImages(images);
		const content = message.content.filter((block) => block.type !== "image");
		if (normalized.hints.length > 0) {
			const firstText = content.find((block) => block.type === "text");
			const hints = normalized.hints.join("\n");
			if (firstText) {
				const index = content.indexOf(firstText);
				content[index] = { type: "text", text: `${firstText.text}\n\n${hints}` };
			} else {
				content.unshift({ type: "text", text: hints });
			}
		}
		message.content = [...content, ...normalized.images];
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		return this._sendPreparedInput({ kind: "prepared", message, options });
	}

	private async _sendPreparedInput(
		input: Extract<SessionInput, { kind: "prepared" }>,
		onAdmission?: (disposition: PromptDisposition) => void,
		record?: DeferredSessionInput,
	): Promise<void> {
		const { message, options } = input;
		const operationGeneration = this._pauseCancellationGeneration;
		if (this._isEmittingAgentSettled && options?.triggerTurn) {
			this._deferredSettledInputs.push({ input });
			onAdmission?.("queued");
			return;
		}
		const transcriptOnly =
			!options?.triggerTurn &&
			options?.deliverAs === undefined &&
			(!this.isStreaming || options?.triggerTurn === false);
		if (this._admissionsFenced && !transcriptOnly) {
			if (this._isEmittingAgentSettled) {
				this._deferredSettledInputs.push({ input });
				onAdmission?.("queued");
				return;
			}
			if (record) return;
			this._throwIfPausedForWork();
		}
		if (options?.triggerTurn || options?.deliverAs === "steer" || options?.deliverAs === "followUp") {
			this._throwIfPausedForWork();
		}
		if (options?.triggerTurn && !this.isStreaming && this._pauseState !== "unpaused") {
			const admitted = await this._admitWork(operationGeneration, () => {});
			if (!admitted) throw new Error("Input cancelled before acceptance.");
		}
		const appMessage: CustomMessage = {
			...message,
			role: "custom",
			content: message.content ?? [],
			timestamp: message.timestamp ?? Date.now(),
		};
		const accepted = (disposition: PromptDisposition) => {
			if (record) this._removeDeferredInput(record);
			onAdmission?.(disposition);
		};
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
			accepted("queued");
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			if (options?.deliverAs === "followUp") this.agent.followUp(appMessage);
			else this.agent.steer(appMessage);
			accepted("queued");
		} else if (options?.triggerTurn) {
			await this._startRun(
				{ messageType: "custom", message: appMessage },
				() => accepted("started"),
				operationGeneration,
				record,
				() => {
					throw new Error("Input cancelled before acceptance.");
				},
			);
		} else if (this.isStreaming) {
			this._pendingCustomMessages.push(appMessage);
			accepted("queued");
		} else {
			const oldLeaf = this.sessionManager.getLeafId();
			try {
				this._appendCustomMessage(appMessage);
			} catch (error) {
				// An observer can throw after history accepts the input. A rolled-back
				// append leaves ownership with the caller instead.
				if (this.sessionManager.getLeafId() !== oldLeaf) {
					accepted("handled");
					this._refreshFinalizedContext();
				}
				throw error;
			}
			accepted("handled");
		}
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		this.sessionManager.appendCustomMessageEntry(
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
		);
		this._refreshFinalizedContext();
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	/**
	 * Append custom messages queued while the agent was running.
	 * Called once the current turn's tool results are in agent state and session history.
	 */
	private _flushPendingCustomMessages(): void {
		if (this._pendingCustomMessages.length === 0) return;

		while (this._pendingCustomMessages.length > 0) {
			const appMessage = this._pendingCustomMessages.shift()!;
			const oldLeaf = this.sessionManager.getLeafId();
			try {
				// Restore this item if append rolls back, but not if an observer
				// throws after history accepts it. Keep the unattempted tail.
				this._appendCustomMessage(appMessage);
			} catch (error) {
				if (this.sessionManager.getLeafId() === oldLeaf) this._pendingCustomMessages.unshift(appMessage);
				else this._refreshFinalizedContext();
				if (this._handoffInProgress) this._handoffFlushError ??= { error };
				throw error;
			}
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		await this.prompt(text, {
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			streamingBehavior: options?.deliverAs,
			images,
			source: "extension",
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		const steering = this._queuedUserInputs("steering").map(({ text }) => text);
		const followUp = this._queuedUserInputs("followUp").map(({ text }) => text);
		this.agent.clearAllQueues();
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._queuedUserInputs("steering").length + this._queuedUserInputs("followUp").length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._queuedUserInputs("steering").map(({ text }) => text);
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._queuedUserInputs("followUp").map(({ text }) => text);
	}

	/** Admitted correction to display separately from editable queued messages. */
	getInFlightSteeringText(): string | undefined {
		const message = this.agent.getInFlightSteering();
		return message && contentText(message.content, "");
	}

	/** Recoverable steering input that still belongs to this session, not the editor queue. */
	getPendingSteeringRecovery(): SteeringRecovery[] {
		return this.agent.getQuarantinedInputs().map(({ id, message, disposition }) => ({
			id,
			text: contentText(message.content, ""),
			disposition,
		}));
	}

	/** Read the latest recoverable correction without consuming it or leaving the active branch. */
	getLatestSteeringRecovery(): SteeringRecovery | undefined {
		const pending = this.getPendingSteeringRecovery().at(-1);
		if (pending) return pending;
		for (const entry of this.sessionManager.getBranch().reverse()) {
			if (entry.type !== "custom" || entry.customType !== STEERING_RECOVERY_ENTRY) continue;
			const data = entry.data as Partial<SteeringRecovery> | null | undefined;
			if (
				typeof data?.id === "string" &&
				typeof data.text === "string" &&
				(data.disposition === "unknown" || data.disposition === "confirmed")
			) {
				return { id: data.id, text: data.text, disposition: data.disposition };
			}
		}
		return undefined;
	}

	/** Persist recovery in the original session before it can be replaced. Failed writes leave the input retained. */
	recordSteeringRecovery(): void {
		for (const recovery of this.getPendingSteeringRecovery()) {
			if (!this.sessionManager.isPersisted()) {
				throw new Error(
					"Cannot save live steering recovery in a nonpersistent session; the input remains available in this session.",
				);
			}
			let entryId: string;
			try {
				entryId = this.sessionManager.appendCustomEntry(STEERING_RECOVERY_ENTRY, recovery);
			} catch (error) {
				throw new Error("Could not save live steering recovery; the input remains available in this session.", {
					cause: error,
				});
			}
			this.agent.removeQuarantinedInput(recovery.id);
			const entry = this.sessionManager.getEntry(entryId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/** Resolve fresh input ownership at admission, not at provider completion. */
	submitInput(input: SessionInput): Promise<InputAdmissionResult> {
		try {
			this._extensionRunner.assertOutsideHandler("submitInput");
		} catch (error) {
			return Promise.resolve({
				disposition: "rejected",
				error: error instanceof Error ? error.message : String(error),
			});
		}
		if (this._isEmittingAgentSettled) {
			return Promise.resolve({
				disposition: "rejected",
				error: "Cannot submit awaitable input during settlement dispatch.",
			});
		}
		return new Promise((resolve) => {
			let admitted = false;
			const accepted = (disposition: PromptDisposition) => {
				admitted = true;
				resolve({ disposition });
			};
			const rejected = (error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				if (admitted) {
					this._extensionRunner.emitError({ extensionPath: "<runtime>", event: "submit_input", error: message });
				} else {
					resolve({ disposition: "rejected", error: message });
				}
			};
			const operation =
				input.kind === "raw"
					? this.prompt(input.text, {
							...input.options,
							source: input.options?.source ?? "extension",
							preflightResult: accepted,
							preflightCancelled: () => rejected("Input cancelled before acceptance."),
						})
					: this._sendPreparedInput(input, accepted);
			void operation.catch(rejected);
		});
	}

	private _notifyHandoffProgress(): void {
		for (const resolve of this._handoffProgressWaiters) resolve();
		this._handoffProgressWaiters.clear();
	}

	/** Stop the old run and transfer complete pending payloads to the caller. */
	handoff(requestId: string): Promise<SessionHandoff> {
		try {
			this._extensionRunner.assertOutsideHandler("handoff");
			const record = this._deferredInputContext.getStore();
			if (record?.processingActive && this._deferredSettledInputs.includes(record)) {
				throw new Error("Cannot hand off a session from its own deferred input preprocessing.");
			}
		} catch (error) {
			return Promise.reject(error);
		}
		if (this._outstandingHandoff) {
			if (this._outstandingHandoff.requestId === requestId) return this._outstandingHandoff.result;
			return Promise.reject(new Error("A different handoff request is already outstanding."));
		}
		const wasActive = !this.isIdle;
		this._admissionsFenced = true;
		this._handoffFlushError = undefined;
		this._cacheWarmer?.cancel(true);
		this._handoffInProgress = true;
		// Install the request before capture or any reentrant notification. Successful
		// capture is retained by this promise before queue/status observers are called.
		const result = Promise.resolve().then(() => this._finishHandoff(requestId, wasActive));
		const outstanding = { requestId, result };
		this._outstandingHandoff = outstanding;
		void result.then(
			() => {
				if (this._outstandingHandoff !== outstanding) return;
				this._setPauseState("paused");
				this._emitQueueUpdate();
			},
			() => {
				if (this._outstandingHandoff === outstanding) this._outstandingHandoff = undefined;
			},
		);
		this.requestPause();
		return result;
	}

	private async _finishHandoff(requestId: string, wasActive: boolean): Promise<SessionHandoff> {
		try {
			// A parked run is not idle. First wait for its complete tool boundary and
			// any compaction already admitted before the fence was installed.
			while (
				(this._isAgentRunActive && this._pauseState !== "paused") ||
				this.isCompacting ||
				this._manualCompactionStarting
			) {
				await new Promise<void>((resolve) => this._handoffProgressWaiters.add(resolve));
			}
			this._pauseCancellationGeneration++;
			if (this._isAgentRunActive) this._agentRunAbortRequested = true;
			this.abortRetry();
			if (this._isBeforeSettle) this._abortDuringBeforeSettle = true;
			this.agent.abort();
			// Release only the old loop's waiter, never provider admission.
			this._releasePauseWaiter();
			while (!this.isIdle || this._isEmittingAgentSettled || this._drainingSettledInputs) {
				await new Promise<void>((resolve) => this._handoffProgressWaiters.add(resolve));
			}
			// Records are not spliced into a local batch while preprocessing. Any
			// in-flight record finishes as handled, failed, or prepared pending work.
			for (const record of this._deferredSettledInputs) await record.processing;
			if (this._handoffFlushError) throw this._handoffFlushError.error;
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			this.recordSteeringRecovery();
			// Materialize before destructive extraction: a write failure leaves all
			// pending payloads owned by this session.
			this.sessionManager.ensurePersisted();
			const sessionFile = this.sessionFile;
			if (!sessionFile) throw new Error("Cannot hand off a session without a persisted session file.");
			const queues = this.agent.takeQueuedMessages();
			const nextTurn = this._pendingNextTurnMessages;
			this._pendingNextTurnMessages = [];
			const deferred = this._deferredSettledInputs.flatMap((record) => record.prepared ?? [record.input]);
			this._deferredSettledInputs.length = 0;
			return {
				requestId,
				sessionId: this.sessionId,
				sessionFile,
				leafId: this.sessionManager.getLeafId(),
				wasActive,
				queueModes: { steering: queues.steeringMode, followUp: queues.followUpMode },
				pending: {
					initial: queues.initial,
					steering: queues.steering,
					followUp: queues.followUp,
					nextTurn,
					deferred,
				},
			};
		} finally {
			this._handoffInProgress = false;
		}
	}

	/** Request a cooperative pause after the current complete turn. */
	requestPause(): void {
		if (this._pauseState !== "unpaused") return;
		this._setPauseState(this._isAgentRunActive ? "pausing" : "paused");
	}

	/** Resume work parked by requestPause(). */
	resume(): void {
		if (this._handoffInProgress) throw new Error("Cannot resume while handoff is in progress.");
		this._outstandingHandoff = undefined;
		if (this._admissionsFenced) this._cacheWarmer?.cancel();
		this._admissionsFenced = false;
		if (this._pauseState === "unpaused") return;
		this._setPauseState("unpaused");
		this._releasePauseWaiter();
	}

	private async _waitForPauseBoundary(signal?: AbortSignal, operationGeneration?: number): Promise<void> {
		while (this._pauseState !== "unpaused") {
			if (this._handoffInProgress && this._agentRunAbortRequested) return;
			if (
				signal?.aborted ||
				(operationGeneration !== undefined && operationGeneration !== this._pauseCancellationGeneration)
			)
				return;
			if (this._pauseState === "pausing") {
				this._setPauseState("paused");
			}
			const paused = this._waitForResume();
			if (!signal) {
				await paused;
				continue;
			}
			await new Promise<void>((resolve) => {
				const onAbort = () => {
					signal.removeEventListener("abort", onAbort);
					resolve();
				};
				signal.addEventListener("abort", onAbort, { once: true });
				if (signal.aborted) onAbort();
				void paused.then(() => {
					signal.removeEventListener("abort", onAbort);
					resolve();
				});
			});
		}
	}

	/** Wait for pause clearance without advancing an active turn's pause state. */
	private _waitForResume(): Promise<void> {
		if (this._pauseState === "unpaused") return Promise.resolve();
		if (!this._pauseWaitPromise) {
			this._pauseWaitPromise = new Promise((resolve) => {
				this._resolvePauseWait = resolve;
			});
		}
		return this._pauseWaitPromise;
	}

	private _releasePauseWaiter(): void {
		const resolve = this._resolvePauseWait;
		this._pauseWaitPromise = undefined;
		this._resolvePauseWait = undefined;
		resolve?.();
	}

	private _clearPause(cancelPendingWork = false): void {
		if (cancelPendingWork) {
			this._pauseCancellationGeneration++;
		}
		if (!this._handoffInProgress) this._setPauseState("unpaused");
		this._releasePauseWaiter();
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		this._clearPause(true);
		if (this._isAgentRunActive) {
			this._agentRunAbortRequested = true;
		}
		this.abortRetry();
		this.abortCompaction();
		this.abortBranchSummary();
		if (this._isBeforeSettle) this._abortDuringBeforeSettle = true;
		this.agent.abort();
		await this.waitForIdle();
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this.agent.state.model = model;
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		// Apply thinking level for the new model.
		// Per-model thinking level overrides take priority over the global default.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set");
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		const currentModel = this.model;
		const currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, scopedModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this.agent.state.model = next.model;
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		// Apply thinking level for the new model.
		// - Explicit scoped model thinking level overrides defaults
		// - Per-model thinking level overrides take priority over the global default
		// setThinkingLevel clamps to model capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		const currentModel = this.model;
		const currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, availableModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this.agent.state.model = nextModel;
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		// Apply thinking level for the new model.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/** Generate Pi's built-in compaction summary for manual and automatic compaction. */
	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
	): Promise<CompactionResult> {
		// Resolve the request only when Pi summarizes itself: routing may call models or fail.
		const request = await this._getSummarizationRequestAuth(model, signal);
		return compact(
			preparation,
			request.model,
			request.apiKey,
			request.headers,
			customInstructions,
			signal,
			request.thinkingLevel,
			this.agent.streamFunction,
			request.env,
			this.settingsManager.getRetrySettings(),
			this._summarizationRetryCallbacks({ source: "compaction", reason }),
			undefined, // sessionId
		);
	}

	private async _clearManualCompactionState(): Promise<void> {
		this._compactionAbortController = undefined;
		await this._drainPendingReload();
		this._resolveIdleWaitIfIdle();
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions. It is
	 * separate from automatic threshold/overflow compaction, which enters through
	 * `_checkCompaction()` and `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		if (this._admissionsFenced) this._throwIfPausedForWork();
		if (this._compactionAbortController !== undefined || this._manualCompactionStarting) {
			throw new Error("Compaction already in progress");
		}

		this._manualCompactionStarting = true;
		let abortController: AbortController;
		try {
			await this.abort();
			abortController = new AbortController();
			this._compactionAbortController = abortController;
		} catch (error) {
			this._manualCompactionStarting = false;
			throw error;
		}
		this._manualCompactionStarting = false;

		this._emit({ type: "compaction_start", reason: "manual" });
		let fromExtension = false;
		let cancelledByExtension = false;

		try {
			const model = this.model;
			if (!model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const settings = this.settingsManager.getCompactionSettings(model);
			const pathEntries = this.sessionManager.getBranch();

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions,
					reason: "manual",
					willRetry: false,
					signal: abortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				const result = await this._runDefaultCompaction(
					preparation,
					model,
					customInstructions,
					abortController.signal,
					"manual",
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
			}

			if (abortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason: "manual",
					willRetry: false,
				});
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			if (this._compactionAbortController === abortController) {
				await this._clearManualCompactionState();
			}
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = abortController.signal.aborted || cancelledByExtension;
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			if (this._compactionAbortController === abortController) {
				await this._clearManualCompactionState();
			}
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			await this._emitSessionCompactFailed({
				reason: "manual",
				errorMessage,
				aborted,
				willRetry: false,
				fromExtension,
			});
			throw error;
		} finally {
			if (this._compactionAbortController === abortController) {
				await this._clearManualCompactionState();
			}
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Dispatch automatic compaction after `agent_end` or before prompt submission.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    remove the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact but preserve the completed response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact without retrying the completed response.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @returns Whether the post-run loop should call `agent.continue()` for overflow recovery or queued messages
	 */
	private async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		if (assistantMessage.retryDisposition === "no-replay") return false;
		const settings = this.settingsManager.getCompactionSettings(this.model);
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model. Under a virtual selection, the
		// physical model that produced the message supplies the limits.
		const messageModel = this._modelForMessage(assistantMessage);
		const sameModel = messageModel !== undefined;
		const contextWindow = (messageModel ?? this.model)?.contextWindow ?? 0;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const currentProjection = this.sessionManager.buildSessionProjection();
		const assistantEntryId = this._findPersistedMessageEntryId(assistantMessage);
		const assistantIsProjected =
			assistantEntryId === undefined ||
			currentProjection.entries.some(
				(entry) =>
					entry.sourceEntry.id === assistantEntryId &&
					entry.messages.some((message) => message.role === "assistant"),
			);
		const branch = this.sessionManager.getBranch();
		const assistantIndex = assistantEntryId ? branch.findIndex((entry) => entry.id === assistantEntryId) : -1;
		const entriesAfterAssistant = assistantIndex >= 0 ? branch.slice(assistantIndex + 1) : [];
		const hasPostAssistantContextEdit = entriesAfterAssistant.some((entry) => entry.type === "context_edit");
		const latestAssistantEdit = entriesAfterAssistant
			.filter(
				(entry): entry is ContextEditEntry => entry.type === "context_edit" && entry.targetId === assistantEntryId,
			)
			.at(-1);
		const assistantRetainedForExplicitRecovery =
			assistantEntryId === undefined ||
			(!entriesAfterAssistant.some((entry) => entry.type === "compaction") &&
				latestAssistantEdit?.replacement !== null);
		const assistantUsageMatchesProjection = assistantIsProjected && !hasPostAssistantContextEdit;
		const explicitOverflow = assistantMessage.stopReason === "error" && isContextOverflow(assistantMessage);
		const contextOverflow =
			sameModel &&
			((explicitOverflow && assistantRetainedForExplicitRecovery) ||
				(assistantUsageMatchesProjection && isContextOverflow(assistantMessage, contextWindow)));
		const recoverableLength =
			sameModel && assistantIsProjected && isRecoverableLength(assistantMessage, messageModel.maxTokens);
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false);
			}

			if (this._overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason: "overflow",
					errorMessage,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				});
				return false;
			}

			// Persistently omit the selected final attempt before post-run recovery compaction.
			this._overflowRecoveryAttempted = true;
			this._omitRecoveryAttempt(assistantMessage);
			const retry = await this._runAutoCompaction("overflow", willRetry);
			if (retry) this._failedResponse = assistantMessage;
			return retry;
		}

		// Case 3: threshold compaction without retry.
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		const projection = currentProjection;
		const hasContextEdits = projection.entries.some((entry) => entry.sourceEntry.type === "context_edit");
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (hasContextEdits) {
			contextTokens = estimateProjectedContextTokens(projection, branch).tokens;
		} else if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			// Without provider usage, estimate.tokens is the pure message-size estimate.
			// Only usage-backed estimates need the stale pre-compaction check.
			if (estimate.lastUsageIndex !== null) {
				// Verify the usage source is post-compaction. Kept pre-compaction messages
				// have stale usage reflecting the old (larger) context and would falsely
				// trigger compaction right after one just finished.
				const usageMsg = messages[estimate.lastUsageIndex];
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (shouldCompact(contextTokens, contextWindow, settings)) {
			return await this._runAutoCompaction("threshold", false);
		}
		return false;
	}

	/**
	 * Execute threshold or overflow compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. Both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()`
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns Whether the post-run loop should call `agent.continue()`
	 */
	private async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		if (this._admissionsFenced) return false;
		const model = this.model;
		const operationGeneration = this._pauseCancellationGeneration;
		const settings = this.settingsManager.getCompactionSettings(model);
		let abortController: AbortController | undefined;
		let started = false;
		let fromExtension = false;
		let cancelledByExtension = false;

		try {
			if (!model) {
				return false;
			}

			const pathEntries = this.sessionManager.getBranch();
			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				return false;
			}

			if (operationGeneration !== this._pauseCancellationGeneration) return false;

			abortController = new AbortController();
			this._autoCompactionAbortController = abortController;
			started = true;
			this._emit({ type: "compaction_start", reason });
			abortController.signal.throwIfAborted();

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const extensionResult = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: abortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}
			abortController.signal.throwIfAborted();

			if (operationGeneration !== this._pauseCancellationGeneration) {
				this._emit({ type: "compaction_end", reason, result: undefined, aborted: true, willRetry: false });
				await this._emitSessionCompactFailed({
					reason,
					aborted: true,
					willRetry: false,
					fromExtension,
				});
				return false;
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by manual compaction.
				const compactResult = await this._runDefaultCompaction(
					preparation,
					model,
					undefined,
					abortController.signal,
					reason,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				usage = compactResult.usage;
				details = compactResult.details;
			}
			abortController.signal.throwIfAborted();

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry,
				});
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

			if (willRetry) return true;

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered.
			return this.agent.hasQueuedMessages();
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = abortController?.signal.aborted === true || cancelledByExtension;
			if (started) {
				const errorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${message}`
						: `Auto-compaction failed: ${message}`;
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason,
					errorMessage,
					aborted,
					willRetry: false,
					fromExtension,
				});
			}
			return false;
		} finally {
			if (this._autoCompactionAbortController === abortController) {
				this._autoCompactionAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._extensionsBound = true;
		this._applyExtensionBindings(this._extensionRunner);
		await this._extensionRunner.emit(this._sessionStartEvent);
		this._extensionRunner.reportUnhandledMcpServers();
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._rebuildSystemPrompt(this.getActiveToolNames());
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = isSyntheticPath(entry.extensionPath) ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (isSyntheticPath(extensionPath)) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions, {
			handoff: (requestId) => this.handoff(requestId),
			submitInput: (input) => this.submitInput(input),
		});

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					this.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				appendUsage: ({ kind, provider, model, usage, note }) => {
					const entry = this.sessionManager.appendUsage(kind, provider, model, usage, note);
					this._emit({ type: "entry_appended", entry });
				},
				getPauseState: () => this.pauseState,
				requestPause: () => this.requestPause(),
				resume: () => this.resume(),
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				getSettings: () => this.settingsManager.getSettings(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.agent.signal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				hasPendingMessages: () => this.agent.hasQueuedMessages(),
				hasPendingSteeringMessages: () => this.agent.hasQueuedMessages("steering"),
				getLatestSteeringRecovery: () => this.getLatestSteeringRecovery(),
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._currentBaseSystemPromptOptions(),
				resolveSkillCommand: (text) => this.resolveSkillCommand(text),
				isDirectToolCall: (toolCallId) => this.agent.state.pendingToolCalls.has(toolCallId),
				executeTool: (callerId, name, args, options, access) =>
					this._executeNestedToolCall(callerId, name, args, options, access),
				queueAssistantOutput: (toolCallId, message, finish, signal) =>
					this._queueAssistantOutput(toolCallId, message, finish, signal),
				getCallableTools: () => this._getCallableTools(),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
				registerVirtualModel: (definition) => {
					this._modelRuntime.registerVirtualModel(definition);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterVirtualModel: (provider, id) => {
					this._modelRuntime.unregisterVirtualModel(provider, id);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		// Tools that were already activated on registration. A tool whose exposure changes to
		// `direct` or `model-only` (for example from `hidden`) is activated like a new tool.
		const previousActivatedOnRegistration = new Set(
			[...this._toolRegistry.keys()].filter((name) => this._isActivatedOnRegistration(name)),
		);
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedTools = this._allowedTools;

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => this._isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => this._isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => this._isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${definition.name}`, {
						source: "builtin",
					}),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => this._isAllowedTool(name));

		if (allowedTools) {
			for (const toolName of this._toolRegistry.keys()) {
				// Naming or matching a tool activates it even when it is not active by default. MCP tools
				// kept registered without being named stay inactive.
				if (allowedTools(toolName) && this._isDeclarable(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				if (this._isActivatedOnRegistration(tool.name)) nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousActivatedOnRegistration.has(toolName) && this._isActivatedOnRegistration(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}
		// Pending tools that are registered now become active.
		nextActiveToolNames.push(...this._pendingToolNames);

		this._setActiveTools([...new Set(nextActiveToolNames)]);
	}

	/** Whether activating the tool declares it to the model. */
	private _isDeclarable(name: string): boolean {
		const exposure = this._getToolExposure(name);
		return exposure === "direct" || exposure === "model-only";
	}

	/** Whether registering the tool activates it, which declares it to the model. */
	private _isActivatedOnRegistration(name: string): boolean {
		return this._isDeclarable(name) && this._toolDefinitions.get(name)?.definition.defaultActive !== false;
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
					edit: { contextLines: this.settingsManager.getEditContextLines() },
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	/**
	 * Request a mode-owned reload at the next safe request boundary, or immediately when idle.
	 * Busy requests return after admission, not completion; awaiting completion from an
	 * extension hook would deadlock the run. Repeated pending/in-progress requests coalesce.
	 * The callback owns error reporting and mode-specific UI, and uses performReload for the admitted reload.
	 */
	async requestReload(reload: (performReload: AgentSession["reload"]) => Promise<void>): Promise<void> {
		if (this._pendingReload || this._reloadPromise) return;
		const idle = this.isIdle;
		this._pendingReload = () => reload((options) => this._reload(options));
		if (idle) await this._drainPendingReload();
	}

	private async _drainPendingReload(): Promise<boolean> {
		if (this._reloadPromise) {
			await this._reloadPromise;
			return true;
		}
		const reload = this._pendingReload;
		if (!reload) return false;
		this._pendingReload = undefined;
		// Start on a microtask so recursive requests see the in-progress owner.
		this._reloadPromise = Promise.resolve().then(reload);
		try {
			await this._reloadPromise;
			return true;
		} finally {
			this._reloadPromise = undefined;
			this._resolveIdleWaitIfIdle();
		}
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before reloading.");
		}
		await this._reload(options);
	}

	private async _reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		if (this.isCompacting) {
			throw new Error("Wait for compaction to finish before reloading.");
		}
		const oldRunner = this._extensionRunner;
		const previousBaseOptions = this._baseSystemPromptOptions;
		const previousRunOptions = this._runSystemPromptOptions;
		const previousFlagValues = oldRunner.getFlagValues();
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		oldRunner.invalidate();
		const getDefaultTools = () =>
			this._usesDefaultTools
				? applyToolModifiers(
						this.settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES,
						this._defaultToolModifiers,
					)
				: [];
		const previousDefaultTools = new Set(getDefaultTools());
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		// Activate tools newly added to defaultTools. Removed ones stay active, and tools disabled
		// during the session stay disabled unless the setting newly adds them.
		const addedDefaultTools = getDefaultTools().filter((name) => !previousDefaultTools.has(name));
		// Tools the new extensions register later, such as MCP tools, are pending until then.
		for (const name of this.getActiveToolNames()) this._pendingToolNames.add(name);
		this._restoredToolNames = new Set(this.getActiveToolNames());
		this._buildRuntime({
			activeToolNames: [...this.getActiveToolNames(), ...addedDefaultTools],
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});

		// Startup/discovery may register tools or add resources, rebuilding the base options.
		// Do not expose the old runtime's resource snapshot to the new startup handlers.
		this._runSystemPromptOptions = undefined;
		if (this._extensionsBound) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			this._extensionRunner.reportUnhandledMcpServers();
			await this.extendResourcesFromExtensions("reload");
		}

		if (previousRunOptions) {
			// Preserve deliberate before_agent_start edits, not unchanged resource snapshots.
			const overrides = Object.fromEntries(
				Object.entries(previousRunOptions).filter(
					([key, value]) =>
						!isDeepStrictEqual(value, previousBaseOptions[key as keyof NormalizedBuildSystemPromptOptions]),
				),
			) as Partial<NormalizedBuildSystemPromptOptions>;
			const rebaseMap = <T>(base: Record<string, T>, run: Record<string, T>, fresh: Record<string, T>) => {
				const result = { ...fresh };
				for (const key of new Set([...Object.keys(base), ...Object.keys(run)])) {
					if (isDeepStrictEqual(base[key], run[key])) continue;
					if (key in run) result[key] = run[key];
					else delete result[key];
				}
				return result;
			};
			this._runSystemPromptOptions = normalizeBuildSystemPromptOptions({
				...this._baseSystemPromptOptions,
				...overrides,
				selectedTools: this.getActiveToolNames(),
				toolSnippets: rebaseMap(
					previousBaseOptions.toolSnippets,
					previousRunOptions.toolSnippets,
					this._baseSystemPromptOptions.toolSnippets,
				),
				toolGuidelines: rebaseMap(
					previousBaseOptions.toolGuidelines,
					previousRunOptions.toolGuidelines,
					this._baseSystemPromptOptions.toolGuidelines,
				),
			});
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		if (this._stopAutomaticWork || message.retryDisposition === "no-replay") return false;
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	private _finishCancelledRetry(): void {
		this._finishFailedRetry("Retry cancelled");
	}

	private _finishFailedRetry(finalError: string): void {
		if (this._retryAttempt === 0) return;
		const attempt = this._retryAttempt;
		this._retryAttempt = 0;
		this._emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError,
		});
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns Whether to continue, settle, or stop waiting after retry cancellation
	 */
	private async _prepareRetry({ errorMessage, failedResponse, input }: RetryPlan): Promise<boolean | "cancelled"> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		this._retryAttempt++;

		if (this._retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			return false;
		}

		const delayMs = retryDelayMs(settings, this._retryAttempt);

		const controller = new AbortController();
		this._retryAbortController = controller;
		this._emit({
			type: "auto_retry_start",
			attempt: this._retryAttempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage,
		});

		try {
			try {
				await sleep(delayMs, controller.signal);
				await this._waitForPauseBoundary(controller.signal);
			} catch {
				this._finishCancelledRetry();
				return "cancelled";
			}
			if (controller.signal.aborted || this._agentRunAbortRequested) {
				this._finishCancelledRetry();
				return "cancelled";
			}
			if (failedResponse) this._omitRecoveryAttempt(failedResponse);
			if (input && !(await this._recordRetryInput(input, controller.signal))) {
				this._finishCancelledRetry();
				return "cancelled";
			}
			return true;
		} catch (error) {
			this._finishFailedRetry(error instanceof Error ? error.message : String(error));
			throw error;
		} finally {
			this._retryAbortController = undefined;
		}
	}

	private async _recordRetryInput(
		{ message, onRecorded }: NonNullable<RetryPlan["input"]>,
		signal: AbortSignal,
	): Promise<boolean> {
		const start = { type: "message_start", message } as const;
		const end = { type: "message_end", message } as const;
		await this._emitExtensionEvent(start);
		await this._emitExtensionEvent(end);
		if (signal.aborted || this._agentRunAbortRequested) return false;

		this._entryIdsByMessage.set(message, this.sessionManager.appendMessage(message));
		onRecorded();
		this._overflowRecoveryAttempted = false;
		this._refreshFinalizedContext();
		this._emit(start);
		this._emit(end);
		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 * @param options.onRecorded Receives the exact completed message after recording or queueing it.
	 * Deferred messages are not yet persisted when this observer runs.
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: {
			excludeFromContext?: boolean;
			id?: string;
			operations?: BashOperations;
			onRecorded?: (message: BashExecutionMessage) => void;
		},
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk: (delta) => {
						onChunk?.(delta);
						this._emit({ type: "bash_execution_update", id: options?.id, delta });
					},
					signal: abortController.signal,
				},
			);

			const message = this.recordBashResult(command, result, options);
			options?.onRecorded?.(message);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 * Returns the exact completed message, including when queued for deferred persistence.
	 */
	recordBashResult(
		command: string,
		result: BashResult,
		options?: { excludeFromContext?: boolean },
	): BashExecutionMessage {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			...(result.fullOutputError === undefined ? {} : { fullOutputError: result.fullOutputError }),
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			this.sessionManager.appendMessage(bashMessage);
			this._refreshFinalizedContext();
		}
		return bashMessage;
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		while (this._pendingBashMessages.length > 0) {
			const bashMessage = this._pendingBashMessages.shift()!;
			const oldLeaf = this.sessionManager.getLeafId();
			try {
				// Restore a rolled-back result without discarding the unattempted tail.
				this.sessionManager.appendMessage(bashMessage);
			} catch (error) {
				if (this.sessionManager.getLeafId() === oldLeaf) this._pendingBashMessages.unshift(bashMessage);
				else this._refreshFinalizedContext();
				if (this._handoffInProgress) this._handoffFlushError ??= { error };
				throw error;
			}
		}
		this._refreshFinalizedContext();
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		if (this._admissionsFenced) this._throwIfPausedForWork();
		if (this.isStreaming || this._promptPreflightCount > 0) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}
		if (this.isCompacting) {
			throw new Error(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
		}

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const { newLeafId, editorText } = resolveTreeNavigationTarget(targetEntry);

		// A selected user or custom message moves the leaf to its parent.
		if (targetId === this.sessionManager.getLeafId() && newLeafId === targetId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		// Save a correction retained after a failed write before changing its branch.
		this.recordSteeringRecovery();
		const oldLeafId = this.sessionManager.getLeafId();

		// A selected user or custom message leaves the context too, so it is summarized
		// with the rest of the branch up to the common ancestor with the new leaf.
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			newLeafId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		const abortController = new AbortController();
		this._branchSummaryAbortController = abortController;

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: abortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const signal = abortController.signal;
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					...(await this._getSummarizationRequestAuth(this.model!, signal)),
					signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update finalized context from the canonical session projection.
			this._refreshFinalizedContext();
			this._restoreToolsFromTranscript();

			// The selected context is installed; session_tree handlers may now prompt or navigate again.
			this._branchSummaryAbortController = undefined;
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			// A navigation started from session_tree owns the controller now; do not clear it.
			if (this._branchSummaryAbortController === abortController) {
				this._branchSummaryAbortController = undefined;
			}
			if (!this.isStreaming && !this.isCompacting) await this._drainPendingReload();
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();

		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type === "usage") {
				addUsageToTotals(usageTotals, entry.usage);
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.usage) {
					addUsageToTotals(usageTotals, message.usage);
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
				addUsageToTotals(usageTotals, assistantMsg.usage);
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this._limitsModel();
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const projection = this.sessionManager.buildSessionProjection();
		const branch = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branch);

		if (latestCompaction) {
			const projectedAssistants = new Set(
				projection.entries.flatMap((entry) =>
					entry.messages.some(
						(message) =>
							message.role === "assistant" &&
							message.stopReason !== "aborted" &&
							message.stopReason !== "error" &&
							calculateContextTokens(message.usage) > 0,
					)
						? [entry.sourceEntry.id]
						: [],
				),
			);
			const compactionIndex = branch.findIndex((entry) => entry.id === latestCompaction.id);
			const hasPostCompactionUsage = branch
				.slice(compactionIndex + 1)
				.some((entry) => projectedAssistants.has(entry.id));
			if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null };
		}

		const estimate = estimateProjectedContextTokens(projection, branch);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string, options: { themeName?: string } = {}): Promise<string> {
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolRenderers: (name) =>
				this._extensionRunner.resolveToolRenderers(name, () => this.getToolDefinition(name)),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		return exportSessionToJsonl(this.sessionManager, outputPath);
	}

	/**
	 * Ask the current model to describe what went wrong in this session for a bug report.
	 * Used when the user declines to share the transcript itself.
	 */
	async summarizeForBugReport(options: { hint?: string; signal: AbortSignal }): Promise<string> {
		const model = this.model;
		if (!model) {
			throw new Error("No model selected");
		}
		return generateBugReportSummary({
			...(await this._getSummarizationRequestAuth(model, options.signal)),
			messages: this.messages,
			hint: options.hint,
			signal: options.signal,
			streamFn: this.agent.streamFunction,
			retry: this.settingsManager.getRetrySettings(),
			sessionId: this.sessionId,
		});
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of the last assistant reply.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists or the last reply has no text
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip messages without text from a turn that did not end normally: aborted, failed or only
				// calling tools (#12119). A reply that ended normally stays the last reply even without text.
				if (msg.stopReason !== "stop" && !msg.content.some((c) => c.type === "text" && c.text.trim())) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
