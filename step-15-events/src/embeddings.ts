export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export type EmbedderMode = "workers-ai" | "deterministic";

export interface EmbedOptions {
  ai?: Ai;
  mode?: string;
}

export interface PolicyPassageInput {
  line: number;
  content: string;
}

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "does",
  "for",
  "from",
  "get",
  "have",
  "how",
  "i",
  "in",
  "is",
  "it",
  "my",
  "of",
  "on",
  "or",
  "our",
  "the",
  "their",
  "this",
  "to",
  "we",
  "what",
  "when",
  "where",
  "which",
  "who",
  "with",
  "you",
  "your",
]);

const STEM_SYNONYMS: Readonly<Record<string, string>> = {
  // Discounts & pricing
  discounts: "discount",
  discounted: "discount",
  rebate: "discount",
  rebates: "discount",
  off: "discount",
  markdown: "discount",
  // Returns & refunds
  returns: "return",
  returned: "return",
  returning: "return",
  refund: "return",
  refunds: "return",
  refunded: "return",
  opened: "open",
  unopened: "unopen",
  damaged: "damage",
  defective: "damage",
  // Credit & payment terms
  credits: "credit",
  invoices: "invoice",
  invoiced: "invoice",
  payments: "payment",
  paid: "pay",
  overdue: "late",
  terms: "term",
  // Products & cold storage
  vaccines: "vaccine",
  refrigerated: "cold",
  refrigeration: "cold",
  chilled: "cold",
  cooling: "cold",
  freezer: "cold",
  cold: "cold",
  boxes: "box",
  cartons: "box",
  carton: "box",
  labels: "label",
  barcodes: "barcode",
  gloves: "glove",
  sanitizers: "sanitizer",
  sanitizing: "sanitizer",
  cleaning: "clean",
  tea: "tea",
  rice: "rice",
  lentils: "lentil",
  water: "water",
  oil: "oil",
  coffee: "coffee",
  customers: "customer",
  orders: "order",
  days: "day",
  months: "month",
  hours: "hour",
};

function normalizeToken(raw: string): string {
  let token = raw.toLowerCase();
  if (STEM_SYNONYMS[token]) {
    return STEM_SYNONYMS[token]!;
  }
  if (token.length > 4 && token.endsWith("ies")) {
    token = `${token.slice(0, -3)}y`;
  } else if (token.length > 4 && token.endsWith("ing")) {
    token = token.slice(0, -3);
  } else if (token.length > 3 && token.endsWith("ed")) {
    token = token.slice(0, -2);
  } else if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) {
    token = token.slice(0, -1);
  }
  return STEM_SYNONYMS[token] ?? token;
}

function fnv1a32(input: string, seed = 2166136261): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

function addHashedFeature(
  vector: Float64Array,
  feature: string,
  weight: number,
): void {
  const h1 = fnv1a32(feature, 2166136261);
  const h2 = fnv1a32(feature, 2654435761);
  const idx1 = h1 % EMBEDDING_DIMENSIONS;
  const idx2 = h2 % EMBEDDING_DIMENSIONS;
  const sign1 = (h1 & 1) === 0 ? 1 : -1;
  const sign2 = (h2 & 1) === 0 ? 1 : -1;
  vector[idx1] = (vector[idx1] ?? 0) + sign1 * weight;
  vector[idx2] = (vector[idx2] ?? 0) + sign2 * weight * 0.5;
}

/**
 * Deterministic 1,024-dimensional unit-normalized feature-hashing embedder
 * used in offline unit tests and CI (`EMBEDDER_MODE=deterministic`) so no
 * network access or Cloudflare login is required.
 */
export function deterministicEmbed(text: string): number[] {
  const cleaned = text.trim();
  if (!cleaned) {
    throw new Error("Cannot embed empty text.");
  }

  const vector = new Float64Array(EMBEDDING_DIMENSIONS);
  const rawTokens = cleaned
    .toLowerCase()
    .split(/[^a-z0-9_%-]+/)
    .filter(Boolean);

  const tokens = rawTokens
    .map(normalizeToken)
    .filter((token) => token.length > 0 && !STOP_WORDS.has(token));

  const effectiveTokens = tokens.length > 0 ? tokens : rawTokens;

  for (let i = 0; i < effectiveTokens.length; i += 1) {
    const token = effectiveTokens[i]!;
    // Unigram features carry the main semantic weight.
    addHashedFeature(vector, `u:${token}`, 1.0);

    // Bigrams preserve multi-word rule structure (e.g., "new customer", "cold storage").
    if (i + 1 < effectiveTokens.length) {
      addHashedFeature(vector, `b:${token}_${effectiveTokens[i + 1]}`, 0.7);
    }

    // Character 3-grams help partial SKU/code matching while keeping out-of-domain noise low.
    if (token.length >= 3) {
      for (let j = 0; j <= token.length - 3; j += 1) {
        addHashedFeature(vector, `c:${token.slice(j, j + 3)}`, 0.25);
      }
    }
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const val = vector[i]!;
    normSq += val * val;
  }

  if (normSq === 0) {
    vector[0] = 1;
    normSq = 1;
  }

  const norm = Math.sqrt(normSq);
  const result = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    result[i] = Number((vector[i]! / norm).toFixed(6));
  }

  return assertValidEmbeddingVector(result, "deterministicEmbed");
}

/**
 * Validates that an embedding vector has exact length 1,024 and finite numbers.
 * Fails loudly on model/column dimension mismatches.
 */
export function assertValidEmbeddingVector(
  vector: unknown,
  source = EMBEDDING_MODEL,
): number[] {
  if (!Array.isArray(vector)) {
    throw new Error(`${source} did not return a numeric vector array.`);
  }
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Embedding dimension mismatch from ${source}: expected ${EMBEDDING_DIMENSIONS}, got ${vector.length}.`,
    );
  }
  const validated = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const value = Number(vector[i]);
    if (!Number.isFinite(value)) {
      throw new Error(
        `Invalid non-finite embedding value at index ${i} from ${source}.`,
      );
    }
    validated[i] = value;
  }
  return validated;
}

export function formatPgVector(vector: readonly number[]): string {
  const checked = assertValidEmbeddingVector(vector, "formatPgVector");
  return `[${checked.join(",")}]`;
}

export function parsePgVector(raw: string | readonly number[]): number[] {
  if (Array.isArray(raw)) {
    return assertValidEmbeddingVector(raw, "pgvector");
  }
  const trimmed = String(raw).trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new Error("Invalid pgvector literal string.");
  }
  const parts = trimmed
    .slice(1, -1)
    .split(",")
    .map((entry) => Number(entry.trim()));
  return assertValidEmbeddingVector(parts, "pgvector");
}

export function cosineDistance(
  a: readonly number[],
  b: readonly number[],
): number {
  const va = assertValidEmbeddingVector(a, "cosineDistance(a)");
  const vb = assertValidEmbeddingVector(b, "cosineDistance(b)");
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const x = va[i]!;
    const y = vb[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    return 1;
  }
  const similarity = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(0, Math.min(2, 1 - similarity));
}

export function cosineSimilarity(
  a: readonly number[],
  b: readonly number[],
): number {
  return 1 - cosineDistance(a, b);
}

export function resolveEmbedderMode(modeOverride?: string): EmbedderMode {
  const candidate =
    modeOverride?.trim().toLowerCase() ??
    (typeof process !== "undefined"
      ? process.env.EMBEDDER_MODE?.trim().toLowerCase()
      : undefined);
  return candidate === "deterministic" ? "deterministic" : "workers-ai";
}

/**
 * Generates 1,024-dimensional embeddings for one or more texts using either the
 * deterministic offline test embedder (`EMBEDDER_MODE=deterministic`) or
 * Cloudflare Workers AI (`@cf/baai/bge-m3`).
 */
export async function embedTexts(
  texts: readonly string[],
  options: EmbedOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  const normalizedInputs = texts.map((text, index) => {
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error(`Input text at index ${index} cannot be empty.`);
    }
    return trimmed;
  });

  if (resolveEmbedderMode(options.mode) === "deterministic") {
    return normalizedInputs.map((text) => deterministicEmbed(text));
  }

  if (!options.ai) {
    throw new Error(
      "Workers AI binding (`env.AI`) is required when EMBEDDER_MODE is not 'deterministic'.",
    );
  }

  const response = (await options.ai.run(EMBEDDING_MODEL, {
    text: normalizedInputs,
  })) as { data?: unknown };

  if (!response || !Array.isArray(response.data)) {
    throw new Error(
      `Workers AI (${EMBEDDING_MODEL}) returned an unexpected response without a data array.`,
    );
  }

  if (response.data.length !== normalizedInputs.length) {
    throw new Error(
      `Workers AI (${EMBEDDING_MODEL}) returned ${response.data.length} embedding(s) for ${normalizedInputs.length} input(s).`,
    );
  }

  return response.data.map((vec, index) =>
    assertValidEmbeddingVector(vec, `${EMBEDDING_MODEL}[${index}]`),
  );
}

export async function embed(
  text: string,
  options: EmbedOptions = {},
): Promise<number[]> {
  const [vector] = await embedTexts([text], options);
  if (!vector) {
    throw new Error("Embedding helper produced no vector.");
  }
  return vector;
}

export function embedWithWorkerEnv(
  workerEnv: Pick<Env, "AI" | "EMBEDDER_MODE">,
  text: string,
): Promise<number[]> {
  return embed(text, {
    ai: workerEnv.AI,
    mode: workerEnv.EMBEDDER_MODE,
  });
}

export function embedBatchWithWorkerEnv(
  workerEnv: Pick<Env, "AI" | "EMBEDDER_MODE">,
  texts: readonly string[],
): Promise<number[][]> {
  return embedTexts(texts, {
    ai: workerEnv.AI,
    mode: workerEnv.EMBEDDER_MODE,
  });
}

/**
 * Splits a policy document into one passage per non-empty rule line, preserving
 * the exact 1-based line number from the source document for verifiable citations.
 */
export function splitPolicyIntoPassages(content: string): PolicyPassageInput[] {
  const lines = content.split(/\r?\n/);
  const passages: PolicyPassageInput[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim();
    if (!trimmed) {
      continue;
    }
    // Skip pure markdown headings and horizontal dividers so only actionable rules are indexed.
    if (/^#{1,6}\s+/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) {
      continue;
    }
    passages.push({
      line: index + 1,
      content: trimmed,
    });
  }

  return passages;
}
