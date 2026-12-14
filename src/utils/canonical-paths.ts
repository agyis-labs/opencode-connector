import { realpathSync } from "node:fs";

import type { RedactionOptions } from "../types.ts";

function resolveCanonicalAlias(
  rawPath: string | null | undefined,
): string | null {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return null;
  }
  try {
    const canonical = realpathSync(rawPath);
    return canonical !== rawPath ? canonical : null;
  } catch (error) {
    void error;
    return null;
  }
}

function mergeUniqueDirs(
  existing: readonly string[] | undefined,
  candidate: string | null,
): readonly string[] | undefined {
  if (candidate === null) {
    return existing;
  }
  if (existing === undefined || existing.length === 0) {
    return [candidate];
  }
  if (existing.includes(candidate)) {
    return existing;
  }
  return [...existing, candidate];
}

export function withCanonicalPathAliases(
  options: RedactionOptions,
): RedactionOptions {
  const homeAlias = resolveCanonicalAlias(options.homeDir);
  const workspaceAlias = resolveCanonicalAlias(options.workspaceDir);
  const extraHomeDirs = mergeUniqueDirs(options.extraHomeDirs, homeAlias);
  const extraWorkspaceDirs = mergeUniqueDirs(
    options.extraWorkspaceDirs,
    workspaceAlias,
  );

  if (
    extraHomeDirs === options.extraHomeDirs &&
    extraWorkspaceDirs === options.extraWorkspaceDirs
  ) {
    return options;
  }

  return {
    ...options,
    ...(extraHomeDirs !== undefined ? { extraHomeDirs } : {}),
    ...(extraWorkspaceDirs !== undefined ? { extraWorkspaceDirs } : {}),
  };
}
