#!/usr/bin/env python3
"""Validate a .pptx/.potx deck before delivering it.

Pure Python standard library (python-pptx is optional and only adds a
text-overflow estimate + a real object-model open check). Checks:
  - ZIP integrity and required OPC parts
  - [Content_Types].xml declarations (missing / orphaned overrides)
  - Relationship integrity (broken targets, orphan rels)
  - Presentation slide list (missing / duplicate / orphan slides)
  - Per-slide XML validity, duplicate shape ids, geometry outside the canvas
  - Placeholder text and leaked raw Markdown
  - Chart faults PowerPoint rejects even when LibreOffice renders them:
      * stacked/percentStacked bar charts with dLblPos="outEnd"
      * axis ids referenced by a chart but never declared (combo secondary axes)
  - Optional: python-pptx open check + conservative text-overflow warnings

Usage:
  python validate.py deck.pptx
  python validate.py deck.pptx --original template.pptx
  python validate.py deck.pptx --json

Exit code 1 when any error is found; 0 when clean or warnings only.
"""

import argparse
import json
import math
import os
import posixpath
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"
NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
NS_EP = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"

OFFICE_DOC_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
SLIDE_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide"
SLIDE_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"

EMU_PER_INCH = 914400
BOUNDS_TOLERANCE_EMU = int(0.1 * EMU_PER_INCH)

PLACEHOLDER_RE = re.compile(
    r"(\bx{3,}\b|lorem\s+ipsum|\bTODO\b|\[insert\b|click\s+to\s+add|placeholder\s+text)",
    re.IGNORECASE,
)
MARKDOWN_LEAK_RE = re.compile(r"(\*\*[^*\n]+\*\*|^#{1,6}\s+\S|`[^`\n]+`)")


def local(tag):
    return tag.split("}", 1)[-1] if "}" in tag else tag


def q(ns, name):
    return f"{{{ns}}}{name}"


def make_problem(severity, code, part, message, fix=""):
    return {"severity": severity, "code": code, "part": part or "", "message": message, "fix": fix}


def problem_signature(problem):
    # Normalize digits so template-inherited failures on the same part/kind
    # baseline cleanly against --original.
    detail = re.sub(r"\d+", "#", problem["message"])[:180]
    return f"{problem['code']}|{problem['part']}|{detail}"


def parse_xml_part(zf, name, problems):
    try:
        data = zf.read(name)
    except KeyError:
        problems.append(make_problem("error", "part-missing", name, f"Required part {name} is missing.", "Restore the missing part or rebuild the deck."))
        return None
    try:
        return ET.fromstring(data)
    except ET.ParseError as error:
        problems.append(make_problem("error", "xml-invalid", name, f"{name} is not well-formed XML: {error}", "Rebuild the deck; do not hand-edit malformed XML."))
        return None


def rels_path_for(source_part):
    if not source_part:
        return "_rels/.rels"
    folder, filename = posixpath.split(source_part)
    return posixpath.join(folder, "_rels", filename + ".rels")


def source_for_rels(rels_name):
    if rels_name == "_rels/.rels":
        return ""
    folder, filename = posixpath.split(rels_name)
    if not folder.endswith("_rels"):
        return None
    parent = posixpath.dirname(folder)
    return posixpath.join(parent, filename[:-5]) if filename.endswith(".rels") else None


def resolve_target(source_part, target):
    target = target.replace("\\", "/")
    if target.startswith("/"):
        return posixpath.normpath(target.lstrip("/"))
    base = posixpath.dirname(source_part) if source_part else ""
    return posixpath.normpath(posixpath.join(base, target))


def parse_rels(zf, rels_name, problems):
    if rels_name not in zf.namelist():
        return {}
    root = parse_xml_part(zf, rels_name, problems)
    if root is None:
        return {}
    rels = {}
    for rel in root:
        if local(rel.tag) != "Relationship":
            continue
        rid = rel.attrib.get("Id")
        target = rel.attrib.get("Target", "")
        if not rid:
            problems.append(make_problem("error", "rel-missing-id", rels_name, "Relationship without an Id attribute.", "Give every relationship a unique Id."))
            continue
        rels[rid] = {"target": target, "mode": rel.attrib.get("TargetMode", ""), "type": rel.attrib.get("Type", "")}
    return rels


def parse_content_types(zf, problems):
    root = parse_xml_part(zf, "[Content_Types].xml", problems)
    defaults = {}
    overrides = {}
    if root is None:
        return defaults, overrides
    for child in root:
        name = local(child.tag)
        if name == "Default":
            ext = (child.attrib.get("Extension") or "").lower()
            if ext:
                defaults[ext] = child.attrib.get("ContentType", "")
        elif name == "Override":
            part_name = child.attrib.get("PartName", "")
            if part_name:
                overrides[posixpath.normpath(part_name.lstrip("/"))] = child.attrib.get("ContentType", "")
    return defaults, overrides


def analyze(path):
    problems = []
    stats = {"path": os.path.abspath(path), "slides": 0, "shapes": 0, "words": 0, "charts": 0, "has_notes": False, "python_pptx": "not run"}

    if not os.path.exists(path):
        problems.append(make_problem("error", "file-missing", "", f"File not found: {path}", "Generate the deck before validating."))
        return problems, stats

    try:
        zf = zipfile.ZipFile(path, "r")
    except zipfile.BadZipFile as error:
        problems.append(make_problem("error", "not-zip", "", f"Not a readable .pptx ZIP archive: {error}", "Rebuild with pptxgenjs/python-pptx; do not rename another format."))
        return problems, stats

    with zf:
        names = set(zf.namelist())
        stats["size_bytes"] = os.path.getsize(path)

        bad = zf.testzip()
        if bad:
            problems.append(make_problem("error", "zip-corrupt", bad, f"Corrupt ZIP entry: {bad}", "Rebuild the archive."))

        for required in ("[Content_Types].xml", "_rels/.rels", "ppt/presentation.xml"):
            if required not in names:
                problems.append(make_problem("error", "part-missing", required, f"Required part {required} is missing.", "Rebuild the deck with a real PPTX generator."))

        defaults, overrides = parse_content_types(zf, problems)

        # Content types for every part.
        for name in sorted(names):
            if name.endswith("/") or name == "[Content_Types].xml":
                continue
            ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
            if name not in overrides and ext not in defaults:
                problems.append(make_problem("error", "content-type-missing", name, f"Part {name} has no content type declaration.", f'Add a Default or Override for "{ext or name}" in [Content_Types].xml.'))
        for part_name in sorted(overrides):
            if part_name not in names:
                problems.append(make_problem("warning", "content-type-orphan", part_name, f"[Content_Types].xml declares missing part /{part_name}.", "Remove the stale Override (clean.py does this for removed slides)."))

        # Relationships: every internal target exists.
        rel_cache = {}
        for name in sorted(names):
            if not name.endswith(".rels"):
                continue
            source = source_for_rels(name)
            rels = parse_rels(zf, name, problems)
            rel_cache[name] = rels
            if source and source not in names:
                problems.append(make_problem("warning", "rel-orphan-source", name, f"{name} belongs to missing part {source}.", "Delete the orphan .rels file."))
            for rid, rel in rels.items():
                if rel["mode"].lower() == "external":
                    continue
                resolved = resolve_target(source or "", rel["target"])
                if resolved not in names:
                    problems.append(make_problem("error", "rel-broken", name, f"Relationship {rid} points to missing part {resolved}.", "Restore the target part or remove the relationship/shape that uses it."))

        # Presentation slide list.
        pres = parse_xml_part(zf, "ppt/presentation.xml", problems)
        pres_rels = rel_cache.get("ppt/_rels/presentation.xml.rels", {})
        slide_parts_in_order = []
        slide_size = (9144000, 6858000)
        if pres is not None:
            for sld_sz in pres.iter(q(NS_P, "sldSz")):
                try:
                    slide_size = (int(sld_sz.attrib.get("cx", slide_size[0])), int(sld_sz.attrib.get("cy", slide_size[1])))
                except ValueError:
                    pass
            sld_id_lst = pres.find(f"{q(NS_P, 'sldIdLst')}")
            if sld_id_lst is None:
                problems.append(make_problem("error", "no-slides", "ppt/presentation.xml", "Presentation has no <p:sldIdLst> (no slides).", "Add at least one slide."))
            else:
                seen_ids, seen_targets = set(), set()
                for sld_id in sld_id_lst:
                    if local(sld_id.tag) != "sldId":
                        continue
                    sid = sld_id.attrib.get("id", "")
                    rid = sld_id.attrib.get(q(NS_R, "id"), "")
                    if sid in seen_ids:
                        problems.append(make_problem("error", "duplicate-slide-id", "ppt/presentation.xml", f"Duplicate slide id {sid} in sldIdLst.", "Give each slide a unique numeric id."))
                    seen_ids.add(sid)
                    rel = pres_rels.get(rid)
                    if not rel:
                        problems.append(make_problem("error", "slide-rel-missing", "ppt/presentation.xml", f"Slide id {sid} references undeclared relationship {rid}.", "Restore the relationship in ppt/_rels/presentation.xml.rels."))
                        continue
                    target_part = resolve_target("ppt/presentation.xml", rel["target"])
                    if target_part not in names:
                        problems.append(make_problem("error", "slide-part-missing", "ppt/presentation.xml", f"Slide id {sid} points to missing part {target_part}.", "Restore the slide part or remove this sldId entry."))
                        continue
                    if target_part in seen_targets:
                        problems.append(make_problem("error", "duplicate-slide-target", "ppt/presentation.xml", f"Slide part {target_part} is referenced more than once in sldIdLst.", "Each sldId must point to its own slide part."))
                    seen_targets.add(target_part)
                    slide_parts_in_order.append(target_part)
            # Orphan slide parts on disk.
            disk_slides = sorted(n for n in names if re.match(r"^ppt/slides/slide\d+\.xml$", n))
            referenced = set(slide_parts_in_order)
            for slide_part in disk_slides:
                if slide_part not in referenced:
                    problems.append(make_problem("warning", "orphan-slide", slide_part, f"{slide_part} exists on disk but is not in <p:sldIdLst>.", "Run slide_tools.py clean to remove unreferenced slides (after finalizing sldIdLst)."))
        stats["slides"] = len(slide_parts_in_order)

        # Slide-level checks.
        all_text_words = 0
        for index, slide_part in enumerate(slide_parts_in_order, start=1):
            root = parse_xml_part(zf, slide_part, problems)
            if root is None:
                continue
            # Duplicate shape ids.
            c_nv_ids = []
            for c_nv_pr in root.iter(q(NS_P, "cNvPr")):
                c_nv_ids.append(c_nv_pr.attrib.get("id", ""))
            dupes = sorted({value for value in c_nv_ids if c_nv_ids.count(value) > 1})
            for dupe in dupes:
                problems.append(make_problem("error", "duplicate-shape-id", slide_part, f"Slide {index}: shape id {dupe} is used by more than one shape.", "Assign every shape a unique cNvPr id (python-pptx/pptxgenjs do this automatically)."))

            # Geometry (top-level shapes; groups are intentionally skipped).
            sp_tree = root.find(f".//{q(NS_P, 'spTree')}")
            if sp_tree is not None:
                cx_slide, cy_slide = slide_size
                for shape in list(sp_tree):
                    kind = local(shape.tag)
                    if kind not in ("sp", "pic", "graphicFrame", "cxnSp"):
                        continue
                    stats["shapes"] += 1
                    xfrm = shape.find(f".//{q(NS_A, 'xfrm')}")
                    if xfrm is None:
                        xfrm = shape.find(f".//{q(NS_P, 'xfrm')}")
                    if xfrm is None:
                        continue
                    off = xfrm.find(q(NS_A, "off"))
                    ext = xfrm.find(q(NS_A, "ext"))
                    if off is None or ext is None:
                        continue
                    try:
                        x, y = int(off.attrib.get("x", "0")), int(off.attrib.get("y", "0"))
                        cx, cy = int(ext.attrib.get("cx", "0")), int(ext.attrib.get("cy", "0"))
                    except ValueError:
                        continue
                    name_el = shape.find(f".//{q(NS_P, 'cNvPr')}")
                    shape_name = name_el.attrib.get("name", kind) if name_el is not None else kind
                    overflow = {
                        "left": -x,
                        "top": -y,
                        "right": x + cx - cx_slide,
                        "bottom": y + cy - cy_slide,
                    }
                    worst_side, worst = max(overflow.items(), key=lambda item: item[1])
                    if worst > BOUNDS_TOLERANCE_EMU:
                        problems.append(make_problem(
                            "error",
                            "shape-out-of-bounds",
                            slide_part,
                            f'Slide {index}: "{shape_name}" extends {worst / EMU_PER_INCH:.2f}" past the {worst_side} edge of the slide.',
                            "Move or resize the shape so it stays inside the canvas (allow only tiny intentional bleed).",
                        ))

            # Text: words, placeholders, markdown leaks.
            paragraphs = []
            for para in root.iter(q(NS_A, "p")):
                text = "".join((node.text or "") for node in para.iter(q(NS_A, "t"))).strip()
                if text:
                    paragraphs.append(text)
            slide_text = "\n".join(paragraphs)
            slide_words = len(re.findall(r"[A-Za-z0-9\u4e00-\u9fff]+", slide_text))
            all_text_words += slide_words
            for para in paragraphs:
                match = PLACEHOLDER_RE.search(para)
                if match:
                    problems.append(make_problem(
                        "error",
                        "placeholder-text",
                        slide_part,
                        f'Slide {index}: leftover placeholder text "{match.group(0)}" in "{para[:80]}".',
                        "Replace placeholder copy with real content.",
                    ))
                leak = MARKDOWN_LEAK_RE.search(para)
                if leak:
                    problems.append(make_problem(
                        "error",
                        "markdown-leak",
                        slide_part,
                        f'Slide {index}: raw Markdown syntax "{leak.group(0)}" is rendered literally in "{para[:80]}".',
                        "Use rich-text runs (bold/italic/font options) instead of Markdown characters.",
                    ))

            # Notes presence.
            slide_rels = rel_cache.get(rels_path_for(slide_part), {})
            if any(rel["type"].endswith("/notesSlide") for rel in slide_rels.values()):
                stats["has_notes"] = True
        stats["words"] = all_text_words

        # Chart checks (PowerPoint-only rejection faults).
        for name in sorted(names):
            if not re.match(r"^ppt/charts/chart\d+\.xml$", name):
                continue
            root = parse_xml_part(zf, name, problems)
            if root is None:
                continue
            stats["charts"] += 1
            bar_charts = list(root.iter(q(NS_C, "barChart")))
            for bar_chart in bar_charts:
                grouping_el = bar_chart.find(q(NS_C, "barGrouping"))
                if grouping_el is None:
                    grouping_el = bar_chart.find(q(NS_C, "grouping"))
                grouping = grouping_el.attrib.get("val", "") if grouping_el is not None else ""
                if grouping in ("stacked", "percentStacked"):
                    flagged = False
                    for pos in bar_chart.iter(q(NS_C, "dLblPos")):
                        if pos.attrib.get("val") == "outEnd" and not flagged:
                            flagged = True
                            problems.append(make_problem(
                                "error",
                                "chart-stacked-outend",
                                name,
                                f'{name}: {grouping} bar chart uses data-label position "outEnd" — PowerPoint rejects this and repairs/drops the chart.',
                                "Use ctr/inEnd/inBase for stacked charts, or highlight a point with per-point chartColors on a clustered chart.",
                            ))
            declared_axes = set()
            for axis_tag in ("valAx", "catAx", "dateAx", "serAx"):
                for axis in root.iter(q(NS_C, axis_tag)):
                    ax_id = axis.find(q(NS_C, "axId"))
                    if ax_id is not None and ax_id.attrib.get("val"):
                        declared_axes.add(ax_id.attrib["val"])
            referenced_axes = set()
            for ref_tag in ("valAxId", "catAxId", "dateAxId", "serAxId"):
                for ref in root.iter(q(NS_C, ref_tag)):
                    if ref.attrib.get("val"):
                        referenced_axes.add(ref.attrib["val"])
            for axis_id in sorted(referenced_axes - declared_axes):
                problems.append(make_problem(
                    "error",
                    "chart-undeclared-axis",
                    name,
                    f"{name}: chart references axis id {axis_id} but never declares it (combo/secondary-axis chart). PowerPoint discards the chart.",
                    "Declare both valAxes and catAxes arrays (two entries each) for combo charts with a secondary axis.",
                ))

    # Optional python-pptx object-model check + heuristic text-fit warnings.
    try:
        from pptx import Presentation  # type: ignore
        from pptx.util import Emu  # type: ignore
    except Exception:
        stats["python_pptx"] = "unavailable (pip install python-pptx for an extra open-check + text-fit estimate)"
    else:
        try:
            prs = Presentation(path)
            stats["python_pptx"] = "opened"
            stats["slides"] = len(prs.slides)

            def walk(shapes):
                for shape in shapes:
                    yield shape
                    if shape.shape_type == 6:  # GROUP
                        yield from walk(shape.shapes)

            for index, slide in enumerate(prs.slides, start=1):
                for shape in walk(slide.shapes):
                    if not getattr(shape, "has_text_frame", False):
                        continue
                    text = shape.text_frame.text.strip()
                    if not text or shape.width is None or shape.height is None:
                        continue
                    width_in = shape.width / EMU_PER_INCH
                    height_in = shape.height / EMU_PER_INCH
                    if width_in <= 0.05 or height_in <= 0.05:
                        continue
                    sizes = []
                    for para in shape.text_frame.paragraphs:
                        for run in para.runs:
                            if run.font.size is not None:
                                sizes.append(run.font.size.pt)
                    font_pt = max(sizes) if sizes else 18.0
                    if font_pt <= 0:
                        font_pt = 18.0
                    usable_w_pt = max(18.0, width_in * 72.0 - 14.4)
                    usable_h_in = max(0.1, height_in - 0.1)
                    total_lines = 0
                    for para in shape.text_frame.paragraphs:
                        p_text = para.text or ""
                        # CJK glyphs are full-width: count them as ~2 latin chars.
                        cjk = len(re.findall(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]", p_text))
                        weighted_len = len(p_text) + cjk
                        chars_per_line = max(1, int(usable_w_pt / (font_pt * 0.52)))
                        total_lines += max(1, math.ceil(max(1, weighted_len) / chars_per_line))
                    needed_in = total_lines * font_pt * 1.18 / 72.0 + 0.08
                    if needed_in > usable_h_in + 0.12 and len(text) > 25:
                        preview = text.replace("\n", " ")[:70]
                        problems.append(make_problem(
                            "warning",
                            "text-overflow-estimate",
                            f"slide {index}",
                            f'Slide {index}: text in "{shape.name}" ({font_pt:g}pt, {width_in:.2f}x{height_in:.2f}in) may need ~{needed_in:.2f}in of height — "{preview}"',
                            "Shorten the text, split the slide, widen/enlarge the box, or reduce the font slightly, then re-check with the rendered preview.",
                        ))
        except Exception as error:  # noqa: BLE001
            stats["python_pptx"] = f"open failed: {error}"
            problems.append(make_problem("error", "python-pptx-open", "", f"python-pptx could not open the deck: {error}", "Fix the structural faults above (or rebuild with pptxgenjs/python-pptx)."))

    return problems, stats


def main():
    parser = argparse.ArgumentParser(description="Validate a PowerPoint .pptx/.potx deck.")
    parser.add_argument("deck", help="Path to the .pptx/.potx file")
    parser.add_argument("--original", help="Template/source deck to baseline inherited problems against")
    parser.add_argument("--json", action="store_true", help="Emit JSON instead of text")
    args = parser.parse_args()

    problems, stats = analyze(args.deck)
    suppressed = 0
    if args.original:
        original_problems, _ = analyze(args.original)
        baseline = {problem_signature(p) for p in original_problems}
        kept = []
        for problem in problems:
            if problem_signature(problem) in baseline:
                suppressed += 1
            else:
                kept.append(problem)
        problems = kept

    errors = [p for p in problems if p["severity"] == "error"]
    warnings = [p for p in problems if p["severity"] == "warning"]

    if args.json:
        print(json.dumps({
            "deck": stats["path"],
            "stats": stats,
            "errors": errors,
            "warnings": warnings,
            "suppressed": suppressed,
            "ok": len(errors) == 0,
        }, indent=2))
    else:
        print(f"Validating {args.deck}")
        if errors:
            print(f"\nErrors ({len(errors)}):")
            for problem in errors:
                where = f" [{problem['part']}]" if problem["part"] else ""
                print(f"  ERROR {problem['code']}{where}: {problem['message']}")
                if problem["fix"]:
                    print(f"        Fix: {problem['fix']}")
        if warnings:
            print(f"\nWarnings ({len(warnings)}):")
            for problem in warnings:
                where = f" [{problem['part']}]" if problem["part"] else ""
                print(f"  warn  {problem['code']}{where}: {problem['message']}")
                if problem["fix"]:
                    print(f"        Fix: {problem['fix']}")
        if suppressed:
            print(f"\n({suppressed} template-inherited problem(s) suppressed via --original)")
        if not errors and not warnings:
            print("\nNo problems found.")
        print(
            f"\nSummary: {stats.get('slides', 0)} slides, {stats.get('shapes', 0)} shapes, "
            f"~{stats.get('words', 0)} words, {stats.get('charts', 0)} chart(s); "
            f"python-pptx: {stats.get('python_pptx')}; "
            f"{len(errors)} error(s), {len(warnings)} warning(s)."
        )
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
