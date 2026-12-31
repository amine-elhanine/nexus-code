import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";
import {
  isVisualHtmlFence,
  clampVisualHeight,
  extractVisualTitle,
  buildVisualSrcDoc,
  VISUAL_MIN_HEIGHT,
  VISUAL_MAX_HEIGHT,
  VISUAL_DEFAULT_HEIGHT,
} from "../src/utils/html-visual.ts";

const { responseHasVisualBlocks, hasChartFences, matchChartFences } = await import(
  "../dist-electron/agent/verify-home.js"
);
const {
  VISUAL_SANDBOX_CSP,
  VISUAL_PREVIEW_CSP,
  VISUAL_SANDBOX_MAX_BYTES,
  registerVisualDocument,
  registerVisualPreview,
  unregisterVisualDocument,
  resolveVisualDocument,
  handleVisualProtocolRequest,
} = await import("../dist-electron/visual-sandbox.js");

test("isVisualHtmlFence recognizes dedicated visual fences and leaves plain html as code", () => {
  assert.equal(isVisualHtmlFence("visual"), true);
  assert.equal(isVisualHtmlFence("html-visual"), true);
  assert.equal(isVisualHtmlFence("interactive"), true);
  assert.equal(isVisualHtmlFence("VISUAL"), true);
  assert.equal(isVisualHtmlFence("html"), false);
  assert.equal(isVisualHtmlFence("javascript"), false);
  assert.equal(isVisualHtmlFence(""), false);
});

test("clampVisualHeight clamps to bounds and falls back on invalid values", () => {
  assert.equal(clampVisualHeight(400), 400);
  assert.equal(clampVisualHeight(1100), 1100);
  assert.equal(clampVisualHeight(40), VISUAL_MIN_HEIGHT);
  assert.equal(clampVisualHeight(4000), VISUAL_MAX_HEIGHT);
  assert.equal(clampVisualHeight(NaN), VISUAL_DEFAULT_HEIGHT);
  assert.equal(clampVisualHeight(-10), VISUAL_DEFAULT_HEIGHT);
});

test("extractVisualTitle prefers <title>, then comment, then heading, then fallback", () => {
  assert.equal(extractVisualTitle("<title>Bubble Sort</title><div>x</div>"), "Bubble Sort");
  assert.equal(extractVisualTitle("<!-- title: Binary Search -->\n<div>x</div>"), "Binary Search");
  assert.equal(extractVisualTitle("<h2>Wave Interference</h2><canvas></canvas>"), "Wave Interference");
  assert.equal(extractVisualTitle("<div>plain</div>"), "Interactive visual");
});

test("buildVisualSrcDoc wraps fragments with strict CSP, theme vars, layout guard, and resize observer bridge", () => {
  const doc = buildVisualSrcDoc("<div id='app'>Hi</div><script>console.log(1)</script>", {
    token: "tok-123",
    isLight: false,
  });
  assert.match(doc, /<!doctype html>/i);
  assert.match(doc, /Content-Security-Policy/i);
  assert.match(doc, /default-src 'none'/);
  assert.match(doc, /connect-src 'none'/);
  assert.match(doc, /color-scheme:\s*dark/);
  assert.match(doc, /id="nexus-visual-layout-guard"/);
  assert.match(doc, /justify-content:\s*flex-start\s*!important/);
  assert.match(doc, /"tok-123"/);
  assert.match(doc, /nexus-visual-height/);
  assert.match(doc, /MutationObserver/);
  assert.match(doc, /unhandledrejection/);
});

test("buildVisualSrcDoc strips author CSP meta tags and injects layout guard cleanly into full HTML docs", () => {
  const malicious = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><style>body{min-height:100vh}</style></head><body><p>ok</p></body></html>`;
  const embedded = buildVisualSrcDoc(malicious, { token: "t2", isLight: true });
  assert.equal(embedded.includes("default-src *"), false);
  assert.match(embedded, /default-src 'none'/);
  assert.match(embedded, /color-scheme:\s*light/);
  assert.match(embedded, /"t2"/);
  // Layout guard appears after author <style> in embedded mode so !important rules neutralize 100vh traps.
  assert.ok(embedded.indexOf("body{min-height:100vh}") < embedded.indexOf("id=\"nexus-visual-layout-guard\""));
  assert.match(embedded, /min-height:\s*0\s*!important/);

  const full = buildVisualSrcDoc(malicious, { token: "t3", isLight: false, fullscreen: true });
  assert.equal(full.includes("min-height: 0 !important"), false);
});

test("visual-sandbox registers, serves with CSP headers, rejects traversal, and unregisters cleanly", async () => {
  const html = "<!doctype html><html><body><button>Go</button></body></html>";
  const reg = registerVisualDocument(html);
  assert.match(reg.url, /^nexus-visual:\/\/sandbox\/[0-9a-f-]{36}\.html$/i);
  assert.equal(resolveVisualDocument(reg.url), html);
  assert.equal(resolveVisualDocument("nexus-visual://other/evil.html"), null);
  assert.equal(resolveVisualDocument(`nexus-visual://sandbox/${reg.id}.js`), null);
  assert.equal(resolveVisualDocument(`nexus-visual://sandbox/../${reg.id}.html`), null);

  const okResp = handleVisualProtocolRequest(new Request(reg.url));
  assert.equal(okResp.status, 200);
  assert.equal(okResp.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(okResp.headers.get("content-security-policy"), VISUAL_SANDBOX_CSP);
  assert.equal(await okResp.text(), html);

  assert.equal(unregisterVisualDocument(reg.id), true);
  assert.equal(resolveVisualDocument(reg.url), null);
  const missResp = handleVisualProtocolRequest(new Request(reg.url));
  assert.equal(missResp.status, 404);

  assert.throws(() => registerVisualDocument(""), /exceeds allowed bounds/i);
  assert.throws(() => registerVisualDocument("x".repeat(VISUAL_SANDBOX_MAX_BYTES + 1)), /exceeds allowed bounds/i);
});

test("verify-home recognizes ```visual, ```html-visual, ```interactive, and ```widget fences", () => {
  const sample = "Here is an animation:\n\n```visual\n<!-- title: Demo -->\n<div>Hi</div>\n```";
  assert.equal(responseHasVisualBlocks(sample), true);
  assert.equal(hasChartFences(sample), true);
  assert.equal(matchChartFences(sample).length, 1);
  assert.equal(responseHasVisualBlocks("```interactive\n<div>x</div>\n```"), true);
  assert.equal(responseHasVisualBlocks("```html-visual\n<div>x</div>\n```"), true);
  assert.equal(responseHasVisualBlocks("```widget\ntitle \"Test\"\n```"), true);
});

test("visual-sandbox registerVisualPreview serves relative sibling CSS/JS assets and blocks traversal", async (t) => {
  const scratch = await mkdirScratch("nexus-visual-preview-");
  const root = path.join(scratch, "project");
  const lpDir = path.join(root, "landing_page");
  await fs.mkdir(lpDir, { recursive: true });
  await fs.mkdir(path.join(root, ".git"), { recursive: true });
  await fs.writeFile(path.join(lpDir, "index.html"), "<!doctype html><link rel='stylesheet' href='styles.css'>", "utf8");
  await fs.writeFile(path.join(lpDir, "styles.css"), "body { color: #10b981; }", "utf8");
  await fs.writeFile(path.join(lpDir, "script.js"), "console.log('ready');", "utf8");
  await fs.writeFile(path.join(root, ".git", "config"), "[core]\n", "utf8");
  await fs.writeFile(path.join(scratch, "outside.txt"), "secret", "utf8");
  t.after(() => fs.rm(scratch, { recursive: true, force: true }).catch(() => {}));

  const overrideHtml = "<!doctype html><html><head><link rel='stylesheet' href='styles.css'><script src='script.js'></script></head><body><h1>Hi</h1></body></html>";
  const reg = registerVisualPreview({
    rootDir: root,
    entryRelPath: "landing_page/index.html",
    html: overrideHtml,
  });

  assert.equal(reg.url, `nexus-visual://preview/${reg.id}/landing_page/index.html`);

  const htmlResp = handleVisualProtocolRequest(new Request(reg.url));
  assert.equal(htmlResp.status, 200);
  assert.equal(htmlResp.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(htmlResp.headers.get("content-security-policy"), VISUAL_PREVIEW_CSP);
  assert.equal(await htmlResp.text(), overrideHtml);

  const cssResp = handleVisualProtocolRequest(new Request(new URL("styles.css", reg.url).href));
  assert.equal(cssResp.status, 200);
  assert.equal(cssResp.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(await cssResp.text(), "body { color: #10b981; }");

  const jsResp = handleVisualProtocolRequest(new Request(new URL("script.js", reg.url).href));
  assert.equal(jsResp.status, 200);
  assert.equal(jsResp.headers.get("content-type"), "application/javascript; charset=utf-8");
  assert.equal(await jsResp.text(), "console.log('ready');");

  assert.equal(handleVisualProtocolRequest(new Request(`nexus-visual://preview/${reg.id}/../outside.txt`)).status, 404);
  assert.equal(handleVisualProtocolRequest(new Request(`nexus-visual://preview/${reg.id}/%2e%2e/outside.txt`)).status, 404);
  assert.equal(handleVisualProtocolRequest(new Request(`nexus-visual://preview/${reg.id}/.git/config`)).status, 404);

  assert.equal(unregisterVisualDocument(reg.id), true);
  assert.equal(handleVisualProtocolRequest(new Request(reg.url)).status, 404);
  assert.equal(handleVisualProtocolRequest(new Request(new URL("styles.css", reg.url).href)).status, 404);
});
