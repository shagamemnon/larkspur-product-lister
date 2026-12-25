import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";

export default defineConfig({
  plugins: [cloudflareTest({
    main: "./src/index.ts",
    additionalExports: { ProductListerWorkflow: "WorkflowEntrypoint" },
    miniflare: {
      compatibilityDate: "2026-08-15",
      compatibilityFlags: ["nodejs_compat"],
      workflows: { LISTER: { name: "product-lister-pipeline", className: "ProductListerWorkflow" } },
      kvNamespaces: ["PRODUCTS"],
      d1Databases: ["DB"],
      bindings: { MIGRATIONS: await readD1Migrations("./migrations"), ADMIN_SECRET: "local-test-secret" },
    },
  })],
});
