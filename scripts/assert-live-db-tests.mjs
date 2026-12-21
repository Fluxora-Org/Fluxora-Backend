#!/usr/bin/env node
/**
 * Verifies the checked-in live-DB suite manifest and (optionally) a Vitest JSON
 * report from that run.
 *
 * Usage:
 *   node scripts/assert-live-db-tests.mjs
 *   node scripts/assert-live-db-tests.mjs live-db-vitest.json
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const manifestPath = path.join(repoRoot, "tests", "db", "live-db.suites.json");
const reportPath = process.argv[2];

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!process.env.DATABASE_URL) {
  fail("Live database tests require DATABASE_URL in CI.");
}

let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
} catch (error) {
  fail(`Unable to read live DB manifest at ${manifestPath}: ${error.message}`);
}

const suites = Array.isArray(manifest?.suites) ? manifest.suites : null;
if (!suites || suites.length === 0 || suites.some((s) => typeof s !== "string" || !s.trim())) {
  fail(`Invalid live DB manifest at ${manifestPath}: expected non-empty "suites" string array`);
}

const missingFiles = suites.filter((suite) => !fs.existsSync(path.join(repoRoot, suite)));
if (missingFiles.length > 0) {
  fail(`Live DB manifest references missing suite(s):\n${missingFiles.map((s) => `  - ${s}`).join("\n")}`);
}

console.log(`Live DB manifest OK (${suites.length} suite(s)).`);

if (!reportPath) {
  process.exit(0);
}

let report;
try {
  report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
} catch (error) {
  fail(`Unable to read Vitest JSON report: ${error.message}`);
}

const assertions = (report.testResults || []).flatMap((file) => file.assertionResults || []);
const liveAssertions = assertions.filter((test) =>
  (test.ancestorTitles || []).some((title) => title.includes("live DB"))
);
const skipped = liveAssertions.filter(
  (test) => test.status === "pending" || test.status === "skipped" || test.status === "todo"
);
const passed = liveAssertions.filter((test) => test.status === "passed");

console.log(`Live database tests executed: ${passed.length}`);
if (liveAssertions.length === 0) {
  fail("No live database tests were reported; the suite may have been skipped.");
}
if (skipped.length > 0 || passed.length !== liveAssertions.length) {
  fail(`Live database tests must all execute; found ${skipped.length} skipped test(s).`);
}
