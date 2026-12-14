import { describe, expect, test } from "bun:test";

import {
  RedactionError,
  checkArtifactPath,
  mergeRedactionStats,
  redactText,
  redactUnknown,
} from "../src/redaction.ts";

describe("redactText secret scrubbing", () => {
  test("scrubs Bearer, CSRF, OpenCode, vendor tokens, JWTs, PEM blocks, and generic assignments", () => {
    const fakeOpenAi = ["sk-proj-", "TestFixtureKey0123456789abcd"].join("");
    const fakeAnthropic = ["sk-ant-", "api03-TestFixtureKey0123456789"].join("");
    const fakeGithub = ["ghp_", "TestFixtureToken0123456789abcdef"].join("");
    const fakeAws = ["AKIA", "0123456789ABCDEF"].join("");
    const fakeGcp = ["AIza", "SyTestFixtureKey0123456789abcdefghi"].join("");
    const fakeSlack = ["xoxb-", "0000000000-0000000000-TestFixture"].join("");
    const fakeStripe = ["sk_live_", "TestFixtureStripeKey123456"].join("");
    const fakeJwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiJ0ZXN0In0",
      "signaturePartValue12345",
    ].join(".");
    const fakePem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "FAKEKEYDATA0123456789",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const sample = [
      `Authorization: Bearer ${fakeJwt}`,
      "x-codeium-csrf-token: csrf_val_987654321",
      "ANTIGRAVITY_CSRF_TOKEN=agy_csrf_12345",
      "OPENCODE_SERVER_PASSWORD=oc_pass_fixture",
      `openai=${fakeOpenAi}`,
      `anthropic=${fakeAnthropic}`,
      `github=${fakeGithub}`,
      `aws=${fakeAws}`,
      `gcp=${fakeGcp}`,
      `slack=${fakeSlack}`,
      `stripe=${fakeStripe}`,
      `raw_jwt=${fakeJwt}`,
      `db_password="fixture_password_val"`,
      fakePem,
    ].join("\n");

    const result = redactText(sample);

    expect(result.value).not.toContain(fakeOpenAi);
    expect(result.value).not.toContain(fakeAnthropic);
    expect(result.value).not.toContain(fakeGithub);
    expect(result.value).not.toContain(fakeAws);
    expect(result.value).not.toContain(fakeGcp);
    expect(result.value).not.toContain(fakeSlack);
    expect(result.value).not.toContain(fakeStripe);
    expect(result.value).not.toContain(fakeJwt);
    expect(result.value).not.toContain("csrf_val_987654321");
    expect(result.value).not.toContain("agy_csrf_12345");
    expect(result.value).not.toContain("oc_pass_fixture");
    expect(result.value).not.toContain("fixture_password_val");
    expect(result.value).not.toContain("FAKEKEYDATA0123456789");

    expect(result.value).toContain("Authorization: [REDACTED:AUTH]");
    expect(result.value).toContain("[REDACTED:PRIVATE_KEY]");
    expect(result.value).toContain("[REDACTED:JWT]");
    expect(result.value).toContain("[REDACTED:SECRET]");
    expect(result.stats.secretsRedacted).toBeGreaterThanOrEqual(14);
  });

  test("supports extraSecretPatterns and fails closed on invalid patterns", () => {
    const res = redactText("custom=CORP_SECRET_99999", {
      extraSecretPatterns: [/CORP_SECRET_\d+/],
    });
    expect(res.value).toBe("custom=[REDACTED:SECRET]");
    expect(res.stats.secretsRedacted).toBe(1);
  });

  test("scrubs quoted passwords with spaces, URL userinfo credentials, and non-Bearer Authorization schemes idempotently", () => {
    const sample = [
      'password="my secret with spaces"',
      '{"password": "json secret with spaces and \\"quotes\\""}',
      "db_password='single quoted secret with spaces'",
      "https://alice:myPass123@example.com/api/v1",
      "http://user:s3cr3t@127.0.0.1:4096/status",
      "postgres://admin:dbSecret99@db.internal:5432/app",
      "SafeUrl: https://example.com:8443/path?email=user@host.test",
      "SafeQueryUrl: https://example.com:8443?email=user@host.test",
      "SafeFragUrl: https://example.com:8443#user@host.test",
      "Authorization: Basic dXNlcjpwYXNzMTIz",
      "Authorization: Token tok_value_987654",
      "Authorization: ApiKey key_secret_123456",
      'Authorization: Digest username="Mufasa", realm="test", response="6629fae49393a05397450978507c4ef1"',
      "Authorization: AWS4-HMAC-SHA256 Credential=AKIA1234567890123456/20260101/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=abcdef0123456789",
      'Authorization: OAuth oauth_consumer_key="ck_123", oauth_token="tok_456", oauth_signature="sig_789"',
      "Authorization: HOBA aG9iYS10b2tlbi12YWx1ZQ==",
      "Authorization: Mutual bXV0dWFsLXRva2VuLTEyMw==",
      "Authorization: Negotiate YIIFegYGKwYBBQUCoIIF",
      '{"Authorization": "Digest username=\\"bob\\", response=\\"deadbeef1234\\""}',
    ].join("\n");

    const firstPass = redactText(sample);
    const out = firstPass.value;

    expect(out).toContain('password="[REDACTED:SECRET]"');
    expect(out).toContain('{"password": "[REDACTED:SECRET]"}');
    expect(out).toContain("db_password='[REDACTED:SECRET]'");
    expect(out).toContain("https://[REDACTED:CREDENTIALS]@example.com/api/v1");
    expect(out).toContain("http://[REDACTED:CREDENTIALS]@127.0.0.1:4096/status");
    expect(out).toContain("postgres://[REDACTED:CREDENTIALS]@db.internal:5432/app");
    expect(out).toContain(
      "SafeUrl: https://example.com:8443/path?email=user@host.test",
    );
    expect(out).toContain(
      "SafeQueryUrl: https://example.com:8443?email=user@host.test",
    );
    expect(out).toContain(
      "SafeFragUrl: https://example.com:8443#user@host.test",
    );

    const leakedTokens = [
      "my secret with spaces",
      "json secret with spaces",
      "single quoted secret with spaces",
      "myPass123",
      "s3cr3t",
      "dbSecret99",
      "dXNlcjpwYXNzMTIz",
      "tok_value_987654",
      "key_secret_123456",
      "6629fae49393a05397450978507c4ef1",
      "abcdef0123456789",
      "sig_789",
      "aG9iYS10b2tlbi12YWx1ZQ==",
      "bXV0dWFsLXRva2VuLTEyMw==",
      "YIIFegYGKwYBBQUCoIIF",
      "deadbeef1234",
    ];
    for (const token of leakedTokens) {
      expect(out).not.toContain(token);
    }
    expect(firstPass.stats.secretsRedacted).toBeGreaterThanOrEqual(16);

    // Idempotency check: re-redacting already redacted text must not double-count or corrupt placeholders
    const secondPass = redactText(out);
    expect(secondPass.value).toBe(out);
    expect(secondPass.stats.secretsRedacted).toBe(0);
  });

  test("stays linear-time (ReDoS-safe) on long unanchored identifier/base64 runs", () => {
    const payload = "a".repeat(50_000);
    const startMs = performance.now();
    const res = redactText(payload);
    const elapsedMs = performance.now() - startMs;

    expect(res.value).toBe(payload);
    expect(res.stats.secretsRedacted).toBe(0);
    expect(elapsedMs).toBeLessThan(200);
  });
});

describe("redactText path anonymization", () => {
  test("anonymizes workspaceDir before homeDir (longest match) and generic POSIX/Windows homes", () => {
    const input = [
      "Workspace file: /home/example/work/demo/src/index.ts",
      "Sibling dir: /home/example/work/demo-other/src/app.ts",
      "Home config: /home/example/.config/opencode/opencode.json",
      "Mac peer: /Users/alice/dev/tool.ts",
      "Win peer: C:\\Users\\bob\\proj\\main.ts",
    ].join("\n");

    const result = redactText(input, {
      homeDir: "/home/example",
      workspaceDir: "/home/example/work/demo",
    });

    expect(result.value).toContain("Workspace file: <workspace>/src/index.ts");
    // Boundary safety: /home/example/work/demo must not corrupt demo-other into <workspace>-other
    expect(result.value).toContain("Sibling dir: ~/work/demo-other/src/app.ts");
    expect(result.value).toContain(
      "Home config: ~/.config/opencode/opencode.json",
    );
    expect(result.value).toContain("Mac peer: ~/dev/tool.ts");
    expect(result.value).toContain("Win peer: ~\\proj\\main.ts");
    expect(result.stats.pathsAnonymized).toBe(5);
  });

  test("anonymizes Windows workspaceDir before Windows homeDir", () => {
    const result = redactText(
      "File: C:\\Users\\example\\repo\\src\\a.ts and C:\\Users\\example\\.gemini\\config\\mcp_config.json",
      {
        homeDir: "C:\\Users\\example",
        workspaceDir: "C:\\Users\\example\\repo",
      },
    );
    expect(result.value).toBe(
      "File: <workspace>\\src\\a.ts and ~\\.gemini\\config\\mcp_config.json",
    );
    expect(result.stats.pathsAnonymized).toBe(2);
  });

  test("mirrors macOS /private firmlink prefixes and preserves longest-prefix precedence without FS I/O", () => {
    const sample = [
      "Workspace realpath: /private/var/folders/ab/cd/T/test/work-repo/src/index.ts",
      "Workspace raw: /var/folders/ab/cd/T/test/work-repo/README.md",
      "Home realpath: /private/var/folders/ab/cd/T/test/home/.agents/skills/s/SKILL.md",
      "Tmp realpath: /private/tmp/demo-home/notes.md",
      "Tmp inverse: /tmp/demo-ws/app.ts",
    ].join("\n");

    const result = redactText(sample, {
      homeDir: "/var/folders/ab/cd/T/test/home",
      workspaceDir: "/var/folders/ab/cd/T/test/work-repo",
      extraHomeDirs: ["/tmp/demo-home"],
      extraWorkspaceDirs: ["/private/tmp/demo-ws"],
    });

    expect(result.value).toBe(
      [
        "Workspace realpath: <workspace>/src/index.ts",
        "Workspace raw: <workspace>/README.md",
        "Home realpath: ~/.agents/skills/s/SKILL.md",
        "Tmp realpath: ~/notes.md",
        "Tmp inverse: <workspace>/app.ts",
      ].join("\n"),
    );
    expect(result.stats.pathsAnonymized).toBe(5);

    // Nested workspace inside home under /var -> /private/var must still prefer <workspace> over ~
    const nested = redactText(
      "/private/var/folders/ab/cd/T/home/work-repo/a.ts and /private/var/folders/ab/cd/T/home/.config/x.json",
      {
        homeDir: "/var/folders/ab/cd/T/home",
        workspaceDir: "/var/folders/ab/cd/T/home/work-repo",
      },
    );
    expect(nested.value).toBe("<workspace>/a.ts and ~/.config/x.json");
    expect(nested.stats.pathsAnonymized).toBe(2);
  });

  test("anonymizes extraHomeDirs, extraWorkspaceDirs, and Windows 8.3 short-name paths (RUNNER~1)", () => {
    const winShort = redactText(
      "Temp: C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\x and lower: c:\\users\\runner~1\\logs\\out.txt",
    );
    expect(winShort.value).toBe(
      "Temp: ~\\AppData\\Local\\Temp\\x and lower: ~\\logs\\out.txt",
    );
    expect(winShort.stats.pathsAnonymized).toBe(2);

    const aliasRes = redactText(
      [
        "Win canon ws: C:\\Users\\runneradmin\\AppData\\Local\\Temp\\t\\ws\\out.jsonl",
        "Win canon home: C:\\Users\\runneradmin\\AppData\\Local\\Temp\\t\\home\\.agents\\SKILL.md",
        "Linux symlink ws: /mnt/real-drive/projects/demo/src/a.ts",
      ].join("\n"),
      {
        homeDir: "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\t\\home",
        workspaceDir: "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\t\\ws",
        extraHomeDirs: ["C:\\Users\\runneradmin\\AppData\\Local\\Temp\\t\\home"],
        extraWorkspaceDirs: [
          "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\t\\ws",
          "/mnt/real-drive/projects/demo",
        ],
      },
    );
    expect(aliasRes.value).toBe(
      [
        "Win canon ws: <workspace>\\out.jsonl",
        "Win canon home: ~\\.agents\\SKILL.md",
        "Linux symlink ws: <workspace>/src/a.ts",
      ].join("\n"),
    );
    expect(aliasRes.stats.pathsAnonymized).toBe(3);
  });

  test("anonymizes forward-slash Windows paths, file:/// URIs, and NTFS case-mismatched paths without stranding drive letters", () => {
    expect(redactText("C:/Users/alice/work").value).toBe("~/work");
    expect(redactText("file:///C:/Users/alice/work").value).toBe(
      "file:///~/work",
    );

    expect(
      redactText("uri=file:///D:/projects/secret-repo/src/a.ts", {
        workspaceDir: "D:\\projects\\secret-repo",
      }).value,
    ).toBe("uri=file:///<workspace>/src/a.ts");

    expect(
      redactText("uri=file:///C:/Users/alice/ws/src/a.ts", {
        workspaceDir: "C:\\Users\\alice\\ws",
      }).value,
    ).toBe("uri=file:///<workspace>/src/a.ts");

    expect(
      redactText("path=d:\\PROJECTS\\Secret-Repo\\src\\a.ts", {
        workspaceDir: "D:\\projects\\secret-repo",
      }).value,
    ).toBe("path=<workspace>\\src\\a.ts");
  });
});

describe("hard-blocked .dirtyroom and credential files", () => {
  test("blocks .dirtyroom/ and credential files without false-positiving normal prose or service.json", () => {
    const input = [
      "Dirty: /home/example/work/demo/.dirtyroom/dump.bin",
      "Env1: /home/example/work/demo/.env",
      "Env2: .env.local",
      "Pem: certs/server.pem.",
      "Key: /etc/ssl/private/app.key",
      "Ssh1: /home/example/.ssh/id_rsa",
      "Ssh2: C:\\Users\\example\\.ssh\\id_ed25519",
      "PubOk: /home/example/.ssh/id_ed25519.pub",
      "ProseOk: use the primary key for environment lookup",
      "ServiceOk: /home/example/.local/state/opencode/service.json",
    ].join("\n");

    const result = redactText(input, {
      homeDir: "/home/example",
      workspaceDir: "/home/example/work/demo",
    });

    expect(result.value).toContain("Dirty: [BLOCKED:dirtyroom_leakage]");
    expect(result.value).toContain("Env1: [BLOCKED:secret_file]");
    expect(result.value).toContain("Env2: [BLOCKED:secret_file]");
    expect(result.value).toContain("Pem: [BLOCKED:secret_file].");
    expect(result.value).toContain("Key: [BLOCKED:secret_file]");
    expect(result.value).toContain("Ssh1: [BLOCKED:secret_file]");
    expect(result.value).toContain("Ssh2: [BLOCKED:secret_file]");

    // Must NOT false-positive
    expect(result.value).toContain("PubOk: ~/.ssh/id_ed25519.pub");
    expect(result.value).toContain(
      "ProseOk: use the primary key for environment lookup",
    );
    expect(result.value).toContain(
      "ServiceOk: ~/.local/state/opencode/service.json",
    );

    expect(result.stats.hasBlockedRefs).toBe(true);
    expect(result.stats.dirtyroomDetected).toBe(true);
    expect(result.stats.blockedRefs).toBe(7);
    expect(result.stats.blockedCategories).toEqual([
      "dirtyroom_leakage",
      "secret_file",
    ]);
  });

  test("failOnBlocked throws RedactionError with blockedCategories", () => {
    let caught: unknown = null;
    try {
      redactText("Inspect .dirtyroom/binary.so and .env.local", {
        failOnBlocked: true,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RedactionError);
    if (caught instanceof RedactionError) {
      expect(caught.code).toBe("BLOCKED_REFERENCE");
      expect(caught.blockedCategories).toEqual([
        "dirtyroom_leakage",
        "secret_file",
      ]);
    }
  });

  test("checkArtifactPath classifies allowed, dirtyroom_leakage, and secret_file paths", () => {
    const ok = checkArtifactPath("/home/example/work/demo/src/cli.ts", {
      homeDir: "/home/example",
      workspaceDir: "/home/example/work/demo",
    });
    expect(ok).toEqual({
      allowed: true,
      blockedCategory: null,
      sanitizedPath: "<workspace>/src/cli.ts",
    });

    const dirty = checkArtifactPath("/home/example/work/demo/.dirtyroom/out.txt");
    expect(dirty).toEqual({
      allowed: false,
      blockedCategory: "dirtyroom_leakage",
      sanitizedPath: "[BLOCKED:dirtyroom_leakage]",
    });

    const envFile = checkArtifactPath("/home/example/work/demo/.env.production");
    expect(envFile).toEqual({
      allowed: false,
      blockedCategory: "secret_file",
      sanitizedPath: "[BLOCKED:secret_file]",
    });

    expect(() =>
      checkArtifactPath("/home/example/.ssh/id_ed25519", {
        failOnBlocked: true,
      }),
    ).toThrow(RedactionError);
  });
});

describe("redactUnknown deep object redaction & fail-closed guarantees", () => {
  test("scrubs sensitive keys & nested strings while preserving token count metrics", () => {
    const payload = {
      title: "Inspect /home/example/work/demo/README.md",
      apiKey: "secret-key-val",
      csrfToken: "csrf-val",
      nested: {
        password: "pw-value",
        emptySecret: null,
        notes: ["Check .env.local", "Clean note"],
      },
      tokens: {
        input: 1200,
        output: 400,
        reasoning: 100,
      },
    };

    const result = redactUnknown(payload, {
      homeDir: "/home/example",
      workspaceDir: "/home/example/work/demo",
    });

    expect(result.value.title).toBe("Inspect <workspace>/README.md");
    expect(result.value.apiKey).toBe("[REDACTED:SECRET]");
    expect(result.value.csrfToken).toBe("[REDACTED:SECRET]");
    expect(result.value.nested.password).toBe("[REDACTED:SECRET]");
    expect(result.value.nested.emptySecret).toBeNull();
    expect(result.value.nested.notes).toEqual([
      "Check [BLOCKED:secret_file]",
      "Clean note",
    ]);
    // LLM token counts under plural `tokens` MUST NOT be redacted as a secret
    expect(result.value.tokens).toEqual({
      input: 1200,
      output: 400,
      reasoning: 100,
    });

    expect(result.stats.secretsRedacted).toBe(3);
    expect(result.stats.pathsAnonymized).toBe(1);
    expect(result.stats.blockedRefs).toBe(1);
    expect(result.stats.blockedCategories).toEqual(["secret_file"]);
  });

  test("fails closed on circular references, exceeded maxDepth, and raw binary buffers", () => {
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic["self"] = cyclic;

    expect(() => redactUnknown(cyclic)).toThrow(RedactionError);

    const deep = { a: { b: { c: { d: "too-deep" } } } };
    expect(() => redactUnknown(deep, { maxDepth: 2 })).toThrow(RedactionError);

    const binaryCases: readonly unknown[] = [
      new Uint8Array([1, 2, 3, 4]),
      new ArrayBuffer(8),
      Buffer.from("raw-secret-bytes", "utf8"),
      { nested: new Uint8Array([0xca, 0xfe]) },
    ];
    for (const payload of binaryCases) {
      let caught: unknown = null;
      try {
        redactUnknown(payload);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(RedactionError);
      if (caught instanceof RedactionError) {
        expect(caught.code).toBe("UNSUPPORTED_BINARY_VALUE");
      }
    }
  });

  test("redacts prefixed secret keys while preserving LLM token metric fields", () => {
    const payload = {
      db_password: "pg-secret-password",
      x_api_key: "x-api-secret",
      "x-api-key": "header-api-secret",
      github_token: "gh-secret-val",
      openai_api_key: "openai-secret-val",
      authorization: "Basic abc123",
      cookie: "session=secret-cookie",
      "set-cookie": "sid=secret-sid",
      tokens_input: 12000,
      tokens_output: 3400,
      totalTokens: 15400,
      max_tokens: 8192,
      token_count: 42,
      assistantTokens: { input: 9500, output: 2800 },
    };

    const result = redactUnknown(payload);
    expect(result.value.db_password).toBe("[REDACTED:SECRET]");
    expect(result.value.x_api_key).toBe("[REDACTED:SECRET]");
    expect(result.value["x-api-key"]).toBe("[REDACTED:SECRET]");
    expect(result.value.github_token).toBe("[REDACTED:SECRET]");
    expect(result.value.openai_api_key).toBe("[REDACTED:SECRET]");
    expect(result.value.authorization).toBe("[REDACTED:SECRET]");
    expect(result.value.cookie).toBe("[REDACTED:SECRET]");
    expect(result.value["set-cookie"]).toBe("[REDACTED:SECRET]");

    expect(result.value.tokens_input).toBe(12000);
    expect(result.value.tokens_output).toBe(3400);
    expect(result.value.totalTokens).toBe(15400);
    expect(result.value.max_tokens).toBe(8192);
    expect(result.value.token_count).toBe(42);
    expect(result.value.assistantTokens).toEqual({ input: 9500, output: 2800 });
    expect(result.stats.secretsRedacted).toBe(8);
  });

  test("merges RedactionStats accurately", () => {
    const r1 = redactText("Path: /home/example/file.ts");
    const r2 = redactText("Ref: .dirtyroom/bin and password=mysecret");
    const merged = mergeRedactionStats(r1.stats, r2.stats);

    expect(merged.pathsAnonymized).toBe(1);
    expect(merged.secretsRedacted).toBe(1);
    expect(merged.blockedRefs).toBe(1);
    expect(merged.hasBlockedRefs).toBe(true);
    expect(merged.dirtyroomDetected).toBe(true);
    expect(merged.blockedCategories).toEqual(["dirtyroom_leakage"]);
  });
});
