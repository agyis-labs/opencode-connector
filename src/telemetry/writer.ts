import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { checkArtifactPath } from "../redaction.ts";
import type { BlockedCategory } from "../types.ts";
import { asString, isRecord } from "../utils/narrow.ts";
import {
  TelemetryOutputPathError,
  type TelemetryOutputPathValidation,
  type TelemetryRecord,
  type WriteTelemetryJsonlOptions,
  type WriteTelemetryJsonlResult,
} from "./types.ts";

const MAX_SYMLINK_HOPS = 16;

type CanonicalizeResult =
  | { readonly ok: true; readonly canonicalPath: string }
  | { readonly ok: false; readonly failure: TelemetryOutputPathValidation };

function getErrorCode(error: unknown): string | null {
  return isRecord(error) ? asString(error["code"]) : null;
}

function makeInvalidOutputResult(error: string): TelemetryOutputPathValidation {
  return {
    ok: false,
    code: "INVALID_OUTPUT_PATH",
    blockedCategory: null,
    error,
  };
}

function makeBlockedOutputResult(
  category: BlockedCategory,
  resolved: boolean,
): TelemetryOutputPathValidation {
  const scope = resolved ? "resolved target" : "output target";
  const reason =
    category === "dirtyroom_leakage"
      ? `${scope} resides inside quarantined .dirtyroom/ directory`
      : `${scope} references a sensitive credential file (.env, .pem, .key, SSH key, or auth.json)`;
  return {
    ok: false,
    code: "BLOCKED_OUTPUT_PATH",
    blockedCategory: category,
    error: `Output path blocked by policy (${category}): ${reason}.`,
  };
}

function canonicalizeWithExistingAncestor(
  targetPath: string,
  remainingHops: number = MAX_SYMLINK_HOPS,
): CanonicalizeResult {
  if (remainingHops <= 0) {
    return {
      ok: false,
      failure: makeInvalidOutputResult(
        'Option "--output" exceeded maximum symbolic link depth.',
      ),
    };
  }

  let current = resolve(targetPath);
  const trailing: string[] = [];

  while (true) {
    const check = checkArtifactPath(current, { failOnBlocked: false });
    if (!check.allowed) {
      return {
        ok: false,
        failure: makeBlockedOutputResult(
          check.blockedCategory ?? "secret_file",
          true,
        ),
      };
    }

    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      const code = getErrorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        const parent = dirname(current);
        if (parent === current) {
          return {
            ok: false,
            failure: makeInvalidOutputResult(
              'Option "--output" cannot resolve an existing parent path.',
            ),
          };
        }
        trailing.push(basename(current));
        current = parent;
        continue;
      }
      return {
        ok: false,
        failure: makeInvalidOutputResult(
          `Option "--output" could not be inspected (${code ?? "IO_ERROR"}).`,
        ),
      };
    }

    try {
      const realCurrent = realpathSync(current);
      const canonicalPath =
        trailing.length > 0
          ? join(realCurrent, ...trailing.reverse())
          : realCurrent;
      const realCheck = checkArtifactPath(canonicalPath, {
        failOnBlocked: false,
      });
      if (!realCheck.allowed) {
        return {
          ok: false,
          failure: makeBlockedOutputResult(
            realCheck.blockedCategory ?? "secret_file",
            true,
          ),
        };
      }
      return { ok: true, canonicalPath };
    } catch (realErr) {
      const realCode = getErrorCode(realErr);
      if (stats.isSymbolicLink() && realCode === "ENOENT") {
        let linkTarget: string;
        try {
          linkTarget = readlinkSync(current);
        } catch (readlinkErr) {
          const readlinkCode = getErrorCode(readlinkErr);
          return {
            ok: false,
            failure: makeInvalidOutputResult(
              `Option "--output" references an unreadable symbolic link (${readlinkCode ?? "IO_ERROR"}).`,
            ),
          };
        }

        if (linkTarget.includes("\0")) {
          return {
            ok: false,
            failure: makeInvalidOutputResult(
              'Option "--output" symbolic link target contains an invalid NUL byte.',
            ),
          };
        }

        const rawTargetCheck = checkArtifactPath(linkTarget, {
          failOnBlocked: false,
        });
        if (!rawTargetCheck.allowed) {
          return {
            ok: false,
            failure: makeBlockedOutputResult(
              rawTargetCheck.blockedCategory ?? "secret_file",
              true,
            ),
          };
        }

        const nextTarget = resolve(dirname(current), linkTarget);
        const expanded =
          trailing.length > 0
            ? join(nextTarget, ...trailing.reverse())
            : nextTarget;
        return canonicalizeWithExistingAncestor(expanded, remainingHops - 1);
      }

      return {
        ok: false,
        failure: makeInvalidOutputResult(
          `Option "--output" could not resolve canonical path (${realCode ?? "IO_ERROR"}).`,
        ),
      };
    }
  }
}

export function validateTelemetryOutputPath(
  outputPath: string,
  cwd?: string,
): TelemetryOutputPathValidation {
  if (outputPath.includes("\0")) {
    return makeInvalidOutputResult(
      'Option "--output" contains an invalid NUL byte.',
    );
  }
  if (cwd !== undefined && cwd.includes("\0")) {
    return makeInvalidOutputResult(
      "Working directory contains an invalid NUL byte.",
    );
  }

  const trimmed = outputPath.trim();
  if (trimmed.length === 0) {
    return makeInvalidOutputResult(
      'Option "--output" requires a non-empty file path.',
    );
  }

  if (trimmed.endsWith("/") || trimmed.endsWith("\\")) {
    return makeInvalidOutputResult(
      'Option "--output" must target a file path, not a directory.',
    );
  }

  const rawCheck = checkArtifactPath(trimmed, { failOnBlocked: false });
  if (!rawCheck.allowed) {
    return makeBlockedOutputResult(
      rawCheck.blockedCategory ?? "secret_file",
      false,
    );
  }

  const baseDir = cwd !== undefined ? resolve(cwd) : process.cwd();
  const resolvedPath = resolve(baseDir, trimmed);

  const resolvedCheck = checkArtifactPath(resolvedPath, {
    failOnBlocked: false,
  });
  if (!resolvedCheck.allowed) {
    return makeBlockedOutputResult(
      resolvedCheck.blockedCategory ?? "secret_file",
      true,
    );
  }

  const parentCanon = canonicalizeWithExistingAncestor(dirname(resolvedPath));
  if (!parentCanon.ok) {
    return parentCanon.failure;
  }

  const fileName = basename(resolvedPath);
  const candidatePath = join(parentCanon.canonicalPath, fileName);
  const candidateCheck = checkArtifactPath(candidatePath, {
    failOnBlocked: false,
  });
  if (!candidateCheck.allowed) {
    return makeBlockedOutputResult(
      candidateCheck.blockedCategory ?? "secret_file",
      true,
    );
  }

  let leafStat;
  try {
    leafStat = lstatSync(candidatePath);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === "ENOENT") {
      return { ok: true, resolvedPath: candidatePath };
    }
    if (code === "ENOTDIR") {
      return makeInvalidOutputResult(
        'Option "--output" has a non-directory parent path component.',
      );
    }
    return makeInvalidOutputResult(
      `Option "--output" could not be inspected (${code ?? "IO_ERROR"}).`,
    );
  }

  if (leafStat.isDirectory()) {
    return makeInvalidOutputResult(
      'Option "--output" must target a file path, not an existing directory.',
    );
  }

  if (leafStat.isSymbolicLink()) {
    const linkCanon = canonicalizeWithExistingAncestor(candidatePath);
    if (!linkCanon.ok) {
      return linkCanon.failure;
    }
    let resolvedTargetIsDir = false;
    try {
      resolvedTargetIsDir = statSync(linkCanon.canonicalPath).isDirectory();
    } catch (targetStatErr) {
      const targetCode = getErrorCode(targetStatErr);
      if (targetCode !== "ENOENT") {
        return makeInvalidOutputResult(
          `Option "--output" symbolic link target could not be inspected (${targetCode ?? "IO_ERROR"}).`,
        );
      }
    }
    if (resolvedTargetIsDir) {
      return makeInvalidOutputResult(
        'Option "--output" must target a file path, not an existing directory.',
      );
    }
    return makeInvalidOutputResult(
      'Option "--output" refuses to write through a symbolic link target.',
    );
  }

  return { ok: true, resolvedPath: candidatePath };
}

export function formatTelemetryJsonl(
  records: readonly TelemetryRecord[],
): string {
  if (records.length === 0) {
    return "";
  }
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

export function writeTelemetryJsonlAtomic(
  outputPath: string,
  records: readonly TelemetryRecord[],
  options?: WriteTelemetryJsonlOptions,
): WriteTelemetryJsonlResult {
  const validation = validateTelemetryOutputPath(outputPath, options?.cwd);
  if (!validation.ok) {
    throw new TelemetryOutputPathError(
      validation.code,
      validation.error,
      validation.blockedCategory,
    );
  }

  const targetPath = validation.resolvedPath;
  const parentDir = dirname(targetPath);
  const fileName = basename(targetPath);
  mkdirSync(parentDir, { recursive: true });

  const tmpPath = join(
    parentDir,
    `.${fileName}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`,
  );
  const payload = formatTelemetryJsonl(records);

  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, targetPath);
    return {
      outputPath: targetPath,
      bytesWritten: Buffer.byteLength(payload, "utf8"),
      recordCount: records.length,
    };
  } catch (error) {
    if (existsSync(tmpPath)) {
      rmSync(tmpPath, { force: true });
    }
    throw error;
  }
}
