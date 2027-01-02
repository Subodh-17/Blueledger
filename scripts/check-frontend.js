// scripts/check-frontend.js — build check for the dependency-free frontend.
// The frontend is plain ES modules served as-is (no bundler), so this verifies what a build step would:
// every module parses, every relative import resolves, every asset referenced by index.html exists, the manifest is valid,
// nothing loads from an external origin or uses inline styles/handlers (strict CSP).
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "frontend");
const errors = [];
const walk = (d) =>
  fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const files = walk(ROOT);
const rel = (f) => path.relative(ROOT, f);

for (const f of files.filter((f) => f.endsWith(".js"))) {
  const r = spawnSync(process.execPath, ["--check", f], { encoding: "utf8" });
  if (r.status) errors.push(`syntax error in ${rel(f)}:\n${r.stderr}`);
  const src = fs.readFileSync(f, "utf8");
  for (const m of src.matchAll(/(?:import|from)\s+["'](\.[^"']+)["']/g))
    if (!fs.existsSync(path.resolve(path.dirname(f), m[1]))) errors.push(`${rel(f)}: unresolved import ${m[1]}`);
  const allowedSrc = rel(f) === path.join("js", "config.js") ? src.replace(/https:\/\/blueledger-backend-ihtb\.onrender\.com/g, "") : src;
  if (
    /https?:\/\/(?!127\.0\.0\.1|localhost)/.test(
      allowedSrc.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, "").replace(/https:\/\/tile\.openstreetmap\.org/g, "")
    )
  )
    errors.push(`${rel(f)}: references an external origin`);
  if (/\sstyle="/.test(src.replace(/\.style\./g, "")))
    errors.push(`${rel(f)}: inline style attribute (blocked by the content security policy)`);
  if (/\son(click|change|submit|error|load|input)=/.test(src))
    errors.push(`${rel(f)}: inline event handler (blocked by the content security policy)`);
}
const index = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
for (const m of index.matchAll(/(?:src|href)="([^"#]+)"/g))
  if (!/^https?:/.test(m[1]) && !fs.existsSync(path.join(ROOT, m[1]))) errors.push(`index.html references missing file ${m[1]}`);
if (/(?:src|href)="https?:/.test(index)) errors.push("index.html loads an external resource");
try {
  JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.webmanifest"), "utf8"));
} catch (e) {
  errors.push("manifest.webmanifest: " + e.message);
}

// Colour-contrast audit (WCAG AA, 4.5:1 for normal text) for the token pairs the stylesheet uses for text.
const css = fs.readFileSync(path.join(ROOT, "css", "app.css"), "utf8");
const [lightCss, darkCss = ""] = css.split("prefers-color-scheme:dark");
const tokens = (text) => Object.fromEntries([...text.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{3,6})/g)].map((m) => [m[1], m[2]]));
const resolve = (t) => ({
  ...t,
  title: t.title || t["navy-900"],
  action: t.action || t["navy-800"],
  link: t.link || t["sea-700"],
  onfill: "#fff",
});
const light = tokens(lightCss),
  THEMES = { light: resolve(light), dark: resolve({ ...light, ...tokens(darkCss) }) };
const lum = (hex) => {
  let h = hex.replace("#", "");
  if (h.length === 3) h = [...h].map((x) => x + x).join("");
  const [r, g, b] = [0, 2, 4]
    .map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
const PAIRS = [
  ["ink", "sand-100"],
  ["ink", "white"],
  ["ink-2", "white"],
  ["muted", "white"],
  ["muted", "sand-100"],
  ["muted", "sand-50"],
  ["muted", "sand-200"],
  ["onfill", "navy-800"],
  ["onfill", "navy-900"],
  ["onfill", "sea-700"],
  ["onfill", "bad-solid"],
  ["link", "white"],
  ["link", "sand-100"],
  ["title", "white"],
  ["title", "sand-100"],
  ["action", "white"],
  ["ok", "ok-bg"],
  ["warn", "warn-bg"],
  ["bad", "bad-bg"],
  ["info", "info-bg"],
  ["neutral", "neutral-bg"],
  ["prov", "prov-bg"],
  ["navy-300", "navy-900"],
  ["title", "sea-100"],
  ["ink-2", "sand-200"],
  ["ink", "sea-100"],
];
for (const [theme, tok] of Object.entries(THEMES))
  for (const [fg, bg] of PAIRS) {
    if (!tok[fg] || !tok[bg]) {
      errors.push(`contrast audit: unknown token ${fg} or ${bg}`);
      continue;
    }
    const r = ratio(tok[fg], tok[bg]);
    if (r < 4.5) errors.push(`${theme} theme: contrast ${fg} on ${bg} is ${r.toFixed(2)}:1 (< 4.5:1)`);
  }
if (errors.length) {
  console.error("Frontend check FAILED\n" + errors.join("\n"));
  process.exit(1);
}
console.log(
  `Frontend check passed: ${files.length} files, ${
    files.filter((f) => f.endsWith(".js")).length
  } modules parsed, imports and assets resolved, no external origins or inline styles, contrast audit passed for ${
    PAIRS.length
  } colour pairs in the light and dark themes.`
);
