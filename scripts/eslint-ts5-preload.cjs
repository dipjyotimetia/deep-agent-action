/**
 * typescript-eslint does not support TypeScript 7 yet (throws on import).
 * Redirect `require("typescript")` to the `typescript5` package alias so ESLint
 * can parse with the TS 5/6 API while `tsc` keeps using TypeScript 7.
 *
 * Tracking: https://github.com/typescript-eslint/typescript-eslint/issues/10940
 */
"use strict";

const Module = require("module");
const originalResolveFilename = Module._resolveFilename;

Module._resolveFilename = function patchedResolveFilename(request, parent, isMain, options) {
  if (request === "typescript" || request.startsWith("typescript/")) {
    const aliased = request.replace(/^typescript/, "typescript5");
    return originalResolveFilename.call(this, aliased, parent, isMain, options);
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};
