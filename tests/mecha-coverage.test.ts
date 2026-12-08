import { suite } from "./battery.ts";
const testCase = suite({ id: "mecha-coverage", host: "reducer", origin: "generated" });

import { reportJson } from "@bonisoft3/mecha/packages/machine-test/history.ts";
import assert from "node:assert/strict";
import { coverAppReducer, readRootWitnesses } from "@bonisoft3/mecha/packages/machine-test/app.ts";
import { replay } from "@bonisoft3/mecha/packages/machine-test/cases.ts";
import { ReducerSession } from "@bonisoft3/mecha/packages/machine-test/reducer-session.ts";
import { executeMecha } from "@bonisoft3/omnishell/test/mecha-local.ts";
import { fileURLToPath } from "node:url";

testCase("Truco reducers tour their declared charts and replay from initializers", async (battery) => {
	const app = fileURLToPath(new URL("../", import.meta.url));
	const { reducers } = JSON.parse(await Deno.readTextFile(`${app}/.pronto/check-inputs.json`));
	const artifacts = JSON.parse(await Deno.readTextFile(`${app}/.pronto/mecha-reducers.json`));
	const roots = await readRootWitnesses(app);
	const expectedFull: Record<string, number> = {
		truco_call: 4,
		truco_challenge: 4,
		truco_presence: 9,
		truco_voice: 4,
	};
	const reports = [];
	for (const name of Object.keys(reducers).sort()) {
		const spec = reducers[name], artifact = artifacts[name];
		const execute = (input: unknown) => executeMecha(artifact.source, spec.fuel, input);
		const report = await coverAppReducer(spec, artifact, execute, { roots: roots[name] });
		reports.push(report);
		assert.deepEqual(report.errors, [], name);
		for (const { witness, coverage } of report.roots) {
			assert.deepEqual(coverage.failures, [], name);
			const root = await ReducerSession.initialize(spec, execute, witness.payload, { viewers: witness.seats });
			try {
				for (const test of coverage.cases) {
					const session = await root.fork();
					try {
						await replay(test, session, { machine: spec.name, code: artifact.engine.sha256 });
					} finally {
						await session.close();
					}
				}
			} finally {
				await root.close();
			}
		}
		if (name in expectedFull) {
			assert.deepEqual(report.gaps, [], name);
			assert.equal(report.covered.length, expectedFull[name], name);
		} else {
			assert.equal(name, "truco_match");
			assert(report.covered.length >= 34, `expected >= 34 covered arrows for truco_match, got ${report.covered.length}`);
		}
	}
	battery.evidence("generated machine histories", JSON.parse(reportJson({ version: 1, host: "reducer", reports })));
});
