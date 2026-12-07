import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

// Run via `bun run lint`, which preloads scripts/eslint-ts5-preload.cjs so
// typescript-eslint resolves TypeScript 5.x while the project typechecks on TS 7.
export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "packages/**",
      "openwiki/**",
      "scripts/eslint-ts5-preload.cjs",
      "**/*.canvas.tsx",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts", "test/**/*.ts", "scripts/**/*.ts"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.node,
        ...globals.bun,
      },
    },
    rules: {
      // Prefer unknown at boundaries; intentional `any` needs an inline disable.
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      // TypeScript already covers these; the JS rules false-positive on type positions.
      "no-unused-vars": "off",
      "no-undef": "off",
      // Control-plane code rethrows with operator-facing messages; attaching
      // `cause` is optional and not worth churning every boundary.
      "preserve-caught-error": "off",
    },
  },
  {
    // Test doubles and harness fakes intentionally use loose typing.
    files: ["test/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "no-unsafe-finally": "off",
    },
  },
);
