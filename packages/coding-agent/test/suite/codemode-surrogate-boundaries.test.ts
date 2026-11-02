import { readFileSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import type { CodemodeToolDetails } from "../../src/extensions/codemode/tool.ts";
import { createHarness, getToolResult, type Harness } from "./harness.ts";

describe("codemode output truncation at surrogate boundaries", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it.each([
		["per-call", { max_call_output_tokens: 1 }, " for text 1"],
		["combined", { max_call_output_tokens: 100, max_combined_output_tokens: 1 }, ""],
	])("keeps valid text when the %s limit splits both emoji", async (_stage, options, label) => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [createCodemodeExtension()],
		});
		harnesses.push(harness);
		const original = "A😀middle😀Z";
		const code = `// @options: ${JSON.stringify(options)}\ntext(${JSON.stringify(original)});`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		const result = getToolResult(harness, "codemode");
		const output = result.content
			.filter((item) => item.type === "text")
			.map((item) => item.text)
			.join("\n");
		expect(output).toContain(`Warning: truncated output${label}`);
		expect(output).toContain("A…2 tokens truncated…Z");
		expect(output.isWellFormed()).toBe(true);
		const path = (result.details as unknown as CodemodeToolDetails).fullOutputPath;
		expect(path).toBeDefined();
		expect(readFileSync(path!, "utf8")).toBe(original);
	});
});
