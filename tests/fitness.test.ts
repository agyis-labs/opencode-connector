import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  formatFitnessReport,
  runFitnessCheck,
  type FitnessReport,
} from "../scripts/check-fitness.ts";
import { redactOptionalText } from "../src/redaction.ts";
import type { RedactionStats } from "../src/types.ts";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const tempRoots: string[] = [];

function createTempRepo(
  files: Readonly<Record<string, string>>,
  packageJson: Record<string, unknown> = {
    name: "fitness-fixture",
    version: "0.0.0",
    type: "module",
  },
): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agyis-occ-fitness-"));
  tempRoots.push(dir);

  writeFileSync(
    path.join(dir, "package.json"),
    `${JSON.stringify(packageJson, null, 2)}\n`,
    "utf8",
  );

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }

  return dir;
}

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("architectural fitness gate (scripts/check-fitness.ts)", () => {
  test("detects direct 2-node and transitive 3-node import cycles while passing acyclic diamond DAG", () => {
    const directCycleRoot = createTempRepo({
      "src/a.ts": 'import { b } from "./b.ts";\nexport const a = b + 1;\n',
      "src/b.ts": 'import { a } from "./a.ts";\nexport const b = a + 1;\n',
    });

    const directReport = runFitnessCheck({ rootDir: directCycleRoot });
    expect(directReport.ok).toBe(false);
    const directCycles = directReport.violations.filter(
      (v) => v.rule === "import-cycle",
    );
    expect(directCycles).toHaveLength(1);
    expect(directCycles[0]?.detail).toBe("src/a.ts -> src/b.ts -> src/a.ts");

    const transitiveCycleRoot = createTempRepo({
      "src/a.ts": 'export { b } from "./b.ts";\n',
      "src/b.ts": 'export async function loadC() { return import("./c.ts"); }\nexport const b = 1;\n',
      "src/c.ts": 'import { b } from "./a.ts";\nexport const c = b;\n',
    });

    const transitiveReport = runFitnessCheck({ rootDir: transitiveCycleRoot });
    expect(transitiveReport.ok).toBe(false);
    const transitiveCycles = transitiveReport.violations.filter(
      (v) => v.rule === "import-cycle",
    );
    expect(transitiveCycles).toHaveLength(1);
    expect(transitiveCycles[0]?.detail).toBe(
      "src/a.ts -> src/b.ts -> src/c.ts -> src/a.ts",
    );

    const diamondRoot = createTempRepo({
      "src/a.ts": 'import { b } from "./b.ts";\nimport { c } from "./c.ts";\nexport const a = b + c;\n',
      "src/b.ts": 'import { d } from "./d.ts";\nexport const b = d + 1;\n',
      "src/c.ts": 'import { d } from "./d.ts";\nexport const c = d + 2;\n',
      "src/d.ts": "export const d = 40;\n",
    });

    const diamondReport = runFitnessCheck({ rootDir: diamondRoot });
    expect(diamondReport.ok).toBe(true);
    expect(diamondReport.violations).toHaveLength(0);
    expect(diamondReport.summary.importEdgeCount).toBe(4);
  });

  test("rejects layer boundary imports from src/ into tests/ or scripts/", () => {
    const root = createTempRepo({
      "src/feature.ts": [
        'import { helper } from "../tests/helper.ts";',
        'import { tool } from "../scripts/tool.ts";',
        "export const value = [helper, tool];",
        "",
      ].join("\n"),
      "tests/helper.ts": "export const helper = 1;\n",
      "scripts/tool.ts": "export const tool = 2;\n",
    });

    const report = runFitnessCheck({ rootDir: root });
    expect(report.ok).toBe(false);
    const boundaryViolations = report.violations.filter(
      (v) => v.rule === "layer-boundary",
    );
    expect(boundaryViolations).toHaveLength(2);
    expect(boundaryViolations.map((v) => v.detail)).toEqual([
      "tests/helper.ts",
      "scripts/tool.ts",
    ]);
    expect(boundaryViolations[0]?.line).toBe(1);
    expect(boundaryViolations[1]?.line).toBe(2);
  });

  test("enforces file-size ceilings for src/ and scripts/", () => {
    const linesOfCode = (count: number): string =>
      `${Array.from({ length: count }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`;

    const root = createTempRepo({
      "src/exact.ts": linesOfCode(10),
      "src/oversized.ts": linesOfCode(11),
      "scripts/oversized-script.ts": linesOfCode(16),
    });

    const report = runFitnessCheck({
      rootDir: root,
      maxSrcLines: 10,
      maxScriptLines: 15,
    });

    expect(report.ok).toBe(false);
    const sizeViolations = report.violations.filter(
      (v) => v.rule === "file-size-ceiling",
    );
    expect(sizeViolations).toHaveLength(2);
    expect(sizeViolations.map((v) => v.file)).toEqual([
      "scripts/oversized-script.ts",
      "src/oversized.ts",
    ]);
    expect(report.summary.maxSrcFileLines).toBe(11);
    expect(report.summary.maxSrcFilePath).toBe("src/oversized.ts");
    expect(report.summary.maxScriptFileLines).toBe(16);
    expect(report.summary.maxScriptFilePath).toBe(
      "scripts/oversized-script.ts",
    );
  });

  test("detects any types via AST with zero false positives in string literals or comments", () => {
    const root = createTempRepo({
      "src/bad-any.ts": [
        "export const a: any = 1;",
        "export const b = (2 as unknown) as any;",
        "export const c: any[] = [];",
        "export const d: Promise<any> = Promise.resolve(3);",
        "",
      ].join("\n"),
      "src/clean-strings.ts": [
        "// const ignoredComment: any = 1; x as any",
        'export const literal = "const x: any = 1; y as any; Promise<any>";',
        "export const tpl = `const z: any[] = [];`;",
        "export const any = 42;",
        "",
      ].join("\n"),
    });

    const report = runFitnessCheck({ rootDir: root });
    expect(report.ok).toBe(false);
    const anyViolations = report.violations.filter((v) => v.rule === "no-any");
    expect(anyViolations).toHaveLength(4);
    expect(anyViolations.every((v) => v.file === "src/bad-any.ts")).toBe(true);
    expect(anyViolations.map((v) => v.line)).toEqual([1, 2, 3, 4]);
  });

  test("detects trailing-slash directory import cycles (./, ../, ./sub/) and backslash layer boundaries", () => {
    const trailingSlashRoot = createTempRepo({
      "src/index.ts": 'import { sub } from "./sub/";\nexport const rootVal = sub;\n',
      "src/sub/index.ts": 'import { leaf } from "./leaf.ts";\nexport const sub = leaf;\n',
      "src/sub/leaf.ts": 'import { rootVal } from "../";\nimport { sub } from "./";\nexport const leaf = rootVal + sub;\n',
    });

    const trailingReport = runFitnessCheck({ rootDir: trailingSlashRoot });
    expect(trailingReport.ok).toBe(false);
    const cycles = trailingReport.violations
      .filter((v) => v.rule === "import-cycle")
      .map((v) => v.detail);
    expect(cycles).toContain("src/index.ts -> src/sub/index.ts -> src/sub/leaf.ts -> src/index.ts");
    expect(cycles).toContain("src/sub/index.ts -> src/sub/leaf.ts -> src/sub/index.ts");

    const backslashRoot = createTempRepo({
      "src/win.ts": 'import { h } from "..\\\\tests\\\\h.ts";\nexport const x = h;\n',
      "tests/h.ts": "export const h = 1;\n",
    });

    const backslashReport = runFitnessCheck({ rootDir: backslashRoot });
    expect(backslashReport.ok).toBe(false);
    const boundaries = backslashReport.violations.filter(
      (v) => v.rule === "layer-boundary",
    );
    expect(boundaries).toHaveLength(1);
    expect(boundaries[0]?.detail).toBe("tests/h.ts");
  });

  test("detects @ts-ignore, @ts-expect-error, and @ts-nocheck in comments only, ignoring string literals", () => {
    const root = createTempRepo({
      "src/suppressed.ts": [
        "// @ts-nocheck",
        "// @ts-ignore legacy",
        "export const a = 1;",
        "/* @ts-expect-error deliberate */",
        "export const b = 2;",
        "export function f(): void { /* @ts-ignore inside-empty-block */ }",
        "",
      ].join("\n"),
      "src/clean-docs.ts": [
        'export const textA = "// @ts-ignore and @ts-nocheck are forbidden";',
        "export const textB = `/* @ts-expect-error */`;",
        "export const regex = /\\/\\/ @ts-ignore/;",
        "",
      ].join("\n"),
    });

    const report = runFitnessCheck({ rootDir: root });
    expect(report.ok).toBe(false);
    const suppressionViolations = report.violations.filter(
      (v) => v.rule === "no-ts-suppression",
    );
    expect(suppressionViolations).toHaveLength(4);
    expect(
      suppressionViolations.every((v) => v.file === "src/suppressed.ts"),
    ).toBe(true);
    expect(suppressionViolations.map((v) => v.line)).toEqual([1, 2, 4, 6]);
    expect(suppressionViolations[0]?.detail).toBe("@ts-nocheck");
  });

  test("detects empty catch blocks including semicolons and nested empty blocks while allowing non-empty catch", () => {
    const root = createTempRepo({
      "src/catches.ts": [
        "export function badOne(): void {",
        "  try { throw new Error('x'); } catch {}",
        "}",
        "export function badTwo(): void {",
        "  try { throw new Error('y'); } catch (err) { /* comment only */ }",
        "}",
        "export function badThree(): void {",
        "  try { throw new Error('z'); } catch { ; }",
        "}",
        "export function badFour(): void {",
        "  try { throw new Error('w'); } catch (e) { { ; {} } }",
        "}",
        "export function goodOne(): string {",
        "  try { return 'ok'; } catch (err) { return String(err); }",
        "}",
        "",
      ].join("\n"),
    });

    const report = runFitnessCheck({ rootDir: root });
    expect(report.ok).toBe(false);
    const catchViolations = report.violations.filter(
      (v) => v.rule === "no-empty-catch",
    );
    expect(catchViolations).toHaveLength(4);
    expect(catchViolations.map((v) => v.line)).toEqual([2, 5, 8, 11]);
  });

  test("detects CommonJS require(), require.*, import = require(), module.exports, exports.*, and template-literal evasions", () => {
    const root = createTempRepo({
      "src/cjs.ts": [
        'import testHelper = require("../tests/helper.ts");',
        'const fsMod = require("node:fs");',
        'const resolved = require.resolve("./esm-clean.ts");',
        "const cached = require.cache;",
        'const mainMod = require["main"];',
        "module.exports = { fsMod, resolved, cached, mainMod, testHelper };",
        "module[`exports`] = {};",
        "exports.extra = 1;",
        "",
      ].join("\n"),
      "src/esm-clean.ts": [
        "const helper = { require: Object.assign((x: string): string => x, { resolve: (y: string): string => y }) };",
        'export const ok = helper.require("safe");',
        'export const ok2 = helper.require.resolve("safe");',
        'export const doc = "module.exports = require(\'fs\')";',
        "",
      ].join("\n"),
      "tests/helper.ts": "export const helper = 1;\n",
    });

    const report = runFitnessCheck({ rootDir: root });
    expect(report.ok).toBe(false);
    const cjsViolations = report.violations.filter(
      (v) => v.rule === "no-commonjs",
    );
    expect(cjsViolations).toHaveLength(8);
    expect(cjsViolations.every((v) => v.file === "src/cjs.ts")).toBe(true);
    expect(cjsViolations.map((v) => v.detail)).toEqual([
      "import=require()",
      "require()",
      "require.*",
      "require.*",
      "require.*",
      "module.exports",
      "module.exports",
      "exports.*",
    ]);

    const boundaryViolations = report.violations.filter(
      (v) => v.rule === "layer-boundary",
    );
    expect(boundaryViolations).toHaveLength(1);
    expect(boundaryViolations[0]?.file).toBe("src/cjs.ts");
    expect(boundaryViolations[0]?.detail).toBe("tests/helper.ts");

    const tplCycleRoot = createTempRepo({
      "src/a.ts": "export const loadB = () => import(`./b.ts`);\n",
      "src/b.ts": "export const loadA = () => import(`./a.ts`);\n",
    });
    const tplReport = runFitnessCheck({ rootDir: tplCycleRoot });
    expect(tplReport.ok).toBe(false);
    expect(
      tplReport.violations.some(
        (v) =>
          v.rule === "import-cycle" &&
          v.detail === "src/a.ts -> src/b.ts -> src/a.ts",
      ),
    ).toBe(true);
  });

  test("rejects non-empty runtime dependencies in package.json", () => {
    const badRoot = createTempRepo(
      { "src/a.ts": "export const a = 1;\n" },
      {
        name: "has-deps",
        version: "0.0.0",
        type: "module",
        dependencies: { "left-pad": "^1.3.0" },
      },
    );

    const badReport = runFitnessCheck({ rootDir: badRoot });
    expect(badReport.ok).toBe(false);
    const depViolations = badReport.violations.filter(
      (v) => v.rule === "zero-runtime-deps",
    );
    expect(depViolations).toHaveLength(1);
    expect(depViolations[0]?.message).toContain("left-pad");

    const emptyDepsRoot = createTempRepo(
      { "src/a.ts": "export const a = 1;\n" },
      {
        name: "empty-deps",
        version: "0.0.0",
        type: "module",
        dependencies: {},
      },
    );
    expect(runFitnessCheck({ rootDir: emptyDepsRoot }).ok).toBe(true);
  });

  test("enforces public OSS hygiene for home paths (including Windows lowercase), live host username in tests/, and .dirtyroom/", () => {
    const root = createTempRepo({
      "src/leak.ts": [
        'export const p1 = "/home/realdev/secret";',
        'export const p2 = "/Users/realdev/project";',
        'export const p3 = "C:\\\\Users\\\\realdev\\\\AppData";',
        'export const p4 = "c:\\\\users\\\\realdev\\\\secret";',
        'export const safeUrl = "https://api.example.com/users/realdev";',
        'export const safeRunner = "C:\\\\Users\\\\runneradmin\\\\work";',
        "",
      ].join("\n"),
      "src/.dirtyroom/raw.ts": "export const x = 1;\n",
      "tests/.dirtyroom/leak.ts": "export const y = 1;\n",
      "tests/fixture.test.ts": [
        'export const synthetic = "/home/realdev/synthetic-ok";',
        'export const leakedHost = "/home/customhostdev/private";',
        "",
      ].join("\n"),
      "docs/guide.md": [
        "Safe placeholders: /home/<user>/repo, /home/alice/repo, /Users/user/app, C:\\Users\\dev\\work, /home/runner/work, C:\\Users\\runneradmin\\work",
        "Bad doc leak: /home/anotherdev/private",
        "",
      ].join("\n"),
      "README.md": "Accidental host path: /home/customhostdev/notes\n",
    });

    const report = runFitnessCheck({
      rootDir: root,
      hostUsername: "customhostdev",
    });
    expect(report.ok).toBe(false);
    const ossViolations = report.violations.filter(
      (v) => v.rule === "oss-hygiene",
    );
    expect(ossViolations).toHaveLength(9);

    expect(
      ossViolations.some(
        (v) => v.file === "src/.dirtyroom" && v.detail === "dirtyroom",
      ),
    ).toBe(true);
    expect(
      ossViolations.some(
        (v) => v.file === "tests/.dirtyroom" && v.detail === "dirtyroom",
      ),
    ).toBe(true);

    const srcLeaks = ossViolations.filter((v) => v.file === "src/leak.ts");
    expect(srcLeaks.map((v) => v.line)).toEqual([1, 2, 3, 4]);

    const testLeaks = ossViolations.filter(
      (v) => v.file === "tests/fixture.test.ts",
    );
    expect(testLeaks).toHaveLength(1);
    expect(testLeaks[0]?.line).toBe(2);
    expect(testLeaks[0]?.detail).toBe("live-host-home-path");

    const readmeViolation = ossViolations.find((v) => v.file === "README.md");
    expect(readmeViolation?.detail).toBe("live-host-home-path");
    expect(readmeViolation?.message).not.toContain("customhostdev");

    const docViolations = ossViolations.filter(
      (v) => v.file === "docs/guide.md",
    );
    expect(docViolations).toHaveLength(1);
    expect(docViolations[0]?.line).toBe(2);
  });

  test("CLI mode supports --json, human report formatting, and deterministic exit codes 0 / 1 / 2", () => {
    const cleanRoot = createTempRepo({
      "src/index.ts": "export const ok = true;\n",
    });
    const dirtyRoot = createTempRepo({
      "src/bad.ts": "export const bad: any = 1;\n",
    });

    const cleanProc = Bun.spawnSync(
      [
        process.execPath,
        "run",
        "scripts/check-fitness.ts",
        "--root",
        cleanRoot,
        "--json",
      ],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(cleanProc.exitCode).toBe(0);
    const cleanJson = JSON.parse(
      new TextDecoder().decode(cleanProc.stdout),
    ) as FitnessReport;
    expect(cleanJson.ok).toBe(true);
    expect(cleanJson.violations).toHaveLength(0);

    const dirtyProc = Bun.spawnSync(
      [
        process.execPath,
        "run",
        "scripts/check-fitness.ts",
        "--root",
        dirtyRoot,
        "--json",
      ],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(dirtyProc.exitCode).toBe(1);
    const dirtyJson = JSON.parse(
      new TextDecoder().decode(dirtyProc.stdout),
    ) as FitnessReport;
    expect(dirtyJson.ok).toBe(false);
    expect(dirtyJson.violations.some((v) => v.rule === "no-any")).toBe(true);

    const formatted = formatFitnessReport(dirtyJson);
    expect(formatted).toContain("Architectural Fitness Gate: FAIL");
    expect(formatted).toContain("src/bad.ts:1:");
    expect(formatted).toContain("[no-any]");

    const badArgsProc = Bun.spawnSync(
      [process.execPath, "run", "scripts/check-fitness.ts", "--unknown-flag"],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(badArgsProc.exitCode).toBe(2);
  });

  test("real repository self-check passes with zero architectural fitness violations", () => {
    const report = runFitnessCheck({ rootDir: REPO_ROOT });
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.summary.srcFilesChecked).toBeGreaterThan(0);
    expect(report.summary.importEdgeCount).toBeGreaterThan(0);
    expect(report.summary.maxSrcFileLines).toBeLessThanOrEqual(850);
    expect(report.summary.maxScriptFileLines).toBeLessThanOrEqual(1200);
  });
});

describe("shared redactOptionalText helper", () => {
  test("returns null with empty stats for null/undefined and accumulates bucket stats for strings", () => {
    const bucket: RedactionStats[] = [];

    const nullRes = redactOptionalText(null, { homeDir: "/home/alice" }, bucket);
    expect(nullRes.value).toBeNull();
    expect(nullRes.stats.secretsRedacted).toBe(0);
    expect(bucket).toHaveLength(0);

    const undefRes = redactOptionalText(
      undefined,
      { homeDir: "/home/alice" },
      bucket,
    );
    expect(undefRes.value).toBeNull();
    expect(bucket).toHaveLength(0);

    const textRes = redactOptionalText(
      "/home/alice/config token=sk-ant-1234567890abcdef1234",
      { homeDir: "/home/alice" },
      bucket,
    );
    expect(textRes.value).toBe("~/config token=[REDACTED:SECRET]");
    expect(textRes.stats.pathsAnonymized).toBe(1);
    expect(textRes.stats.secretsRedacted).toBe(1);
    expect(bucket).toHaveLength(1);
  });
});
