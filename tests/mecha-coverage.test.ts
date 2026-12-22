import { verification } from "@bonisoft3/pronto/verification-files.ts";
import { suite } from "./battery.ts";
const testCase = suite({ id: "mecha-coverage", host: "reducer", origin: "generated" });

import { parseReportJson, reportJson } from "@bonisoft3/mecha/packages/machine-test/history.ts";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { type AppReducer, coverAppReducer, type MachineCoverage, readRootWitnesses } from "@bonisoft3/mecha/packages/machine-test/app.ts";
import { replay } from "@bonisoft3/mecha/packages/machine-test/cases.ts";
import { ReducerSession } from "@bonisoft3/mecha/packages/machine-test/reducer-session.ts";
import { executeMecha } from "@bonisoft3/omnishell/test/mecha-local.ts";
import { fileURLToPath } from "node:url";

testCase("Truco reducers tour their declared charts and replay from initializers", async (battery) => {
	const app = fileURLToPath(new URL("../", import.meta.url));
	const expectedFull: Record<string, number> = {
		truco_call: 4,
		truco_challenge: 4,
		truco_presence: 9,
		truco_voice: 4,
	};
	const source = Deno.env.get("MECHA_COVERAGE_SOURCE");
	let reports: MachineCoverage[];
	if (source) {
		reports = parseReportJson<{ reports: MachineCoverage[] }>(await Deno.readTextFile(resolve(app, source))).reports;
	} else {
		const reducers = await (await verification(app)).reducers<AppReducer>();
		const roots = await readRootWitnesses(app);
		reports = [];
		for (const name of Object.keys(reducers).sort()) {
			const { declaration: spec, compiled: artifact } = reducers[name];
			const execute = (input: unknown) => executeMecha(artifact.source, spec.fuel, input);
			const report = await coverAppReducer(spec, artifact, execute, { roots: roots[name] });
			reports.push(report);
			for (const { witness, coverage } of report.roots) {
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
		}
	}
	assert.equal(reports.length, Object.keys(expectedFull).length + 1);
	for (const report of reports) {
		assert.deepEqual(report.errors, [], report.machine);
		for (const { coverage } of report.roots) assert.deepEqual(coverage.failures, [], report.machine);
		if (report.machine in expectedFull) {
			assert.deepEqual(report.gaps, [], report.machine);
			assert.equal(report.covered.length, expectedFull[report.machine], report.machine);
		} else {
			assert.equal(report.machine, "truco_match");
			assert.deepEqual([...report.covered, ...report.gaps].sort(), [...report.declared].sort(), report.machine);
			const minCovered = source ? 30 : 34;
			assert(report.covered.length >= minCovered, `expected >= ${minCovered} covered arrows for truco_match, got ${report.covered.length}`);
		}
	}
	battery.evidence("generated machine histories", JSON.parse(reportJson({ version: 1, host: "reducer", reports })));
});
