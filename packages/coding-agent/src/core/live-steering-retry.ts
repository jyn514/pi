import type { Agent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai/compat";

/** Work the session commits only after its normal retry policy admits another attempt. */
export interface RetryPlan {
	errorMessage: string;
	failedResponse?: AssistantMessage;
	input?: {
		message: UserMessage;
		/** Release the retained occurrence after the transcript append succeeds. */
		onRecorded: () => void;
	};
}

/** During agent_end, plan a fresh request with the exact correction the agent retained. */
export function planLiveSteeringRetry(
	agent: Pick<Agent, "getSteeringRetryInput" | "removeQuarantinedInput">,
	lastResponse: AssistantMessage | undefined,
): RetryPlan | undefined {
	const retry = agent.getSteeringRetryInput();
	if (!retry) return undefined;
	const { input, failure } = retry;
	return {
		errorMessage: failure.errorMessage,
		// An interrupted handoff can follow a successful response and committed tool calls.
		failedResponse: failure.kind === "interrupted-response" ? lastResponse : undefined,
		input: { message: input.message, onRecorded: () => agent.removeQuarantinedInput(input.id) },
	};
}
