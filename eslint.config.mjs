import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Plain CommonJS Express backend - the TypeScript rules above forbid
    // require() and would flag every file in it.
    "nexthome-api/**",
    // Node-only browser/API test scripts (see nexthome-api/tests/README.md); not part of the Next.js app.
    "e2e/**",
  ]),
]);

export default eslintConfig;
