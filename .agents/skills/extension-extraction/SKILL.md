---
name: extension-extraction
description: Pi-specific checks for deciding whether fork modifications belong in an extension. Use with architecture-design before proposing or implementing a fork-to-extension extraction, or when reconsidering one. Not for ordinary extension implementation after placement is settled or unrelated refactoring.
---

# Pi extension extraction

Use [architecture-design](~/.agents/skills/architecture-design/SKILL.md) to compare an extension with the direct patch and judge the maintenance cost.
Use these checks for the Pi APIs and loading behavior that affect that comparison.

## Distinguish native execution from sandbox reuse

An extension can delegate execution to a native tool while changing its registration or preparation metadata.
Calling `CodemodeSandbox` directly reuses the sandbox, not Pi's executor.
Identify which model integration, tool discovery, session storage, cancellation, worker admission, rendering, and worker/WASM delivery the extension would then have to supply.

When wrapping a native tool, inspect both its registered definition and `prepareLoadout`.
Preparation can replace descriptions or other metadata before the model sees them, so editing the initial definition alone may miss the actual customization point.
Retain native execution, grammar, exposure, and renderers unless the requested behavior requires changing them.

For Codemode, follow the native execution path and compare it with the library API:

- [Native factory](../../../packages/coding-agent/src/extensions/codemode/index.ts)
- [Tool definition](../../../packages/coding-agent/src/extensions/codemode/tool.ts)
- [Executor](../../../packages/coding-agent/src/extensions/codemode/execute.ts)
- [Sandbox exports](../../../packages/codemode/src/index.ts)

## Match the API to the required customization

**Output budgets need emission boundaries.** With a 10k-per-emission limit, two 6k-token `text()` calls retain 12k tokens in total; one 12k-token call must be clipped.
A grouped and clipped final result may no longer distinguish those cases or retain the original content for recovery.
The useful hook receives ordered, untruncated emissions before formatting and clipping; exporting every private executor helper is unnecessary.

If that hook is absent, compare the native budget patch with taking over Pi's execution integration and asset delivery.
Maintaining the hook only in this fork still leaves a fork patch plus an extension, rather than eliminating fork maintenance.

**Source-header parsing may need only preprocessing.** Check whether a wrapper can translate or remove its header before invoking native execution instead of proposing a new parser API.

**Project commands can reuse dispatch.** When `ExtensionAPI.registerCommand` and the public command context cover a handler's actual operations, the handler can move without recreating native command dispatch or lifecycle.
Confirm those operations are exposed before treating the command as extractable.

## Verify with the real dependency layout

Exercise the extension from its actual registration path and dependency layout while keeping agent state disposable.
For example, Bun can load an older local `pi-ai` from the real extension directory but the current Pi workspace package from a candidate without `node_modules`.
The same extension source and CLI bytes then execute against different APIs.
Check the resolved package and required APIs before treating that candidate as evidence that the configured bundle works.
