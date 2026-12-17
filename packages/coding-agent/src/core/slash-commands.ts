import { APP_NAME } from "../config.ts";
import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export interface BuiltinSlashCommand {
	name: string;
	description: string;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{ name: "settings", description: "Open settings menu" },
	{ name: "skills", description: "Browse skills by name or description and insert into the draft" },
	{ name: "attach", description: "Attach images: add <paths>, paste, list, remove [n], clear" },
	{ name: "open", description: "Open a local image or folder with its desktop viewer (Tab completes paths)" },
	{
		name: "files",
		description: "Files sidebar & mouse (on|off|collapse|toggle|mouse on|mouse off|help|<query>)",
	},
	{
		name: "todos",
		description: "Hide or show TODO checklist (hide|show|toggle; Alt+T or click Todos button)",
	},
	{
		name: "think",
		description: "Select thinking level (auto routes per task through v4)",
	},
	{ name: "model", description: "Select model (opens selector UI, then thinking selector)" },
	{ name: "scoped-models", description: "Enable/disable models for Ctrl+P cycling" },
	{ name: "export", description: "Export session (HTML default, or specify path: .html/.jsonl)" },
	{ name: "import", description: "Import and resume a session from a JSONL file" },
	{ name: "share", description: "Share session as a secret GitHub gist" },
	{ name: "copy", description: "Copy last agent message (or /copy select for scrollable body copy)" },
	{ name: "name", description: "Set session display name" },
	{ name: "session", description: "Show session info and stats" },
	{ name: "resource", description: "Show resource pressure and effective concurrency (probe|policy)" },
	{ name: "debug", description: "Preview local runtime diagnostics; save a metadata-only report with /debug save" },
	{ name: "changelog", description: "Show changelog entries" },
	{ name: "star", description: "Open the OMK GitHub repository" },
	{ name: "hotkeys", description: "Show all keyboard shortcuts" },
	{ name: "fork", description: "Create a new fork from a previous user message" },
	{ name: "clone", description: "Duplicate the current session at the current position" },
	{ name: "tree", description: "Navigate session tree (switch branches)" },
	{ name: "login", description: "Configure provider authentication" },
	{ name: "logout", description: "Remove provider authentication" },
	{ name: "jev", description: "TypeSafe (Jev) key: set, status, clear" },
	{ name: "rnode", description: "Observe a verified run in the control pane: <runId> [--state-dir DIR], off" },
	{ name: "new", description: "Start a new session" },
	{ name: "compact", description: "Manually compact the session context" },
	{ name: "resume", description: "Resume a different session" },
	{ name: "reload", description: "Reload keybindings, extensions, skills, prompts, and themes" },
	{ name: "quit", description: `Quit ${APP_NAME}` },
];
