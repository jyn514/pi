import fs, { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createReadTool, type ReadOperations } from "../src/core/tools/read.ts";
import { truncateHead } from "../src/core/tools/truncate.ts";

const directory = mkdtempSync(join(tmpdir(), "pi-read-upstream-"));

afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
});

describe("upstream read streaming regressions", () => {
	it("reads a growing local file only up to its size when opened", async () => {
		const path = join(directory, "growing.txt");
		writeFileSync(path, `head\n${"x".repeat(200_000)}`);
		const write = StringDecoder.prototype.write;
		let appended = false;
		vi.spyOn(StringDecoder.prototype, "write").mockImplementation(function (this: StringDecoder, bytes) {
			if (!appended) {
				appended = true;
				appendFileSync(path, "\nadded");
			}
			return write.call(this, bytes);
		});
		const result = await createReadTool(directory).execute("growing", { path, limit: 1 });
		expect(appended).toBe(true);
		expect(result.content[0]).toEqual({
			type: "text",
			text: "head\n\n[1 more lines in file. Use offset=2 to continue.]",
		});
	});

	// #11956
	it("rejects an abort during open without a later uncaught stream error", async () => {
		const path = join(directory, "abort-open.txt");
		writeFileSync(path, "line\n");
		const controller = new AbortController();
		const open = fs.promises.open;
		let abortedDuringOpen = false;
		vi.spyOn(fs.promises, "open").mockImplementation((...args) => {
			if (args[0] === path && args[1] === "r") {
				abortedDuringOpen = true;
				controller.abort();
			}
			return open(...args);
		});
		syncBuiltinESMExports();
		const uncaught: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", onUncaught);
		try {
			await expect(createReadTool(directory).execute("abort-open", { path }, controller.signal)).rejects.toThrow(
				"Operation aborted",
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(abortedDuringOpen).toBe(true);
			expect(uncaught).toEqual([]);
		} finally {
			process.off("uncaughtException", onUncaught);
		}
	});

	it("stops decoding a local file when aborted mid-read", async () => {
		const path = join(directory, "abort-mid-read.txt");
		writeFileSync(path, "x".repeat(1024 * 1024));
		const controller = new AbortController();
		const write = StringDecoder.prototype.write;
		let chunks = 0;
		vi.spyOn(StringDecoder.prototype, "write").mockImplementation(function (this: StringDecoder, bytes) {
			chunks++;
			controller.abort();
			return write.call(this, bytes);
		});
		await expect(createReadTool(directory).execute("abort-mid-read", { path }, controller.signal)).rejects.toThrow(
			"Operation aborted",
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(chunks).toBe(1);
	});

	it("uses a createReadStream adapter and forwards its signal", async () => {
		const path = join(directory, "virtual.txt");
		const controller = new AbortController();
		const readFile = vi.fn(async () => {
			throw new Error("Unexpected buffered read");
		});
		const createReadStream = vi.fn(async function* (_path: string, _options: { signal?: AbortSignal }) {
			yield Buffer.from("first\né");
			yield Buffer.from("\nthird");
		});
		const operations: ReadOperations = { access: async () => {}, readFile, createReadStream };
		const result = await createReadTool(directory, { operations }).execute(
			"adapter",
			{ path, limit: 2 },
			controller.signal,
		);
		expect(result.content[0]).toEqual({
			type: "text",
			text: "first\né\n\n[1 more lines in file. Use offset=3 to continue.]",
		});
		expect(createReadStream).toHaveBeenCalledExactlyOnceWith(path, { signal: controller.signal });
		expect(readFile).not.toHaveBeenCalled();
	});

	it("preserves serialized truncation details key order", async () => {
		const text = Array.from({ length: 2001 }, (_, index) => `line ${index}`).join("\n");
		const operations: ReadOperations = {
			access: async () => {},
			readFile: async () => {
				throw new Error("Unexpected buffered read");
			},
			async *createReadStream() {
				yield Buffer.from(text);
			},
		};
		const result = await createReadTool(directory, { operations }).execute("details", {
			path: join(directory, "virtual.txt"),
		});
		expect(JSON.stringify(result.details)).toBe(JSON.stringify({ truncation: truncateHead(text) }));
	});
});

afterAll(() => rmSync(directory, { recursive: true, force: true }));
