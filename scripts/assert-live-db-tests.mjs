#!/usr/bin/env node
"use strict";

import fs from "node:fs";

const reportPath = process.argv[2] || "live-db-vitest.json";
if (!process.env.DATABASE_URL) {
  console.error("Live database tests require DATABASE_URL in CI.");
  process.exit(1);
}

let report;
try {
  report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
} catch (error) {
  console.error("Unable to read Vitest JSON report: " + error.message);
  process.exit(1);
}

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
  console.error("No live database tests were reported; the suite may have been skipped.");
  process.exit(1);
}
if (unexpectedSkips.length > 0 || passed.length + documentedSkips.length !== liveAssertions.length) {
  console.error(
    "Live database tests must all execute unless marked TODO(ci); found " +
      unexpectedSkips.length +
      " unexpected skipped test(s)."
  );
  process.exit(1);
}
