import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createDefaultBashSandboxPreflight,
	createWorkspaceSandboxPolicy,
	resolveBashSandboxMode,
} from "../src/core/sandbox/default-policy.ts";
import { resolveSandboxPath } from "../src/core/sandbox/path-resolver.ts";
import { decidePathAccess, type SandboxBackendStatus } from "../src/core/sandbox/policy.ts";
import { buildSandboxedSpawnRequest } from "../src/core/sandbox/spawn.ts";
import { type BashSandboxPreflight, createLocalBashOperations } from "../src/core/tools/bash.ts";

const linuxBackend: SandboxBackendStatus = { platform: "linux", backendAvailable: true };
const linuxNoBackend: SandboxBackendStatus = { platform: "linux", backendAvailable: false };
const macosBackend: SandboxBackendStatus = { platform: "macos", backendAvailable: true };

describe("resolveBashSandboxMode", () => {
	it("defaults to enforce when unset or invalid", () => {
		expect(resolveBashSandboxMode({})).toBe("enforce");
		expect(resolveBashSandboxMode({ OMK_BASH_SANDBOX: undefined })).toBe("enforce");
		expect(resolveBashSandboxMode({ OMK_BASH_SANDBOX: "unexpected" })).toBe("enforce");
	});

	it("uses unwrapped audit mode only when explicitly requested", () => {
		expect(resolveBashSandboxMode({ OMK_BASH_SANDBOX: "audit" })).toBe("audit");
	});

	it("opts out on 0/off/false", () => {
		expect(resolveBashSandboxMode({ OMK_BASH_SANDBOX: "0" })).toBe("off");
		expect(resolveBashSandboxMode({ OMK_BASH_SANDBOX: "off" })).toBe("off");
		expect(resolveBashSandboxMode({ OMK_BASH_SANDBOX: "false" })).toBe("off");
	});

	it("activates enforce on 1/enforce", () => {
		expect(resolveBashSandboxMode({ OMK_BASH_SANDBOX: "1" })).toBe("enforce");
		expect(resolveBashSandboxMode({ OMK_BASH_SANDBOX: "enforce" })).toBe("enforce");
	});
});

describe("createDefaultBashSandboxPreflight", () => {
	it("returns no preflight when the mode is off", () => {
		expect(createDefaultBashSandboxPreflight("/work", "off", linuxBackend)).toBeUndefined();
	});

	it("enforces the network-disabled workspace policy with the detected backend", () => {
		const preflight = createDefaultBashSandboxPreflight("/work", "enforce", linuxBackend);
		expect(preflight?.policy).toEqual(createWorkspaceSandboxPolicy("/work", "enforce"));
		expect(preflight?.policy.network.mode).toBe("none");
		expect(preflight?.backend).toBe(linuxBackend);
	});

	it("keeps audit spawns unwrapped by reporting the backend unavailable", () => {
		const preflight = createDefaultBashSandboxPreflight("/work", "audit", macosBackend);
		expect(preflight?.policy.mode).toBe("audit");
		expect(preflight?.backend).toEqual({
			platform: "macos",
			backendAvailable: false,
			domainAllowlistAvailable: false,
		});
	});
});

describe("createWorkspaceSandboxPolicy + spawn request", () => {
	let root: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "omk-sandbox-policy-")));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("audit mode wraps when a backend is reported available (raw spawn semantics)", () => {
		const policy = createWorkspaceSandboxPolicy(root, "audit");
		const request = buildSandboxedSpawnRequest({
			argv: ["/bin/sh", "-c", "true"],
			cwd: root,
			env: {},
			policy,
			backend: linuxBackend,
		});
		expect(request.allowed).toBe(true);
		if (request.allowed) {
			expect(request.wrapped).toBe(true);
		}
	});

	it("audit mode stays unwrapped with a forced-unavailable backend (session wiring contract)", () => {
		const policy = createWorkspaceSandboxPolicy(root, "audit");
		const request = buildSandboxedSpawnRequest({
			argv: ["/bin/sh", "-c", "true"],
			cwd: root,
			env: {},
			policy,
			backend: linuxNoBackend,
		});
		expect(request.allowed).toBe(true);
		if (request.allowed) {
			expect(request.wrapped).toBe(false);
			expect(request.rule).toBe("sandbox.audit_fallback");
		}
	});

	it("enforce mode wraps with bubblewrap and disables network when the backend is available", () => {
		const policy = createWorkspaceSandboxPolicy(root, "enforce");
		expect(policy.network.mode).toBe("none");
		const request = buildSandboxedSpawnRequest({
			argv: ["/bin/sh", "-c", "true"],
			cwd: root,
			env: {},
			policy,
			backend: linuxBackend,
		});
		expect(request.allowed).toBe(true);
		if (request.allowed) {
			expect(request.wrapped).toBe(true);
			expect(request.argv[0]).toBe("bwrap");
			expect(request.argv).toContain("--bind");
			expect(request.argv).toContain("--unshare-net");
			expect(request.argv).not.toContain("--share-net");
			expect(request.argv).toEqual(expect.arrayContaining(["--ro-bind", "/", "/"]));
		}
	});

	it("enforce mode builds a network- and write-restricted seatbelt profile", () => {
		const policy = createWorkspaceSandboxPolicy(root, "enforce");
		const request = buildSandboxedSpawnRequest({
			argv: ["/bin/sh", "-c", "true"],
			cwd: root,
			env: {},
			policy,
			backend: macosBackend,
		});
		expect(request.allowed).toBe(true);
		if (request.allowed) {
			expect(request.argv[0]).toBe("sandbox-exec");
			expect(request.argv[2]).toContain("(deny network*)");
			expect(request.argv[2]).toContain("(deny file-write*");
			expect(request.argv[2]).toContain(`(require-not (subpath ${JSON.stringify(root)}))`);
		}
	});

	it("enforce mode fails closed when no backend is available", () => {
		const policy = createWorkspaceSandboxPolicy(root, "enforce");
		const request = buildSandboxedSpawnRequest({
			argv: ["/bin/sh", "-c", "true"],
			cwd: root,
			env: {},
			policy,
			backend: linuxNoBackend,
		});
		expect(request.allowed).toBe(false);
		expect(request.rule).toBe("sandbox.backend_missing");
	});

	// The secret rule names files; a directory called after tokens or secrets is an ordinary project.
	it.each([
		"token-service",
		"oauth-token-service",
		"secret-santa",
		"credential-helper",
		"private_key-tools",
		"tokenizer",
		"credentials",
		".env",
	])("starts a shell in a project folder named %s", (name) => {
		const project = join(root, name);
		const nested = join(project, "packages", "tokenizer");
		mkdirSync(nested, { recursive: true });
		for (const mode of ["enforce", "audit"] as const) {
			const policy = createWorkspaceSandboxPolicy(project, mode);
			for (const cwd of [project, nested]) {
				const request = buildSandboxedSpawnRequest({
					argv: ["/bin/sh", "-c", "true"],
					cwd,
					env: {},
					policy,
					backend: linuxBackend,
				});
				expect(request.allowed, `${mode} ${cwd}`).toBe(true);
			}
		}
	});

	it("still denies secret files by name", () => {
		const policy = createWorkspaceSandboxPolicy(root, "enforce");
		const resolver = (path: string) => resolveSandboxPath(root, path);
		const secretFiles = [
			".env",
			".env.local",
			"auth.json",
			".npmrc",
			"id_ed25519",
			"credentials",
			"api-token.txt",
			"client_secret.json",
			"token-service/.env",
		];
		for (const file of secretFiles) {
			for (const kind of ["read", "write"] as const) {
				expect(decidePathAccess(policy, { kind, path: join(root, file) }, resolver).rule, `${kind} ${file}`).toBe(
					"path.secret",
				);
			}
		}
	});

	it("still refuses a cwd that is a symlink or lies in a read-denied directory", () => {
		const base = createWorkspaceSandboxPolicy(root, "enforce");
		const hidden = join(root, "private-dir");
		mkdirSync(hidden);
		symlinkSync(hidden, join(root, "token-link"));
		const policy = { ...base, filesystem: { ...base.filesystem, readDeny: [hidden] } };
		const spawn = (cwd: string) =>
			buildSandboxedSpawnRequest({ argv: ["/bin/true"], cwd, env: {}, policy, backend: linuxBackend });
		expect(spawn(hidden).rule).toBe("path.read_deny");
		expect(spawn(join(root, "token-link")).rule).toBe("path.symlink");
	});

	it("denies a cwd outside the sandbox root", () => {
		const policy = createWorkspaceSandboxPolicy(root, "audit");
		const request = buildSandboxedSpawnRequest({
			argv: ["/bin/sh", "-c", "true"],
			cwd: "/etc",
			env: {},
			policy,
			backend: linuxNoBackend,
		});
		expect(request.allowed).toBe(false);
		expect(request.rule).toBe("path.root_escape");
	});
});

describe("createLocalBashOperations sandbox observer", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "omk-sandbox-observer-"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("fires onSpawnDecision for audited spawns without wrapping execution", async () => {
		const decisions: string[] = [];
		const preflight: BashSandboxPreflight = {
			policy: createWorkspaceSandboxPolicy(root, "audit"),
			backend: linuxNoBackend,
			onSpawnDecision: (decision) => decisions.push(decision.rule),
		};
		const operations = createLocalBashOperations({ sandboxPolicy: preflight });
		const chunks: Buffer[] = [];
		const result = await operations.exec("printf sandbox-ok", root, {
			onData: (data) => chunks.push(data),
		});
		expect(result.exitCode).toBe(0);
		expect(Buffer.concat(chunks).toString("utf8")).toBe("sandbox-ok");
		expect(decisions).toEqual(["sandbox.audit_fallback"]);
	});

	it("runs a command in a folder whose name mentions tokens", async () => {
		const project = join(root, "token-service");
		mkdirSync(project);
		const operations = createLocalBashOperations({
			sandboxPolicy: { policy: createWorkspaceSandboxPolicy(project, "audit"), backend: linuxNoBackend },
		});
		const chunks: Buffer[] = [];
		const result = await operations.exec("printf ran", project, { onData: (data) => chunks.push(data) });
		expect(result.exitCode).toBe(0);
		expect(Buffer.concat(chunks).toString("utf8")).toBe("ran");
	});

	it("fails before spawn when enforce mode has no backend", async () => {
		const decisions: string[] = [];
		const operations = createLocalBashOperations({
			sandboxPolicy: {
				policy: createWorkspaceSandboxPolicy(root, "enforce"),
				backend: linuxNoBackend,
				onSpawnDecision: (decision) => decisions.push(decision.rule),
			},
		});

		await expect(operations.exec("printf must-not-run", root, { onData: () => undefined })).rejects.toThrow(
			/sandbox\.backend_missing/,
		);
		expect(decisions).toEqual(["sandbox.backend_missing"]);
	});
});
