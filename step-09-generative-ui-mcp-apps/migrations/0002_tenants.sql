-- Tenant routing metadata in Cloudflare D1 (`AUTH_DB`).
-- Resolved once per /mcp request alongside live organization membership so the
-- Worker knows whether a company uses the shared Hyperdrive pool or a dedicated
-- enterprise Neon database before opening any Postgres connection.

create table if not exists "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'dedicated')),
  "database_binding" text not null default 'HYPERDRIVE',
  "created_at" date not null,
  "updated_at" date not null
);

create index if not exists "tenants_tier_idx" on "tenants" ("tier");
