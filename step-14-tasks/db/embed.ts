import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { runTenantTransaction } from "../src/db.ts";
import {
  EMBEDDING_MODEL,
  assertValidEmbeddingVector,
  embedTexts,
  formatPgVector,
  resolveEmbedderMode,
  splitPolicyIntoPassages,
} from "../src/embeddings.ts";
import { replacePolicyDocumentWithVectors } from "../src/retrieval.ts";
import {
  loadAllTenantOwnerDatabases,
  loadEmbedderModeOptional,
  loadWorkersAiCredentials,
} from "./env-loader.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");

interface PolicyCompanyConfig {
  key: string;
  defaultOrgId: string;
  companyName: string;
  folder: string;
  documents: Array<{ documentId: string; title: string }>;
}

export async function embedTextsViaRestOrDeterministic(
  texts: readonly string[],
  stepRoot = STEP_ROOT,
): Promise<number[][]> {
  const mode = resolveEmbedderMode(loadEmbedderModeOptional(stepRoot));
  if (mode === "deterministic") {
    return embedTexts(texts, { mode: "deterministic" });
  }

  const { apiToken, accountId } = loadWorkersAiCredentials(stepRoot);
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: [...texts] }),
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    throw new Error(
      `Workers AI REST embedding failed (${response.status}): ${errBody}`,
    );
  }

  const payload = (await response.json()) as {
    success?: boolean;
    result?: { data?: unknown };
    errors?: Array<{ message?: string }>;
  };

  const vectors = payload.result?.data;
  if (!payload.success || !Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error(
      `Workers AI REST returned invalid embedding payload: ${JSON.stringify(payload.errors ?? [])}`,
    );
  }

  return vectors.map((vec, index) =>
    assertValidEmbeddingVector(vec, `${EMBEDDING_MODEL}[${index}]`),
  );
}

function loadCompanyManifest(): PolicyCompanyConfig[] {
  const manifestPath = path.join(STEP_ROOT, "policies", "companies.json");
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    companies: PolicyCompanyConfig[];
  };
  return parsed.companies;
}

async function embedPoliciesAndProducts(): Promise<void> {
  const alphaOrgOverride = process.argv[2]?.trim();
  const betaOrgOverride = process.argv[3]?.trim();
  const manifest = loadCompanyManifest();
  const targets = loadAllTenantOwnerDatabases(STEP_ROOT);
  const mode = resolveEmbedderMode(loadEmbedderModeOptional(STEP_ROOT));

  console.log(
    `Embedding Stockroom policies & product descriptions (mode=${mode}, model=${EMBEDDING_MODEL})...`,
  );

  for (const target of targets) {
    const client = new Client({ connectionString: target.databaseUrl });
    await client.connect();

    try {
      for (const company of manifest) {
        const orgId =
          company.key === "alpha" && alphaOrgOverride
            ? alphaOrgOverride
            : company.key === "beta" && betaOrgOverride
              ? betaOrgOverride
              : company.defaultOrgId;

        for (const doc of company.documents) {
          const docPath = path.join(
            STEP_ROOT,
            "policies",
            company.folder,
            doc.documentId,
          );
          const content = readFileSync(docPath, "utf8");
          const passages = splitPolicyIntoPassages(content);
          const vectors = await embedTextsViaRestOrDeterministic(
            passages.map((p) => p.content),
            STEP_ROOT,
          );

          await runTenantTransaction(client, orgId, async (tx) => {
            await replacePolicyDocumentWithVectors(
              tx,
              orgId,
              company.companyName,
              {
                documentId: doc.documentId,
                title: doc.title,
                passages,
              },
              vectors,
            );
          });

          console.log(
            `[${target.name}] ${orgId} (${company.companyName}) <- ${doc.documentId} (${passages.length} passages)`,
          );
        }

        // Embed any product descriptions for this company that are populated.
        const productRows = await runTenantTransaction(client, orgId, (tx) =>
          tx.query<{ product_id: string; name: string; description: string }>(
            `SELECT product_id, name, description
             FROM public.products
             WHERE org_id = $1 AND btrim(description) <> ''
             ORDER BY product_id ASC;`,
            [orgId],
          ),
        );

        if (productRows.length > 0) {
          const productTexts = productRows.map(
            (row) => `${row.name}: ${row.description}`,
          );
          const productVectors = await embedTextsViaRestOrDeterministic(
            productTexts,
            STEP_ROOT,
          );

          await runTenantTransaction(client, orgId, async (tx) => {
            for (let i = 0; i < productRows.length; i += 1) {
              await tx.query(
                `UPDATE public.products
                 SET description_embedding = $3::vector
                 WHERE org_id = $1 AND product_id = $2;`,
                [
                  orgId,
                  productRows[i]!.product_id,
                  formatPgVector(productVectors[i]!),
                ],
              );
            }
          });
          console.log(
            `[${target.name}] ${orgId} <- embedded ${productRows.length} product description(s)`,
          );
        }
      }
    } finally {
      await client.end();
    }
  }
}

const isMain =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]!) === __filename;

if (isMain) {
  embedPoliciesAndProducts().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
