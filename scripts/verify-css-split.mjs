// Forward integrity check for the split CSS cascade:
//   1. Every @import in src/styles-additions.css points to an existing non-empty file.
//   2. Every *.css file in src/styles/additions/ is imported (zero orphans).
//   3. Zero duplicate @import entries in src/styles-additions.css.
//   4. Every @import in src/styles/app-cascade.css resolves to an existing file.
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const additionsDir = path.join(root, "src", "styles", "additions");
const additionsEntry = path.join(root, "src", "styles-additions.css");
const cascadeEntry = path.join(root, "src", "styles", "app-cascade.css");

const errors = [];

function parseImports(filePath) {
  const content = fs.readFileSync(filePath, "utf8");
  const imports = [];
  for (const match of content.matchAll(/@import\s+["']([^"']+)["']\s*;/g)) {
    imports.push(match[1]);
  }
  return imports;
}

const additionImports = parseImports(additionsEntry);
const seen = new Set();
const importedNames = new Set();
for (const spec of additionImports) {
  if (seen.has(spec)) {
    errors.push(`Duplicate @import in src/styles-additions.css: ${spec}`);
  }
  seen.add(spec);
  const resolved = path.resolve(path.dirname(additionsEntry), spec);
  if (!fs.existsSync(resolved)) {
    errors.push(`Missing file imported by src/styles-additions.css: ${spec}`);
    continue;
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || stat.size === 0) {
    errors.push(`Empty or invalid CSS file imported by src/styles-additions.css: ${spec}`);
  }
  if (path.dirname(resolved) === additionsDir) {
    importedNames.add(path.basename(resolved));
  }
}

const diskFiles = fs.readdirSync(additionsDir).filter((f) => f.endsWith(".css")).sort();
for (const file of diskFiles) {
  if (!importedNames.has(file)) {
    errors.push(`Orphaned CSS file not imported in src/styles-additions.css: src/styles/additions/${file}`);
  }
}

const cascadeImports = parseImports(cascadeEntry);
for (const spec of cascadeImports) {
  const resolved = path.resolve(path.dirname(cascadeEntry), spec);
  if (!fs.existsSync(resolved)) {
    errors.push(`Missing file imported by src/styles/app-cascade.css: ${spec}`);
  }
}

if (errors.length > 0) {
  console.error(`CSS integrity check failed (${errors.length} issue${errors.length === 1 ? "" : "s"}):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `CSS OK: ${diskFiles.length} split files in src/styles/additions/ imported cleanly, ` +
  `${cascadeImports.length} cascade imports verified.`
);
