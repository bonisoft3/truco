import { suite } from "./battery.ts";
const testCase = suite({ id: "mecha-coverage.integration", host: "pglite", origin: "generated" });

import { parseReportJson, reportJson } from "@bonisoft3/mecha/packages/machine-test/history.ts";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRootWitnesses } from "@bonisoft3/mecha/packages/machine-test/app.ts";
import { checkSqlApp, type SqlAppReport } from "@bonisoft3/mecha/packages/machine-test/check-sql.ts";

testCase("migrated PGlite proof verifies Truco reducers under SQL policies and timers", async (battery) => {
	const app = fileURLToPath(new URL("../", import.meta.url));
	const source = Deno.env.get("MECHA_SQL_SOURCE");
	const report = source ? parseReportJson<SqlAppReport>(await Deno.readTextFile(resolve(app, source))) : await checkSqlApp(
		app,
		fileURLToPath(import.meta.resolve("@bonisoft3/pronto/")),
		fileURLToPath(import.meta.resolve("@bonisoft3/omnishell/")),
		await readRootWitnesses(app),
		{ offline: true, generatedFuelBudget: 0 },
	);
	const serialized = reportJson(report);
	const sqlReport = Deno.env.get("MECHA_SQL_REPORT");
	if (sqlReport) {
		const target = resolve(app, sqlReport);
		await Deno.mkdir(dirname(target), { recursive: true });
		await Deno.writeTextFile(target, serialized);
	}
	battery.evidence("generated machine histories", JSON.parse(serialized));
	for (const machine of [...report.reports, ...report.rowReports]) {
		assert.deepEqual(machine.errors, [], machine.machine);
		for (const root of machine.roots) assert.deepEqual(root.coverage.failures, [], machine.machine);
	}
	const call = report.reports.find((m) => m.machine === "truco_call")!;
	assert.equal(call.covered.length, 4);
	assert.deepEqual(call.gaps, []);
	const presence = report.reports.find((m) => m.machine === "truco_presence")!;
	assert.equal(presence.covered.length, 9);
	assert.deepEqual(presence.gaps, []);
	const challenge = report.reports.find((m) => m.machine === "truco_challenge")!;
	assert(challenge.covered.length >= 3);
	assert(challenge.gaps.every(id => id === '["offered","accept",0]'));
	const voice = report.reports.find((m) => m.machine === "truco_voice")!;
	assert.deepEqual([...voice.covered, ...voice.gaps].sort(), [...voice.declared].sort());
	const match = report.reports.find((m) => m.machine === "truco_match")!;
	assert.deepEqual([...match.covered, ...match.gaps].sort(), [...match.declared].sort(), match.machine);
	const minCovered = source ? 30 : 34;
	assert(match.covered.length >= minCovered, `expected >= ${minCovered} covered arrows for truco_match, got ${match.covered.length}`);
});
