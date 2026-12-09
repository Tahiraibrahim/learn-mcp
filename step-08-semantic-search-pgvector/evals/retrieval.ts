import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { embedTextsViaRestOrDeterministic } from "../db/embed.ts";
import { loadEmbedderModeOptional } from "../db/env-loader.ts";
import {
  cosineSimilarity,
  resolveEmbedderMode,
  splitPolicyIntoPassages,
} from "../src/embeddings.ts";
import { getDefaultPolicyThreshold } from "../src/retrieval.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_ROOT = path.resolve(__dirname, "..");

interface PolicyEvalCase {
  id: string;
  company: string;
  query: string;
  expected:
    | { action: "cite"; documentId: string; line: number }
    | { action: "abstain" };
}

interface SkuBenchmarkCase {
  id: string;
  query: string;
  expectedProductId: string;
}

interface RetrievalEvalSet {
  policyQuestions: PolicyEvalCase[];
  skuBenchmarks: SkuBenchmarkCase[];
}

interface CompanyManifestEntry {
  key: string;
  defaultOrgId: string;
  companyName: string;
  folder: string;
  documents: Array<{ documentId: string; title: string }>;
}

interface IndexedPassage {
  companyKey: string;
  documentId: string;
  line: number;
  content: string;
  embedding: number[];
}

interface SampleProduct {
  productId: string;
  sku: string;
  name: string;
  description: string;
  embedding?: number[];
}

const SAMPLE_PRODUCTS: readonly SampleProduct[] = [
  {
    productId: "prod_chai_bulk",
    sku: "SKU-CHAI_BULK",
    name: "Assam Black Tea Case (24x250g)",
    description:
      "Full-bodied Assam loose-leaf black tea packed in moisture-sealed 250g pouches for grocery retail and hospitality tea service.",
  },
  {
    productId: "prod_basmati_25kg",
    sku: "SKU-BASMATI_25KG",
    name: "Aged Basmati Rice Sack (25kg)",
    description:
      "Extra-long grain aged basmati rice in woven 25kg wholesale sacks suited for dry pantry storage and bulk restaurant kitchens.",
  },
  {
    productId: "prod_cooking_oil",
    sku: "SKU-COOKING_OIL",
    name: "Canola Cooking Oil Carton (12x1L)",
    description:
      "Refined neutral-flavor canola cooking oil in tamper-evident 1L bottles for high-volume frying and commercial food prep.",
  },
  {
    productId: "prod_kraft_boxes",
    sku: "SKU-KRAFT_BOXES",
    name: "Corrugated Shipping Boxes (50-pack)",
    description:
      "Heavy-duty double-wall corrugated kraft shipping cartons designed to protect wholesale goods during warehouse stacking and parcel transit.",
  },
  {
    productId: "prod_mineral_water",
    sku: "SKU-MINERAL_WATER",
    name: "Spring Water Pallet (48x1.5L)",
    description:
      "Purified natural spring drinking water palletized in 48 recyclable 1.5L bottles for retail shelves and event catering.",
  },
  {
    productId: "prod_lentils_10kg",
    sku: "SKU-LENTILS_10KG",
    name: "Red Lentils Bulk Bag (10kg)",
    description:
      "Cleaned split red masoor lentils in breathable 10kg bulk poly bags for fast-cooking institutional and neighborhood grocery supply.",
  },
  {
    productId: "prod_cold_brew",
    sku: "SKU-COLD_BREW",
    name: "Cold Brew Concentrate (12x1L)",
    description:
      "Smooth slow-steeped dark-roast cold brew coffee concentrate requiring chilled refrigeration between 2C and 6C for iced beverage bars.",
  },
  {
    productId: "prod_thermal_labels",
    sku: "SKU-THERMAL_LABELS",
    name: "Thermal Barcode Labels (10 Rolls)",
    description:
      "Direct-thermal adhesive barcode label rolls engineered to stay legible in humid warehouses and cold-storage distribution rooms.",
  },
  {
    productId: "prod_sanitizer_gal",
    sku: "SKU-SANITIZER_GAL",
    name: "Surface Sanitizer Refill (4x5L)",
    description:
      "Food-contact-safe quaternary ammonium surface sanitizer concentrate in 5L refill jugs for commercial kitchens and prep counters.",
  },
  {
    productId: "prod_gloves_box",
    sku: "SKU-GLOVES_BOX",
    name: "Food-Safe Nitrile Gloves (10x100)",
    description:
      "Powder-free food-safe disposable nitrile examination and prep gloves offering puncture resistance for cold-room and hygiene handling.",
  },
];

function computeKeywordScore(query: string, product: SampleProduct): number {
  const upperQuery = query.trim().toUpperCase();
  const upperSku = product.sku.toUpperCase();
  const upperId = product.productId.toUpperCase();
  if (upperSku === upperQuery || upperId === upperQuery) {
    return 1.0;
  }
  if (upperSku.includes(upperQuery) || upperId.includes(upperQuery)) {
    return 0.65;
  }
  const queryTerms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  const haystack = `${product.sku} ${product.name} ${product.description}`.toLowerCase();
  if (queryTerms.length === 0) return 0;
  const hits = queryTerms.filter((t) => haystack.includes(t)).length;
  return (hits / queryTerms.length) * 0.25;
}

async function runRetrievalEval(): Promise<void> {
  const evalSet = JSON.parse(
    readFileSync(path.join(STEP_ROOT, "evals", "retrieval.json"), "utf8"),
  ) as RetrievalEvalSet;
  const manifest = JSON.parse(
    readFileSync(path.join(STEP_ROOT, "policies", "companies.json"), "utf8"),
  ) as { companies: CompanyManifestEntry[] };

  const rawMode =
    loadEmbedderModeOptional(STEP_ROOT) ?? process.env.EMBEDDER_MODE ?? "deterministic";
  const mode = resolveEmbedderMode(rawMode);
  const thresholdOverride = process.env.POLICY_SIMILARITY_THRESHOLD
    ? Number(process.env.POLICY_SIMILARITY_THRESHOLD)
    : undefined;
  const threshold = thresholdOverride ?? getDefaultPolicyThreshold(mode);

  const passagesByCompany = new Map<string, IndexedPassage[]>();
  const allTextsToEmbed: string[] = [];
  const passageRefs: Array<{ companyKey: string; documentId: string; line: number; content: string }> = [];

  for (const company of manifest.companies) {
    for (const doc of company.documents) {
      const content = readFileSync(
        path.join(STEP_ROOT, "policies", company.folder, doc.documentId),
        "utf8",
      );
      for (const passage of splitPolicyIntoPassages(content)) {
        passageRefs.push({
          companyKey: company.key,
          documentId: doc.documentId,
          line: passage.line,
          content: passage.content,
        });
        allTextsToEmbed.push(passage.content);
      }
    }
  }

  const questionTexts = evalSet.policyQuestions.map((q) => q.query);
  const productTexts = SAMPLE_PRODUCTS.map((p) => `${p.name}: ${p.description}`);
  const skuTexts = evalSet.skuBenchmarks.map((s) => s.query);

  const prevMode = process.env.EMBEDDER_MODE;
  process.env.EMBEDDER_MODE = mode;
  let allVectors: number[][];
  try {
    allVectors = await embedTextsViaRestOrDeterministic(
      [...allTextsToEmbed, ...questionTexts, ...productTexts, ...skuTexts],
      STEP_ROOT,
    );
  } finally {
    if (prevMode === undefined) {
      delete process.env.EMBEDDER_MODE;
    } else {
      process.env.EMBEDDER_MODE = prevMode;
    }
  }

  let cursor = 0;
  for (const ref of passageRefs) {
    const embedding = allVectors[cursor++]!;
    const list = passagesByCompany.get(ref.companyKey) ?? [];
    list.push({ ...ref, embedding });
    passagesByCompany.set(ref.companyKey, list);
  }

  const questionVectors = allVectors.slice(cursor, cursor + questionTexts.length);
  cursor += questionTexts.length;
  const productVectors = allVectors.slice(cursor, cursor + productTexts.length);
  cursor += productTexts.length;
  const skuVectors = allVectors.slice(cursor, cursor + skuTexts.length);

  let answerableTotal = 0;
  let foundInTop3 = 0;
  let abstainTotal = 0;
  let abstainCorrect = 0;

  console.log(
    `Retrieval Eval (mode=${mode}, threshold=${threshold.toFixed(2)}, questions=${evalSet.policyQuestions.length}):`,
  );

  for (let i = 0; i < evalSet.policyQuestions.length; i += 1) {
    const q = evalSet.policyQuestions[i]!;
    const qVec = questionVectors[i]!;
    const candidates = (passagesByCompany.get(q.company) ?? [])
      .map((p) => ({
        documentId: p.documentId,
        line: p.line,
        content: p.content,
        similarity: Number(cosineSimilarity(qVec, p.embedding).toFixed(4)),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);

    const passing = candidates.filter((c) => c.similarity >= threshold);
    const abstained = passing.length === 0;
    const topScore = candidates[0]?.similarity ?? 0;

    if (q.expected.action === "abstain") {
      abstainTotal += 1;
      const ok = abstained;
      if (ok) abstainCorrect += 1;
      console.log(
        `  [${ok ? "PASS" : "FAIL"}] ${q.id}: expected abstain, got ${abstained ? "abstain" : `${passing[0]!.documentId}:${passing[0]!.line}`} (top=${topScore.toFixed(4)})`,
      );
    } else {
      answerableTotal += 1;
      const expectedDoc = q.expected.documentId;
      const expectedLine = q.expected.line;
      const hitRank = passing.findIndex(
        (p) => p.documentId === expectedDoc && p.line === expectedLine,
      );
      const ok = hitRank >= 0;
      if (ok) foundInTop3 += 1;
      const hitSim = ok ? passing[hitRank]!.similarity : topScore;
      console.log(
        `  [${ok ? "PASS" : "FAIL"}] ${q.id}: expected ${expectedDoc}:${expectedLine}, ${ok ? `found at #${hitRank + 1} (sim=${hitSim.toFixed(4)})` : `missed (top=${candidates[0]?.documentId}:${candidates[0]?.line})`} (top=${topScore.toFixed(4)})`,
      );
    }
  }

  // Evaluate 3 SKU / product-code queries: vector-only vs. hybrid FTS+SKU+vector.
  let vectorTop1Hits = 0;
  let hybridTop1Hits = 0;
  console.log("\nSKU Hybrid Search Benchmark (3 product-code queries):");
  for (let i = 0; i < evalSet.skuBenchmarks.length; i += 1) {
    const skuCase = evalSet.skuBenchmarks[i]!;
    const qVec = skuVectors[i]!;

    const vectorRanked = SAMPLE_PRODUCTS.map((p, idx) => ({
      productId: p.productId,
      score: cosineSimilarity(qVec, productVectors[idx]!),
    })).sort((a, b) => b.score - a.score);

    const hybridRanked = SAMPLE_PRODUCTS.map((p, idx) => {
      const vecSim = Math.max(0, cosineSimilarity(qVec, productVectors[idx]!));
      const kw = computeKeywordScore(skuCase.query, p);
      return {
        productId: p.productId,
        score: vecSim * 0.65 + kw,
      };
    }).sort((a, b) => b.score - a.score);

    const vecHit = vectorRanked[0]?.productId === skuCase.expectedProductId;
    const hybHit = hybridRanked[0]?.productId === skuCase.expectedProductId;
    if (vecHit) vectorTop1Hits += 1;
    if (hybHit) hybridTop1Hits += 1;

    console.log(
      `  ${skuCase.query}: vector-only=#1 ${vectorRanked[0]?.productId} (${vecHit ? "HIT" : "MISS"}) | hybrid=#1 ${hybridRanked[0]?.productId} (${hybHit ? "HIT" : "MISS"})`,
    );
  }

  console.log("\nSummary:");
  console.log(
    `  Found in top 3 : ${foundInTop3}/${answerableTotal} (${((foundInTop3 / answerableTotal) * 100).toFixed(1)}%)`,
  );
  console.log(
    `  Abstentions    : ${abstainCorrect}/${abstainTotal} (${((abstainCorrect / abstainTotal) * 100).toFixed(1)}%)`,
  );
  console.log(
    `  SKU Top-1      : vector-only ${vectorTop1Hits}/${evalSet.skuBenchmarks.length}, hybrid ${hybridTop1Hits}/${evalSet.skuBenchmarks.length}`,
  );

  if (foundInTop3 < answerableTotal || abstainCorrect < abstainTotal || hybridTop1Hits < evalSet.skuBenchmarks.length) {
    process.exitCode = 1;
  }
}

runRetrievalEval().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
