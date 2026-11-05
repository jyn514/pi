#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readBuildCommit } from "../packages/coding-agent/src/utils/build-commit.ts";

const { values } = parseArgs({
	options: { outfile: { type: "string" }, target: { type: "string" } },
});
if (!values.outfile) throw new Error("Usage: node scripts/build-coding-agent-binary.mjs --outfile <path> [--target <bun-target>]");

const packageDir = fileURLToPath(new URL("../packages/coding-agent", import.meta.url));
const commit = readBuildCommit(packageDir) ?? "";

const result = spawnSync("bun", [
	"build", "--compile", "--bytecode",
	// CommonJS bytecode cannot preserve import.meta.resolve in extension aliases.
	"--format=esm",
	// Project preload scripts must not run before Pi starts (#7684).
	"--no-compile-autoload-bunfig",
	// Project env files must not leak into Pi's environment (#10473).
	"--no-compile-autoload-dotenv",
	// Extension dependencies resolve through package.json main/exports (#12012).
	"--compile-autoload-package-json",
	"--define", "PI_BUNDLED_BUN=true",
	"--define", `PI_BUILD_COMMIT=${JSON.stringify(commit)}`,
	...(values.target ? ["--target", values.target] : []),
	"./dist/bun/cli.js",
	// Workers must be explicit entrypoints to be embedded in the executable.
	"./src/utils/image-resize-worker.ts",
	"./src/extensions/codemode/worker.ts",
	"--outfile", resolve(values.outfile),
], {
	cwd: packageDir,
	encoding: "utf8",
	maxBuffer: 16 * 1024 * 1024,
	stdio: ["inherit", "pipe", "pipe"],
});
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");
if (result.error) throw result.error;
// Bun 1.3.14 can report bytecode failure and still exit successfully.
process.exitCode = result.status !== 0
	? (result.status ?? 1)
	: /Failed to generate bytecode/i.test(`${result.stdout}\n${result.stderr}`) ? 1 : 0;
