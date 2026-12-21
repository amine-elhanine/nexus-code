---
name: pptx
description: "Use this skill any time a presentation or a .pptx/.potx file is involved — creating a slide deck, pitch deck, or PowerPoint from scratch; editing, restyling, filling, or cloning an existing deck or template; reading or extracting text, structure, and speaker notes; converting to PDF or rendering slide previews for visual QA. Triggers on deck/slides/presentation/pitch deck/PPT/.pptx/.potx and 幻灯片/演示文稿/PPT转PDF/导出图片. Covers Nexus's bespoke pptxgenjs workflow, package-level XML editing with bundled scripts, and Nexus inspect_artifact verification."
license: Proprietary — bundled with Nexus.
---

# Nexus Presentation Skill (PPTX)

In one sentence: **don't make boring slides** — and never ship a deck you haven't looked at.

"Not boring" is not "flashy." The goal is a deck that looks **ready to use in real life** — the kind you could drop into a real meeting, class, or client pitch without editing.

**Substance comes before styling:** every slide must carry one specific, concrete claim — real numbers, names and mechanisms, and the "so what" behind them — not a topic label or generic filler. Depth is not density: it comes from picking the sharpest fact and cutting the rest, never from more text.

**Original files are preserved:** user-provided decks are read-only by default. Deliverables go to new files (`<stem>_updated.pptx` next to the input); edit an original in place only when the user explicitly asks — and then copy it to `<stem>_backup.pptx` next to it (never a temp folder) first.

---

## How this skill works inside Nexus (read first)

Nexus runs skills from a **read-only skill folder**. Shell commands run in the workspace root (Home workspace: `Documents/Nexus`; Code workspace: the open project). Before running a bundled helper script, copy the skill folder into the workspace once:

```
materialize_skill_files({ skill: "pptx", dest: "_pptx_skill" })
```

(If `materialize_skill_files` is unavailable in this session, the skill's files are still readable at the path shown when you read this `SKILL.md`; copy the `scripts/` folder next to it into the workspace with `read_file` + `write_file`.)

### Pick the approach by task

| Task | Approach |
|---|---|
| **Create a new deck** (full presentation) | Read this skill, then write a bespoke `pptxgenjs` generator (`write_file` + `execute` with `node build_deck.js`). This is the default for every real presentation — never a flat bullet template. |
| **Small / rough deck, or `node`/script execution unavailable** | Fallback: `create_deliverable({ format: "pptx", file_name: "...", content })` with the slide Markdown contract (below). Use it only when the bespoke path is genuinely blocked or the user asks for something quick. |
| **Edit / fill / restyle / clone an existing deck or template** | Copy to `<stem>_updated.pptx`; use a `python-pptx` script or XML unpack/edit/repack (`slide_tools.py`) or a bespoke `pptxgenjs` rebuild — see Part 4. Never flatten an existing deck through `create_deliverable`. |
| **Read / extract / analyze** | `inspect_artifact` for structure+content, `python _pptx_skill/scripts/slide_tools.py extract deck.pptx` for slide text + notes, or a `python-pptx` inventory script. |
| **Render / visual QA / convert to PDF** | Primary: `inspect_artifact({ file_path: "deck.pptx", render_preview: true })` → it exports slides and stitches `.nexus/previews/<stem>-grid-N.jpg` contact sheets → `view_image({ file_paths: [...] })`. Standalone fallback: `python _pptx_skill/scripts/render.py deck.pptx --out _pptx_preview`. PDF: `soffice --headless --convert-to pdf` (or PowerPoint COM on Windows). |

### Nexus tools you will use

- `write_file`, `read_file`, `ls` — workspace-relative paths rooted at `/`.
- `execute` — shell/Node/Python in the workspace root. In Auto/Ask modes some commands may require user approval; batch work into single scripts to minimize prompts.
- `materialize_skill_files` — copies this skill's `scripts/` into the workspace so they can be run.
- `inspect_artifact({ file_path, render_preview: true })` — Nexus's built-in QA gate. Reports structural validity (`VALID/INVALID`), content summary (slides, words, titles, empty/duplicate slides, placeholders, raw Markdown, overflow estimate), and for `.pptx` renders contact-sheet grids under `.nexus/previews/`. **Run it on every deck.**
- `view_image({ file_paths: [ ... ] })` — loads up to **4** workspace images into your visual context in one turn. Pass the preview grids from `inspect_artifact` (if there are more than 4 grids, inspect them in batches of 4).
- `create_deliverable` — deterministic Markdown → `.docx/.pptx/.xlsx/.pdf/...` renderer. Fallback for quick/rough `.pptx` or when script execution is unavailable.
- `web_search`, `fetch_url`, `web_image_search` (Home mode), `generate_image`, `run_data_analysis` — research and custom visuals.

### Output & cleanup discipline

- Save the final deck in the workspace root with a clean name (`Quarterly Review.pptx`). Overwriting an existing output by rebuilding is fine; never overwrite the user's **input** unless asked.
- Remove throwaway artifacts before finishing: `build_deck.js`, `_pptx_assets/`, `_pptx_skill/`, `_pptx_preview/`, `unpacked/`, temporary Python scripts. Keep only the final `.pptx` (and any explicitly requested PDF/images). `.nexus/previews/` is Nexus-managed QA cache — leave it.
- If the user asked for a PDF/PNG export as well, keep those files; otherwise remove intermediate renders.
- Conclusion rule: **never end with only a promise** — the file must exist and be verified before you answer.

### Fast four-phase workflow (full decks)

1. **Research & plan (1–2 turns):** batch `web_search` + `web_image_search` calls in parallel (2–3 searches, 2 image searches), then at most 2–4 parallel `fetch_url` calls. Stop when core facts and 3–5 clean image URLs are ready. Decide palette, font pairing, motif, story arc and slide order (14–22 slides for a full deck; scale down for short requests). Write real speaker notes per slide.
2. **Assets (1 turn):** write ONE `_pptx_assets/prep_assets.py` (or Node script) and run it once to generate 2–3 restrained 1280×720 JPEG backgrounds (`quality=85`, ~50–90 KB — not multi-megabyte PNGs) and download + validate 3–5 domain photos (size > 10 KB, print `filename WxH`). Never stretch photos; use `contain`/`cover` sizing. Don't iterate on backgrounds in multiple turns.
3. **Build (`build_deck.js`, 1 turn):** `const pptxgen = require("pptxgenjs")` (preinstalled in Nexus — don't run `npm install`); set `pres.layout = "LAYOUT_WIDE"`; define palette constants; write 6–8 short layout helpers (`addCover`, `addSection`, `addSplitVisual`, `addCards`, `addStats`, `addFlow`, `addTable`, `addClosing`) driven by compact data arrays (≈15–22 KB script). Native charts via `slide.addChart`, notes via `slide.addNotes` on every slide.
4. **Verify → fix → clean (1–2 turns):** `node build_deck.js` → `inspect_artifact({ file_path: "deck.pptx", render_preview: true })` → `python _pptx_skill/scripts/validate.py deck.pptx` → ONE `view_image` call on the preview grids → fix real defects in `build_deck.js` and rebuild once → re-verify → delete throwaway files.

---

## Bundled scripts (after `materialize_skill_files`)

Paths below assume `dest: "_pptx_skill"`. Use `python` on Windows; `python3` on macOS/Linux if `python` is missing. All scripts use only the Python standard library unless noted.

| Script | What it does |
|---|---|
| `_pptx_skill/scripts/validate.py deck.pptx [--original src.pptx] [--json]` | Structural validator + QA gate. Checks ZIP/OPC integrity, `[Content_Types].xml`, relationships, slide list, duplicate shape ids, shapes outside the canvas, leftover placeholders and raw Markdown, chart faults PowerPoint rejects (stacked-bar `outEnd`, undeclared axis ids). With python-pptx installed it also opens the deck and warns about likely text overflow. `--original` suppresses template-inherited problems. Exit code 1 on errors. |
| `_pptx_skill/scripts/slide_tools.py extract deck.pptx [--json]` | Prints slide order, paragraph text, and speaker notes — no dependencies. |
| `_pptx_skill/scripts/slide_tools.py unpack deck.pptx unpacked/` | Extracts the package for XML editing (path-traversal safe). |
| `_pptx_skill/scripts/slide_tools.py pack unpacked/ out.pptx` | Repacks an unpacked directory (`[Content_Types].xml` first, ZIP_DEFLATED, no directory entries). |
| `_pptx_skill/scripts/slide_tools.py duplicate-slide <unpacked/ or deck.pptx> slideN.xml [--after slideM.xml] [-o out.pptx]` | Clones a slide with full package bookkeeping (rels, content types, presentation rel, `sldId`). When given a `.pptx`, `-o` is required. |
| `_pptx_skill/scripts/slide_tools.py clean unpacked/` | Removes parts unreachable from the presentation graph (orphan slides after removing `sldId` entries, their charts/media/notes, stale rels and content-type overrides). Run **after** finalizing `sldIdLst`. |
| `_pptx_skill/scripts/render.py deck.pptx --out _pptx_preview [--dpi 150] [--no-grid] [--soffice PATH]` | Standalone PPTX → slide images (Windows PowerPoint COM when available, else LibreOffice `soffice` + Poppler `pdftoppm`) and optional 4×3 numbered contact-sheet grids via Pillow. Prints absolute image paths. Inside Nexus Home/Code prefer `inspect_artifact(render_preview: true)` first. |

### `create_deliverable` fallback contract (pptx)

Use only when the bespoke generator is unavailable or a rough deck is requested. Content Markdown:

- `# Deck title` + optional one-sentence subtitle paragraph.
- One `## Slide title` per slide.
- `## Section: <Name>` — section divider slide.
- `> KPI: Label | Value | Context` (2–4 consecutive) — metric strip.
- `1. Step — detail` (3–5 consecutive) — horizontal process flow.
- Standard content, comparison tables, fenced code cards, callouts (`> Note: text`), images (`![alt](image.png)`).
- `> Notes: talking points` — speaker notes for that slide.
- Bullets ≤ 18 words; `Lead — explanation` makes the lead bold. Up to 30 slides.

After `create_deliverable`, still call `inspect_artifact` and fix reported problems once. For anything requiring a real custom design, use the bespoke script path instead.

---

# Part 1 · Slide Design Best Practices

## 1. Decide three things before you start

**① Pick a content-informed color palette**
The palette should feel designed *for this topic*. A good test: if you could drop your colors into a completely unrelated deck and it would still "work," your choices aren't specific enough. Derive hues from the subject itself — its place, industry, brand, or mood — rather than reaching for a default blue.

**② Dominance, not equality**
One color should dominate 60–70% of the visual weight, supported by 1–2 secondary tones and one sharp accent. **Never give all colors equal weight.**

**③ Dark/light contrast + a visual motif**

- "Sandwich" structure: **dark backgrounds** for title + closing slides, **light backgrounds** for content slides. Or commit to dark throughout for a premium feel.
- Pick **one** signature motif and repeat it on every slide: rounded image frames, oversized numerals, a consistent card treatment, a numbered chapter system.
- ⚠️ **Do NOT** use a color bar / accent stripe / sidebar strip as your motif — that's a hallmark of AI-generated slides (see Avoid list).

## 2. Color

Build the palette on the **BACKGROUND → PRIMARY → ACCENT** model, and reuse those exact roles on every slide:

- **BACKGROUND** — a neutral or near-neutral surface (off-white, warm grey, deep navy, near-black) carrying 60–70% of the slide.
- **PRIMARY** — the brand/topic color for headers, key shapes, chart bars and structural elements.
- **ACCENT** — ONE saturated color, used sparingly (~5–10% of the slide) on the single most important element: a headline number, a highlighted bar, an underline.
- **Define the palette once as constants at the top of the generator** (`BG`, `PRIMARY`, `ACCENT`, `TEXT`, `MUTED`) and reference only those constants — never hand-pick ad-hoc colors slide by slide.
- Be **restrained and consistent**: no neon/clashing colors, no rainbow palettes, no slide introducing a color the rest of the deck never uses. Slide-to-slide shifts should be limited to the background/text inversion of the sandwich structure.
- Prefer **tints and shades of the primary** over adding new hues when you need differentiation — including in charts.
- High contrast between text and background: dark text on light backgrounds **or** light text on dark backgrounds.

Inspired starting points (derive your own from the topic — don't reuse blindly):

| Theme | Primary | Secondary | Accent |
|---|---|---|---|
| Midnight Executive | `1E2761` | `CADCFC` | `FFFFFF` |
| Forest & Moss | `2C5F2D` | `97BC62` | `F5F5F5` |
| Coral Energy | `F96167` | `F9E795` | `2F3C7E` |
| Warm Terracotta | `B85042` | `E7E8D1` | `A7BEAE` |
| Ocean Gradient | `065A82` | `1C7293` | `21295C` |
| Charcoal Minimal | `36454F` | `F2F2F2` | `212121` |
| Teal Trust | `028090` | `00A896` | `02C39A` |
| Sage Calm | `84B59F` | `69A297` | `50808E` |
| Cherry Bold | `990011` | `FCF6F5` | `2F3C7E` |

## 3. Layout for each slide

**Every slide needs a visual element** — image, chart, diagram, icon, or composed shapes. Text-only slides are forgettable.

**Every slide needs ONE clear visual focal point** — an oversized number, a chart, an image, a single bold statement — that dominates the composition. Everything else is subordinate.

**Prefer container-free grouping — use it on the majority of slides.** Grouping comes from alignment, spacing and weight, not from drawing a box around things:

- **Hairline separators** (one 1px rule between items, never thickened, never shadowed) / **row list** (full-width rows, no container, separated by generous line spacing and a bold lead-in phrase) / **outline box** (1px stroke, no fill) / **tinted band** (a horizontal band of very light tint bleeding to both slide edges — no rounded corners, no border, no shadow)
- **Icon + text rows** (icon at the row's left, bold header, description below — icon on the bare background or in a square/rounded-square holder, not a circle)
- **Stats strips** (large values 48–72pt with a small label + context line below, in a row)

**Pick layouts that serve each slide's purpose:**

- Opening / closing → bold title layouts
- Processes / workflows → numbered step visuals (chevrons, arrows, timelines)
- Comparisons → side-by-side columns, tables, or before/after
- Data / metrics → chart-centric layouts with oversized figures
- Key insights → single-statement emphasis layouts
- Team / people → side-by-side card row (parallel cards in one row, not a grid)

**Data display** (point sizes assume the 13.33 × 7.5" canvas — §6):

- Large stat callouts — numbers 60–72pt with a small label below.
- Comparison columns (before/after, pros/cons, options).
- Timeline / process flow (numbered steps, arrows).
- Keep metrics short and punchy — "$87B TAM" beats "Total Addressable Market is $87 billion".

**Density & rhythm:**

- **One key message per slide** — never overcrowd. Visual hierarchy: title → subtitle → body → supporting detail.
- **Control text volume.** Too much text is the #1 cause of overflow. Bullets are short phrases, not sentences; if a slide gets text-heavy, trim it or split it across two slides.
- **Leave breathing room** — give each text box enough width/height for its font size with margin to spare, not edge-to-edge filling.
- **Vary the rhythm** — alternate text-driven, image-driven and data-driven slides.
- **No large blank areas.** Resolve emptiness with content: enlarge the type/focal element, widen the chart/image, tighten grid and margins, or promote a pull quote / caption / supporting figure into that space.
- **Never fill space with content-free decoration** — no filler bars, strips, rules, or flat color blocks whose only purpose is to occupy emptiness. A graphic element must separate, group, or emphasize real content.
- A region occupied by a **photo is NOT empty**. If a photo area reads as a dark void, the overlay is too heavy or the photo too dark — lighten the overlay or pick a brighter image instead of stacking decoration on top of it.
- **Sanity check per slide:** obvious focal point? nothing overflowing? reading order obvious?

## 4. Diagrams, flowcharts & data charts (strongly preferred)

- **Favor visual explanation over prose.** If content can be shown as a diagram, show it as a diagram — a bulleted list is the fallback, not the default.
- Reach first for: schematic/concept diagrams (boxes + connectors for architecture/relationships), flowcharts and numbered process chains, comparison matrices, and data charts (bar, column, line, stacked, donut) for quantitative content.
- Aim for a diagram, flowchart, or chart on a substantial share of content slides — **a deck that is all text blocks is a failed deck**.
- Build them **natively** (`slide.addChart(...)` with `CategoryChartData`, or composed shapes + connectors + text boxes) so they inherit the palette and cost zero image calls.
- **Label everything**: axis titles, units, categories, direct value labels on bars/points. Drop chart junk — no 3D, no gradients, no unnecessary gridlines or legends when direct labels suffice.
- **Cite the source for every key figure and every chart**: a small source line (10–12pt, muted) at the bottom of the slide, e.g. "Source: IDC Worldwide Tracker, 2025" or "Source: company 10-K, FY2024". Never present an invented number as sourced — label estimates as "est." / "illustrative".

## 5. Image + text layering (critical)

- **NEVER place text directly on a full-bleed image** — it will be unreadable.
- Background image → ALWAYS add a semi-transparent overlay between image and text: (1) full-bleed image at back, (2) dark overlay rectangle ~60–80% opacity, (3) text on top.
- **Preferred alternative:** bounded image region (e.g., right half) with text on a solid background in the other region.
- Decorative images stay small and out of text's way.
- **Never stretch an image to fit** — when aspect ratio doesn't match, crop (`sizing: { type: "cover" }` or an explicit `crop`), never distort by forcing `w`/`h` that breaks the ratio. Most visible defect on covers/full-bleed backgrounds.
- Grayscale test: *"if I printed this slide in grayscale, could I still read every word?"*

## 6. Typography

- **Deliberately CHOOSE a font pairing that suits the scenario and name it in your plan** — a geometric/neo-grotesque sans for corporate/tech/data; a serif for editorial/academic/legal/heritage; a high-contrast display face for the cover only. **Never leave the library's default font in place.**
- **Set the font explicitly on every run/paragraph** (`fontFace` in pptxgenjs, `run.font.name` in python-pptx) — do not rely on inherited theme fonts.
- **Cover/title type:** 44–72pt bold. **Content slide titles:** 36pt+ bold. **Body:** readable, ~14–16pt minimum; 24pt preferred when the slide is sparse. All sizes assume the **13.33 × 7.5"** canvas — set it explicitly; if you target a 10" layout, scale every size and margin by ×0.75.
- **Smallest text on any slide** (captions, axis labels, footers, source lines) ≥ 12pt and high contrast. Avoid 8–9pt footers that vanish on a projector.
- **Legibility beats decoration:** no thin/light weights on colored or image backgrounds, no all-caps for long strings, no tight letter-spacing that collides glyphs.
- **Limit to 2 font families max**; build hierarchy with size and weight rather than swapping faces.
- **No emoji in slide content.**

**Office-safe fonts & preview fidelity:**

- Font names you write are rendered by the **user's PowerPoint**, not by the build environment. Nexus's `inspect_artifact` preview on Windows uses PowerPoint COM (true metrics); on macOS/Linux it uses LibreOffice, which substitutes missing fonts with different widths.
- Safe fonts (ship with Office and render true-to-width in both): **Arial, Calibri, Cambria, Times New Roman, Courier New, Bookman Old Style, Century Schoolbook**.
- Pair a safe-list serif header (Cambria / Bookman Old Style / Century Schoolbook) with a safe-list sans body (Calibri / Arial) for zero-risk contrast.
- If the user asks for a font outside the safe list (Georgia, Trebuchet, Impact, Garamond, Consolas, Aptos, …), use it where asked but leave ~10% slack and don't trust LibreOffice text-fit checks on those elements. Never default to **Aptos** (missing from older Office installs, no metric-compatible substitute).
- **CJK decks:** name a face the viewer's PowerPoint actually ships — **微软雅黑 / 等线 (Windows)**, **苹方 PingFang SC (macOS)**. Noto Sans SC / 思源黑体 / LXGW 文楷 silently substitute on end-user machines (use only as fallback). Sans for corporate/tech/data; 思源宋体 / 宋体 mainly for cultural/academic/heritage titles; **never** 楷体 / 行楷 / 隶书 / 艺术字体 for body text. Avoid Light/Thin weights — Chinese glyphs turn to mud on projectors. Keep lines short; give CJK boxes ~15% more width than Latin.

## 7. Spacing

- Minimum margins **0.5"** on all four sides.
- **0.3–0.5"** between content blocks — pick one value and be consistent.
- Consistent margins and spacing across every slide.
- Leave breathing room — don't fill every inch.

## 8. Avoid list (sources of an "AI-generated" look)

- ❌ **Don't reuse the same layout on every slide** — vary between columns, callouts, splits, diagrams.
- ❌ **Don't overuse card/tile grids** — 2×2 / 3×2 / 4-up grids repeated across slides are a strong AI-slide tell. Cap at ~1 in 5 content slides, never consecutive, only for genuinely peer items.
- ❌ **Don't center body text** — left-align paragraphs and lists; center only titles.
- ❌ **Make size contrast big enough** — titles 36pt+ vs 14–16pt body.
- ❌ **Don't default to blue** — choose colors that reflect the topic.
- ❌ **Don't mix spacing randomly** — consistent 0.3" or 0.5" gaps.
- ❌ **Don't style one slide and leave the rest plain** — commit fully or keep it simple throughout.
- ❌ **Don't create text-only slides** — add images, charts, diagrams, icons, or shapes.
- ❌ **Mind text-box padding** — set `margin: 0` when aligning text to shapes/lines, or offset the shape to compensate.
- ❌ **Don't use low contrast** — text and graphics need strong contrast against their background.
- 🚫 **Never add decorative underlines under titles** — a classic AI-slide tell; use whitespace or background color instead.
- 🚫 **Never add decorative color bars / accent stripes** — including full-width header/footer bands, vertical sidebar strips, thin strips along a card edge, "single-side borders" on rectangles. Set a card apart with a subtle background tint or shadow instead. Never run the same edge-bar treatment across consecutive slides.
- ❌ **Don't default to cream/beige backgrounds** — use white `FFFFFF` or your brand color; avoid `F5F5DC`, `FAF0E6`, `FAEBD7`, `FFF8E1`.
- ❌ **Don't let text overflow its shape** — reduce font, split slides, or enlarge the container; never leave content cut off or spilling out.
- ❌ **Don't leak raw Markdown** (`**bold**`, `#`, backticks) into slide text — use rich-text runs.

---

# Part 2 · Nexus Deck-Building Playbook

## 1. Plan before writing any slide

Write a compact plan (in your head or a scratch note) covering:

- **Audience & outcome** — what the audience should believe/do after the deck.
- **Story arc** — e.g. Title → Agenda/Roadmap → Section dividers → Situation/Problem → Evidence/Charts → Mechanism/How it works → Options/Trade-offs → Plan/Timeline → Metrics → Risks → Ask/Closing. Pick 14–22 slides for a full deck; 5–8 for a short brief; never pad with filler.
- **Slide archetypes** — assign each planned slide a layout role: Atmospheric Cover, Numbered Roadmap, Section Divider, Full-Bleed Visual Split, 3-Column Concept, 4–5 Stage Process Flow, Editorial Table, KPI Stat Strip, Native Chart, Comparison Matrix, Closing Takeaway. Avoid more than two consecutive slides of the same archetype.
- **Palette + fonts + motif** — choose once, write as constants.
- **Data & sources** — every number and chart gets a source line (or "est./illustrative").
- **Visuals** — which 3–5 real photos/illustrations/diagrams/charts carry the deck; backgrounds generated in the prep script.

## 2. Generate assets once (single script)

Write `_pptx_assets/prep_assets.py` (or a Node script) and run it once via `execute`:

- **Backgrounds:** 2–3 restrained **1280×720 JPEG** backgrounds at `quality=85` (~50–90 KB each — never multi-megabyte 1920×1080 PNGs). Dark base RGB 8–16 with a subtle off-center glow (`amp` 0.20–0.30 for cover/section, 0.08–0.14 for content); or light neutral tint with soft vignette for light decks. Use Pillow (`pip install pillow` if missing) or generated SVG→JPEG.
- **Photos:** download 3–5 verified domain photos (or reuse `web_image_search` results / `generate_image`); validate each file exists and is > 10 KB, print `filename WxH`. Keep aspect ratios; you will use `sizing: { type: "cover" }` when a frame differs.
- **Charts/data:** compute real numbers once; save a small JSON if multiple slides reuse them.
- Do **not** loop back to tweak assets repeatedly; one script, one run.

## 3. Build the deck with a bespoke `pptxgenjs` script

- Use `require("pptxgenjs")` directly — it is bundled with Nexus; no `npm install`. If `require` fails, check `node --version` and run `npm install pptxgenjs` once in the workspace.
- `const pptxgen = require("pptxgenjs"); const pres = new pptxgen(); pres.layout = "LAYOUT_WIDE";` (13.33 × 7.5"). **Never leave the default `LAYOUT_16x9` (10 × 5.625")** while using 13.33" coordinates — off-slide shapes are silently written and just don't appear.
- Define canvas + palette constants:
  ```js
  const W = 13.33, H = 7.5, M = 0.5;
  const C = { bg: "10151F", bgAlt: "18202D", primary: "3B82F6", accent: "F59E0B", text: "F1F5F9", muted: "94A3B8", dark: "0B0F17" };
  const F = { display: "Cambria", body: "Calibri" };
  ```
- Write 6–8 reusable helpers (`addCover`, `addSection`, `addSplitVisual`, `addCards`, `addStats`, `addFlow`, `addTable`, `addChartSlide`, `addClosing`) and drive slides from small data arrays. Keep the whole script ~300–500 lines / ~15–22 KB.
- Every slide: `slide.addNotes("...")` with real talking points (not a copy of the visible text).
- Every text element: explicit `fontFace`, `fontSize`, `color`, `margin` where alignment matters, `isTextBox: true`.
- Every data slide: native chart or table + labelled values + source line in a muted 10–12pt footer (e.g. `Source: Company 10-K FY2024`). Deck footer: short deck title + zero-padded slide number `04` at bottom corner; omit noisy timestamps.
- Full-bleed photo backgrounds: image, then `slide.addShape(pres.shapes.RECTANGLE, { x: 0, y: 0, w: W, h: H, fill: { color: "0B0F17", transparency: 35 } })` (or similar) before text; or use a bounded image panel with solid text side.
- Diagrams: compose shapes (rounded rectangles for concept nodes, lines/chevrons for flow, numbered circles `01 02 03`) on the palette; keep 6–9 words per node; make sure connectors touch the shapes.
- Validate before running: `node --check build_deck.js` if useful; then `node build_deck.js` writes `deck.pptx`.

## 4. Verification loop (mandatory)

1. **`inspect_artifact({ file_path: "deck.pptx", render_preview: true })`**
   - Read `Structure`, `Content`, `Status`. Any `PROBLEMS DETECTED` item is real — fix the generator, not the output file.
   - It returns preview grid paths like `[".nexus/previews/deck-grid-1.jpg", ...]`.
2. **`python _pptx_skill/scripts/validate.py deck.pptx`** (after materializing) — catches chart XML PowerPoint rejects, broken relationships, duplicate shape ids, out-of-bounds shapes, placeholders, leaked Markdown, and (with python-pptx) heuristic text-overflow warnings. Fix errors; treat warnings as suspects to confirm visually.
3. **Visual QA in ONE `view_image` call:** `view_image({ file_paths: [".nexus/previews/deck-grid-1.jpg", ...] })` (up to 4 images per call; batch if more). Look at every slide fresh — generator code primes you to see what you expected.
4. **Fix real defects once in `build_deck.js`** (or the editing script), rebuild, re-run `inspect_artifact` + `validate.py`, and re-check only changed slides if practical.
5. **Clean up:** delete `build_deck.js`, `_pptx_assets/`, `_pptx_skill/`, `_pptx_preview/`, `unpacked/`, any helper scripts. Keep the `.pptx`.

**Nexus preview limits to know:** `inspect_artifact(render_preview: true)` exports up to 36 slides (12 per 4×3 grid) and requires either PowerPoint COM (Windows, Office installed) or LibreOffice + Poppler `pdftoppm`; if Pillow is missing it copies 4 representative slides instead of grids (`pip install pillow` to enable grids). If the report says `Visual preview skipped`, follow Part 6 to install a renderer — do not ship visually unverified.

---

# Part 3 · pptxgenjs in Depth

`pptxgenjs` generates `.pptx` files in JavaScript / Node.js. Coordinates are in **inches**.

## Setup & basic structure

```javascript
const pptxgen = require("pptxgenjs");

const pres = new pptxgen();
pres.layout = "LAYOUT_WIDE"; // 13.33 × 7.5" — required (see Layout dimensions)
pres.author = "Your Name";
pres.title = "Presentation Title";

const W = 13.33, H = 7.5, M = 0.5;

const slide = pres.addSlide();
slide.addText("Hello World!", {
  x: M, y: M, w: W - 2 * M, h: 1,
  fontSize: 36, fontFace: "Cambria", color: "F1F5F9",
  margin: 0, isTextBox: true,
});

pres.writeFile({ fileName: "Presentation.pptx" }).then(() => console.log("done"));
```

### Layout dimensions

| Layout | Size (inches) |
|---|---|
| `LAYOUT_WIDE` | **13.33 × 7.5 — use this** |
| `LAYOUT_16x9` | 10 × 5.625 (pptxgenjs default) |
| `LAYOUT_16x10` | 10 × 6.25 |
| `LAYOUT_4x3` | 10 × 7.5 |

> ⚠️ Set `LAYOUT_WIDE` explicitly on every deck. Every type size in this skill (44–72pt titles, 60–72pt stat callouts, ~24pt body) assumes the 13.33 × 7.5" canvas. The default `LAYOUT_16x9` is 25% narrower and shorter — content sized for LAYOUT_WIDE overflows systematically. If you deliberately target a 10"-wide layout, scale fonts and 0.5" margins by ×0.75.

## Text & formatting

```javascript
// Basic text
slide.addText("Simple Text", {
  x: 1, y: 1, w: 8, h: 2, fontSize: 24, fontFace: "Calibri",
  color: "334155", bold: true, align: "center", valign: "middle",
  margin: 0, isTextBox: true,
});

// Character spacing: charSpacing (letterSpacing is silently ignored)
slide.addText("SPACED TEXT", { x: 1, y: 1, w: 8, h: 1, charSpacing: 6, isTextBox: true });

// Rich text array (mixed styles in one paragraph)
slide.addText([
  { text: "Bold ", options: { bold: true } },
  { text: "Italic ", options: { italic: true } },
], { x: 1, y: 3, w: 8, h: 1, fontFace: "Calibri", isTextBox: true });

// Multi-line (each line needs breakLine: true; the last may omit it)
slide.addText([
  { text: "Line 1", options: { breakLine: true } },
  { text: "Line 2", options: { breakLine: true } },
  { text: "Line 3" },
], { x: 0.5, y: 0.5, w: 8, h: 2, isTextBox: true });

// Text-box padding: set margin: 0 to align with shapes/lines
slide.addText("Title", { x: 0.5, y: 0.3, w: 9, h: 0.6, margin: 0, isTextBox: true });
```

> ⚠️ **Rich-text arrays emit one `<a:pPr>` per run, not per paragraph.** Two or more consecutive items *without* `breakLine` land in the same `<a:p>`, each carrying its own `<a:pPr>` — schema-invalid (`pPr? (r|br|fld)* endParaRPr?`). LibreOffice renders it fine, so a PDF preview won't catch it; PowerPoint paints the first frame correctly, then re-lays-out the paragraph and the line garbles. Two safe options: give every item `breakLine: true` (one run per paragraph), or — when you genuinely need mixed formatting inline — post-process the slide XML after `writeFile()` and drop every `<a:pPr>` after the first inside each `<a:p>`. Do **not** split the runs into separate paragraphs: that turns one inline-mixed line into two lines and changes the layout you designed.

## Lists & bullets

```javascript
// ✅ Multiple bullets
slide.addText([
  { text: "First item", options: { bullet: true, breakLine: true } },
  { text: "Second item", options: { bullet: true, breakLine: true } },
  { text: "Third item", options: { bullet: true } },
], { x: 0.5, y: 0.5, w: 8, h: 3, isTextBox: true });

// ❌ Never use unicode bullets (creates double bullets)
slide.addText("• First item", { ... });
```

### Make bullets look good (default `bullet: true` looks amateurish)

The bare `bullet: true` renders a big dot with a huge gap (~27pt hanging indent) — a classic AI-list tell. Style them:

```javascript
// bullet is a PARAGRAPH property — put it on EACH item, not top-level.
// A top-level `bullet` only styles the first paragraph; the rest get <a:buNone/>.
const bu = () => ({ code: "2022", indent: 14 }); // fresh object per item (pptxgenjs mutates options)
slide.addText([
  { text: "First item", options: { bullet: bu(), breakLine: true } },
  { text: "Second item", options: { bullet: bu(), breakLine: true } },
  { text: "Third item", options: { bullet: bu() } },
], {
  x: 0.5, y: 0.5, w: 8, h: 3,
  fontSize: 15, fontFace: "Calibri", color: "334155",
  paraSpaceAfter: 8, // item spacing (never lineSpacing)
  margin: 0, isTextBox: true,
});
```

- **`indent` matters most** — cut the default ~27pt to 10–16pt to kill the floating dot.
- **Refined glyphs** — `2022` (•), `25AA` (▪), `2013` (–), `25B8` (▸) read more designed; mute the color (e.g. `94A3B8`).
- **Short card lists (3–4 items):** skip native bullets — draw a small colored dot/square shape + a text box per row for full control.

## Shapes

```javascript
slide.addShape(pres.shapes.RECTANGLE, {
  x: 0.5, y: 0.8, w: 1.5, h: 3.0,
  fill: { color: "1E2761" }, line: { color: "0B0F17", width: 0 },
});
slide.addShape(pres.shapes.OVAL, { x: 4, y: 1, w: 2, h: 2, fill: { color: "F59E0B" } });
slide.addShape(pres.shapes.LINE, { x: 1, y: 3, w: 5, h: 0, line: { color: "94A3B8", width: 1.5 } });

// Transparency on fills
slide.addShape(pres.shapes.RECTANGLE, { x: 1, y: 1, w: 3, h: 2, fill: { color: "0B0F17", transparency: 40 } });

// Rounded rectangle — rectRadius works only on ROUNDED_RECTANGLE
slide.addShape(pres.shapes.ROUNDED_RECTANGLE, {
  x: 1, y: 1, w: 3, h: 2, fill: { color: "18202D" }, rectRadius: 0.1,
});

// Shadow — use a factory for a fresh object each call
const makeShadow = () => ({ type: "outer", color: "000000", blur: 6, offset: 2, angle: 45, opacity: 0.15 });
slide.addShape(pres.shapes.RECTANGLE, { x: 1, y: 1, w: 3, h: 2, fill: { color: "1E293B" }, shadow: makeShadow() });
```

**Shadow options:**

| Property | Range / notes |
|---|---|
| `type` | `"outer"` / `"inner"` |
| `color` | 6-char hex (no `#`, no 8-char hex) |
| `blur` | 0–100 pt |
| `offset` | 0–200 pt, **must be non-negative** (negatives corrupt the file) |
| `angle` | 0–359°, clockwise from 3 o'clock (45 = bottom-right, 135 = bottom-left, 270 = upward) |
| `opacity` | 0.0–1.0 (use this for transparency, never encode it in color) |

> To cast a shadow upward (e.g., a card near the bottom), use `angle: 270` + a positive offset — **not** a negative offset. Gradient fills are not natively supported — use a gradient image as the background instead.

## Images

```javascript
// Three sources
slide.addImage({ path: "_pptx_assets/photo.jpg", x: 1, y: 1, w: 5, h: 3 });
slide.addImage({ path: "https://example.com/img.jpg", x: 1, y: 1, w: 5, h: 3 });
slide.addImage({ data: "image/png;base64,iVBORw0KGgo...", x: 1, y: 1, w: 5, h: 3 });

// Options
slide.addImage({
  path: "photo.jpg", x: 1, y: 1, w: 5, h: 3,
  rotate: 45, rounding: true /* circular crop */, transparency: 50,
  flipH: true, flipV: false, altText: "Description",
  hyperlink: { url: "https://example.com" },
});

// Sizing modes (prefer these over stretching)
{ sizing: { type: "contain", w: 4, h: 3 } } // fit inside, preserve ratio
{ sizing: { type: "cover",   w: 4, h: 3 } } // fill area, preserve ratio (crops)
{ sizing: { type: "crop", x: 0.5, y: 0.5, w: 2, h: 2 } } // specific crop

// Compute size from aspect ratio and center it (W = canvas-width constant)
const origW = 1978, origH = 923, maxH = 3.0;
const calcW = maxH * (origW / origH);
slide.addImage({ path: "photo.jpg", x: (W - calcW) / 2, y: 1.2, w: calcW, h: maxH });
```

Supports PNG / JPG / GIF / SVG (SVG works in modern PowerPoint / Microsoft 365).

## Charts

**Principle: keep charts native and editable.** Choose by what PowerPoint can represent, not by what's quickest to code:

1. **Library-native** (bar/column/line/area/pie/doughnut/scatter/bubble/radar/combo) → `addChart()`; **never** render to an image.
2. **PowerPoint-native but not exposed by the library** (trendlines, error bars) → stay native: compute the extra series yourself (e.g., regression line as a second LINE/SCATTER series) or inject OOXML. Don't fall back to a matplotlib PNG — you lose editability.
3. **Genuinely no native form** (Sankey, network/graph, chord, complex statistical plots) → only here render to an image and insert via `addImage()`.

```javascript
// Bar
slide.addChart(pres.charts.BAR, [{
  name: "Sales", labels: ["Q1", "Q2", "Q3", "Q4"], values: [4500, 5500, 6200, 7100],
}], { x: 0.5, y: 0.6, w: 6, h: 3, barDir: "col", showTitle: true, title: "Quarterly Sales" });

// Line
slide.addChart(pres.charts.LINE, [{
  name: "Temp", labels: ["Jan", "Feb", "Mar"], values: [32, 35, 42],
}], { x: 0.5, y: 2.5, w: 6, h: 2.5, lineSize: 3, lineSmooth: true });

// Pie
slide.addChart(pres.charts.PIE, [{
  name: "Share", labels: ["A", "B", "Other"], values: [35, 45, 20],
}], { x: 6.5, y: 1, w: 3, h: 3, showPercent: true });
```

**Make charts look modern (defaults look dated):**

```javascript
slide.addChart(pres.charts.BAR, chartData, {
  x: 0.5, y: 1, w: 9, h: 4, barDir: "col",
  chartColors: ["0D9488", "14B8A6", "5EEAD4"],          // from your palette
  chartArea: { fill: { color: "FFFFFF" }, roundedCorners: true },
  catAxisLabelColor: "64748B", valAxisLabelColor: "64748B", // muted axis labels
  valGridLine: { color: "E2E8F0", size: 0.5 },          // subtle value grid only
  catGridLine: { style: "none" },
  showValue: true, dataLabelPosition: "outEnd", dataLabelColor: "1E293B",
  showLegend: false,                                    // hide single-series legend
});
```

**No `outEnd` labels on stacked bar charts:** OOXML restricts `c:dLblPos` by grouping — **stacked / percentStacked only allow `ctr` / `inBase` / `inEnd`** (`outEnd` is valid only for clustered; line: ctr/l/r/t/b; pie/doughnut: bestFit/ctr/inEnd/outEnd). pptxgenjs won't stop you from writing `barGrouping: "stacked"` + `dataLabelPosition: "outEnd"`, and LibreOffice renders it fine — only PowerPoint rejects it, triggers "repair", and drops the chart. To highlight a single bar, use per-point colors on a clustered chart instead:

```js
slide.addChart(p.charts.BAR, [{ name: "series", labels: ["A", "B", "C"], values: [10, 20, 30] }], {
  barDir: "col",
  varyColors: true,                            // per-point coloring
  chartColors: ["17457E", "17457E", "E8590C"], // highlight the 3rd bar
  showValue: true,
  dataLabelPosition: "outEnd",                 // valid under clustered grouping
});
```

**Combo charts with a secondary axis** need **both** `valAxes` and `catAxes` arrays (two entries each) on the chart options; without them pptxgenjs writes axis ids it never declares, PowerPoint discards that chart and reports the file corrupt. Our `validate.py` flags undeclared axis ids and stacked `outEnd` before PowerPoint does.

## Tables

```javascript
slide.addTable([
  ["Header 1", "Header 2"],
  ["Cell 1", "Cell 2"],
], {
  x: 1, y: 1, w: 8, h: 2,
  border: { pt: 0.75, color: "CBD5E1" },
  fill: { color: "F8FAFC" },
  fontFace: "Calibri", fontSize: 13, color: "0F172A",
});

// Merged cells
const tableData = [
  [{ text: "Header", options: { fill: { color: "1E2761" }, color: "FFFFFF", bold: true } }, "Cell"],
  [{ text: "Merged", options: { colspan: 2 } }],
];
slide.addTable(tableData, { x: 1, y: 3.5, w: 8, colW: [4, 4] });
```

## Backgrounds

```javascript
slide.background = { color: "F8FAFC" };                        // solid
slide.background = { color: "0B0F17", transparency: 20 };      // with transparency
slide.background = { path: "_pptx_assets/bg-cover.jpg" };      // local image
slide.background = { data: "image/png;base64,iVBORw0KG..." };  // base64 image
```

## Slide masters & speaker notes

```javascript
pres.defineSlideMaster({
  title: "TITLE_SLIDE", background: { color: "141B2D" },
  objects: [{ placeholder: { options: { name: "title", type: "title", x: 1, y: 2, w: 8, h: 2 } } }],
});
const titleSlide = pres.addSlide({ masterName: "TITLE_SLIDE" });
titleSlide.addText("My Title", { placeholder: "title" });

// Speaker notes (visible only in Presenter View, not on the slide)
slide.addNotes("Open with the FY25 revenue headline; pause after the number. If asked about the Q3 dip: supply chain, resolved in Q4.");
```

## Common pitfalls (file corruption / visual bugs / AI look)

1. **Never use `#` with hex** — corrupts the file: `color: "FF0000"` ✅ / `"#FF0000"` ❌
2. **Never encode opacity in hex** — 8-char hex (e.g. `"00000020"`) corrupts the file; use `opacity` / `transparency`.
3. **Use `bullet: true`** — never unicode `•` (double bullets).
4. **Use `breakLine: true`** between array items.
5. **Avoid `lineSpacing` with bullets** (excessive gaps) — use `paraSpaceAfter`.
6. **Fresh `new pptxgen()` per presentation** — never reuse the object.
7. **Don't reuse option objects across calls** — pptxgenjs mutates them in place (e.g., converts shadow values to EMU). Use a factory returning a fresh object.
8. **Don't add edge accent bars to cards** — use a `fill` tint or `shadow`.
9. **Rich-text arrays emit one `<a:pPr>` per run** — duplicate paragraph properties in one `<a:p>` corrupt PowerPoint layout; see the note under Text & formatting.
10. **`isTextBox: true` on every `addText`** — without it the shape lacks `txBox="1"` and screen readers announce it as a "graphic".
11. **`rectRadius` only works on `ROUNDED_RECTANGLE`**.
12. **Speaker notes go in `slide.addNotes("...")`** — never in a text box on the slide.
13. **Never reorder children of `<p:presentation>`** — post-process carefully if you edit XML.
14. **After `writeFile()`, validate the file** — `inspect_artifact` + `validate.py`.

## Quick reference

- **Shapes:** RECTANGLE / OVAL / LINE / ROUNDED_RECTANGLE
- **Charts:** BAR / COLUMN / LINE / AREA / PIE / DOUGHNUT / SCATTER / BUBBLE / RADAR / combo (array of `{ type, data, options }`)
- **Alignment:** `"left"` / `"center"` / `"right"`
- **Data-label position:** `"outEnd"` / `"inEnd"` / `"center"` (stacked: `ctr`/`inBase`/`inEnd` only)

---

# Part 4 · Editing Existing Decks & Templates

> **Output first, modify second.** By default save edits to a NEW sibling file (`<stem>_updated.pptx`), never touch the input; overwrite in place ONLY if the user explicitly asks to edit their own file — then first copy it to `<stem>_backup.pptx` next to it (never a temp dir). "Work on a copy" means the original stays byte-identical at its original path.

## 0. Inventory the deck first

- `python _pptx_skill/scripts/slide_tools.py extract deck.pptx` → slide order, paragraph text, notes (fast, no deps).
- `inspect_artifact({ file_path: "deck.pptx" })` → structure, slide titles, word count, problems.
- For deeper template study, use a short `python-pptx` script (Part 4.2 helpers) that walks every slide and recursively GROUP shapes (`shape_type == 6`) printing: `slide_idx, shape_id, name, left, top, width, height, font_pt, current text length`.

## 1. Pick the editing approach

| Edit touches | Approach |
|---|---|
| Text content, numbers, titles, captions; deleting/reordering slides | **Approach A — `python-pptx` script** (preserves fonts/colors/layout; preferred). |
| Animations, transitions, comments, speaker-notes XML, theme tweaks, custom layout edits, new slides cloned from an existing slide | **Approach B — raw OOXML** with `slide_tools.py` (unpack → edit XML → pack). |
| A deep redesign / restyle or rebuild with a new story | **Bespoke `pptxgenjs` generator** (create a new deck; copy over key content), or template clone & fill below. |
| New deck built on a user template (.pptx/.potx) | **Template inheritance** flow below — never build a from-scratch page next to template pages. |

## 2. Approach A — python-pptx text replacement

**Workflow**

1. **Inventory the deck** — walk every slide, recurse GROUPs, print `repr(para.text)`. Use that inventory as the source of truth for replacement keys; rendered text often has hidden characters that break copy-paste.
2. **Helpers** (keep the script short):

   ```python
   from pptx import Presentation
   from pptx.enum.text import MSO_AUTO_SIZE
   from pptx.oxml.ns import qn
   from pptx.util import Emu, Pt

   def iter_text_frames(shapes):
       for s in shapes:
           if s.shape_type == 6:              # GROUP → recurse
               yield from iter_text_frames(s.shapes)
           elif s.has_text_frame:
               yield s, s.text_frame

   def _norm(s):                           # strip soft breaks before matching
       return s.replace("\x0b", "").replace("\r", "").strip()

   def replace_in_paragraph(p, new_text):  # first-run replace preserves formatting
       runs = p.runs
       if not runs:
           p.add_run().text = new_text
           return
       runs[0].text = new_text
       for r in runs[1:]:
           r._r.getparent().remove(r._r)

   def apply_replacements(tf, mapping):    # full-frame match, then per-paragraph
       m = {_norm(k): v for k, v in mapping.items()}
       full = "\n".join(p.text for p in tf.paragraphs)
       if _norm(full) in m:
           parts = m[_norm(full)].split("\n")
           for i, p in enumerate(tf.paragraphs):
               replace_in_paragraph(p, parts[i] if i < len(parts) else "")
           return
       for p in tf.paragraphs:
           if _norm(p.text) in m:
               replace_in_paragraph(p, m[_norm(p.text)])

   def delete_slide(prs, idx):             # call high-index first
       sld = list(prs.slides._sldIdLst)[idx]
       prs.part.drop_rel(sld.get(qn("r:id")))
       prs.slides._sldIdLst.remove(sld)
   ```

   Load from the original and save to the new output path (never save over the input unless explicitly told and backed up). Scope mappings per slide index when short tokens collide.

**Budget every shape BEFORE generating replacement text**

Most overflow bugs come from writing copy without knowing the box's capacity. Walk the deck once and emit a capacity manifest: `slide_idx, shape_id, w_cm, h_cm, font_pt, orig_text, orig_len`. Then:

- `budget = orig_len × 1.1` — the template designer tuned `orig_len` for this box; treat it as the ceiling.
- `role = "label"` if `h_cm < 1.5` OR `orig_len ≤ 8` OR `font_pt ≥ 20`; else `"body"`.

Rules:
- **Label boxes:** short phrase only. No full sentences, no trailing punctuation, no "term + explanation" expansion. Hard cap = `max(orig_len, 8)`.
- **Body boxes:** stay within `budget`. Font size is inherited from the template; shrinking is a last resort.
- If content is genuinely longer and layout permits, **grow the box** rather than shrink the font; first check `left + width` won't collide with the next shape.

**Handling unwanted wrapping after replacement** — remedies in order:

```python
def widen_to_fit(shape, max_grow_emu=Emu(0)):
    if max_grow_emu:
        shape.left -= max_grow_emu // 2
        shape.width += max_grow_emu
    shape.text_frame.word_wrap = True
    shape.text_frame.auto_size = MSO_AUTO_SIZE.SHAPE_TO_FIT_TEXT

def shrink_text_to_fit(shape):
    shape.text_frame.word_wrap = True
    shape.text_frame.auto_size = MSO_AUTO_SIZE.TEXT_TO_FIT_SHAPE
```

> ⚠️ Both helpers only **write the autofit flag** — python-pptx does not compute the resized shape or shrunk font itself. The viewer applies the fit on open, so a programmatic overflow check can't see the result. Prefer trimming to `budget` (verifiable without rendering).

1. Trim to the budget (preferred; verifiable).
2. Widen the shape when there's free space (check collision).
3. Shrink the font only for tight grid boxes (table cells, numeric badges).

Skip `word_wrap = False`: it makes text overflow the box invisibly in PowerPoint.

**Critical gotchas**

- **Soft line breaks (`\x0b`)** silently break exact matching — `_norm()` both keys and lookups.
- **GROUP shapes (`shape_type == 6`)** hide text frames — recurse.
- **First-run replace** preserves formatting; `paragraph.text = ...` destroys it.
- **Short tokens collide** (`"01"`, `"%"`, `"18"` recur across slides) — scope per slide index, never global cross-mappings like `"18": "12"`.
- **Delete slides high-index first** — removing index 5 shifts every later index down.

## 3. Approach B — raw OOXML with `slide_tools.py`

```bash
python _pptx_skill/scripts/slide_tools.py unpack deck.pptx unpacked
# duplicate an existing slide AFTER another (package bookkeeping handled for you):
python _pptx_skill/scripts/slide_tools.py duplicate-slide unpacked slide2.xml --after slide4.xml
# edit slide content in unpacked/ppt/slides/slideN.xml
python _pptx_skill/scripts/slide_tools.py clean unpacked        # after editing <p:sldIdLst>
python _pptx_skill/scripts/slide_tools.py pack unpacked out.pptx
python _pptx_skill/scripts/validate.py out.pptx --original deck.pptx
```

`duplicate-slide` also accepts a `.pptx` directly — it then **requires `-o out.pptx`** (it copies to a temp unpack, duplicates, repacks, and never rewrites the input).

- **Do all structural work — add, delete, reorder — before editing any slide's content.** Duplicate before editing so you don't clone edits; `clean` deletes any slide missing from `<p:sldIdLst>`, including one you just wrote.
- **Never copy a slide file by hand** — `duplicate-slide` registers the new part in `[Content_Types].xml`, adds the presentation relationship, and inserts a fresh `<p:sldId>` with the next numeric id. It also copies the slide's `.rels` verbatim — **the duplicate shares its chart/media/notes parts with the source** (editing one chart's data changes both). Clone the chart part + its rel if you need independence.
- **Reorder/delete slides** by editing `<p:sldIdLst>` in `ppt/presentation.xml` (keep presentation.xml.rels consistent); then `clean unpacked` prunes unreferenced slides, media, charts, notes, rels, and stale content-type overrides.
- **If you use `python-pptx`**, three things it won't do: duplicate a slide (its only entry point is `add_slide(layout)` — use that for new slides from a template layout), preserve formatting through `text_frame.text = "..."` (assign `run.text` instead), or read the SVG/EMF most template art uses (`add_picture` raises `UnidentifiedImageError`).
- Legacy `.ppt` must be converted first: `soffice --headless --convert-to pptx file.ppt` (or PowerPoint COM). `.potx` templates unpack/pack identically — keep the `.potx` extension on the output.
- To reuse a template icon or image, duplicate a slide or layout that already contains it (or read the media part out of `ppt/media/` and insert with `addImage`/`add_picture`).

### Filling in a template (XML)

- If you script an XML transform, parse with `defusedxml.minidom` (`pip install defusedxml`) — round-tripping OOXML through `xml.etree.ElementTree` rewrites namespace prefixes and can corrupt the deck. (Reading with ElementTree is fine; only reserialization is risky — prefer string edits or minidom.)
- **Template slots ≠ source items.** If the template shows 4 team members and you have 3, delete the 4th member's entire group (image + text boxes), not just its text — then check for orphaned visuals in QA.
- One `<a:p>` per list item — never concatenate items into one paragraph. Copy the sibling `<a:pPr>` to preserve spacing; put `b="1"` on `<a:rPr>` for titles, section headers, inline labels (`Status:`, `Owner:`).
- Let bullets inherit from the layout; only add `<a:buChar>`, `<a:buAutoNum>` (numbered), or `<a:buNone>` to override — never a literal `•` in the text.
- Text with leading/trailing spaces needs `xml:space="preserve"` on its `<a:t>`.

## 4. Template inheritance (mandatory when the user supplies a template/reference deck)

If the user provides an existing PPT, corporate template, or reference file, **follow this flow rather than recreating a look-alike from scratch**:

- Analyze fonts, color scheme, spacing, footers, page numbers, placeholders, and brand elements.
- Map source pages → new pages; inherit existing layouts as much as possible.
- Only modify elements that are allowed to be modified; preserve the visual language unless a redesign is requested.
- If no page in the template can carry the target content, say so and propose the closest alternative.

**Decide the mode:**

| Mode | User signal | Build |
|---|---|---|
| **Clone & fill** | new outline or free structure — "做成这个风格" / "用这个模板做一份 X" | clone template pages and fill them; pick pages by role and shape your outline around what the template offers |
| **Fill-in** | new content maps ≈1:1 onto template pages (换数据 / 换客户) | in-place style replacement — Approach A of the Editing section |

Both edit the `.pptx` natively and output an editable PowerPoint — **never** route a template job through a from-scratch HTML/pptxgenjs rebuild; a foreign page next to the template's real pages is instantly visible and loses the theme.

**Study the template before generating content — programmatic first, vision only to break ties:**

- Inventory every text shape with python-pptx (recurse GROUPs): position, size, font, current text length. The original text length is the budget ceiling.
- Classify each page's role (cover / section / content / stats / quote / closing) from the inventory, not from an image: cover = few shapes + outsized title (≥36pt) and/or full-page background; section = 1–2 short text shapes; stats = 60pt+ numeric shape; quote = single large centered long-text box; content = several body boxes.
- Answer the decisive structural question: does the design live in `slideLayouts` with real placeholders (→ `add_slide(layout)` + fill), or is it drawn on slides with free text boxes while layouts sit empty (common in downloaded templates → clone slides at XML level with `duplicate-slide`)?
- Read the design's source of truth: `ppt/presentation.xml` for slide size (never assume 16:9); `ppt/theme/theme1.xml` for colors and fonts — slide XML uses `schemeClr` indirection, the real hex lives in the theme; CJK text renders in `<a:ea>` fonts.

**Plan, then build on a COPY:**

- Decide the output path BEFORE modifying anything: default `<stem>_updated.pptx` next to the input; explicit in-place → `<stem>_backup.pptx` first.
- Write a short plan: final page order; each page's template source (slide index to clone or layout name) chosen by ROLE; replacement copy within budget. If the user's outline conflicts with available template roles, surface the trade-off instead of improvising.
- Clone & fill: materialize pages first — `add_slide` + fill placeholders when layouts are real; otherwise `duplicate-slide` (XML clone). Then replace content page by page (scope mappings per slide — clones share identical source text), swap images by replacing the image part bytes (keep shape + rId), and delete unused template pages LAST, high-index first, then `clean`.

**Verify (mandatory, programmatic):**

- **Page order & count** — count `sldIdLst` vs plan.
- **Leftover placeholders** — `validate.py` flags `Click to add`, `xxx`, `lorem`, `TODO`, `[insert`.
- **Broken images/rels** — `validate.py` walks every relationship target and content type (empty frames come from dangling rels).
- **File still opens** — `inspect_artifact` + `python-pptx` open check.
- **Fonts & colors unchanged** — diff run/theme font + color against the original rather than eyeballing.
- **Overflow / collision** — re-check the shape budget (`len ≤ orig_len × 1.1`) and compare `left + width` against neighbors; then visual QA.
- Pass `--original src.pptx` to `validate.py` so template-inherited failures are baselined and a real regression can't hide among them.

## 5. Reading / extracting content

- `python _pptx_skill/scripts/slide_tools.py extract deck.pptx` → slide-numbered text + notes; `--json` for structured output.
- `inspect_artifact({ file_path: "deck.pptx" })` → slide titles, counts, placeholders, content summary.
- `python-pptx` for structured inventory (tables, charts, notes, shapes):
  ```python
  from pptx import Presentation
  prs = Presentation("deck.pptx")
  for i, slide in enumerate(prs.slides, 1):
      print(f"--- Slide {i} ---")
      for shape in slide.shapes:
          if shape.has_text_frame:
              print(repr(shape.text_frame.text))
          if getattr(shape, "has_table", False) and shape.has_table:
              for row in shape.table.rows:
                  print(" | ".join(cell.text for cell in row.cells))
  ```
- Optional: `pip install "markitdown[pptx]"` then `markitdown deck.pptx` if you need a Markdown dump (module name/docs vary by release).

---

# Part 5 · QA & Delivery Checklist

Run these in order; do not skip visual QA.

## 1. Content QA

- Read every slide's text (`slide_tools.py extract`). Check for missing content, typos, wrong order, wrong numbers.
- Every number/chart has a source line or is labelled "est./illustrative". No invented facts presented as sourced.
- No leftover placeholder text (`xxx`, `lorem`, `TODO`, `[insert`, "Click to add") — `validate.py` flags these.
- No raw Markdown (`**bold**`, `#`, backticks) in slide text — `validate.py` flags these.
- Speaker notes exist on every slide and add real talking points.

## 2. File / structure QA (required)

```bash
python _pptx_skill/scripts/validate.py output.pptx
python _pptx_skill/scripts/validate.py output.pptx --original src.pptx   # template-derived decks: always pass --original
```

- `validate.py` checks ZIP/OPC integrity, content types, relationships, slide list, duplicate shape ids, out-of-bounds shapes, placeholders, Markdown leaks, stacked-bar `outEnd`, undeclared chart axis ids, and (if python-pptx is importable) opens the deck and warns about likely text overflow. Exit code 1 on errors.
- `inspect_artifact({ file_path: "output.pptx", render_preview: true })` must report `Structure: VALID` and `Status: OK` (or only warnings you've consciously accepted).

## 3. Visual QA (required)

- Call `inspect_artifact({ file_path: "output.pptx", render_preview: true })` and use the preview grids it returns from `.nexus/previews/`.
- Inspect ALL slides in ONE `view_image` call: `view_image({ file_paths: [".nexus/previews/...-grid-1.jpg", ...] })` (max 4 images per call; batch if there are more than 4 grids). Look fresh — after staring at generator code you see what you expected, not what rendered.
- If Nexus's preview is unavailable (`Visual preview skipped`), use `python _pptx_skill/scripts/render.py output.pptx --out _pptx_preview` and inspect the returned images — see Part 6 for installing a renderer.
- User-visible defects to look for:
  - **Text overflow or text cut off at a box or slide boundary — check this first.** Most common defect and always user-visible. (For fonts with unreliable preview metrics per Typography, trust the ~10% slack left, not the apparent fit.)
  - Overlapping elements (text through shapes, lines through words, stacked elements).
  - Source citations or footers colliding with content above.
  - Elements too close (< 0.3" gaps) or cards/sections nearly touching.
  - Uneven gaps (large empty area one place, cramped another).
  - Insufficient margin from slide edges (< 0.5").
  - Columns or similar elements not aligned consistently.
  - Low-contrast text or icons (e.g., light gray on cream, dark icon on dark background without a contrasting holder).
  - Text boxes too narrow causing excessive wrapping.
  - Template decoration mispositioned after text replacement (title underline positioned for one line, replaced title wrapped to two).
  - Leftover placeholder content or an empty slide.
- Fix real defects once in the generator/editing script, rebuild, re-run `inspect_artifact` + `validate.py`, and re-render affected slides if practical. Stop after one fix round — don't churn forever.

## 4. Output QA (before handing over)

- The user's original input file is untouched at its original path (unless explicitly asked for in-place editing); any backup stays next to it (`<stem>_backup.pptx`) — these are deliverables/backups, not temp artifacts.
- The deliverable is a new file (`<stem>_updated.pptx` for edits; clean name for new decks), present in the workspace, and named in your final message.
- Intermediate renders/scripts are cleaned up: `build_deck.js`, `_pptx_assets/`, `_pptx_skill/`, `_pptx_preview/`, `unpacked/`, helper `.py` files. `.nexus/previews/` is Nexus-managed and can stay.

---

# Part 6 · Dependencies & Environment (Nexus)

**Bundled / already present in Nexus:**

- **Node.js** with **`pptxgenjs`** resolvable from the workspace (`require("pptxgenjs")` — no `npm install` normally; run `npm install pptxgenjs` once only if require fails).
- **Python 3** — all bundled scripts use only the standard library.
- **`inspect_artifact(render_preview: true)`** — Nexus's built-in preview pipeline: on Windows it exports slides with **PowerPoint COM** when Office is installed, then falls back to **LibreOffice (`soffice`) + Poppler (`pdftoppm`)**; on macOS/Linux it uses LibreOffice + pdftoppm. It stitches 4×3 contact-sheet grids under `.nexus/previews/` (Pillow needed for grids; otherwise it copies up to 4 representative slides). It previews up to 36 slides.

**Optional Python packages** (install only if missing; prefer `python -m pip install --user ...`):

- `python-pptx` — object-model editing, inventory scripts, extra open-check + overflow estimates in `validate.py`. (`python -m pip install python-pptx`)
- `pillow` — contact-sheet grids in `render.py` and the prep-assets background generator. (`python -m pip install pillow`)
- `defusedxml` — safe XML transforms when hand-editing OOXML. (`python -m pip install defusedxml`)
- `markitdown[pptx]` — optional Markdown dump (`python -m pip install "markitdown[pptx]"`).

**Renderer availability (only needed when `inspect_artifact` reports preview skipped, or in Code mode/standalone):**

- **Windows with Microsoft PowerPoint installed:** `inspect_artifact` and `render.py` use PowerPoint COM automatically — no LibreOffice needed. (Closing PowerPoint windows can block COM automation; run QA when PowerPoint is not open on a modal dialog.)
- **LibreOffice + Poppler:**
  - Windows: `winget install TheDocumentFoundation.LibreOffice` (or download from https://www.libreoffice.org/download/), and Poppler for Windows (`winget install poppler` or a Poppler release) with its `bin/` on `PATH`; verify `& "C:\Program Files\LibreOffice\program\soffice.exe" --version` and `pdftoppm -v`.
  - macOS: `brew install --cask libreoffice` + `brew install poppler`; soffice lives at `/Applications/LibreOffice.app/Contents/MacOS/soffice`.
  - Linux: `sudo apt-get install libreoffice poppler-utils`.
  - If `soffice` is installed off `PATH`, either add it to `PATH` or pass `--soffice <full path>` to `render.py` (or set `SOFFICE_BIN`).
- **The download is large** (several hundred MB) and may take a while; that is not a reason to skip visual QA. Do not silently substitute Keynote/WPS/PowerPoint COM instead of LibreOffice on non-Windows; if you try an install and it genuinely fails, report the failure and what you switched to, and warn that rendering may differ.
- **Do not ship a visually unverified deck** just because a renderer was missing — install one (or use PowerPoint COM on Windows via `inspect_artifact`) first.
