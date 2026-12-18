import type { SqlExecutor } from "./db.ts";
import {
  assertValidEmbeddingVector,
  embedBatchWithWorkerEnv,
  embedWithWorkerEnv,
  formatPgVector,
  resolveEmbedderMode,
  splitPolicyIntoPassages,
} from "./embeddings.ts";
import { SalesValidationError } from "./sales.ts";

export const DEFAULT_POLICY_SEARCH_LIMIT = 3;
export const MAX_POLICY_SEARCH_LIMIT = 3;
export const DEFAULT_PRODUCT_SEARCH_LIMIT = 5;
export const MAX_PRODUCT_SEARCH_LIMIT = 10;

export const MAX_POLICY_DOCUMENT_BYTES = 20_000;
export const MAX_POLICY_PASSAGES_PER_DOCUMENT = 100;

/**
 * Default cosine similarity threshold (`1 - cosine_distance`) below which
 * `search_sales_policy` abstains instead of returning a weak match.
 * Real `bge-m3` embeddings sit higher (0.55); deterministic offline feature
 * hashing uses a calibrated lower threshold (0.25) unless overridden.
 */
export const DEFAULT_WORKERS_AI_POLICY_THRESHOLD = 0.55;
export const DEFAULT_DETERMINISTIC_POLICY_THRESHOLD = 0.25;
export const DEFAULT_PRODUCT_SIMILARITY_THRESHOLD = 0.15;

export function getDefaultPolicyThreshold(modeOverride?: string): number {
  return resolveEmbedderMode(modeOverride) === "deterministic"
    ? DEFAULT_DETERMINISTIC_POLICY_THRESHOLD
    : DEFAULT_WORKERS_AI_POLICY_THRESHOLD;
}

export interface PolicyPassageMatch {
  documentId: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface SearchSalesPolicyResult {
  companyId: string;
  companyName: string;
  query: string;
  threshold: number;
  abstained: boolean;
  bestSimilarity: number | null;
  passages: PolicyPassageMatch[];
  message: string;
}

export interface ProductSearchMatch {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  catalogPrice: number;
  description: string;
  vectorSimilarity: number;
  ftsScore: number;
  hybridScore: number;
  matchedBy: "semantic" | "keyword" | "hybrid";
}

export interface FindProductsResult {
  companyId: string;
  companyName: string;
  query: string;
  abstained: boolean;
  products: ProductSearchMatch[];
  message: string;
}

export interface AddPolicyDocumentInput {
  documentId: string;
  title: string;
  content: string;
}

export interface AddPolicyDocumentResult {
  companyId: string;
  companyName: string;
  documentId: string;
  title: string;
  version: number;
  passageCount: number;
  passages: Array<{ line: number; content: string }>;
}

export const SEARCH_SALES_POLICY_SQL = `
SELECT
  pp.document_id,
  pd.title,
  pp.line,
  pp.content,
  (1 - (pp.embedding <=> $2::vector))::DOUBLE PRECISION AS similarity
FROM public.policy_passages AS pp
INNER JOIN public.policy_documents AS pd
  ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
WHERE pp.org_id = $1
  AND pp.is_active = TRUE
ORDER BY pp.embedding <=> $2::vector ASC, pp.document_id ASC, pp.line ASC
LIMIT $3;
`.trim();

export const FIND_PRODUCTS_HYBRID_SQL = `
SELECT
  p.product_id,
  p.sku,
  p.name,
  c.name AS category_name,
  p.catalog_price::DOUBLE PRECISION AS catalog_price,
  p.description,
  COALESCE(1 - (p.description_embedding <=> $2::vector), 0)::DOUBLE PRECISION AS vector_similarity,
  ts_rank_cd(
    to_tsvector('english', p.sku || ' ' || p.name || ' ' || p.description),
    websearch_to_tsquery('english', $3)
  )::DOUBLE PRECISION AS fts_score,
  (
    GREATEST(0, LEAST(1.0, COALESCE(1 - (p.description_embedding <=> $2::vector), 0))) * 0.65
    + LEAST(1.0, ts_rank_cd(
        to_tsvector('english', p.sku || ' ' || p.name || ' ' || p.description),
        websearch_to_tsquery('english', $3)
      )) * 0.25
    + CASE
        WHEN upper(p.sku) = upper($3) OR upper(p.product_id) = upper($3) THEN 1.0
        WHEN position(upper($3) IN upper(p.sku)) > 0
          OR position(upper($3) IN upper(p.product_id)) > 0 THEN 0.65
        ELSE 0.0
      END
  )::DOUBLE PRECISION AS hybrid_score
FROM public.products AS p
INNER JOIN public.categories AS c
  ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1
ORDER BY hybrid_score DESC, vector_similarity DESC, p.product_id ASC
LIMIT $4;
`.trim();

export const DEACTIVATE_POLICY_PASSAGES_SQL = `
UPDATE public.policy_passages
SET is_active = FALSE
WHERE org_id = $1
  AND document_id = $2
  AND is_active = TRUE;
`.trim();

export const UPSERT_POLICY_DOCUMENT_SQL = `
INSERT INTO public.policy_documents (
  org_id,
  document_id,
  title,
  current_version,
  updated_at
)
VALUES ($1, $2, $3, 1, NOW())
ON CONFLICT (org_id, document_id) DO UPDATE SET
  title = EXCLUDED.title,
  current_version = public.policy_documents.current_version + 1,
  updated_at = NOW()
RETURNING current_version;
`.trim();

export const INSERT_POLICY_PASSAGE_SQL = `
INSERT INTO public.policy_passages (
  org_id,
  document_id,
  version,
  line,
  content,
  is_active,
  embedding
)
VALUES ($1, $2, $3, $4, $5, TRUE, $6::vector);
`.trim();

function assertVerifiedOrg(orgId: string): string {
  const trimmed = orgId.trim();
  if (!trimmed) {
    throw new Error("Verified orgId is required for retrieval operations.");
  }
  return trimmed;
}

export async function searchSalesPolicyWithVector(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  query: string,
  queryEmbedding: readonly number[],
  options: { limit?: number; threshold?: number; embedderMode?: string } = {},
): Promise<SearchSalesPolicyResult> {
  const verifiedOrgId = assertVerifiedOrg(orgId);
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    throw new SalesValidationError("Search query cannot be empty.");
  }

  const clampedLimit = Math.max(
    1,
    Math.min(
      Math.trunc(options.limit ?? DEFAULT_POLICY_SEARCH_LIMIT),
      MAX_POLICY_SEARCH_LIMIT,
    ),
  );
  const threshold =
    options.threshold ?? getDefaultPolicyThreshold(options.embedderMode);
  const vectorLiteral = formatPgVector(
    assertValidEmbeddingVector(queryEmbedding, "searchSalesPolicy"),
  );

  const rows = await db.query<{
    document_id: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>(SEARCH_SALES_POLICY_SQL, [verifiedOrgId, vectorLiteral, clampedLimit]);

  const scored = rows.map((row) => ({
    documentId: String(row.document_id),
    title: String(row.title),
    line: Number(row.line),
    content: String(row.content),
    similarity: Number(Number(row.similarity).toFixed(4)),
  }));

  const bestSimilarity =
    scored.length > 0
      ? Math.max(...scored.map((entry) => entry.similarity))
      : null;

  const passing = scored.filter((entry) => entry.similarity >= threshold);
  if (passing.length === 0) {
    return {
      companyId: verifiedOrgId,
      companyName: orgName,
      query: cleanQuery,
      threshold,
      abstained: true,
      bestSimilarity,
      passages: [],
      message:
        `The policies for ${orgName} do not cover this question (no passage met the ${threshold.toFixed(2)} similarity threshold). Tell the user plainly that the policies do not cover it and suggest asking a manager — do not guess or invent a rule.`,
    };
  }

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    query: cleanQuery,
    threshold,
    abstained: false,
    bestSimilarity,
    passages: passing,
    message: `Found ${passing.length} policy passage(s) for ${orgName}. Cite the exact document and line number for every rule you use.`,
  };
}

export async function searchSalesPolicy(
  db: SqlExecutor,
  workerEnv: Pick<Env, "AI" | "EMBEDDER_MODE">,
  orgId: string,
  orgName: string,
  query: string,
  options: { limit?: number; threshold?: number } = {},
): Promise<SearchSalesPolicyResult> {
  const vector = await embedWithWorkerEnv(workerEnv, query);
  return searchSalesPolicyWithVector(db, orgId, orgName, query, vector, {
    ...options,
    embedderMode: workerEnv.EMBEDDER_MODE,
  });
}

export async function findProductsWithVector(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  query: string,
  queryEmbedding: readonly number[],
  options: { limit?: number; minScore?: number } = {},
): Promise<FindProductsResult> {
  const verifiedOrgId = assertVerifiedOrg(orgId);
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    throw new SalesValidationError("Product search query cannot be empty.");
  }

  const clampedLimit = Math.max(
    1,
    Math.min(
      Math.trunc(options.limit ?? DEFAULT_PRODUCT_SEARCH_LIMIT),
      MAX_PRODUCT_SEARCH_LIMIT,
    ),
  );
  const minScore = options.minScore ?? DEFAULT_PRODUCT_SIMILARITY_THRESHOLD;
  const vectorLiteral = formatPgVector(
    assertValidEmbeddingVector(queryEmbedding, "findProducts"),
  );

  const rows = await db.query<{
    product_id: string;
    sku: string;
    name: string;
    category_name: string;
    catalog_price: number | string;
    description: string;
    vector_similarity: number;
    fts_score: number;
    hybrid_score: number;
  }>(FIND_PRODUCTS_HYBRID_SQL, [
    verifiedOrgId,
    vectorLiteral,
    cleanQuery,
    clampedLimit,
  ]);

  const products: ProductSearchMatch[] = rows
    .map((row) => {
      const vectorSimilarity = Number(Number(row.vector_similarity ?? 0).toFixed(4));
      const ftsScore = Number(Number(row.fts_score ?? 0).toFixed(4));
      const hybridScore = Number(Number(row.hybrid_score ?? 0).toFixed(4));
      const hasSemantic = vectorSimilarity >= minScore;
      const hasKeyword = ftsScore > 0 || hybridScore - vectorSimilarity * 0.65 > 0.1;
      const matchedBy: ProductSearchMatch["matchedBy"] =
        hasSemantic && hasKeyword
          ? "hybrid"
          : hasKeyword
            ? "keyword"
            : "semantic";

      return {
        productId: String(row.product_id),
        sku: String(row.sku),
        name: String(row.name),
        categoryName: String(row.category_name),
        catalogPrice: Number(row.catalog_price),
        description: String(row.description ?? ""),
        vectorSimilarity,
        ftsScore,
        hybridScore,
        matchedBy,
      };
    })
    .filter((entry) => entry.hybridScore >= minScore || entry.ftsScore > 0);

  if (products.length === 0) {
    return {
      companyId: verifiedOrgId,
      companyName: orgName,
      query: cleanQuery,
      abstained: true,
      products: [],
      message: `No catalog products for ${orgName} matched "${cleanQuery}" closely enough. Tell the user nothing in the catalog fits rather than guessing.`,
    };
  }

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    query: cleanQuery,
    abstained: false,
    products,
    message: `Found ${products.length} matching product(s) for ${orgName}. Cite the SKU and product name when answering.`,
  };
}

export async function findProducts(
  db: SqlExecutor,
  workerEnv: Pick<Env, "AI" | "EMBEDDER_MODE">,
  orgId: string,
  orgName: string,
  query: string,
  options: { limit?: number; minScore?: number } = {},
): Promise<FindProductsResult> {
  const vector = await embedWithWorkerEnv(workerEnv, query);
  return findProductsWithVector(db, orgId, orgName, query, vector, options);
}

export function validatePolicyDocumentInput(
  input: AddPolicyDocumentInput,
): {
  documentId: string;
  title: string;
  passages: Array<{ line: number; content: string }>;
} {
  const documentId = input.documentId.trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(documentId)) {
    throw new SalesValidationError(
      "documentId must be 1-64 characters using lowercase letters, digits, '.', '-', or '_' (for example, 'discounts.md').",
    );
  }

  const title = input.title.trim();
  if (!title || title.length > 160) {
    throw new SalesValidationError(
      "title is required and must be 160 characters or fewer.",
    );
  }

  const contentBytes = new TextEncoder().encode(input.content).byteLength;
  if (contentBytes > MAX_POLICY_DOCUMENT_BYTES) {
    throw new SalesValidationError(
      `Policy document is too large (${contentBytes} bytes). Maximum allowed size is ${MAX_POLICY_DOCUMENT_BYTES} bytes.`,
    );
  }

  const passages = splitPolicyIntoPassages(input.content);
  if (passages.length === 0) {
    throw new SalesValidationError(
      "Policy document contains no non-empty rule lines to index.",
    );
  }
  if (passages.length > MAX_POLICY_PASSAGES_PER_DOCUMENT) {
    throw new SalesValidationError(
      `Policy document has ${passages.length} rule lines, exceeding the limit of ${MAX_POLICY_PASSAGES_PER_DOCUMENT} passages per document.`,
    );
  }

  return { documentId, title, passages };
}

/**
 * Replaces a policy document and its active passages for one company inside a
 * single tenant transaction (`UPDATE is_active = FALSE` + `INSERT` new version),
 * requiring zero DELETE privileges for `stockroom_app`.
 */
export async function replacePolicyDocumentWithVectors(
  db: SqlExecutor,
  orgId: string,
  orgName: string,
  validated: {
    documentId: string;
    title: string;
    passages: Array<{ line: number; content: string }>;
  },
  vectors: readonly number[][],
): Promise<AddPolicyDocumentResult> {
  const verifiedOrgId = assertVerifiedOrg(orgId);
  if (vectors.length !== validated.passages.length) {
    throw new Error(
      `Expected ${validated.passages.length} embedding vector(s), received ${vectors.length}.`,
    );
  }

  await db.query(DEACTIVATE_POLICY_PASSAGES_SQL, [
    verifiedOrgId,
    validated.documentId,
  ]);

  const docRows = await db.query<{ current_version: number }>(
    UPSERT_POLICY_DOCUMENT_SQL,
    [verifiedOrgId, validated.documentId, validated.title],
  );
  const version = Number(docRows[0]?.current_version ?? 1);

  for (let index = 0; index < validated.passages.length; index += 1) {
    const passage = validated.passages[index]!;
    const vectorLiteral = formatPgVector(
      assertValidEmbeddingVector(vectors[index], `passage[${index}]`),
    );
    await db.query(INSERT_POLICY_PASSAGE_SQL, [
      verifiedOrgId,
      validated.documentId,
      version,
      passage.line,
      passage.content,
      vectorLiteral,
    ]);
  }

  return {
    companyId: verifiedOrgId,
    companyName: orgName,
    documentId: validated.documentId,
    title: validated.title,
    version,
    passageCount: validated.passages.length,
    passages: validated.passages,
  };
}

export async function embedAndReplacePolicyDocument(
  workerEnv: Pick<Env, "AI" | "EMBEDDER_MODE">,
  runInTenantTx: <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>,
  orgId: string,
  orgName: string,
  input: AddPolicyDocumentInput,
): Promise<AddPolicyDocumentResult> {
  const validated = validatePolicyDocumentInput(input);
  const vectors = await embedBatchWithWorkerEnv(
    workerEnv,
    validated.passages.map((passage) => passage.content),
  );

  return runInTenantTx((tx) =>
    replacePolicyDocumentWithVectors(tx, orgId, orgName, validated, vectors),
  );
}
