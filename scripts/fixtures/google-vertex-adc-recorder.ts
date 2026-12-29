import { createHash, createPrivateKey } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http, { type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock } from "node:test";
import { type GoogleVertexOptions, streamGoogleVertex } from "../../packages/ai/src/providers/google-vertex.ts";
import type { Model } from "../../packages/ai/src/types.ts";

// Application Default Credentials as the real streamGoogleVertex, @google/genai and
// google-auth-library use them: every credential request on the wire, then the Vertex request it
// authorizes. google-auth-library sends through node-fetch, so node:http(s) `request` is pointed
// at a loopback server and nothing can leave the machine. The clock is frozen: RS256 is
// deterministic, so the JWT assertion is comparable byte for byte.
type Answer = { status?: number; headers?: Record<string, string>; body: string };
type Scenario = {
	id: string;
	/** Added to the base environment; an empty string stays set, as a shell leaves it. */
	env?: Record<string, string>;
	/** Home-relative files; a string is written verbatim. */
	files?: Record<string, unknown>;
	apiKey?: string;
	project?: string;
	location?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
	answers?: Answer[];
};

const NOW = 1_790_000_000_000;
const ADC = ".config/gcloud/application_default_credentials.json";
const TEMPLATE = "https://{location}-aiplatform.googleapis.com";
const S = "https://synthetic.invalid";
// RFC 7515 Appendix A.2.1: a published test vector, not a credential.
const rfc7515 = {
	kty: "RSA",
	n: "ofgWCuLjybRlzo0tZWJjNiuSfb4p4fAkd_wWJcyQoTbji9k0l8W26mPddxHmfHQp-Vaw-4qPCJrcS2mJPMEzP1Pt0Bm4d4QlL-yRT-SFd2lZS-pCgNMsD1W_YpRPEwOWvG6b32690r2jZ47soMZo9wGzjb_7OMg0LOL-bSf63kpaSHSXndS5z5rexMdbBYUsLA9e-KXBdQOS-UTo7WTBEMa2R2CapHg665xsmtdVMTBQY4uDZlxvb3qCo5ZwKh9kG4LT6_I5IhlJH7aGhyxXFvUK-DWNmoudF8NAco9_h9iaGNj8q2ethFkMLs91kzk2PAcDTW9gb54h4FRWyuXpoQ",
	e: "AQAB",
	d: "Eq5xpGnNCivDflJsRQBXHx1hdR1k6Ulwe2JZD50LpXyWPEAeP88vLNO97IjlA7_GQ5sLKMgvfTeXZx9SE-7YwVol2NXOoAJe46sui395IW_GO-pWJ1O0BkTGoVEn2bKVRUCgu-GjBVaYLU6f3l9kJfFNS3E0QbVdxzubSu3Mkqzjkn439X0M_V51gfpRLI9JYanrC4D4qAdGcopV_0ZHHzQlBjudU2QvXt4ehNYTCBr6XCLQUShb1juUO1ZdiYoFaFQT5Tw8bGUl_x_jTj3ccPDVZFD9pIuhLhBOneufuBiB4cS98l2SR_RQyGWSeWjnczT0QU91p1DhOVRuOopznQ",
	p: "4BzEEOtIpmVdVEZNCqS7baC4crd0pqnRH_5IB3jw3bcxGn6QLvnEtfdUdiYrqBdss1l58BQ3KhooKeQTa9AB0Hw_Py5PJdTJNPY8cQn7ouZ2KKDcmnPGBY5t7yLc1QlQ5xHdwW1VhvKn-nXqhJTBgIPgtldC-KDV5z-y2XDwGUc",
	q: "uQPEfgmVtjL0Uyyx88GZFF1fOunH3-7cepKmtH4pxhtCoHqpWmT8YAmZxaewHgHAjLYsp1ZSe7zFYHj7C6ul7TjeLQeZD_YwD66t62wDmpe_HlB-TnBA-njbglfIsRLtXlnDzQkv5dTltRJ11BKBBypeeF6689rjcJIDEz9RWdc",
	dp: "BwKfV3Akq5_MFZDFZCnW-wzl-CCo83WoZvnLQwCTeDv8uzluRSnm71I3QCLdhrqE2e9YkxvuxdBfpT_PI7Yz-FOKnu1R6HsJeDCjn12Sk3vmAktV2zb34MCdy7cpdTh_YVr7tss2u6vneTwrA86rZtu5Mbr1C1XsmvkxHQAdYo0",
	dq: "h_96-mK1R_7glhsum81dZxjTnYynPbZpHziZjeeHcXYsXaaMwkOlODsWa7I9xXDoRwbKgB719rrmI2oKr6N3Do9U0ajaHF-NKJnwgjMd2w9cjz3_-kyNlxAr2v4IKhGNpmM5iIgOS1VZnOZ68m6_pbLBSp3nssTdlqvd0tIiTHU",
	qi: "IYd7DHOhrWvxkwPQsRM2tOgrjbcrfvtQJipd-DlcxyVuuM9sQLdgjVk2oy26F0EmpScGLq2MowX7fhd_QJQ3ydy5cY7YIBi87w93IKLEdfnbJtoOPLUW0ITrJReOgo1cq9SbsxYawBgfp_gh6A5603k2-ZQwVK0JKSHuLFkuQ3U",
};
const pem = createPrivateKey({ key: rfc7515, format: "jwk" }).export({ type: "pkcs8", format: "pem" }).toString();

const json = (value: unknown, status?: number): Answer => ({ ...(status && { status }), body: JSON.stringify(value) });
const token = json({ access_token: "synthetic-token", expires_in: 3599, token_type: "Bearer" });
const minted = json({ accessToken: "synthetic-minted", expireTime: "2026-09-21T14:13:20Z" });
const flavored = { ...token, headers: { "metadata-flavor": "Google" } };
const user = { type: "authorized_user", client_id: "synthetic-client", client_secret: "synthetic", refresh_token: "1//example" };
const robot = {
	type: "service_account",
	client_email: "robot@synthetic-project.iam.gserviceaccount.com",
	private_key: "$PKCS8",
	private_key_id: "synthetic-key-id",
	project_id: "file-project",
	token_uri: `${S}/token`,
};
const IAM = "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts";
const target = "target@synthetic-project.iam.gserviceaccount.com";
const impersonated = {
	type: "impersonated_service_account",
	delegates: [],
	service_account_impersonation_url: `${IAM}/${target}:generateAccessToken`,
	source_credentials: user,
};
const pool = "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/q";
const workforce = "//iam.googleapis.com/locations/global/workforcePools/p/providers/q";
const workload = {
	type: "external_account",
	audience: pool,
	subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
	token_url: "https://sts.googleapis.com/v1/token",
	credential_source: { file: "$HOME/subject" },
};
const actions = {
	...workload,
	credential_source: {
		url: "https://actions.synthetic.invalid/oidc?api=1&audience=a%2Fb",
		headers: { Authorization: "Bearer synthetic-oidc" },
		format: { type: "json", subject_token_field_name: "value" },
	},
};
const without = (value: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
const adc = (value: unknown) => ({ [ADC]: value });
/** GOOGLE_APPLICATION_CREDENTIALS pointing at `home/key.json`. */
const gac = { GOOGLE_APPLICATION_CREDENTIALS: "$HOME/key.json" };
const at = (location: string) => ({ GOOGLE_CLOUD_LOCATION: location });
const metadata = { METADATA_SERVER_DETECTION: "assume-present" };
const pinged = { METADATA_SERVER_DETECTION: "ping-only", GCE_METADATA_HOST: "192.0.2.9" };

const scenarios: Scenario[] = [
	{ id: "regional", files: adc(user) },
	{ id: "global", files: adc(user), env: at("global") },
	{ id: "multi-region-us", files: adc(user), env: at("us") },
	{ id: "multi-region-eu", files: adc(user), env: at("eu") },
	{ id: "region-starting-with-us", files: adc(user), env: at("us-east5") },
	{ id: "project-from-gcloud-variable", files: adc(user), env: { GOOGLE_CLOUD_PROJECT: "", GCLOUD_PROJECT: "gcloud-project" } },
	{ id: "project-variable-order", files: adc(user), env: { GCLOUD_PROJECT: "gcloud-project" } },
	{ id: "options-win", files: adc(user), project: "option-project", location: "asia-northeast3" },
	{ id: "empty-options-fall-back", files: adc(user), project: "", location: "" },
	{ id: "domain-scoped-project", files: adc(user), project: "example.com:synthetic" },
	{ id: "custom-base", files: adc(user), baseUrl: `${S}/proxy` },
	{ id: "custom-base-versioned", files: adc(user), baseUrl: `${S}/v1beta1/` },
	{ id: "base-from-variable", files: adc(user), env: { GOOGLE_VERTEX_BASE_URL: `${S}/private/` } },
	{ id: "base-from-variable-with-key", apiKey: "faux-key", env: { GOOGLE_VERTEX_BASE_URL: `${S}/private` } },
	{ id: "base-from-variable-trimmed", files: adc(user), env: { GOOGLE_VERTEX_BASE_URL: ` ${S}/private\n` } },
	{ id: "base-from-variable-blank", files: adc(user), env: { GOOGLE_VERTEX_BASE_URL: " " } },
	{ id: "custom-base-wins-over-variable", files: adc(user), baseUrl: `${S}/proxy`, env: { GOOGLE_VERTEX_BASE_URL: `${S}/private` } },
	{ id: "project-missing", files: adc(user), env: { GOOGLE_CLOUD_PROJECT: "", GOOGLE_CLOUD_LOCATION: "" } },
	{ id: "location-missing", files: adc(user), env: at("") },

	{ id: "key-placeholder-is-adc", files: adc(user), apiKey: "<authenticated>" },
	{ id: "key-marker-is-adc", files: adc(user), apiKey: "gcp-vertex-credentials" },
	{ id: "key-blank-is-adc", files: adc(user), apiKey: "  " },
	{ id: "key-wins-over-adc", files: adc(user), apiKey: "faux-key" },
	{ id: "key-is-trimmed", apiKey: " faux-key\t" },

	{ id: "variable-wins-over-gcloud-file", env: gac, files: { ...adc({ ...user, refresh_token: "1//gcloud" }), "key.json": user } },
	{ id: "lowercase-variable", env: { google_application_credentials: "$HOME/key.json" }, files: { "key.json": user } },
	{ id: "empty-variable-falls-through", env: { GOOGLE_APPLICATION_CREDENTIALS: "" }, files: adc(user) },
	{ id: "variable-to-missing-file", env: gac, files: adc(user) },
	{ id: "variable-to-directory", env: { GOOGLE_APPLICATION_CREDENTIALS: "$HOME" }, files: adc(user) },
	{ id: "nothing-found" },
	{ id: "malformed-json", files: adc("{") },
	{ id: "json-is-not-an-object", files: adc("[]") },

	{ id: "user-form-encoding", files: adc({ ...user, client_id: "a b*c", client_secret: "~é&=+%", refresh_token: "1//example-r+t/_-." }) },
	{ id: "user-without-client-id", files: adc(without(user, "client_id")) },
	{ id: "user-without-client-secret", files: adc(without(user, "client_secret")) },
	{ id: "user-with-empty-refresh-token", files: adc({ ...user, refresh_token: "" }) },

	{ id: "quota-project-from-file", files: adc({ ...user, quota_project_id: "file-quota" }) },
	{ id: "quota-project-from-variable", files: adc({ ...user, quota_project_id: "file-quota" }), env: { GOOGLE_CLOUD_QUOTA_PROJECT: "env-quota" } },
	{ id: "custom-authorization-header", files: adc(user), headers: { Authorization: "Bearer gateway" } },
	{ id: "custom-quota-header", files: adc({ ...user, quota_project_id: "file-quota" }), headers: { "X-Goog-User-Project": "header-quota" } },

	{ id: "service-account", env: gac, files: { "key.json": robot } },
	{ id: "service-account-quota-project", env: gac, files: { "key.json": { ...robot, quota_project_id: "file-quota" } } },
	{ id: "service-account-without-type", env: gac, files: { "key.json": without(robot, "type") } },
	{ id: "service-account-without-email", env: gac, files: { "key.json": without(robot, "client_email") } },
	{ id: "service-account-without-key", env: gac, files: { "key.json": without(robot, "private_key") } },

	{ id: "metadata", env: metadata, answers: [flavored] },
	{ id: "metadata-host", env: { ...metadata, GCE_METADATA_HOST: "metadata.synthetic.invalid:8080" }, answers: [flavored] },
	{ id: "metadata-address-wins", env: { METADATA_SERVER_DETECTION: " Assume-Present ", GCE_METADATA_HOST: "ignored.invalid", GCE_METADATA_IP: "192.0.2.7" }, answers: [flavored] },
	{ id: "metadata-host-with-scheme", env: { ...metadata, GCE_METADATA_HOST: "http://192.0.2.8:81/ignored/path?x=1#y" }, answers: [flavored] },
	{ id: "metadata-quota-project", env: { ...metadata, GOOGLE_CLOUD_QUOTA_PROJECT: "env-quota" }, answers: [flavored] },
	{ id: "metadata-found-by-ping", env: pinged, answers: [flavored, flavored] },
	{ id: "metadata-refused-after-ping", env: pinged, answers: [flavored, { status: 403, headers: flavored.headers, body: "denied" }] },
	{ id: "metadata-ping-refused", env: pinged, answers: [{ status: 401, body: "" }] },
	{ id: "metadata-ping-impostor", env: pinged, answers: [token] },
	{ id: "metadata-on-cloud-run", env: { K_SERVICE: "service" }, answers: [flavored] },
	{ id: "metadata-in-cloud-run-job", env: { CLOUD_RUN_JOB: "job" }, answers: [flavored] },
	{ id: "metadata-in-cloud-functions", env: { FUNCTION_NAME: "function" }, answers: [flavored] },
	{ id: "metadata-bios-only", env: { METADATA_SERVER_DETECTION: "bios-only" } },
	{ id: "metadata-impostor", env: metadata, answers: [token] },
	{ id: "metadata-without-account", env: metadata, answers: [{ status: 404, headers: flavored.headers, body: "not found" }] },
	{ id: "metadata-detection-unknown", env: { METADATA_SERVER_DETECTION: "sometimes" } },

	{ id: "impersonate-from-user", files: adc(impersonated), answers: [token, minted] },
	{
		id: "impersonate-from-service-account",
		files: adc({ ...impersonated, delegates: ["projects/-/serviceAccounts/hop@synthetic-project.iam.gserviceaccount.com"], source_credentials: robot }),
		answers: [token, minted],
	},
	{
		id: "impersonate-quota-projects",
		files: adc({ ...impersonated, quota_project_id: "outer-quota", source_credentials: { ...user, quota_project_id: "source-quota" } }),
		answers: [token, minted],
	},
	{
		id: "impersonate-from-id-token-url",
		files: adc({ ...without(impersonated, "delegates"), service_account_impersonation_url: `${S}/x/${target}:generateIdToken` }),
		answers: [token, minted],
	},
	{ id: "impersonate-bad-url", files: adc({ ...impersonated, service_account_impersonation_url: `${IAM}/${target}:signBlob` }) },
	{ id: "impersonate-without-source", files: adc(without(impersonated, "source_credentials")) },

	{ id: "workload-file", files: { ...adc(workload), subject: "synthetic.subject\n" } },
	{
		id: "workload-json-file",
		files: { ...adc({ ...workload, credential_source: { file: "$HOME/subject", format: { type: "json", subject_token_field_name: "id" } } }), subject: { id: "synthetic.json" } },
	},
	{ id: "workload-url", files: adc(actions), answers: [json({ count: 1, value: "synthetic.actions" }), token] },
	{
		id: "workload-text-url",
		files: adc({ ...workload, credential_source: { url: "http://169.254.169.254/identity?resource=x", headers: { Metadata: "True" } } }),
		answers: [{ body: "synthetic.text" }, token],
	},
	{
		id: "workload-local-server",
		files: adc({ ...workload, credential_source: { url: "http://localhost:8000/token" } }),
		answers: [{ body: "synthetic.local" }, token],
	},
	{
		id: "workload-impersonates",
		files: { ...adc({ ...workload, service_account_impersonation_url: `${IAM}/${target}:generateAccessToken` }), subject: "s" },
		answers: [token, minted],
	},
	{
		id: "workload-impersonation-lifetime",
		files: {
			...adc({
				...workload,
				quota_project_id: "file-quota",
				service_account_impersonation_url: `${IAM}/${target}:generateAccessToken`,
				service_account_impersonation: { token_lifetime_seconds: 900 },
			}),
			subject: "s",
		},
		answers: [token, minted],
	},
	{ id: "workload-default-token-url", files: { ...adc(without(workload, "token_url")), subject: "s" } },
	{ id: "workload-subject-file-missing", files: adc(workload) },
	{ id: "workload-subject-field-missing", files: adc(actions), answers: [json({ count: 1 })] },
	{ id: "workload-without-source", files: adc({ ...workload, credential_source: {} }) },
	{ id: "workload-with-two-sources", files: { ...adc({ ...workload, credential_source: { ...workload.credential_source, url: S } }), subject: "s" } },
	{ id: "workload-unknown-format", files: { ...adc({ ...workload, credential_source: { ...workload.credential_source, format: { type: "xml" } } }), subject: "s" } },
	{ id: "workload-json-without-field", files: { ...adc({ ...workload, credential_source: { ...workload.credential_source, format: { type: "json" } } }), subject: "{}" } },
	{ id: "workload-with-workforce-project", files: { ...adc({ ...workload, workforce_pool_user_project: "billing" }), subject: "s" } },
	{ id: "workforce-user-project", files: { ...adc({ ...workload, audience: workforce, workforce_pool_user_project: "billing" }), subject: "s" } },
	{
		id: "workforce-client",
		files: { ...adc({ ...workload, audience: workforce, workforce_pool_user_project: "billing", client_id: "c", client_secret: "é" }), subject: "s" },
	},
	{
		id: "workforce-login",
		files: adc({
			type: "external_account_authorized_user",
			audience: workforce,
			client_id: "synthetic-client",
			client_secret: "synthetic",
			refresh_token: "synthetic refresh",
			token_url: "https://sts.googleapis.com/v1/oauthtoken",
			quota_project_id: "file-quota",
		}),
	},

	{ id: "exchange-rejected", files: adc(user), answers: [json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400)] },
	{
		id: "exchange-needs-new-login",
		files: adc(user),
		answers: [json({ error: "invalid_grant", error_description: "reauth related error (invalid_rapt)", error_subtype: "invalid_rapt" }, 400)],
	},
	{ id: "exchange-unauthorized", files: adc(user), answers: [json({ error: "invalid_client" }, 401)] },
	{ id: "exchange-retried", files: adc(user), answers: [json({ error: "backend" }, 503), json({}, 429), json({}, 408), token] },
	{ id: "exchange-retries-end", files: adc(user), answers: Array.from({ length: 4 }, () => json({}, 503)) },
];

const wire =
	'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP","index":0}],"responseId":"r"}\r\n\r\n';
/** Set by Node's HTTP stack, or naming Google's Node libraries and their versions. */
const RUNTIME = new Set(["host", "connection", "content-length", "accept", "accept-encoding", "user-agent", "x-goog-api-client"]);
const project = (headers: Headers) => Object.fromEntries([...headers].filter(([name]) => !RUNTIME.has(name)));

type Recorded = { method: string; url: string; headers: Record<string, string>; body: string; jwt?: string[] };
/** Secret scanners flag a whole JWT, so a signed assertion is stored as its three segments. */
const split = (body: string) => {
	const [form, jwt] = body.split("assertion=");
	return jwt === undefined ? { body } : { body: `${form}assertion=$JWT`, jwt: jwt.split(".") };
};
let exchanges: Recorded[] = [];
let answers: Answer[] = [];
const server = http.createServer(async (request, response) => {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk);
	const { "x-recorded-url": url, ...headers } = request.headers as Record<string, string>;
	exchanges.push({ method: String(request.method), url, headers: project(new Headers(headers)), ...split(Buffer.concat(chunks).toString()) });
	const answer = answers[exchanges.length - 1] ?? { status: 500, body: "unexpected request" };
	response.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
	response.end(answer.body);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const loopback = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

const original = { fetch: globalThis.fetch, http: http.request, https: https.request, setTimeout: globalThis.setTimeout };
const redirected = (url: string | URL, options: RequestOptions, done?: (response: IncomingMessage) => void): ClientRequest =>
	original.http(loopback, { ...options, agent: undefined, headers: { ...options.headers, "x-recorded-url": String(url) } }, done);
http.request = redirected as typeof http.request;
https.request = redirected as typeof https.request;
mock.timers.enable({ apis: ["Date"], now: NOW });
// Only gaxios sets a timer here, to wait before another attempt. The wait is recorded, not slept.
let waits: number[] = [];
globalThis.setTimeout = ((attempt: () => void, ms: number) => {
	waits.push(ms);
	return original.setTimeout(attempt, 0);
}) as typeof setTimeout;
// The SDK announces key/project precedence through console.debug, which is stdout.
console.debug = () => {};
// gcp-metadata decides once per process whether it runs on Google Cloud. These make it decide
// again, so each case behaves as a process of its own.
const gcp = createRequire(import.meta.url)("gcp-metadata") as { setGCPResidency(): void; resetIsAvailableCache(): void };

const base: Record<string, string> = {
	GOOGLE_CLOUD_PROJECT: "synthetic-project",
	GOOGLE_CLOUD_LOCATION: "us-central1",
	METADATA_SERVER_DETECTION: "none",
	HOME: "$HOME",
	// The gcloud directory on Windows, so one fixture serves every platform.
	APPDATA: "$HOME/.config",
};
const cases = [];
try {
	for (const s of scenarios) {
		const home = mkdtempSync(join(tmpdir(), "omk-adc-"));
		const place = (text: string) => text.replaceAll("$HOME", home.replaceAll("\\", "/"));
		const env = { ...base, ...s.env };
		const files = Object.fromEntries(
			Object.entries(s.files ?? {}).map(([path, value]) => [path, typeof value === "string" ? value : JSON.stringify(value)]),
		);
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(home, path)), { recursive: true });
			writeFileSync(join(home, path), place(text).replace('"$PKCS8"', JSON.stringify(pem)));
		}
		for (const name of Object.keys(process.env)) if (name !== "PATH") delete process.env[name];
		for (const [name, value] of Object.entries(env)) process.env[name] = place(value);
		gcp.setGCPResidency();
		gcp.resetIsAvailableCache();
		exchanges = [];
		waits = [];
		answers = s.answers ?? [token];
		let request: Recorded | undefined;
		globalThis.fetch = async (url, init) => {
			if (request) throw new Error("unexpected retry");
			request = { method: String(init?.method), url: String(url), headers: project(new Headers(init?.headers)), body: String(init?.body) };
			return new Response(wire, { headers: { "content-type": "text/event-stream" } });
		};
		const model: Model<"google-vertex"> = {
			id: "gemini-2.5-flash",
			name: "Synthetic",
			api: "google-vertex",
			provider: "google-vertex",
			baseUrl: s.baseUrl ?? TEMPLATE,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 64,
			...(s.headers && { headers: s.headers }),
		};
		const site = { ...(s.project !== undefined && { project: s.project }), ...(s.location !== undefined && { location: s.location }) };
		const options: GoogleVertexOptions = { maxTokens: 64, ...site, ...(s.apiKey !== undefined && { apiKey: s.apiKey }) };
		const stream = streamGoogleVertex(model, { systemPrompt: "Synthetic system", messages: [{ role: "user", content: "hi", timestamp: 0 }] }, options);
		const events: string[] = [];
		for await (const event of stream) events.push(event.type);
		const outcome = await stream.result();
		const failed = outcome.stopReason === "error";
		if (failed === Boolean(request)) throw new Error(`recording failed: ${s.id}: ${outcome.errorMessage ?? "no request"}`);
		if (!failed && !s.apiKey?.includes("faux") && exchanges.length !== answers.length) throw new Error(`answers left over: ${s.id}`);
		const input = {
			baseUrl: model.baseUrl,
			provider: model.provider,
			api: model.api,
			model: model.id,
			reasoning: false,
			system: "Synthetic system",
			messages: [{ role: "user", content: "hi" }],
			tools: [],
			maxTokens: 64,
			...site,
		};
		cases.push({
			id: s.id,
			env,
			files,
			...(s.apiKey !== undefined && { apiKey: s.apiKey }),
			...(s.headers && { headers: s.headers }),
			input,
			answers: answers.slice(0, exchanges.length).map((a) => ({ status: 200, headers: {}, ...a })),
			exchanges,
			...(waits.length > 0 && { waits }),
			...(failed
				? { error: String(outcome.errorMessage).replaceAll(home, "$HOME").replace(/ENOENT: .*/s, "ENOENT") }
				: { request, message: { content: outcome.content, api: outcome.api, provider: outcome.provider, model: outcome.model, stopReason: outcome.stopReason } }),
			events,
		});
		rmSync(home, { recursive: true, force: true });
	}
	mock.timers.reset();
	const source = Object.fromEntries(
		[
			"scripts/fixtures/google-vertex-adc-recorder.ts",
			"packages/ai/src/providers/google-vertex.ts",
			"packages/ai/src/providers/google-shared.ts",
			"node_modules/@google/genai/package.json",
			"node_modules/google-auth-library/package.json",
			"node_modules/gcp-metadata/package.json",
			"node_modules/gaxios/package.json",
		].map((p) => [p, createHash("sha256").update(readFileSync(p)).digest("hex")]),
	);
	const pkcs8 = pem.split("\n").filter((line) => line && !line.startsWith("-"));
	console.log(JSON.stringify({ schema: "omk.google-vertex-adc.v1", source, now: NOW, sse: wire, pkcs8, cases }));
} finally {
	globalThis.fetch = original.fetch;
	http.request = original.http;
	https.request = original.https;
	globalThis.setTimeout = original.setTimeout;
	server.close();
}
