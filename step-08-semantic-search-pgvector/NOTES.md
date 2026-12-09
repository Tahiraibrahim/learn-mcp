# Step 08 Notes: Search by Meaning with pgvector

**Live MCP URL:** `https://learn-mcp-step-08.tahiraibrahim.workers.dev/mcp`

**Project Defence Video (Milestone 2):** https://youtu.be/I2r9oQwXLnc

---

## Retrieval Evaluation (`npm run eval:retrieval`)

- **Chosen similarity threshold:** `0.55` for real `@cf/baai/bge-m3` (`EMBEDDER_MODE=workers-ai`); `0.25` for the offline deterministic CI embedder (`EMBEDDER_MODE=deterministic`).
- **Found in top 3 (real `@cf/baai/bge-m3`):** `10/10` (`100.0%`), with expected passages scoring `0.6079`–`0.8408`.
- **Abstentions (real `@cf/baai/bge-m3`):** `2/2` (`100.0%`), with off-topic queries scoring `0.4438` (`alpha-abstain-crypto`) and `0.4325` (`beta-abstain-customs`), cleanly separated from `0.55`.
- **Hybrid SKU benchmark:** `find_products` combines `vector(1024)` cosine similarity (`<=>`) with PostgreSQL `to_tsvector`/`websearch_to_tsquery` and exact SKU/`product_id` matching (`SKU-CHAI_BULK`, `SKU-THERMAL_LABELS`, `SKU-GLOVES_BOX`): **Hybrid Top-1 `3/3`** vs. vector-only **`2/3`** on real `@cf/baai/bge-m3` (missed `SKU-GLOVES_BOX`) and **`1/3`** on deterministic offline embeddings.

## Index (`EXPLAIN`) & Cost Notes

- **Vector index:** `0007_pgvector_and_policies.sql` creates HNSW cosine indexes (`idx_policy_passages_embedding_hnsw` and `idx_products_description_embedding_hnsw` using `vector_cosine_ops`).
- **`EXPLAIN (ANALYZE, BUFFERS)` check on Neon `step-08` (`12` passages, `10` products for `org_demo_stockroom`):**
  - `policy_passages` uses `Index Scan using idx_policy_passages_org_active` + top-N heapsort (`Execution Time: 0.097 ms` bare; `14.671 ms` joined with `policy_documents`).
  - `products` uses `Seq Scan on products` + quicksort (`Execution Time: 9.508 ms` bare; `2.221 ms` hybrid joined with `categories`).
  - At 10–12 rows per tenant, Postgres skips HNSW because scanning and sorting the tenant's rows is exact and faster; the HNSW indexes take over as tables grow to thousands of passages/products.
- **Estimated storage & Workers AI cost per 1,000 passages:**
  - Storage: `1024 * 4 bytes = 4,096 bytes (~4 KB)` per vector plus passage text/metadata (`~5–6 MB` raw plus HNSW graph overhead per 1,000 passages).
  - Workers AI (`@cf/baai/bge-m3`): fits within Cloudflare Workers AI's daily free Neuron allowance for Stockroom's policy documents and product catalog.

## Verification

- **Local & Neon automated checks:** `npm run typecheck`, `npm run db:check-queries` (35 business SQL queries), `npm test` (`26/26` in Miniflare), `npm run test:rls` (`7/7` against Neon `step-08`), and `npm run eval:retrieval` in both `deterministic` and `workers-ai` modes all pass.
- **Live Claude verification (`claude.png`):** Connected as Company 1 (`Alpha Distributors`), `search_sales_policy` cited `discounts.md` line 1/2 for a 15% bulk discount and abstained on Bitcoin/crypto payments.
- **Live ChatGPT verification (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`):** Connected as Company 2 (`Beta Retail`), `search_sales_policy` cited `discounts.md` line 1 for the 8% discount cap and abstained on customs fees (`0.4375 < 0.55`).

---

## Reflection

- **What I learned:** Storing `vector(1024)` embeddings from `@cf/baai/bge-m3` inside the same Neon Postgres tables under forced RLS let me pair cosine retrieval and lexical hybrid SKU search with zero-`DELETE` `is_active` policy versioning for `stockroom_app`.
- **What was hard and how I got past it:** Running `eval:retrieval` against real `@cf/baai/bge-m3` showed off-topic queries scoring up to `0.4438` right under the initial `0.45` cutoff, so I tuned the production similarity threshold to `0.55` (and `0.25` for deterministic CI) to create a clean safety margin before deploying.
- **What I will learn next on my own:** Next, I will learn how to render interactive React widgets via MCP Apps in Step 09 and ship tenant-scoped Skills over MCP in Step 10 on top of this verified retrieval backend.
