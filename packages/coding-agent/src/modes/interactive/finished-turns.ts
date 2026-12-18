import type { TranscriptUnit } from "./transcript-history.ts";

export interface FinishedTurn {
	prompt: TranscriptUnit;
	final: TranscriptUnit;
	work: readonly TranscriptUnit[];
	label: string;
}

type ToolUnit = Extract<TranscriptUnit, { kind: "tool" }>;

/** Select completed non-historical work that can be folded, leaving failed tools out of the fold. */
export function collectFinishedTurns(units: readonly TranscriptUnit[]): FinishedTurn[] {
	const turns: FinishedTurn[] = [];
	let start: Extract<TranscriptUnit, { kind: "message" }> | undefined;
	let work: TranscriptUnit[] = [];
	let tools: ToolUnit[] = [];
	let interrupted = false;

	for (const unit of units) {
		if (unit.historical) {
			start = undefined;
			continue;
		}
		if (unit.kind === "message" && unit.message.role === "user") {
			start = unit;
			work = [];
			tools = [];
			interrupted = false;
			continue;
		}
		if (!start) continue;
		if (unit.kind === "tool") {
			const result = unit.result;
			if (unit.message.stopReason !== "toolUse" || !result) {
				interrupted = true;
			} else if (
				!unit.failed &&
				!result.isError &&
				!result.nestedCalls?.calls.some((call) => call.status !== "ok")
			) {
				work.push(unit);
				tools.push(unit);
			}
			continue;
		}
		if (unit.kind !== "message" || unit.message.role !== "assistant") continue;
		const message = unit.message;
		interrupted ||= unit.failed || (message.stopReason !== "stop" && message.stopReason !== "toolUse");
		const hasTool = message.content.some((part) => part.type === "toolCall");
		const hasAnswer = message.content.some((part) => part.type === "text" && part.text.trim());
		if (message.stopReason === "stop" && !hasTool && hasAnswer) {
			if (!interrupted && tools.length > 0) {
				turns.push({ prompt: start, final: unit, work, label: turnLabel(start, unit, tools) });
			}
			start = undefined;
		} else {
			work.push(unit);
		}
	}
	return turns;
}

function turnLabel(
	start: Extract<TranscriptUnit, { kind: "message" }>,
	final: TranscriptUnit,
	tools: ToolUnit[],
): string {
	const counts = { reads: 0, commands: 0, edits: 0, other: 0 };
	function count(name: string): void {
		switch (name) {
			case "read":
				counts.reads++;
				break;
			case "bash":
				counts.commands++;
				break;
			case "edit":
			case "write":
				counts.edits++;
				break;
			default:
				counts.other++;
		}
	}
	for (const tool of tools) {
		const nested = tool.result?.nestedCalls;
		if (tool.call.name === "codemode" && nested?.complete && nested.calls.length > 0) {
			for (const call of nested.calls) count(call.name);
		} else {
			count(tool.call.name);
		}
	}
	const pieces: string[] = [];
	// The prompt entry is recorded when the run admits it, not when it was queued in the editor.
	const elapsed = Date.parse(final.entry.timestamp) - Date.parse(start.entry.timestamp);
	if (Number.isFinite(elapsed) && elapsed >= 0) {
		const seconds = Math.floor(elapsed / 1000);
		const hours = Math.floor(seconds / 3600);
		const minutes = Math.floor((seconds % 3600) / 60);
		const remainder = seconds % 60;
		const duration = seconds ? `${hours ? `${hours}h ` : ""}${minutes ? `${minutes}m ` : ""}${remainder}s` : "<1s";
		pieces.push(`Worked for ${duration}`);
	} else {
		pieces.push("Worked");
	}
	if (counts.reads) pieces.push(`${counts.reads} ${counts.reads === 1 ? "read" : "reads"}`);
	if (counts.commands) pieces.push(`${counts.commands} ${counts.commands === 1 ? "command" : "commands"}`);
	if (counts.edits) pieces.push(`${counts.edits} file ${counts.edits === 1 ? "edit" : "edits"}`);
	if (counts.other) pieces.push(`${counts.other} ${counts.other === 1 ? "tool call" : "tool calls"}`);
	return pieces.join(" · ");
}
