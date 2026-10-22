import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { editInExternalEditor } from "../src/modes/interactive/external-editor.ts";

it("runs without using or writing to Pi's terminal when configured", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-external-editor-test-"));
	const fixture = fileURLToPath(new URL("./fixtures/fake-external-editor.mjs", import.meta.url));
	const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	try {
		const result = await editInExternalEditor({
			command: `${process.execPath} ${fixture} ${join(directory, "capture.json")}`,
			content: "original",
			usesTerminal: false,
		});
		expect(result).toEqual({ status: "complete", content: "edited" });
		expect(stdoutWrite).not.toHaveBeenCalled();
	} finally {
		stdoutWrite.mockRestore();
		rmSync(directory, { recursive: true, force: true });
	}
});
