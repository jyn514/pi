---
name: extension-extraction
description: Pi-specific checks for deciding whether fork modifications belong in an extension. Use with architecture-design before proposing or implementing a fork-to-extension extraction, or when reconsidering one. Not for ordinary extension implementation after placement is settled or unrelated refactoring.
---

# Pi extension extraction

Use [architecture-design](~/.agents/skills/architecture-design/SKILL.md) to compare an extension with the direct patch and judge the maintenance cost.
This skill helps identify which Pi extension APIs can express the requested change.

## Find the relevant extension API

Start with the [extension guide](../../../packages/coding-agent/docs/extensions.md) and [API and context types](../../../packages/coding-agent/src/core/extensions/types.ts).

| Requested behavior | Public API to investigate |
| --- | --- |
| Commands, shortcuts, or CLI options | `registerCommand`, `registerShortcut`, `registerFlag` |
| Tools available to the model | `registerTool` and tool-definition callbacks |
| Agent, session, or tool-processing changes | `on` and the relevant event's payload and return contract |
| Interface customization | The relevant `ctx.ui` method or component factory |
| Model-provider integration | `registerProvider` and its configuration contract |

Check the supplied context and documented mode behavior against the operations and modes the modification must support.
For example, a command handler receives `ExtensionCommandContext`, while a `tool_call` handler receives `ExtensionContext`.
An event's timing and return contract determine whether it can observe, modify, or prevent the operation.

Package exports are a separate question from extension capabilities.
Importing a sandbox or TUI library may reuse a building block while leaving Pi's integration to the extension.
Distinguish that from delegating to Pi's existing execution or rendering path.

## Follow the requested behavior through that API

Use the applicable case, not every API family:

- **A project command:** if the handler's operations are exposed by the command context, it can move without recreating native dispatch or session management.
  Registering a command alone does not establish that the internals of an existing built-in command are reusable.
- **A project status display:** `ctx.ui.setStatus` can supply footer status text without modifying the native footer.
  A change to another part of Pi's rendering needs an API controlling that part; a nearby UI customization method is insufficient evidence.
- **Preventing a tool invocation:** `tool_call` can block execution; `tool_result` runs afterward and can modify the result.
  A result hook cannot satisfy a requirement to prevent the original action, even though both hooks concern the same tool.

If the available API cannot express the change, identify the missing operation, information, or timing.
Bring that concrete gap to the architecture comparison rather than assuming either a core patch or an extension must win.

## Validate an implemented candidate

When testing is authorized, exercise the extension through its actual registration path and dependency layout while keeping agent state disposable.
A scratch candidate without local `node_modules` can resolve different Pi packages from the configured extension, even with identical extension source and CLI bytes.
Verify the resolved packages and required APIs before treating that candidate as evidence that the configured integration works.
