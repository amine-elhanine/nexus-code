// Live Electron Chromium integration test for interactive HTML visuals:
// Verifies that under the exact parent index.html CSP (script-src 'self' file:),
// mounting a visual via nexus-visual://sandbox/<uuid>.html inside <iframe sandbox="allow-scripts">:
//   1. Executes scripts, draws <canvas>, and activates button click handlers
//   2. Neutralizes min-height: 100vh + justify-content: center top-clipping
//   3. Dynamically grows AND shrinks iframe height cleanly on DOM interaction
//   4. Keeps window.nexus completely inaccessible inside the sandboxed frame.

import assert from "node:assert/strict";
import { app, BrowserWindow, protocol } from "electron";
import {
  buildVisualSrcDoc,
  clampVisualHeight,
} from "../src/utils/html-visual.ts";
import {
  handleVisualProtocolRequest,
  registerVisualDocument,
  unregisterVisualDocument,
} from "../dist-electron/visual-sandbox.js";

protocol.registerSchemesAsPrivileged([
  { scheme: "nexus-visual", privileges: { standard: true, secure: true, supportFetchAPI: false } },
]);

const PARENT_CSP =
  "default-src 'self' file: nexus-attachment:; script-src 'self' file:; style-src 'self' 'unsafe-inline' file:; img-src 'self' file: data: blob:; font-src 'self' file: data:; frame-src 'self' file: blob: data: nexus-attachment: nexus-visual:; connect-src 'self' file:";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

app.whenReady().then(async () => {
  let registeredId = "";
  let win = null;
  let exitCode = 0;

  try {
    protocol.handle("nexus-visual", (req) => handleVisualProtocolRequest(req));

    const visualSource = `<!doctype html>
<html>
<head>
<style>
  html, body { min-height: 100vh; }
  body { display: flex; flex-direction: column; justify-content: center; align-items: stretch; gap: 10px; }
  #extra { display: none; height: 320px; background: #1e293b; border-radius: 8px; padding: 12px; }
  #extra.open { display: block; }
</style>
</head>
<body>
  <div id="top-marker">Quantum Demo</div>
  <button id="toggleBtn" type="button">Expand (<span id="count">0</span>)</button>
  <canvas id="plot" width="240" height="100" style="align-self: flex-start;"></canvas>
  <div id="extra">Expanded Wave Panel</div>
  <script>
    (function () {
      var canvas = document.getElementById("plot");
      var ctx = canvas.getContext("2d");
      ctx.fillStyle = "#34d399";
      ctx.fillRect(0, 0, 240, 100);
      var count = 0;
      var btn = document.getElementById("toggleBtn");
      var span = document.getElementById("count");
      var extra = document.getElementById("extra");
      window.__HAS_NEXUS_BRIDGE = typeof window.nexus !== "undefined";
      btn.addEventListener("click", function () {
        count += 1;
        span.textContent = String(count);
        extra.classList.toggle("open");
      });
    })();
  </script>
</body>
</html>`;

    const token = "runtime-test-tok";
    const fullDoc = buildVisualSrcDoc(visualSource, { token, isLight: false, fullscreen: false });
    const reg = registerVisualDocument(fullDoc);
    registeredId = reg.id;

    win = new BrowserWindow({
      width: 1000,
      height: 800,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const parentHtml = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${PARENT_CSP}"></head><body style="margin:0;padding:16px;"></body></html>`;
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(parentHtml)}`);

    await win.webContents.executeJavaScript(`
      window.__visualHeights = [];
      window.__visualErrors = [];
      window.addEventListener("message", (ev) => {
        if (!ev || !ev.data || ev.data.token !== ${JSON.stringify(token)}) return;
        if (ev.data.type === "nexus-visual-height") window.__visualHeights.push(ev.data.height);
        if (ev.data.type === "nexus-visual-error") window.__visualErrors.push(ev.data.message);
      });
      const frame = document.createElement("iframe");
      frame.id = "vframe";
      frame.setAttribute("sandbox", "allow-scripts");
      frame.style.width = "100%";
      frame.style.height = "360px";
      frame.style.border = "0";
      frame.src = ${JSON.stringify(reg.url)};
      document.body.appendChild(frame);
    `);

    // Wait for sandboxed iframe script + ResizeObserver to post initial height.
    for (let i = 0; i < 40; i++) {
      const count = await win.webContents.executeJavaScript("window.__visualHeights.length");
      if (count > 0) break;
      await delay(50);
    }

    const initialState = await win.webContents.executeJavaScript(`(() => {
      const latest = window.__visualHeights[window.__visualHeights.length - 1] || 0;
      const frame = document.getElementById("vframe");
      frame.style.height = Math.max(120, Math.min(1600, latest)) + "px";
      return { heights: window.__visualHeights, errors: window.__visualErrors, latest };
    })()`);

    assert.equal(initialState.errors.length, 0, `unexpected script errors: ${JSON.stringify(initialState.errors)}`);
    assert.ok(initialState.heights.length > 0, "expected ResizeObserver/bridge height messages");
    const initialH = clampVisualHeight(initialState.latest);
    assert.ok(initialH >= 140 && initialH < 340, `expected compact initial adaptive height without 100vh blowup, got ${initialH}`);

    const childFrame = win.webContents.mainFrame.frames.find((f) => f.url.startsWith("nexus-visual://"));
    assert.ok(childFrame, "expected nexus-visual:// child frame");

    const preClickProbe = await childFrame.executeJavaScript(`(() => {
      const ctx = document.getElementById("plot").getContext("2d");
      const px = Array.from(ctx.getImageData(20, 20, 1, 1).data);
      const topMarkerRect = document.getElementById("top-marker").getBoundingClientRect();
      return {
        pixel: px,
        top: topMarkerRect.top,
        justify: getComputedStyle(document.body).justifyContent,
        hasNexus: window.__HAS_NEXUS_BRIDGE,
        count: document.getElementById("count").textContent,
      };
    })()`);

    assert.ok(preClickProbe.pixel[1] > 150, `expected painted green canvas pixel, got ${JSON.stringify(preClickProbe.pixel)}`);
    assert.ok(preClickProbe.top >= 0, `expected no negative top clipping, got ${preClickProbe.top}`);
    assert.equal(preClickProbe.justify, "flex-start");
    assert.equal(preClickProbe.hasNexus, false, "sandboxed frame must not access window.nexus");
    assert.equal(preClickProbe.count, "0");

    // Click button to expand 320px panel inside the sandboxed frame.
    const afterExpand = await (async () => {
      await childFrame.executeJavaScript(`document.getElementById("toggleBtn").click();`);
      await delay(120);
      const latest = await win.webContents.executeJavaScript(`(() => {
        const h = window.__visualHeights[window.__visualHeights.length - 1] || 0;
        document.getElementById("vframe").style.height = Math.max(120, Math.min(1600, h)) + "px";
        return h;
      })()`);
      const countText = await childFrame.executeJavaScript(`document.getElementById("count").textContent`);
      return { latest: clampVisualHeight(latest), countText };
    })();

    assert.equal(afterExpand.countText, "1", "button click handler must update DOM state");
    assert.ok(afterExpand.latest >= initialH + 280, `expected height to grow by >=280px on expand (was ${initialH}, now ${afterExpand.latest})`);

    // Click again to collapse panel and verify height shrinks back down cleanly.
    const afterCollapse = await (async () => {
      await childFrame.executeJavaScript(`document.getElementById("toggleBtn").click();`);
      await delay(120);
      const latest = await win.webContents.executeJavaScript(`window.__visualHeights[window.__visualHeights.length - 1] || 0`);
      const countText = await childFrame.executeJavaScript(`document.getElementById("count").textContent`);
      return { latest: clampVisualHeight(latest), countText };
    })();

    assert.equal(afterCollapse.countText, "2");
    assert.ok(afterCollapse.latest <= initialH + 16, `expected height to shrink back near ${initialH}, got ${afterCollapse.latest}`);

    console.log("PASS visual-runtime.test.mjs");
  } catch (err) {
    exitCode = 1;
    console.error("FAIL visual-runtime.test.mjs:", err);
  } finally {
    if (registeredId) unregisterVisualDocument(registeredId);
    try { win?.destroy(); } catch {}
    app.exit(exitCode);
  }
});
