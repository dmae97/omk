import { execFileSync } from "node:child_process";

export type TmuxRunner = (args: readonly string[]) => string;

function defaultRunTmux(args: readonly string[]): string {
	return execFileSync("tmux", [...args], {
		encoding: "utf8",
		timeout: 250,
		stdio: ["ignore", "pipe", "ignore"],
	});
}

export function probeTmuxHyperlinks(
	runTmux: TmuxRunner = defaultRunTmux,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (runTmux === defaultRunTmux && !env.TMUX) return false;
	try {
		const pane = env.TMUX_PANE && /^%\d+$/.test(env.TMUX_PANE) ? env.TMUX_PANE : undefined;
		const displayArgs = pane
			? ["display-message", "-p", "-t", pane, "#{client_termfeatures}"]
			: ["display-message", "-p", "#{client_termfeatures}"];
		const clientFeatures = runTmux(displayArgs).trim();
		if (clientFeatures.length > 0) {
			return clientFeatures
				.split(",")
				.map((feature) => feature.trim())
				.includes("hyperlinks");
		}
		// Detached startup (e.g. `tmux new-session -d` before attach) has no client yet;
		// check server terminal-features so OSC 8 is not permanently disabled by startup order.
		const serverFeatures = runTmux(["show", "-sv", "terminal-features"]);
		return /(?:^|:|,)hyperlinks(?::|,|$)/m.test(serverFeatures);
	} catch {
		return false;
	}
}
