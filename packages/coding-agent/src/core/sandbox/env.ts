const LOADER_INJECTION_VARS: ReadonlySet<string> = new Set([
	// Linux dynamic loader
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	// macOS dyld injection
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"DYLD_FRAMEWORK_PATH",
	"DYLD_FALLBACK_LIBRARY_PATH",
	"DYLD_FALLBACK_FRAMEWORK_PATH",
	"DYLD_IMAGE_SUFFIX",
	"DYLD_FORCE_FLAT_NAMESPACE",
	// Windows .NET / CLR startup hooks
	"COR_PROFILER",
	"COR_PROFILER_PATH",
	"CORECLR_PROFILER",
	"CORECLR_PROFILER_PATH",
	"DOTNET_STARTUP_HOOKS",
	"COMPLUS_STARTUP_HOOKS",
	// Cross-platform interpreter / shell startup hooks & agent sockets
	"NODE_OPTIONS",
	"PYTHONPATH",
	"BASH_ENV",
	"ENV",
	"SSH_AUTH_SOCK",
]);

const SECRET_NAME_PATTERNS: readonly RegExp[] = [
	/_API_KEY$/i,
	/_API_TOKEN$/i,
	/_ACCESS_TOKEN$/i,
	/_SECRET$/i,
	/_SECRET_KEY$/i,
	/_PRIVATE_KEY$/i,
	/_PASSWORD$/i,
	/_PASSWD$/i,
	/_TOKEN$/i,
	/^PGPASSWORD$/i,
	/^MYSQL_PWD$/i,
	/^DATABASE_URL$/i,
	/^REDIS_URL$/i,
	/^MONGO(?:DB)?_URI$/i,
	/^NPM_TOKEN$/i,
	/^NODE_AUTH_TOKEN$/i,
	/^GITHUB_TOKEN$/i,
	/^GH_TOKEN$/i,
	/^GITLAB_TOKEN$/i,
	/^OPENAI_API_KEY$/i,
	/^ANTHROPIC_API_KEY$/i,
	/^GOOGLE_API_KEY$/i,
	/^AZURE_API_KEY$/i,
	/^AWS_ACCESS_KEY_ID$/i,
	/^AWS_SECRET_ACCESS_KEY$/i,
];

export interface FilterSandboxEnvOptions {
	readonly allowlist?: readonly string[];
	readonly extraBlocklist?: readonly string[];
}

function isSecretName(name: string, allowlistUpper: ReadonlySet<string>): boolean {
	if (allowlistUpper.has(name.toUpperCase())) return false;
	return SECRET_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

export function filterSandboxEnv(
	env: NodeJS.ProcessEnv,
	options: FilterSandboxEnvOptions = {},
): Record<string, string> {
	const allowlistUpper = new Set((options.allowlist ?? []).map((key) => key.toUpperCase()));
	const extraBlocklistUpper = new Set((options.extraBlocklist ?? []).map((key) => key.toUpperCase()));
	const result: Record<string, string> = {};

	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (LOADER_INJECTION_VARS.has(upper)) continue;
		if (extraBlocklistUpper.has(upper)) continue;
		if (isSecretName(key, allowlistUpper)) continue;
		result[key] = value;
	}

	return result;
}
