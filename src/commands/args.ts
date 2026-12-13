export interface CommandArgSpec {
  readonly commandName: string;
  readonly booleanFlags?: readonly string[] | undefined;
  readonly valueFlags?: readonly string[] | undefined;
  readonly multiValueFlags?: readonly string[] | undefined;
  readonly maxPositionals?: number | undefined;
}

export interface ParsedCommandArgs {
  readonly help: boolean;
  readonly flags: ReadonlyMap<string, boolean>;
  readonly values: ReadonlyMap<string, string>;
  readonly multiValues: ReadonlyMap<string, readonly string[]>;
  readonly positionals: readonly string[];
}

export type ArgParseResult =
  | { readonly ok: true; readonly parsed: ParsedCommandArgs }
  | { readonly ok: false; readonly error: string };

const DURATION_PATTERN = /^(\d+)(s|m|h|d|w)$/i;
const EPOCH_PATTERN = /^\d+$/;
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/;

const UNIT_MS: Readonly<Record<string, number>> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

export function parseCommandArgs(
  argv: readonly string[],
  spec: CommandArgSpec,
): ArgParseResult {
  const boolSet = new Set(spec.booleanFlags ?? []);
  const valueSet = new Set(spec.valueFlags ?? []);
  const multiValueSet = new Set(spec.multiValueFlags ?? []);
  const flags = new Map<string, boolean>();
  const values = new Map<string, string>();
  const multiValues = new Map<string, string[]>();
  const positionals: string[] = [];

  const appendMultiValue = (flagName: string, flagValue: string): void => {
    const bucket = multiValues.get(flagName);
    if (bucket !== undefined) {
      bucket.push(flagValue);
    } else {
      multiValues.set(flagName, [flagValue]);
    }
  };

  let help = false;
  let endOfOptions = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }

    if (!endOfOptions && token === "--") {
      endOfOptions = true;
      continue;
    }

    if (!endOfOptions && (token === "--help" || token === "-h")) {
      help = true;
      continue;
    }

    if (!endOfOptions && token.startsWith("-")) {
      const eqIndex = token.indexOf("=");
      if (eqIndex !== -1) {
        const flagName = token.slice(0, eqIndex);
        const flagValue = token.slice(eqIndex + 1);
        if (multiValueSet.has(flagName)) {
          if (flagValue.length === 0) {
            return {
              ok: false,
              error: `Option "${flagName}" for "${spec.commandName}" requires a non-empty value.`,
            };
          }
          appendMultiValue(flagName, flagValue);
          continue;
        }
        if (valueSet.has(flagName)) {
          if (flagValue.length === 0) {
            return {
              ok: false,
              error: `Option "${flagName}" for "${spec.commandName}" requires a non-empty value.`,
            };
          }
          values.set(flagName, flagValue);
          continue;
        }
        if (boolSet.has(flagName)) {
          return {
            ok: false,
            error: `Option "${flagName}" for "${spec.commandName}" does not take a value.`,
          };
        }
        return {
          ok: false,
          error: `Unknown option "${flagName}" for "${spec.commandName}".`,
        };
      }

      if (boolSet.has(token)) {
        flags.set(token, true);
        continue;
      }

      if (multiValueSet.has(token)) {
        const next = argv[i + 1];
        if (next === undefined || next.length === 0) {
          return {
            ok: false,
            error: `Option "${token}" for "${spec.commandName}" requires a value.`,
          };
        }
        appendMultiValue(token, next);
        i += 1;
        continue;
      }

      if (valueSet.has(token)) {
        const next = argv[i + 1];
        if (next === undefined || next.length === 0) {
          return {
            ok: false,
            error: `Option "${token}" for "${spec.commandName}" requires a value.`,
          };
        }
        values.set(token, next);
        i += 1;
        continue;
      }

      return {
        ok: false,
        error: `Unknown option "${token}" for "${spec.commandName}".`,
      };
    }

    positionals.push(token);
  }

  if (!help && spec.maxPositionals !== undefined && positionals.length > spec.maxPositionals) {
    const unexpected = positionals[spec.maxPositionals] ?? "";
    return {
      ok: false,
      error: `Unexpected argument "${unexpected}" for "${spec.commandName}".`,
    };
  }

  return {
    ok: true,
    parsed: {
      help,
      flags,
      values,
      multiValues,
      positionals,
    },
  };
}

export function parseIntegerOption(
  raw: string,
  flagName: string,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid value "${raw}" for ${flagName}: expected an integer.`,
    };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    return {
      ok: false,
      error: `Invalid value "${raw}" for ${flagName}: integer out of safe range.`,
    };
  }
  return { ok: true, value };
}

export function parsePositiveIntOption(
  raw: string,
  flagName: string,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid value "${raw}" for ${flagName}: expected a positive integer.`,
    };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    return {
      ok: false,
      error: `Invalid value "${raw}" for ${flagName}: expected an integer >= 1.`,
    };
  }
  return { ok: true, value };
}

export function parseNonNegativeIntOption(
  raw: string,
  flagName: string,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid value "${raw}" for ${flagName}: expected a non-negative integer.`,
    };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    return {
      ok: false,
      error: `Invalid value "${raw}" for ${flagName}: expected an integer >= 0.`,
    };
  }
  return { ok: true, value };
}

export function parseSinceToEpochMs(
  raw: string,
  nowMs: number = Date.now(),
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      error: 'Invalid value for --since: expected a duration (e.g. "30m", "24h", "7d"), ISO-8601 date, or epoch milliseconds.',
    };
  }

  const durMatch = DURATION_PATTERN.exec(trimmed);
  if (durMatch !== null) {
    const amountStr = durMatch[1];
    const unitStr = durMatch[2]?.toLowerCase();
    const multiplier = unitStr !== undefined ? UNIT_MS[unitStr] : undefined;
    if (amountStr !== undefined && multiplier !== undefined) {
      const amount = Number(amountStr);
      if (Number.isSafeInteger(amount) && amount >= 0) {
        return { ok: true, value: nowMs - amount * multiplier };
      }
    }
  }

  if (EPOCH_PATTERN.test(trimmed)) {
    const epoch = Number(trimmed);
    if (Number.isSafeInteger(epoch) && epoch >= 0) {
      return { ok: true, value: epoch };
    }
  }

  if (ISO_DATE_PREFIX.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return { ok: true, value: parsed };
    }
  }

  return {
    ok: false,
    error: `Invalid --since value "${raw}": expected duration (30m, 24h, 7d), ISO-8601 timestamp, or epoch milliseconds.`,
  };
}
