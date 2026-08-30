import assert from "node:assert";
import { describe, it } from "node:test";
import { Editor } from "../src/components/editor.ts";
import { Input } from "../src/components/input.ts";
import { KeybindingsManager, TUI_KEYBINDINGS } from "../src/keybindings.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

describe("Ctrl+Home", () => {
	it("moves the editor cursor to the buffer start", () => {
		const editor = new Editor(new TuiMainScreen(new VirtualTerminal(80, 24)), defaultEditorTheme);
		editor.setText("first\nsecond\nthird");
		editor.handleInput("\x1b[1;5H");
		assert.deepStrictEqual(editor.getCursor(), { line: 0, col: 0 });
	});

	it("moves an input cursor to the start", () => {
		const input = new Input();
		input.setValue("value");
		input.handleInput("\x05"); // Ctrl+E
		input.handleInput("\x1b[1;5H");
		input.handleInput("x");
		assert.strictEqual(input.getValue(), "xvalue");
	});

	it("binds buffer start to Ctrl+Home and Super+Up", () => {
		const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
		assert.deepStrictEqual(keybindings.getKeys("tui.editor.cursorBufferStart"), ["ctrl+home", "super+up"]);
	});
});
