import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SkillSearchSession } from "../src/core/skill-search.ts";
import type { Skill } from "../src/core/skills.ts";
import { planSkills, type SkillDescriptor, type SkillPlanInput } from "../src/metacognition/skills.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeDescriptor(id: string, capabilities: string[], extra: Partial<SkillDescriptor> = {}): SkillDescriptor {
	return {
		id,
		contentHash: `hash-${id}`,
		capabilities,
		phases: ["task"],
		tokenCost: 10,
		dependencies: [],
		conflicts: [],
		permissions: [],
		explicitOnly: false,
		packages: {},
		...extra,
	};
}

function makePlanInput(catalog: SkillDescriptor[], extra: Partial<SkillPlanInput> = {}): SkillPlanInput {
	return {
		phase: "task",
		needs: [{ capability: "alpha", weight: 5, required: true }],
		catalog,
		approvedHashes: Object.fromEntries(catalog.map((s) => [s.id, s.contentHash])),
		installedVersions: {},
		allowedPermissions: ["fs"],
		explicitSkills: [],
		tokenBudget: 200,
		maxSkills: 4,
		...extra,
	};
}

describe("N19: explicit skill selections and their dependencies survive greedy search (>12 candidates)", () => {
	it("preserves explicit skill and its transitive dependency in both exact (<=12) and greedy (>12) modes", () => {
		const explicitDep = makeDescriptor("explicit-dep", ["aux"], { tokenCost: 5 });
		const explicitSkill = makeDescriptor("explicit-pick", ["alpha"], {
			tokenCost: 30,
			dependencies: ["explicit-dep"],
		});
		// Cheaper automatic candidates that cover the same capability "alpha"
		const auto12 = Array.from({ length: 12 }, (_, i) =>
			makeDescriptor(`auto-${String(i).padStart(2, "0")}`, ["alpha"], { tokenCost: 5 }),
		);
		const auto13 = [...auto12, makeDescriptor("auto-12-dup", ["alpha"], { tokenCost: 5 })];

		const exactPlan = planSkills(
			makePlanInput([explicitDep, explicitSkill, ...auto12], { explicitSkills: ["explicit-pick"] }),
		);
		expect(exactPlan.algorithm).toBe("exact-small");
		expect(exactPlan.blockedExplicit).toEqual([]);
		expect(exactPlan.selected).toContain("explicit-pick");
		expect(exactPlan.selected).toContain("explicit-dep");

		const greedyPlan = planSkills(
			makePlanInput([explicitDep, explicitSkill, ...auto13], { explicitSkills: ["explicit-pick"] }),
		);
		expect(greedyPlan.algorithm).toBe("greedy-with-singleton");
		expect(greedyPlan.blockedExplicit).toEqual([]);
		expect(greedyPlan.selected).toContain("explicit-pick");
		expect(greedyPlan.selected).toContain("explicit-dep");
	});

	it("still reports explicit-blocked when an explicit skill violates budget, permission, or conflict constraints (>12 candidates)", () => {
		const explicitSkill = makeDescriptor("explicit-heavy", ["alpha"], {
			tokenCost: 100,
			permissions: ["net"],
		});
		const auto13 = Array.from({ length: 13 }, (_, i) =>
			makeDescriptor(`auto-${String(i).padStart(2, "0")}`, ["alpha"], { tokenCost: 5 }),
		);

		const permBlocked = planSkills(
			makePlanInput([explicitSkill, ...auto13], {
				explicitSkills: ["explicit-heavy"],
				allowedPermissions: ["fs"],
			}),
		);
		expect(permBlocked.state).toBe("explicit-blocked");
		expect(permBlocked.blockedExplicit).toContain("explicit-heavy");

		const budgetBlocked = planSkills(
			makePlanInput([explicitSkill, ...auto13], {
				explicitSkills: ["explicit-heavy"],
				allowedPermissions: ["fs", "net"],
				tokenBudget: 50,
			}),
		);
		expect(budgetBlocked.state).toBe("explicit-blocked");
		expect(budgetBlocked.blockedExplicit).toContain("explicit-heavy");
	});

	it("keeps explicit skill in SkillSearchSession.suggest() metacon recommendations when >12 candidates match", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "omk-n19-suggest-"));
		tempDirs.push(agentDir);

		const makeSkill = (name: string, description: string): Skill => {
			const baseDir = `/skills/${name}`;
			const filePath = `${baseDir}/SKILL.md`;
			return {
				name,
				description,
				filePath,
				baseDir,
				sourceInfo: { path: filePath, source: "test", scope: "user", origin: "top-level" },
				disableModelInvocation: false,
			};
		};
		const explicitSkill = makeSkill(
			"explicit-deploy-guard",
			"deploy release pipeline check with extra verbose guidance for production safety audits",
		);
		const fillerSkills = Array.from({ length: 16 }, (_, i) =>
			makeSkill(`auto-deploy-${String(i).padStart(2, "0")}`, `deploy release pipeline check helper ${i}`),
		);
		const unrelatedSkills = Array.from({ length: 30 }, (_, i) =>
			makeSkill(`unrelated-topic-${i}`, `unrelated domain glossary entry ${i} zebra quartz`),
		);
		const session = new SkillSearchSession({
			skills: () => [explicitSkill, ...fillerSkills, ...unrelatedSkills],
			agentDir,
			env: {},
			mode: "metacon",
		});

		const msg = session.suggest("deploy release pipeline check", ["explicit-deploy-guard"]);
		expect(msg).toBeDefined();
		expect(typeof msg?.content).toBe("string");
		expect(msg?.content).toContain("explicit-deploy-guard");
	});
});
