export const PACKAGE_NAME = "@agyis-labs/opencode-connector" as const;
export const VERSION = "0.1.0-alpha.0" as const;
export const CLI_NAME = "agyis-occ" as const;

export type TransportSurfaceId =
  | "sqlite-readonly"
  | "sanctioned-steering"
  | "stdio-mcp";

export type TransportSurfaceMode =
  | "read-only"
  | "sanctioned-active"
  | "bidirectional-rpc";

export type FeatureStatus = "implemented" | "planned";

export interface TransportSurface {
  readonly id: TransportSurfaceId;
  readonly mode: TransportSurfaceMode;
  readonly primaryDriver: string;
  readonly status: FeatureStatus;
  readonly targetPhase: number;
}

export type ImplementedCommandName =
  | "status"
  | "sessions"
  | "inspect"
  | "summarize"
  | "parity"
  | "baton"
  | "telemetry";

export type PlannedCommandName = "steer" | "mcp" | "doctor";

export interface CommandSpec<TName extends string = string> {
  readonly name: TName;
  readonly phase: number;
  readonly summary: string;
}

export type ImplementedCommandSpec = CommandSpec<ImplementedCommandName>;
export type PlannedCommandSpec = CommandSpec<PlannedCommandName>;

export interface SafetyInvariants {
  readonly sqliteReadOnly: true;
  readonly pragmaQueryOnly: true;
  readonly zeroRawSqliteWrites: true;
  readonly redactionDefaultOn: true;
  readonly failClosedRedaction: true;
  readonly blockDirtyroomAndSecrets: true;
  readonly crosstalkDefaultMaxHops: 2;
  readonly crosstalkMaxHops: 3;
  readonly dryRunDefaultForSteering: true;
}

export interface ConnectorManifest {
  readonly name: "opencode";
  readonly packageName: typeof PACKAGE_NAME;
  readonly cliName: typeof CLI_NAME;
  readonly version: typeof VERSION;
  readonly runtime: "bun-first";
  readonly phase: 1;
  readonly transports: readonly TransportSurface[];
  readonly implementedCommands: readonly ImplementedCommandName[];
  readonly plannedCommands: readonly PlannedCommandName[];
  readonly safetyInvariants: SafetyInvariants;
}

export const IMPLEMENTED_COMMAND_SPECS: readonly ImplementedCommandSpec[] =
  Object.freeze([
    Object.freeze({
      name: "status",
      phase: 1,
      summary:
        "Inspect connector manifest, read-only SQLite DB, and local service metadata",
    }),
    Object.freeze({
      name: "sessions",
      phase: 1,
      summary: "List and filter OpenCode sessions via read-only SQLite",
    }),
    Object.freeze({
      name: "inspect",
      phase: 1,
      summary: "Inspect redacted session messages, parts, and worktree metadata",
    }),
    Object.freeze({
      name: "summarize",
      phase: 1,
      summary: "Generate compaction-segmented redacted session summaries",
    }),
    Object.freeze({
      name: "parity",
      phase: 1,
      summary:
        "Compare skills and MCP configurations across Antigravity and OpenCode",
    }),
    Object.freeze({
      name: "baton",
      phase: 2,
      summary:
        "Build, write, and dispatch sanitized [CROSSTALK-V1] batons (dry-run default)",
    }),
    Object.freeze({
      name: "telemetry",
      phase: 2,
      summary: "Export Audit Pipeline v2 normalized JSONL telemetry",
    }),
  ]);

export const PLANNED_COMMAND_SPECS: readonly PlannedCommandSpec[] =
  Object.freeze([
    Object.freeze({
      name: "steer",
      phase: 3,
      summary:
        "Sanctioned bidirectional steering via opencode/agy CLIs (dry-run default)",
    }),
    Object.freeze({
      name: "mcp",
      phase: 3,
      summary:
        "Run dual-platform stdio MCP server for Antigravity and OpenCode",
    }),
    Object.freeze({
      name: "doctor",
      phase: 4,
      summary:
        "Audit runtime, read-only DB, local service, and MCP wiring",
    }),
  ]);

export const CONNECTOR_MANIFEST: ConnectorManifest = Object.freeze({
  name: "opencode",
  packageName: PACKAGE_NAME,
  cliName: CLI_NAME,
  version: VERSION,
  runtime: "bun-first",
  phase: 1,
  transports: Object.freeze([
    Object.freeze({
      id: "sqlite-readonly",
      mode: "read-only",
      primaryDriver: "bun:sqlite (node:sqlite secondary adapter)",
      status: "implemented",
      targetPhase: 1,
    }),
    Object.freeze({
      id: "sanctioned-steering",
      mode: "sanctioned-active",
      primaryDriver:
        "opencode CLI/local API + agy/agyis crosstalk CLI + atomic batons",
      status: "planned",
      targetPhase: 2,
    }),
    Object.freeze({
      id: "stdio-mcp",
      mode: "bidirectional-rpc",
      primaryDriver: "stdio JSON-RPC MCP (agyis-occ mcp)",
      status: "planned",
      targetPhase: 3,
    }),
  ]),
  implementedCommands: Object.freeze(
    IMPLEMENTED_COMMAND_SPECS.map((spec) => spec.name),
  ),
  plannedCommands: Object.freeze(
    PLANNED_COMMAND_SPECS.map((spec) => spec.name),
  ),
  safetyInvariants: Object.freeze({
    sqliteReadOnly: true,
    pragmaQueryOnly: true,
    zeroRawSqliteWrites: true,
    redactionDefaultOn: true,
    failClosedRedaction: true,
    blockDirtyroomAndSecrets: true,
    crosstalkDefaultMaxHops: 2,
    crosstalkMaxHops: 3,
    dryRunDefaultForSteering: true,
  }),
});
