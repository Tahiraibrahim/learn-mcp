import type { D1Migration } from "@cloudflare/vitest-plugin";

export interface NeonMigrationFile {
  name: string;
  sql: string;
}

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      NEON_MIGRATIONS: NeonMigrationFile[];
    }
  }
}

export {};
