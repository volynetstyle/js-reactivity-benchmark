import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import catalog from "../src/frameworkCatalog.json";

// Adapter counts and tables in the documentation are derived from the worker
// catalog: an active adapter missing from the docs, or a stale count, fails.
const read = (file: string) =>
  readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const count = catalog.length;

test("documented adapter counts match the worker catalog", () => {
  expect(read("README.md")).toContain(
    `The default run contains ${count} library/version rows`
  );
  const audit = read("docs/adapter-audit.md");
  expect(audit).toContain(`consists of the ${count} entries`);
  expect(audit).toContain(`for all ${count} active rows`);
  expect(read("docs/production.md")).toContain(`for all ${count} frameworks`);
});

test("the README adapter table lists every active adapter exactly once", () => {
  const readme = read("README.md");
  const start = readme.indexOf("## Framework Adapters");
  const end = readme.indexOf("outside the default comparison", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const table = readme.slice(start, end);
  const linked = [...table.matchAll(/\]\(src\/frameworks\/([^)]+)\.ts\)/g)].map(
    (match) => match[1]
  );
  expect([...linked].sort()).toEqual(
    catalog.map((entry) => entry.module).sort()
  );
});

test("the semantics matrix and adapter audit cover reflex-quant", () => {
  expect(read("SEMANTICS.md")).toMatch(/^\| reflex-quant\s+\|/m);
  expect(read("docs/adapter-audit.md")).toMatch(/^\| Reflex Quant\s+\|/m);
});
