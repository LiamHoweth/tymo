import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // Monorepo: the Next.js apps live under apps/.
    settings: { next: { rootDir: ["apps/company-web/", "apps/company-services/", "apps/tymo-services/"] } },
  },
  {
    // Company apps run in each company's own Railway project with no booking
    // database or provider secrets: they reach the engine only through the
    // company API (@tymo/company/remote/*, @tymo/platform/auth/remote).
    files: ["apps/company-web/src/**/*.{ts,tsx}", "apps/company-services/src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "@tymo/db", message: "Company apps have no database. Use the company API.", allowTypeImports: true },
            { name: "@tymo/platform/auth", message: "Use @tymo/platform/auth/remote.", allowTypeImports: true },
            { name: "@tymo/platform/payments", message: "Payments run in Tymo services.", allowTypeImports: true },
            { name: "@tymo/platform/security/rate-limit", message: "Use @tymo/platform/security/rate-limit-remote.", allowTypeImports: true },
          ],
          patterns: [
            { group: ["@tymo/db/*", "@tymo/platform/payments/*", "@tymo/platform/email/*"], message: "Runs in Tymo services; use the company API.", allowTypeImports: true },
            {
              regex: "^@tymo/company/(?!remote/)",
              message: "Use @tymo/company/remote/* (the engine runs in Tymo services).",
              allowTypeImports: true,
            },
          ],
        },
      ],
    },
  },
  globalIgnores([
    "**/.next/**",
    "**/out/**",
    "**/build/**",
    "**/next-env.d.ts",
    "**/node_modules/**",
    ".data/**",
    ".claude/**",
    // Static marketing site (plain browser JS, no React).
    "apps/tymo-web/**",
  ]),
]);

export default eslintConfig;
