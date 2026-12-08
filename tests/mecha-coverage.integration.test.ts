import { suite } from "./battery.ts";
const testCase = suite({ id: "mecha-coverage.integration", host: "pglite", origin: "generated" });

import { reportJson } from "@bonisoft3/mecha/packages/machine-test/history.ts";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRootWitnesses } from "@bonisoft3/mecha/packages/machine-test/app.ts";
import { checkSqlApp } from "@bonisoft3/mecha/packages/machine-test/check-sql.ts";

testCase("migrated PGlite proof verifies Truco reducers under SQL policies and timers", async (battery) => {
	const app = fileURLToPath(new URL("../", import.meta.url));
	const report = await checkSqlApp(
		app,
		fileURLToPath(import.meta.resolve("@bonisoft3/pronto/")),
		fileURLToPath(import.meta.resolve("@bonisoft3/omnishell/")),
		await readRootWitnesses(app),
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
	assert.equal(challenge.covered.length, 3);
	assert.deepEqual(challenge.gaps, ['["offered","accept",0]']);
	const voice = report.reports.find((m) => m.machine === "truco_voice")!;
	assert.equal(voice.covered.length, 0);
	assert.deepEqual(voice.gaps, voice.declared);
	const match = report.reports.find((m) => m.machine === "truco_match")!;
	assert(match.covered.length >= 34, `expected >= 34 covered arrows for truco_match, got ${match.covered.length}`);
});
