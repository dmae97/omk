import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { parseArgs, printHelp } from "../src/cli/args.ts";

describe("parseArgs", () => {
	describe("--version flag", () => {
		test("parses --version flag", () => {
			const result = parseArgs(["--version"]);
			expect(result.version).toBe(true);
		});

		test("parses -v shorthand", () => {
			const result = parseArgs(["-v"]);
			expect(result.version).toBe(true);
		});

		test("--version takes precedence over other args", () => {
			const result = parseArgs(["--version", "--help", "some message"]);
			expect(result.version).toBe(true);
			expect(result.help).toBe(true);
			expect(result.messages).toContain("some message");
		});
	});

	describe("--help flag", () => {
		test("parses --help flag", () => {
			const result = parseArgs(["--help"]);
			expect(result.help).toBe(true);
		});

		test("parses -h shorthand", () => {
			const result = parseArgs(["-h"]);
			expect(result.help).toBe(true);
		});

		test("lists every accepted thinking level", () => {
			const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

			printHelp();

			expect(log).toHaveBeenCalledWith(
				expect.stringContaining("Set thinking level: off, minimal, low, medium, high, xhigh, max, ultra"),
			);
			log.mockRestore();
		});

		test("lists the resource doctor command", () => {
			const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

			printHelp();

			expect(log).toHaveBeenCalledWith(expect.stringContaining("omk doctor resources [--json]"));
			log.mockRestore();
		});
	});

	describe("--print flag", () => {
		test("parses --print flag", () => {
			const result = parseArgs(["--print"]);
			expect(result.print).toBe(true);
		});

		test("parses -p shorthand", () => {
			const result = parseArgs(["-p"]);
			expect(result.print).toBe(true);
		});

		test("parses prompt after -p even when it starts with YAML frontmatter", () => {
			const prompt = "---\ntitle: hello\n---\nSay hi.";
			const result = parseArgs(["-p", prompt]);
			expect(result.print).toBe(true);
			expect(result.messages).toEqual([prompt]);
			expect(result.unknownFlags.size).toBe(0);
		});

		test("does not consume options after -p as prompts", () => {
			const result = parseArgs(["-p", "--provider", "openai", "Say hi."]);
			expect(result.print).toBe(true);
			expect(result.provider).toBe("openai");
			expect(result.messages).toEqual(["Say hi."]);
		});

		// Spec 028: prose may open with a dash. A benchmark instruction starting
		// with "- " used to abort the run with `Unknown option`.
		test.each([
			["a bullet", "- foo"],
			["long-flag-shaped prose", "--not-a-flag text"],
			["a multi-line bullet list", "- step one\n- step two"],
			["a tab-separated bullet", "-\tfoo"],
			["prose opening with a known long flag", "--model x"],
			["one-word front matter", "---draft"],
		])("takes %s after -p as the prompt", (_label, prompt) => {
			for (const flag of ["-p", "--print"]) {
				const result = parseArgs([flag, prompt]);
				expect(result.print).toBe(true);
				expect(result.messages).toEqual([prompt]);
				expect(result.diagnostics).toEqual([]);
				expect(result.unknownFlags.size).toBe(0);
			}
		});

		test("never takes a recognised short flag as the -p prompt", () => {
			const source = readFileSync(new URL("../src/cli/args.ts", import.meta.url), "utf8");
			const shortFlags = [...source.matchAll(/arg === "(-[a-z]+)"/g)].map((m) => m[1]);
			expect(shortFlags.length).toBeGreaterThan(10);
			for (const flag of shortFlags) {
				expect(parseArgs(["-p", flag, "x"]).messages).not.toContain(flag);
			}
		});

		test("keeps long-option tokens after -p as flags, extension flags included", () => {
			const result = parseArgs(["-p", "--verbose", "--ext-flag", "value", "--other=a b", "go"]);
			expect(result.verbose).toBe(true);
			expect(result.messages).toEqual(["go"]);
			expect([...result.unknownFlags]).toEqual([
				["ext-flag", "value"],
				["other", "a b"],
			]);
		});

		test("still reports genuinely unknown options and the bare - placeholder", () => {
			for (const args of [
				["-x", "-p", "hi"],
				["-p", "hi", "-foo"],
				["-p", "-x"],
				["-p", "-foo"],
				["-p", "-"],
			]) {
				const errors = parseArgs(args).diagnostics.filter((d) => d.type === "error");
				expect(errors.map((d) => d.message)).toEqual([expect.stringContaining("Unknown option")]);
			}
		});

		test("lets -- force a flag-shaped prompt after -p", () => {
			const result = parseArgs(["-p", "--", "--verbose"]);
			expect(result.verbose).toBeUndefined();
			expect(result.messages).toEqual(["--verbose"]);
		});

		test("keeps a leading --name=value token as a flag; -- passes it as text", () => {
			const prose = "--retries=3 is wrong, fix";
			expect(parseArgs(["-p", prose]).messages).toEqual([]);
			const forced = parseArgs(["-p", "--", prose]);
			expect(forced.messages).toEqual([prose]);
			expect(forced.unknownFlags.size).toBe(0);
		});

		test("lets -- force a one-word dash prompt after -p", () => {
			const result = parseArgs(["-p", "--", "-foo"]);
			expect(result.print).toBe(true);
			expect(result.messages).toEqual(["-foo"]);
			expect(result.diagnostics).toEqual([]);
		});
	});

	describe("--continue flag", () => {
		test("parses --continue flag", () => {
			const result = parseArgs(["--continue"]);
			expect(result.continue).toBe(true);
		});

		test("parses -c shorthand", () => {
			const result = parseArgs(["-c"]);
			expect(result.continue).toBe(true);
		});
	});

	describe("--resume flag", () => {
		test("parses --resume flag", () => {
			const result = parseArgs(["--resume"]);
			expect(result.resume).toBe(true);
		});

		test("parses -r shorthand", () => {
			const result = parseArgs(["-r"]);
			expect(result.resume).toBe(true);
		});
	});

	describe("flags with values", () => {
		test("parses --provider", () => {
			const result = parseArgs(["--provider", "openai"]);
			expect(result.provider).toBe("openai");
		});

		test("parses --model", () => {
			const result = parseArgs(["--model", "gpt-4o"]);
			expect(result.model).toBe("gpt-4o");
		});

		test("parses --api-key", () => {
			const result = parseArgs(["--api-key", "sk-test-key"]);
			expect(result.apiKey).toBe("sk-test-key");
		});

		test("parses --system-prompt", () => {
			const result = parseArgs(["--system-prompt", "You are a helpful assistant"]);
			expect(result.systemPrompt).toBe("You are a helpful assistant");
		});

		test("parses --append-system-prompt", () => {
			const result = parseArgs(["--append-system-prompt", "Additional context"]);
			expect(result.appendSystemPrompt).toEqual(["Additional context"]);
		});

		test("parses multiple --append-system-prompt flags", () => {
			const result = parseArgs(["--append-system-prompt", "Context A", "--append-system-prompt", "Context B"]);
			expect(result.appendSystemPrompt).toEqual(["Context A", "Context B"]);
		});

		test("parses --mode", () => {
			const result = parseArgs(["--mode", "json"]);
			expect(result.mode).toBe("json");
		});

		test("parses --mode rpc", () => {
			const result = parseArgs(["--mode", "rpc"]);
			expect(result.mode).toBe("rpc");
		});

		test("parses --session", () => {
			const result = parseArgs(["--session", "/path/to/session.jsonl"]);
			expect(result.session).toBe("/path/to/session.jsonl");
		});

		test("parses --session-id", () => {
			const result = parseArgs(["--session-id", "orchestrated-session"]);
			expect(result.sessionId).toBe("orchestrated-session");
		});

		test("parses --fork", () => {
			const result = parseArgs(["--fork", "1234abcd"]);
			expect(result.fork).toBe("1234abcd");
			expect(result.messages).toEqual([]);
		});

		test("parses --export", () => {
			const result = parseArgs(["--export", "session.jsonl"]);
			expect(result.export).toBe("session.jsonl");
		});

		test("parses --thinking", () => {
			const result = parseArgs(["--thinking", "high"]);
			expect(result.thinking).toBe("high");
		});

		test("parses --models as comma-separated list", () => {
			const result = parseArgs(["--models", "gpt-4o,claude-sonnet,gemini-pro"]);
			expect(result.models).toEqual(["gpt-4o", "claude-sonnet", "gemini-pro"]);
		});
	});

	describe("--name flag", () => {
		test("parses --name flag with value", () => {
			const result = parseArgs(["--name", "my-session"]);
			expect(result.name).toBe("my-session");
		});

		test("parses -n shorthand", () => {
			const result = parseArgs(["-n", "quick-session"]);
			expect(result.name).toBe("quick-session");
		});

		test("preserves empty values for main validation", () => {
			const result = parseArgs(["--name", ""]);
			expect(result.name).toBe("");
		});

		test("reports missing value", () => {
			const result = parseArgs(["--name"]);
			expect(result.diagnostics).toEqual([{ type: "error", message: "--name requires a value" }]);
		});

		test("works alongside other flags", () => {
			const result = parseArgs(["--name", "named-run", "--print", "--model", "gpt-4o", "hello"]);
			expect(result.name).toBe("named-run");
			expect(result.print).toBe(true);
			expect(result.model).toBe("gpt-4o");
			expect(result.messages).toEqual(["hello"]);
		});
	});

	describe("--no-session flag", () => {
		test("parses --no-session flag", () => {
			const result = parseArgs(["--no-session"]);
			expect(result.noSession).toBe(true);
		});
	});

	describe("--extension flag", () => {
		test("parses the explicit omk package manifest dialect", () => {
			for (const flags of [["--package-manifest-dialect", "omk"], ["--package-manifest-dialect=omk"]]) {
				expect(parseArgs(flags)).toMatchObject({ packageManifestDialect: "omk", diagnostics: [] });
				expect(parseArgs(flags).unknownFlags.size).toBe(0);
			}
		});

		test("parses the omk+pi dialect with a deprecation warning", () => {
			for (const flags of [["--package-manifest-dialect", "omk+pi"], ["--package-manifest-dialect=omk+pi"]]) {
				const result = parseArgs(flags);
				expect(result.packageManifestDialect).toBe("omk+pi");
				expect(result.unknownFlags.size).toBe(0);
				expect(result.diagnostics).toEqual([
					{
						type: "warning",
						message:
							'--package-manifest-dialect "omk+pi" is deprecated and will be removed in a future major release. Migrate legacy Pi imports to omk packages; diagnose with: omk package doctor <source> --package-manifest-dialect omk',
					},
				]);
			}
		});

		test("parses single --extension", () => {
			const result = parseArgs(["--extension", "./my-extension.ts"]);
			expect(result.extensions).toEqual(["./my-extension.ts"]);
		});

		test("parses -e shorthand", () => {
			const result = parseArgs(["-e", "./my-extension.ts"]);
			expect(result.extensions).toEqual(["./my-extension.ts"]);
		});

		test("parses multiple --extension flags", () => {
			const result = parseArgs(["--extension", "./ext1.ts", "-e", "./ext2.ts"]);
			expect(result.extensions).toEqual(["./ext1.ts", "./ext2.ts"]);
		});
	});

	describe("--no-extensions flag", () => {
		test("parses --no-extensions flag", () => {
			const result = parseArgs(["--no-extensions"]);
			expect(result.noExtensions).toBe(true);
		});

		test("parses --no-extensions with explicit -e flags", () => {
			const result = parseArgs(["--no-extensions", "-e", "foo.ts", "-e", "bar.ts"]);
			expect(result.noExtensions).toBe(true);
			expect(result.extensions).toEqual(["foo.ts", "bar.ts"]);
		});
	});

	describe("--skill flag", () => {
		test("parses single --skill", () => {
			const result = parseArgs(["--skill", "./skill-dir"]);
			expect(result.skills).toEqual(["./skill-dir"]);
		});

		test("parses multiple --skill flags", () => {
			const result = parseArgs(["--skill", "./skill-a", "--skill", "./skill-b"]);
			expect(result.skills).toEqual(["./skill-a", "./skill-b"]);
		});
	});

	describe("--prompt-template flag", () => {
		test("parses single --prompt-template", () => {
			const result = parseArgs(["--prompt-template", "./prompts"]);
			expect(result.promptTemplates).toEqual(["./prompts"]);
		});

		test("parses multiple --prompt-template flags", () => {
			const result = parseArgs(["--prompt-template", "./one", "--prompt-template", "./two"]);
			expect(result.promptTemplates).toEqual(["./one", "./two"]);
		});
	});

	describe("--theme flag", () => {
		test("parses single --theme", () => {
			const result = parseArgs(["--theme", "./theme.json"]);
			expect(result.themes).toEqual(["./theme.json"]);
		});

		test("parses multiple --theme flags", () => {
			const result = parseArgs(["--theme", "./dark.json", "--theme", "./light.json"]);
			expect(result.themes).toEqual(["./dark.json", "./light.json"]);
		});
	});

	describe("--no-skills flag", () => {
		test("parses --no-skills flag", () => {
			const result = parseArgs(["--no-skills"]);
			expect(result.noSkills).toBe(true);
		});
	});

	describe("--no-prompt-templates flag", () => {
		test("parses --no-prompt-templates flag", () => {
			const result = parseArgs(["--no-prompt-templates"]);
			expect(result.noPromptTemplates).toBe(true);
		});
	});

	describe("--no-themes flag", () => {
		test("parses --no-themes flag", () => {
			const result = parseArgs(["--no-themes"]);
			expect(result.noThemes).toBe(true);
		});
	});

	describe("--no-context-files flag", () => {
		test("parses --no-context-files flag", () => {
			const result = parseArgs(["--no-context-files"]);
			expect(result.noContextFiles).toBe(true);
		});

		test("parses -nc shorthand", () => {
			const result = parseArgs(["-nc"]);
			expect(result.noContextFiles).toBe(true);
		});
	});

	describe("--verbose flag", () => {
		test("parses --verbose flag", () => {
			const result = parseArgs(["--verbose"]);
			expect(result.verbose).toBe(true);
		});
	});

	describe("--offline flag", () => {
		test("parses --offline flag", () => {
			const result = parseArgs(["--offline"]);
			expect(result.offline).toBe(true);
		});
	});

	describe("tool flags", () => {
		test("parses --no-tools flag", () => {
			const result = parseArgs(["--no-tools"]);
			expect(result.noTools).toBe(true);
		});

		test("parses -nt shorthand", () => {
			const result = parseArgs(["-nt"]);
			expect(result.noTools).toBe(true);
		});

		test("parses --no-builtin-tools flag", () => {
			const result = parseArgs(["--no-builtin-tools"]);
			expect(result.noBuiltinTools).toBe(true);
		});

		test("parses -nbt shorthand", () => {
			const result = parseArgs(["-nbt"]);
			expect(result.noBuiltinTools).toBe(true);
		});

		test("parses --tools flag", () => {
			const result = parseArgs(["--tools", "read,bash"]);
			expect(result.tools).toEqual(["read", "bash"]);
		});

		test("parses -t shorthand", () => {
			const result = parseArgs(["-t", "read,bash"]);
			expect(result.tools).toEqual(["read", "bash"]);
		});

		test("parses --exclude-tools flag", () => {
			const result = parseArgs(["--exclude-tools", "read,bash"]);
			expect(result.excludeTools).toEqual(["read", "bash"]);
		});

		test("parses -xt shorthand", () => {
			const result = parseArgs(["-xt", "read,bash"]);
			expect(result.excludeTools).toEqual(["read", "bash"]);
		});

		test("parses --no-tools with explicit --tools flags", () => {
			const result = parseArgs(["--no-tools", "--tools", "read,bash"]);
			expect(result.noTools).toBe(true);
			expect(result.tools).toEqual(["read", "bash"]);
		});

		test("parses --no-builtin-tools with explicit --tools flags", () => {
			const result = parseArgs(["--no-builtin-tools", "--tools", "read,bash"]);
			expect(result.noBuiltinTools).toBe(true);
			expect(result.tools).toEqual(["read", "bash"]);
		});
	});

	describe("messages and file args", () => {
		test("parses plain text messages", () => {
			const result = parseArgs(["hello", "world"]);
			expect(result.messages).toEqual(["hello", "world"]);
		});

		test("parses @file arguments", () => {
			const result = parseArgs(["@README.md", "@src/main.ts"]);
			expect(result.fileArgs).toEqual(["README.md", "src/main.ts"]);
		});

		test("parses mixed messages and file args", () => {
			const result = parseArgs(["@file.txt", "explain this", "@image.png"]);
			expect(result.fileArgs).toEqual(["file.txt", "image.png"]);
			expect(result.messages).toEqual(["explain this"]);
		});

		test("captures unknown long flags with string values", () => {
			const result = parseArgs(["--unknown-flag", "message"]);
			expect(result.messages).toEqual([]);
			expect(result.unknownFlags.get("unknown-flag")).toBe("message");
		});

		test("captures unknown boolean long flags", () => {
			const result = parseArgs(["--unknown-flag"]);
			expect(result.unknownFlags.get("unknown-flag")).toBe(true);
		});

		test("captures unknown long flags with equals syntax", () => {
			const result = parseArgs(["--unknown-flag=value"]);
			expect(result.unknownFlags.get("unknown-flag")).toBe("value");
		});
	});

	describe("complex combinations", () => {
		test("parses multiple flags together", () => {
			const result = parseArgs([
				"--provider",
				"anthropic",
				"--model",
				"claude-sonnet",
				"--print",
				"--thinking",
				"high",
				"@prompt.md",
				"Do the task",
			]);
			expect(result.provider).toBe("anthropic");
			expect(result.model).toBe("claude-sonnet");
			expect(result.print).toBe(true);
			expect(result.thinking).toBe("high");
			expect(result.fileArgs).toEqual(["prompt.md"]);
			expect(result.messages).toEqual(["Do the task"]);
		});
	});
	describe("end-of-options terminator", () => {
		// A prompt is ordinary text, and ordinary text can begin with a dash — a
		// bullet list, a diff line, a task description quoting a CLI flag. Without
		// a way to say "stop parsing options", such a prompt is unreachable: it
		// either lands in unknownFlags or aborts the run with `Unknown option`.
		// A real Terminal-Bench task was lost this way, its instruction starting
		// with "  - Reconstruct the original model architecture ...".
		test("treats a dash-leading argument after -- as a message", () => {
			const result = parseArgs(["--print", "--", "- Reconstruct the model architecture"]);
			expect(result.messages).toEqual(["- Reconstruct the model architecture"]);
			expect(result.diagnostics).toEqual([]);
		});

		test("keeps parsing flags before the terminator", () => {
			const result = parseArgs(["--provider", "anthropic", "--", "-p is a flag, here it is text"]);
			expect(result.provider).toBe("anthropic");
			expect(result.messages).toEqual(["-p is a flag, here it is text"]);
		});

		test("stops interpreting known flags after the terminator", () => {
			const result = parseArgs(["--", "--verbose"]);
			expect(result.verbose).toBeUndefined();
			expect(result.messages).toEqual(["--verbose"]);
		});

		test("collects every remaining argument, terminator included", () => {
			const result = parseArgs(["--", "first", "--second", "--"]);
			expect(result.messages).toEqual(["first", "--second", "--"]);
		});

		test("records no diagnostics for text that would otherwise be an unknown option", () => {
			const result = parseArgs(["--", "-x"]);
			expect(result.diagnostics).toEqual([]);
			expect(result.unknownFlags.size).toBe(0);
		});

		test("still reports an unknown option before the terminator", () => {
			const result = parseArgs(["-x", "--", "text"]);
			expect(result.diagnostics.some((d) => d.type === "error")).toBe(true);
			expect(result.messages).toEqual(["text"]);
		});

		test("treats a bare -- with nothing after it as no message", () => {
			const result = parseArgs(["--print", "--"]);
			expect(result.print).toBe(true);
			expect(result.messages).toEqual([]);
		});

		test("does not consume the terminator as the --print inline message", () => {
			const result = parseArgs(["--print", "--", "the prompt"]);
			expect(result.print).toBe(true);
			expect(result.messages).toEqual(["the prompt"]);
		});
	});
});
