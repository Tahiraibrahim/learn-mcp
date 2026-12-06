import {
  collectBusinessSqlQueries,
  validateAllBusinessQueriesTenantFilter,
} from "../src/sales.ts";

const queries = collectBusinessSqlQueries();
validateAllBusinessQueriesTenantFilter(queries);
console.log(
  `OK: verified explicit org_id = $1 tenant filtering across all ${queries.length} business SQL queries.`,
);
