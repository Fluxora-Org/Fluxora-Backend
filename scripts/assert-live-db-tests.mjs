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
import fs from "node:fs";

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
const assertions = (report.testResults || []).flatMap(function (file) {
  return file.assertionResults || [];
});
const liveAssertions = assertions.filter(function (test) {
  return (test.ancestorTitles || []).some(function (title) {
    return title.includes("live DB");
  });
});
const skipped = liveAssertions.filter(function (test) {
  return test.status === "pending" || test.status === "skipped" || test.status === "todo";
});
const passed = liveAssertions.filter(function (test) {
  return test.status === "passed";
});
const isDocumentedTodoSkip = function (test) {
  return (test.title || "").includes("TODO(ci)");
};
const documentedSkips = skipped.filter(isDocumentedTodoSkip);
const unexpectedSkips = skipped.filter(function (test) {
  return !isDocumentedTodoSkip(test);
});

console.log("Live database tests executed: " + passed.length);
if (documentedSkips.length > 0) {
  console.log("Documented TODO(ci) live database skips: " + documentedSkips.length);
}
if (liveAssertions.length === 0) {
  fail("No live database tests were reported; the suite may have been skipped.");
}
if (skipped.length > 0 || passed.length !== liveAssertions.length) {
  fail(`Live database tests must all execute; found ${skipped.length} skipped test(s).`);
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LIVE_DB_TITLE_PATTERN = /live (db|postgresql)/i;

const SKIPPED_STATUSES = new Set(['pending', 'skipped', 'todo']);

function normalizePath(filePath) {
  return String(filePath || '').replace(/\\/g, '/');
}

function matchesSuitePath(reportFileName, expectedSuite) {
  const normalizedFile = normalizePath(reportFileName);
  const normalizedExpected = normalizePath(expectedSuite).replace(/^\.\//, '');
  return (
    normalizedFile === normalizedExpected ||
    normalizedFile.endsWith('/' + normalizedExpected)
  );
}

export function isLiveDbAssertion(assertion) {
  return (assertion?.ancestorTitles || []).some((title) =>
    LIVE_DB_TITLE_PATTERN.test(title),
  );
}

export function evaluateLiveDbReport(report, options = {}) {
  const testResults = Array.isArray(report?.testResults) ? report.testResults : [];
  const expectedSuites = Array.isArray(options.expectedSuites)
    ? options.expectedSuites.filter(Boolean)
    : [];

  const assertions = testResults.flatMap((file) => file?.assertionResults || []);
  const liveAssertions = assertions.filter(isLiveDbAssertion);
  const skipped = liveAssertions.filter((test) => SKIPPED_STATUSES.has(test.status));
  const passed = liveAssertions.filter((test) => test.status === 'passed');

  const missingSuites = [];
  for (const expected of expectedSuites) {
    const matchingFiles = testResults.filter((file) =>
      matchesSuitePath(file?.name, expected),
    );
    const fileLiveAssertions = matchingFiles
      .flatMap((file) => file?.assertionResults || [])
      .filter(isLiveDbAssertion);
    const filePassed = fileLiveAssertions.filter((test) => test.status === 'passed');
    const fileSkipped = fileLiveAssertions.filter((test) =>
      SKIPPED_STATUSES.has(test.status),
    );

    if (
      fileLiveAssertions.length === 0 ||
      filePassed.length === 0 ||
      fileSkipped.length > 0 ||
      filePassed.length !== fileLiveAssertions.length
    ) {
      missingSuites.push(expected);
    }
  }

  const message = 'Live database tests executed: ' + passed.length;

  if (liveAssertions.length === 0) {
    return {
      ok: false,
      liveAssertions,
      passed,
      skipped,
      missingSuites,
      message,
      error: 'No live database tests were reported; the suite may have been skipped.',
    };
  }

  if (missingSuites.length > 0) {
    return {
      ok: false,
      liveAssertions,
      passed,
      skipped,
      missingSuites,
      message,
      error:
        'Live database tests must all execute; missing or skipped expected suite(s): ' +
        missingSuites.join(', '),
    };
  }

  if (skipped.length > 0 || passed.length !== liveAssertions.length) {
    return {
      ok: false,
      liveAssertions,
      passed,
      skipped,
      missingSuites,
      message,
      error:
        'Live database tests must all execute; found ' +
        skipped.length +
        ' skipped test(s).',
    };
  }

  return {
    ok: true,
    liveAssertions,
    passed,
    skipped,
    missingSuites,
    message,
    error: null,
  };
}

export function run(argv = process.argv.slice(2), env = process.env, log = console) {
  const reportPath = argv[0] || 'live-db-vitest.json';
  const expectedSuites = argv.slice(1);

  if (!env.DATABASE_URL) {
    log.error('Live database tests require DATABASE_URL in CI.');
    return 1;
  }

  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  } catch (error) {
    log.error('Unable to read Vitest JSON report: ' + error.message);
    return 1;
  }

  const result = evaluateLiveDbReport(report, { expectedSuites });
  log.log(result.message);
  if (!result.ok) {
    log.error(result.error);
    return 1;
  }

  return 0;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = run();
if (unexpectedSkips.length > 0 || passed.length + documentedSkips.length !== liveAssertions.length) {
  console.error(
    "Live database tests must all execute unless marked TODO(ci); found " +
      unexpectedSkips.length +
      " unexpected skipped test(s)."
  );
  process.exit(1);
}
