// Run by CI with npx, so the project needs no lint dependency. Only rules that point at likely mistakes.
const names = (list) => Object.fromEntries(list.split(" ").map((n) => [n, "readonly"]));
const shared = names(
  "console URL URLSearchParams fetch AbortController AbortSignal Blob FormData TextEncoder TextDecoder crypto performance structuredClone btoa atob setTimeout clearTimeout setInterval clearInterval queueMicrotask Response Request Headers Event navigator DOMException"
);
const node = names("require module exports process Buffer __dirname __filename global setImmediate");
const browser = names(
  "window document location history localStorage sessionStorage indexedDB caches self HTMLElement Element Node CustomEvent Image File FileReader matchMedia requestAnimationFrame cancelAnimationFrame getComputedStyle IntersectionObserver ResizeObserver MutationObserver confirm alert CSS screen XMLHttpRequest axe"
);
const test = names("describe it before after beforeEach afterEach");
const rules = {
  "no-undef": "error",
  "no-unused-vars": ["error", { args: "none", caughtErrors: "none", ignoreRestSiblings: true }],
  "no-dupe-keys": "error",
  "no-dupe-args": "error",
  "no-dupe-else-if": "error",
  "no-duplicate-case": "error",
  "no-unreachable": "error",
  "no-const-assign": "error",
  "no-func-assign": "error",
  "no-import-assign": "error",
  "no-self-assign": "error",
  "no-self-compare": "error",
  "no-unsafe-finally": "error",
  "no-unsafe-negation": "error",
  "no-unsafe-optional-chaining": "error",
  "no-sparse-arrays": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
  "getter-return": "error",
  "no-redeclare": "error",
  "no-cond-assign": ["error", "except-parens"],
};

export default [
  { ignores: ["**/node_modules/**", "blockchain/artifacts/**", "blockchain/cache/**", "mobile/**", "android/**"] },
  { files: ["**/*.js"], languageOptions: { ecmaVersion: 2024, sourceType: "commonjs", globals: { ...shared, ...node, ...test } }, rules },
  { files: ["frontend/**/*.js"], languageOptions: { sourceType: "module", globals: browser }, rules },
  { files: ["e2e/**/*.js"], languageOptions: { globals: browser }, rules },
];
