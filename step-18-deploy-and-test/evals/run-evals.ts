import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");

interface EvalPromptCase {
  id: string;
  role: "manager" | "staff";
  readOnly: boolean;
  prompt: string;
  expectedTool: string;
  expectedArgs: Record<string, unknown>;
  expectedWidget: string | null;
}

interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface ClaudeToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface ChoiceEvalRow {
  id: string;
  expectedTool: string;
  chosenTool: string | null;
  argsMatch: boolean;
  passed: boolean;
  note: string;
}

interface ConnectorEvalRow {
  id: string;
  expectedTool: string;
  calledTools: string[];
  passed: boolean;
  note: string;
}

function loadDevVarsIfPresent(): Record<string, string> {
  const devVarsPath = path.join(STEP_ROOT, ".dev.vars");
  const out: Record<string, string> = {};
  if (!existsSync(devVarsPath)) {
    return out;
  }
  const lines = readFileSync(devVarsPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function getConfigValue(
  name: string,
  devVars: Record<string, string>,
): string | undefined {
  const val = (process.env[name] ?? devVars[name])?.trim();
  if (!val || val.startsWith("replace-with")) {
    return undefined;
  }
  return val;
}

async function fetchToolsFromMcpServer(
  mcpUrl: string,
  authToken?: string,
): Promise<McpToolDef[]> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": "tools/list",
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }

  const res = await fetch(mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "step-18-evals",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  if (!res.ok) {
    throw new Error(
      `tools/list at ${mcpUrl} returned HTTP ${res.status}. Set EVAL_AUTH_TOKEN to a valid OAuth Bearer token.`,
    );
  }

  const text = await res.text();
  const payload = text.startsWith("data:")
    ? JSON.parse(
        text
          .split(/\r?\n/)
          .find((l) => l.startsWith("data:"))!
          .slice(5)
          .trim(),
      )
    : JSON.parse(text);

  const tools = payload?.result?.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new Error(`tools/list at ${mcpUrl} returned zero tools.`);
  }
  return tools as McpToolDef[];
}

function argsMatchExpected(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
): boolean {
  for (const [key, expVal] of Object.entries(expected)) {
    const actVal = actual[key];
    if (typeof expVal === "string" && typeof actVal === "string") {
      if (actVal.toLowerCase() !== expVal.toLowerCase()) {
        return false;
      }
    } else if (actVal !== expVal) {
      return false;
    }
  }
  return true;
}

async function callClaudeChoiceOnly(
  apiKey: string,
  model: string,
  tools: McpToolDef[],
  prompt: string,
): Promise<ClaudeToolUseBlock | null> {
  const anthropicTools = tools.map((t) => ({
    name: t.name,
    description: t.description ?? t.name,
    input_schema: t.inputSchema ?? { type: "object", properties: {} },
  }));

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 512,
      system:
        "You are Stockroom's sales assistant. Choose the single best MCP tool and arguments for the user's request. Do not invent IDs not mentioned in the prompt.",
      tools: anthropicTools,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Claude API error (${res.status}): ${errText.slice(0, 240)}`);
  }

  const body = (await res.json()) as {
    content?: Array<{ type: string; id?: string; name?: string; input?: unknown }>;
  };
  const block = body.content?.find((item) => item.type === "tool_use");
  if (!block || typeof block.name !== "string") {
    return null;
  }
  return {
    type: "tool_use",
    id: block.id ?? "",
    name: block.name,
    input:
      typeof block.input === "object" && block.input !== null
        ? (block.input as Record<string, unknown>)
        : {},
  };
}

async function callClaudeWithMcpConnector(
  apiKey: string,
  model: string,
  mcpUrl: string,
  authToken: string | undefined,
  prompt: string,
): Promise<string[]> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "mcp-client-2025-11-20",
    },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      mcp_servers: [
        {
          type: "url",
          url: mcpUrl,
          name: "stockroom-staging",
          ...(authToken ? { authorization_token: authToken } : {}),
        },
      ],
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Claude MCP connector error (${res.status}): ${errText.slice(0, 240)}`);
  }

  const body = (await res.json()) as {
    content?: Array<{ type: string; name?: string }>;
  };
  return (body.content ?? [])
    .filter((b) => b.type === "mcp_tool_use" && typeof b.name === "string")
    .map((b) => b.name as string);
}

async function main(): Promise<void> {
  const promptsFile = path.join(__dirname, "prompts.json");
  const parsed = JSON.parse(readFileSync(promptsFile, "utf8")) as {
    prompts: EvalPromptCase[];
  };
  const cases = parsed.prompts;
  console.log(`Loaded ${cases.length} eval prompts from evals/prompts.json.`);

  const devVars = loadDevVarsIfPresent();
  const apiKey = getConfigValue("ANTHROPIC_API_KEY", devVars);
  const mcpUrl =
    getConfigValue("EVAL_MCP_URL", devVars) ??
    "https://learn-mcp-step-18-staging.tahiraibrahim2.workers.dev/mcp";
  const authToken = getConfigValue("EVAL_AUTH_TOKEN", devVars);
  const model =
    getConfigValue("EVAL_CLAUDE_MODEL", devVars) ?? "claude-sonnet-4-5-20250929";
  const minPassRateRaw = getConfigValue("EVAL_MIN_PASS_RATE", devVars);
  const minPassRate = minPassRateRaw ? Number(minPassRateRaw) : 1;

  if (!apiKey) {
    console.log(
      [
        "[evals] SKIPPED automated Claude API run: ANTHROPIC_API_KEY is not set in env or .dev.vars.",
        "This is expected for the $0 zero-cost workflow and in CI.",
        "To run manually by hand, execute all 30 prompts from evals/prompts.json in claude.ai and ChatGPT",
        "and record first-pass and final results in evals/RESULTS.md.",
      ].join("\n"),
    );
    return;
  }

  console.log(`[evals] Part 1: Fetching tools/list from ${mcpUrl}...`);
  const tools = await fetchToolsFromMcpServer(mcpUrl, authToken);
  console.log(`[evals] Discovered ${tools.length} tool(s) from staging server.`);

  const choiceRows: ChoiceEvalRow[] = [];
  for (const testCase of cases) {
    const choice = await callClaudeChoiceOnly(
      apiKey,
      model,
      tools,
      testCase.prompt,
    );
    const chosenTool = choice?.name ?? null;
    const argsOk = choice
      ? argsMatchExpected(choice.input, testCase.expectedArgs)
      : false;
    const passed = chosenTool === testCase.expectedTool && argsOk;
    choiceRows.push({
      id: testCase.id,
      expectedTool: testCase.expectedTool,
      chosenTool,
      argsMatch: argsOk,
      passed,
      note: passed
        ? "ok"
        : `chosen=${chosenTool ?? "none"} input=${JSON.stringify(choice?.input ?? {})}`,
    });
  }

  // Part 2: Short read-only run via the Claude API MCP connector (never runs write tools).
  const readOnlySample = cases.filter((c) => c.readOnly).slice(0, 5);
  const connectorRows: ConnectorEvalRow[] = [];
  console.log(
    `[evals] Part 2: Running ${readOnlySample.length} read-only prompts through Claude API MCP connector...`,
  );
  for (const testCase of readOnlySample) {
    const calledTools = await callClaudeWithMcpConnector(
      apiKey,
      model,
      mcpUrl,
      authToken,
      testCase.prompt,
    );
    const passed = calledTools.includes(testCase.expectedTool);
    connectorRows.push({
      id: testCase.id,
      expectedTool: testCase.expectedTool,
      calledTools,
      passed,
      note: passed ? "ok" : `called=[${calledTools.join(", ")}]`,
    });
  }

  const choicePassed = choiceRows.filter((r) => r.passed).length;
  const connectorPassed = connectorRows.filter((r) => r.passed).length;
  const reportOut = [
    `# Automated Eval Run (${new Date().toISOString()})`,
    "",
    `- Server: \`${mcpUrl}\``,
    `- Model: \`${model}\``,
    `- Part 1 (Choice-only, no execution): **${choicePassed}/${choiceRows.length}**`,
    `- Part 2 (Live read-only MCP connector): **${connectorPassed}/${connectorRows.length}** (widgets verified manually in client pass)`,
    "",
    "## Part 1: Choice-only Results",
    "",
    "| ID | Expected Tool | Chosen Tool | Args Match | Pass | Note |",
    "| --- | --- | --- | --- | --- | --- |",
    ...choiceRows.map(
      (r) =>
        `| ${r.id} | \`${r.expectedTool}\` | ${r.chosenTool ? `\`${r.chosenTool}\`` : "none"} | ${r.argsMatch ? "yes" : "no"} | ${r.passed ? "PASS" : "FAIL"} | ${r.note} |`,
    ),
    "",
    "## Part 2: Live Read-Only MCP Connector Results",
    "",
    "| ID | Expected Tool | Called Tools | Pass | Note |",
    "| --- | --- | --- | --- | --- |",
    ...connectorRows.map(
      (r) =>
        `| ${r.id} | \`${r.expectedTool}\` | ${r.calledTools.join(", ") || "none"} | ${r.passed ? "PASS" : "FAIL"} | ${r.note} |`,
    ),
  ].join("\n");

  const outPath = path.join(__dirname, "automated-results.md");
  writeFileSync(outPath, `${reportOut}\n`, "utf8");
  console.log(`[evals] Saved automated run report to ${outPath}`);

  const choiceRate = choiceRows.length > 0 ? choicePassed / choiceRows.length : 1;
  const connectorRate =
    connectorRows.length > 0 ? connectorPassed / connectorRows.length : 1;
  if (
    Number.isFinite(minPassRate) &&
    (choiceRate < minPassRate || connectorRate < minPassRate)
  ) {
    throw new Error(
      `[evals] Pass rate dropped below EVAL_MIN_PASS_RATE=${minPassRate}: choice=${choicePassed}/${choiceRows.length}, connector=${connectorPassed}/${connectorRows.length}`,
    );
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
