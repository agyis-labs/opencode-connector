#!/usr/bin/env bun

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

export type FitnessRule =
  | "import-cycle"
  | "layer-boundary"
  | "file-size-ceiling"
  | "no-any"
  | "no-ts-suppression"
  | "no-empty-catch"
  | "no-commonjs"
  | "zero-runtime-deps"
  | "oss-hygiene";

export interface FitnessViolation {
  readonly rule: FitnessRule;
  readonly file: string;
  readonly line: number | null;
  readonly column: number | null;
  readonly message: string;
  readonly detail?: string | undefined;
}

export interface FitnessCheckOptions {
  readonly rootDir?: string | undefined;
  readonly maxSrcLines?: number | undefined;
  readonly maxScriptLines?: number | undefined;
  readonly hostUsername?: string | null | undefined;
}

export interface FitnessSummary {
  readonly srcFilesChecked: number;
  readonly testFilesChecked: number;
  readonly scriptFilesChecked: number;
  readonly docFilesChecked: number;
  readonly totalFilesChecked: number;
  readonly importEdgeCount: number;
  readonly maxSrcFileLines: number;
  readonly maxSrcFilePath: string | null;
  readonly maxScriptFileLines: number;
  readonly maxScriptFilePath: string | null;
  readonly maxSrcLinesCeiling: number;
  readonly maxScriptLinesCeiling: number;
  readonly violationCount: number;
}

export interface FitnessReport {
  readonly ok: boolean;
  readonly rootDir: string;
  readonly summary: FitnessSummary;
  readonly violations: readonly FitnessViolation[];
}

export const DEFAULT_MAX_SRC_LINES = 850;
export const DEFAULT_MAX_SCRIPT_LINES = 1200;

const ROOT_DOC_FILES: readonly string[] = ["README.md", "roadmap.md", "AGENTS.md"];

const GENERIC_DOC_USERNAMES: ReadonlySet<string> = new Set([
  "<user>", "<username>", "user", "alice", "bob", "dev", "example", "runner", "runneradmin", "admin", "test",
]);

const HOME_DIR_PATH_PATTERN =
  /(?:\/home\/|\/Users\/|[A-Za-z]:\\{1,2}[Uu]sers\\{1,2})([A-Za-z0-9._-]+)/g;

const TS_SUPPRESSION_PATTERN = /@ts-(?:ignore|expect-error|nocheck)\b/g;

const ASSIGNMENT_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken, ts.SyntaxKind.SlashEqualsToken, ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken, ts.SyntaxKind.BarEqualsToken, ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function addViolation(
  violations: FitnessViolation[],
  rule: FitnessRule,
  file: string,
  message: string,
  loc?: { readonly line: number | null; readonly column: number | null },
  detail?: string,
): void {
  violations.push({
    rule,
    file,
    line: loc?.line ?? null,
    column: loc?.column ?? null,
    message,
    ...(detail !== undefined ? { detail } : {}),
  });
}

function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  const trimmed = content.endsWith("\n") ? content.slice(0, -1) : content;
  return trimmed.length === 0 ? 1 : trimmed.split("\n").length;
}

function detectHostUsername(explicit?: string | null): string | null {
  if (explicit !== undefined) {
    const trimmed = explicit?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
  }
  const envUser = (process.env["USER"] ?? process.env["USERNAME"] ?? "").trim();
  if (envUser.length > 0) return envUser;
  try {
    const infoName = userInfo().username.trim();
    return infoName.length > 0 ? infoName : null;
  } catch (error) {
    void error;
    return null;
  }
}

interface ScannedDirectoryResult {
  readonly files: readonly string[];
  readonly dirtyroomPaths: readonly string[];
}

function scanDirectoryFiles(
  rootDir: string,
  subDir: string,
  extension: string,
  flagDirtyroom: boolean,
): ScannedDirectoryResult {
  const startAbs = path.join(rootDir, subDir);
  if (!existsSync(startAbs)) return { files: [], dirtyroomPaths: [] };

  let isDir = false;
  try {
    isDir = statSync(startAbs).isDirectory();
  } catch (error) {
    void error;
    return { files: [], dirtyroomPaths: [] };
  }
  if (!isDir) return { files: [], dirtyroomPaths: [] };

  const files: string[] = [];
  const dirtyroomPaths: string[] = [];

  function walk(absDir: string, relDir: string): void {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const nextAbs = path.join(absDir, entry.name);
      const nextRel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
      if (flagDirtyroom && entry.name.toLowerCase() === ".dirtyroom") {
        dirtyroomPaths.push(nextRel);
        continue;
      }
      if (entry.isDirectory()) {
        walk(nextAbs, nextRel);
      } else if (entry.isFile() && entry.name.endsWith(extension)) {
        files.push(nextRel);
      }
    }
  }

  walk(startAbs, toPosixPath(subDir));
  files.sort((a, b) => a.localeCompare(b));
  dirtyroomPaths.sort((a, b) => a.localeCompare(b));
  return { files, dirtyroomPaths };
}

function getLineCol(sourceFile: ts.SourceFile, pos: number): { readonly line: number; readonly column: number } {
  const lc = sourceFile.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character + 1 };
}

function resolveRelativeSrcImport(
  fromRelPath: string,
  specifier: string,
  srcFileSet: ReadonlySet<string>,
): { readonly normalizedTarget: string; readonly resolvedSrcFile: string | null; readonly violatesLayerBoundary: boolean } {
  const posixSpecifier = specifier.replace(/\\/g, "/");
  const rawTarget = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), posixSpecifier));
  const normalizedTarget = rawTarget.length > 1 ? rawTarget.replace(/\/+$/, "") : rawTarget;
  const violatesLayerBoundary =
    normalizedTarget === "tests" ||
    normalizedTarget.startsWith("tests/") ||
    normalizedTarget === "scripts" ||
    normalizedTarget.startsWith("scripts/");

  const candidates = [normalizedTarget];
  if (!normalizedTarget.endsWith(".ts")) {
    candidates.push(`${normalizedTarget}.ts`, `${normalizedTarget}/index.ts`);
  }
  if (normalizedTarget.endsWith(".js")) {
    candidates.push(`${normalizedTarget.slice(0, -3)}.ts`);
  }

  const resolvedSrcFile = candidates.find((candidate) => srcFileSet.has(candidate)) ?? null;
  return { normalizedTarget, resolvedSrcFile, violatesLayerBoundary };
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function isExportsRootExpression(expr: ts.Expression): boolean {
  let current: ts.Expression = unwrapParens(expr);
  while (
    ts.isPropertyAccessExpression(current) ||
    ts.isElementAccessExpression(current)
  ) {
    current = unwrapParens(current.expression);
  }
  return ts.isIdentifier(current) && current.text === "exports";
}

function isEffectivelyEmptyBlock(block: ts.Block): boolean {
  return block.statements.every(
    (stmt) => ts.isEmptyStatement(stmt) || (ts.isBlock(stmt) && isEffectivelyEmptyBlock(stmt)),
  );
}

function checkTsCommentsForSuppressions(
  sourceFile: ts.SourceFile,
  content: string,
  relPath: string,
  violations: FitnessViolation[],
): void {
  const seenRangeStarts = new Set<number>();

  const inspectRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
    if (ranges === undefined) return;
    for (const range of ranges) {
      if (seenRangeStarts.has(range.pos)) continue;
      seenRangeStarts.add(range.pos);
      const commentText = content.slice(range.pos, range.end);
      const regex = new RegExp(TS_SUPPRESSION_PATTERN.source, TS_SUPPRESSION_PATTERN.flags);
      let match = regex.exec(commentText);
      while (match !== null) {
        addViolation(
          violations,
          "no-ts-suppression",
          relPath,
          `Disallowed TypeScript suppression directive "${match[0]}" in comment.`,
          getLineCol(sourceFile, range.pos + match.index),
          match[0],
        );
        match = regex.exec(commentText);
      }
    }
  };

  function walkTokens(node: ts.Node): void {
    inspectRanges(ts.getLeadingCommentRanges(content, node.pos));
    inspectRanges(ts.getTrailingCommentRanges(content, node.end));
    for (const child of node.getChildren(sourceFile)) {
      walkTokens(child);
    }
  }

  walkTokens(sourceFile);
}

interface RelativeSpecifierNode {
  readonly specifier: string;
  readonly line: number;
  readonly column: number;
}

function analyzeTypeScriptFile(
  relPath: string,
  content: string,
  collectRelativeImports: boolean,
  violations: FitnessViolation[],
): readonly RelativeSpecifierNode[] {
  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  const relativeImports: RelativeSpecifierNode[] = [];

  const recordSpecifier = (specifier: string, node: ts.Node): void => {
    if (collectRelativeImports && specifier.startsWith(".")) {
      const { line, column } = getLineCol(sourceFile, node.getStart(sourceFile));
      relativeImports.push({ specifier, line, column });
    }
  };

  function visit(node: ts.Node): void {
    const loc = (): { readonly line: number; readonly column: number } =>
      getLineCol(sourceFile, node.getStart(sourceFile));

    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      addViolation(violations, "no-any", relPath, "Disallowed 'any' type annotation or type assertion.", loc());
    } else if (ts.isCatchClause(node) && isEffectivelyEmptyBlock(node.block)) {
      addViolation(violations, "no-empty-catch", relPath, "Empty catch block swallows errors silently.", loc());
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      addViolation(violations, "no-commonjs", relPath, "CommonJS import = require(...) is disallowed in ESM modules.", loc(), "import=require()");
      if (ts.isStringLiteralLike(node.moduleReference.expression)) {
        recordSpecifier(node.moduleReference.expression.text, node.moduleReference.expression);
      }
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);
      if (ts.isIdentifier(callee) && callee.text === "require") {
        addViolation(violations, "no-commonjs", relPath, "CommonJS require(...) call is disallowed in ESM modules.", loc(), "require()");
      } else if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const firstArg = node.arguments[0];
        if (firstArg !== undefined && ts.isStringLiteralLike(firstArg)) {
          recordSpecifier(firstArg.text, firstArg);
        }
      }
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base = unwrapParens(node.expression);
      if (ts.isIdentifier(base) && base.text === "require") {
        addViolation(violations, "no-commonjs", relPath, "CommonJS require.* access is disallowed in ESM modules.", loc(), "require.*");
      } else if (
        ts.isIdentifier(base) &&
        base.text === "module" &&
        ((ts.isPropertyAccessExpression(node) && node.name.text === "exports") ||
          (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "exports"))
      ) {
        addViolation(violations, "no-commonjs", relPath, "CommonJS module.exports is disallowed in ESM modules.", loc(), "module.exports");
      }
    } else if (
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPERATORS.has(node.operatorToken.kind) &&
      (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left)) &&
      isExportsRootExpression(node.left)
    ) {
      addViolation(violations, "no-commonjs", relPath, "CommonJS exports.* assignment is disallowed in ESM modules.", loc(), "exports.*");
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      recordSpecifier(node.moduleSpecifier.text, node.moduleSpecifier);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      recordSpecifier(node.moduleSpecifier.text, node.moduleSpecifier);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      recordSpecifier(node.argument.literal.text, node.argument);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  checkTsCommentsForSuppressions(sourceFile, content, relPath, violations);

  return relativeImports;
}

function detectImportCycles(
  graph: ReadonlyMap<string, readonly string[]>,
  violations: FitnessViolation[],
): void {
  const nodes = [...graph.keys()].sort((a, b) => a.localeCompare(b));
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const stackIndex = new Map<string, number>();
  const seenCycles = new Set<string>();

  for (const node of nodes) {
    state.set(node, 0);
  }

  function dfs(current: string): void {
    state.set(current, 1);
    stackIndex.set(current, stack.length);
    stack.push(current);

    const neighbors = graph.get(current) ?? [];
    for (const next of neighbors) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const startIdx = stackIndex.get(next) ?? 0;
        const cycleSlice = stack.slice(startIdx);
        let minIdx = 0;
        for (let i = 1; i < cycleSlice.length; i += 1) {
          const candidate = cycleSlice[i];
          const best = cycleSlice[minIdx];
          if (
            candidate !== undefined &&
            best !== undefined &&
            candidate.localeCompare(best) < 0
          ) {
            minIdx = i;
          }
        }
        const rotated = [
          ...cycleSlice.slice(minIdx),
          ...cycleSlice.slice(0, minIdx),
        ];
        const first = rotated[0] ?? current;
        const cyclePath = [...rotated, first].join(" -> ");
        if (!seenCycles.has(cyclePath)) {
          seenCycles.add(cyclePath);
          addViolation(violations, "import-cycle", first, `Import cycle detected: ${cyclePath}`, undefined, cyclePath);
        }
      } else if (nextState === 0) {
        dfs(next);
      }
    }

    stack.pop();
    stackIndex.delete(current);
    state.set(current, 2);
  }

  for (const node of nodes) {
    if (state.get(node) === 0) {
      dfs(node);
    }
  }
}

function checkZeroRuntimeDeps(rootDir: string, violations: FitnessViolation[]): void {
  const pkgPath = path.join(rootDir, "package.json");
  if (!existsSync(pkgPath)) {
    addViolation(violations, "zero-runtime-deps", "package.json", "Missing package.json; cannot verify zero runtime dependencies.");
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    addViolation(violations, "zero-runtime-deps", "package.json", `Failed to parse package.json: ${detail}`);
    return;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    addViolation(violations, "zero-runtime-deps", "package.json", "package.json must contain a JSON object.");
    return;
  }

  const deps = (parsed as Record<string, unknown>)["dependencies"];
  if (deps === undefined) {
    return;
  }
  if (typeof deps !== "object" || deps === null || Array.isArray(deps)) {
    addViolation(violations, "zero-runtime-deps", "package.json", "package.json dependencies must be absent or an empty object.");
    return;
  }

  const depNames = Object.keys(deps as Record<string, unknown>).sort((a, b) => a.localeCompare(b));
  if (depNames.length > 0) {
    addViolation(
      violations,
      "zero-runtime-deps",
      "package.json",
      `Disallowed runtime dependencies in package.json: ${depNames.join(", ")}.`,
      undefined,
      depNames.join(","),
    );
  }
}

function checkOssHygieneContent(
  relPath: string,
  content: string,
  nonGenericHostUserLower: string | null,
  specialHostUserRegex: RegExp | null,
  violations: FitnessViolation[],
  checkGenericHomePaths = true,
): void {
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? "";
    const reportedColumns = new Set<number>();

    if (specialHostUserRegex !== null) {
      const liveRegex = new RegExp(specialHostUserRegex.source, specialHostUserRegex.flags);
      let liveMatch = liveRegex.exec(lineText);
      while (liveMatch !== null) {
        const col = liveMatch.index + 1;
        reportedColumns.add(col);
        addViolation(
          violations,
          "oss-hygiene",
          relPath,
          "Unanonymized live host home directory path detected (use '~' or a generic placeholder).",
          { line: i + 1, column: col },
          "live-host-home-path",
        );
        liveMatch = liveRegex.exec(lineText);
      }
    }

    const homeRegex = new RegExp(HOME_DIR_PATH_PATTERN.source, HOME_DIR_PATH_PATTERN.flags);
    let match = homeRegex.exec(lineText);
    while (match !== null) {
      const capturedUser = (match[1] ?? "").toLowerCase();
      const col = match.index + 1;
      if (capturedUser.length > 0 && !reportedColumns.has(col)) {
        if (nonGenericHostUserLower !== null && capturedUser === nonGenericHostUserLower) {
          reportedColumns.add(col);
          addViolation(
            violations,
            "oss-hygiene",
            relPath,
            "Unanonymized live host home directory path detected (use '~' or a generic placeholder).",
            { line: i + 1, column: col },
            "live-host-home-path",
          );
        } else if (checkGenericHomePaths && !GENERIC_DOC_USERNAMES.has(capturedUser)) {
          reportedColumns.add(col);
          addViolation(
            violations,
            "oss-hygiene",
            relPath,
            "Unanonymized host home directory path detected (use '~' or a generic placeholder).",
            { line: i + 1, column: col },
            "host-home-path",
          );
        }
      }
      match = homeRegex.exec(lineText);
    }
  }
}

export function runFitnessCheck(options?: FitnessCheckOptions): FitnessReport {
  const defaultRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const rootDir = path.resolve(options?.rootDir ?? defaultRoot);
  const maxSrcLines = options?.maxSrcLines ?? DEFAULT_MAX_SRC_LINES;
  const maxScriptLines = options?.maxScriptLines ?? DEFAULT_MAX_SCRIPT_LINES;

  const violations: FitnessViolation[] = [];

  const srcScan = scanDirectoryFiles(rootDir, "src", ".ts", true);
  const testScan = scanDirectoryFiles(rootDir, "tests", ".ts", true);
  const scriptScan = scanDirectoryFiles(rootDir, "scripts", ".ts", true);
  const docsScan = scanDirectoryFiles(rootDir, "docs", ".md", false);

  const rootDocs = ROOT_DOC_FILES.filter((docName) => existsSync(path.join(rootDir, docName)));
  const allDocFiles = [...docsScan.files, ...rootDocs].sort((a, b) => a.localeCompare(b));

  for (const dirtyPath of [...srcScan.dirtyroomPaths, ...testScan.dirtyroomPaths, ...scriptScan.dirtyroomPaths]) {
    addViolation(
      violations,
      "oss-hygiene",
      dirtyPath,
      "Quarantined .dirtyroom/ path must not exist inside src/, tests/, or scripts/.",
      undefined,
      "dirtyroom",
    );
  }

  const hostUsername = detectHostUsername(options?.hostUsername);
  const nonGenericHostUserLower =
    hostUsername !== null && !GENERIC_DOC_USERNAMES.has(hostUsername.toLowerCase())
      ? hostUsername.toLowerCase()
      : null;
  const specialHostUserRegex =
    hostUsername !== null &&
    nonGenericHostUserLower !== null &&
    !/^[A-Za-z0-9._-]+$/.test(hostUsername)
      ? new RegExp(`(?:\\/home\\/|\\/Users\\/|[A-Za-z]:\\\\{1,2}[Uu]sers\\\\{1,2})${escapeRegExp(hostUsername)}(?=$|[\\/\\\\\\s"'\\\`\\)\\]},;<>:])`, "g")
      : null;

  const srcFileSet = new Set(srcScan.files);
  const importGraph = new Map<string, readonly string[]>();
  let importEdgeCount = 0;
  let maxSrcFileLines = 0;
  let maxSrcFilePath: string | null = null;
  let maxScriptFileLines = 0;
  let maxScriptFilePath: string | null = null;

  for (const relPath of srcScan.files) {
    const content = readFileSync(path.join(rootDir, relPath), "utf8");
    const lineCount = countLines(content);
    if (lineCount > maxSrcFileLines) {
      maxSrcFileLines = lineCount;
      maxSrcFilePath = relPath;
    }
    if (lineCount > maxSrcLines) {
      addViolation(violations, "file-size-ceiling", relPath, `File has ${lineCount} lines, exceeding src ceiling of ${maxSrcLines} lines.`, undefined, `${lineCount}/${maxSrcLines}`);
    }

    const relativeSpecifiers = analyzeTypeScriptFile(relPath, content, true, violations);
    const edgeSet = new Set<string>();
    for (const item of relativeSpecifiers) {
      const resolved = resolveRelativeSrcImport(relPath, item.specifier, srcFileSet);
      if (resolved.violatesLayerBoundary) {
        addViolation(violations, "layer-boundary", relPath, `Production src/ module must not import from "${resolved.normalizedTarget}".`, { line: item.line, column: item.column }, resolved.normalizedTarget);
      }
      if (resolved.resolvedSrcFile !== null) edgeSet.add(resolved.resolvedSrcFile);
    }

    const sortedEdges = [...edgeSet].sort((a, b) => a.localeCompare(b));
    importGraph.set(relPath, sortedEdges);
    importEdgeCount += sortedEdges.length;
    checkOssHygieneContent(relPath, content, nonGenericHostUserLower, specialHostUserRegex, violations, true);
  }

  detectImportCycles(importGraph, violations);

  for (const relPath of testScan.files) {
    const content = readFileSync(path.join(rootDir, relPath), "utf8");
    analyzeTypeScriptFile(relPath, content, false, violations);
    if (nonGenericHostUserLower !== null) {
      checkOssHygieneContent(relPath, content, nonGenericHostUserLower, specialHostUserRegex, violations, false);
    }
  }

  for (const relPath of scriptScan.files) {
    const content = readFileSync(path.join(rootDir, relPath), "utf8");
    const lineCount = countLines(content);
    if (lineCount > maxScriptFileLines) {
      maxScriptFileLines = lineCount;
      maxScriptFilePath = relPath;
    }
    if (lineCount > maxScriptLines) {
      addViolation(violations, "file-size-ceiling", relPath, `File has ${lineCount} lines, exceeding scripts ceiling of ${maxScriptLines} lines.`, undefined, `${lineCount}/${maxScriptLines}`);
    }
    analyzeTypeScriptFile(relPath, content, false, violations);
    checkOssHygieneContent(relPath, content, nonGenericHostUserLower, specialHostUserRegex, violations, true);
  }

  for (const relPath of allDocFiles) {
    checkOssHygieneContent(
      relPath,
      readFileSync(path.join(rootDir, relPath), "utf8"),
      nonGenericHostUserLower,
      specialHostUserRegex,
      violations,
      true,
    );
  }

  checkZeroRuntimeDeps(rootDir, violations);

  violations.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.column ?? 0) - (b.column ?? 0) ||
      a.rule.localeCompare(b.rule) ||
      a.message.localeCompare(b.message),
  );

  const summary: FitnessSummary = {
    srcFilesChecked: srcScan.files.length,
    testFilesChecked: testScan.files.length,
    scriptFilesChecked: scriptScan.files.length,
    docFilesChecked: allDocFiles.length,
    totalFilesChecked:
      srcScan.files.length +
      testScan.files.length +
      scriptScan.files.length +
      allDocFiles.length,
    importEdgeCount,
    maxSrcFileLines,
    maxSrcFilePath,
    maxScriptFileLines,
    maxScriptFilePath,
    maxSrcLinesCeiling: maxSrcLines,
    maxScriptLinesCeiling: maxScriptLines,
    violationCount: violations.length,
  };

  return {
    ok: violations.length === 0,
    rootDir,
    summary,
    violations,
  };
}

export function formatFitnessReport(report: FitnessReport): string {
  const { summary, violations } = report;
  const maxSrcLabel =
    summary.maxSrcFilePath !== null
      ? `${summary.maxSrcFileLines}/${summary.maxSrcLinesCeiling} (${summary.maxSrcFilePath})`
      : `0/${summary.maxSrcLinesCeiling}`;
  const maxScriptLabel =
    summary.maxScriptFilePath !== null
      ? `${summary.maxScriptFileLines}/${summary.maxScriptLinesCeiling} (${summary.maxScriptFilePath})`
      : `0/${summary.maxScriptLinesCeiling}`;

  const lines: string[] = [
    `Architectural Fitness Gate: ${report.ok ? "PASS" : "FAIL"}`,
    `  Files checked : ${summary.totalFilesChecked} (src=${summary.srcFilesChecked}, tests=${summary.testFilesChecked}, scripts=${summary.scriptFilesChecked}, docs=${summary.docFilesChecked})`,
    `  Import edges  : ${summary.importEdgeCount} (DAG ${violations.some((v) => v.rule === "import-cycle") ? "CYCLE DETECTED" : "acyclic"})`,
    `  Max src LOC   : ${maxSrcLabel}`,
    `  Max script LOC: ${maxScriptLabel}`,
    `  Violations    : ${summary.violationCount}`,
  ];

  if (violations.length > 0) {
    lines.push("");
    for (const v of violations) {
      const loc =
        v.line !== null
          ? v.column !== null
            ? `${v.file}:${v.line}:${v.column}`
            : `${v.file}:${v.line}`
          : v.file;
      lines.push(`  - ${loc} [${v.rule}] ${v.message}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

interface ParsedCliOptions {
  readonly rootDir?: string | undefined;
  readonly maxSrcLines?: number | undefined;
  readonly maxScriptLines?: number | undefined;
  readonly json: boolean;
  readonly help: boolean;
}

function parsePositiveInt(flag: string, raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flag} expects a positive integer (received "${raw}").`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} expects a positive integer (received "${raw}").`);
  }
  return parsed;
}

function parseCliArgs(argv: readonly string[]): ParsedCliOptions {
  let rootDir: string | undefined;
  let maxSrcLines: number | undefined;
  let maxScriptLines: number | undefined;
  let json = false;
  let help = false;

  const takeValue = (flag: string, idx: number, inlineVal?: string): { readonly value: string; readonly nextIdx: number } => {
    const raw = inlineVal ?? argv[idx + 1];
    if (raw === undefined || raw.length === 0 || (inlineVal === undefined && flag === "--root" && raw.startsWith("-"))) {
      throw new Error(`${flag} requires a value.`);
    }
    return { value: raw, nextIdx: inlineVal === undefined ? idx + 1 : idx };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--root" || arg.startsWith("--root=")) {
      const res = takeValue("--root", i, arg.startsWith("--root=") ? arg.slice(7) : undefined);
      rootDir = res.value;
      i = res.nextIdx;
    } else if (arg === "--max-src-lines" || arg.startsWith("--max-src-lines=")) {
      const res = takeValue("--max-src-lines", i, arg.startsWith("--max-src-lines=") ? arg.slice(16) : undefined);
      maxSrcLines = parsePositiveInt("--max-src-lines", res.value);
      i = res.nextIdx;
    } else if (arg === "--max-script-lines" || arg.startsWith("--max-script-lines=")) {
      const res = takeValue("--max-script-lines", i, arg.startsWith("--max-script-lines=") ? arg.slice(19) : undefined);
      maxScriptLines = parsePositiveInt("--max-script-lines", res.value);
      i = res.nextIdx;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { rootDir, maxSrcLines, maxScriptLines, json, help };
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: bun run scripts/check-fitness.ts [options]",
      "",
      "Options:",
      "  --root <dir>              Repository root directory (default: repo root)",
      `  --max-src-lines <n>       Max lines allowed per src/**/*.ts file (default: ${DEFAULT_MAX_SRC_LINES})`,
      `  --max-script-lines <n>    Max lines allowed per scripts/**/*.ts file (default: ${DEFAULT_MAX_SCRIPT_LINES})`,
      "  --json                    Emit deterministic JSON report",
      "  --help, -h                Show this help message",
      "",
    ].join("\n"),
  );
}

if (import.meta.main) {
  let parsed: ParsedCliOptions;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Argument error: ${detail}\n`);
    process.exit(2);
  }

  if (parsed.help) {
    printUsage();
    process.exit(0);
  }

  const report = runFitnessCheck({
    rootDir: parsed.rootDir,
    maxSrcLines: parsed.maxSrcLines,
    maxScriptLines: parsed.maxScriptLines,
  });

  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatFitnessReport(report));
  }

  process.exit(report.ok ? 0 : 1);
}
