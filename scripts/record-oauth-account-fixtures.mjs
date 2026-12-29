#!/usr/bin/env node
/** Records which stored OAuth account Node selects. Never imports Rust. Run with `--import tsx`. */
import { readFileSync, writeFileSync } from "node:fs";
import { getOAuthAccounts, getSelectedOAuthAccountIndex } from "../packages/coding-agent/src/core/oauth-credential.ts";

const args = process.argv.slice(2);
if (args.length > 1 || args.some((arg) => arg !== "--check")) {
	throw new Error("usage: node --import tsx scripts/record-oauth-account-fixtures.mjs [--check]");
}
const account = (n) => ({ access: `a${n}`, refresh: `r${n}`, expires: n });
const top = { type: "oauth", ...account(9) };
const three = { ...top, accounts: [account(0), account(1), account(2)] };
const credentials = {
	single: top,
	emptyAccounts: { ...top, accounts: [] },
	accountsNotArray: { ...top, accounts: { 0: account(0) } },
	noIndex: three,
	active1: { ...three, activeAccount: 1 },
	activeNegative: { ...three, activeAccount: -1 },
	activeWraps: { ...three, activeAccount: 5 },
	activeFraction: { ...three, activeAccount: 1.5 },
	activeIntegralFloat: { ...three, activeAccount: 2.0 },
	activeString: { ...three, activeAccount: "1" },
	activeNullUsesNext: { ...three, activeAccount: null, nextAccount: 2 },
	legacyNext: { ...three, nextAccount: 1 },
	activeBeatsNext: { ...three, activeAccount: 0, nextAccount: 2 },
	activeHuge: { ...three, activeAccount: 1e20 },
};
const cases = Object.entries(credentials).map(([name, credential]) => {
	const accounts = getOAuthAccounts(credential);
	const index = getSelectedOAuthAccountIndex(credential, accounts.length);
	return { name, credential, index, selected: accounts[index] };
});
const output = `${JSON.stringify(cases, null, 2)}\n`;
const target = new URL("../native/omk-providers/tests/fixtures/oauth-account.json", import.meta.url);
if (!args.includes("--check")) writeFileSync(target, output);
else if (readFileSync(target, "utf8") !== output) throw new Error("Node OAuth account recording drift");
console.log(`PASS: ${cases.length} OAuth account cases`);
