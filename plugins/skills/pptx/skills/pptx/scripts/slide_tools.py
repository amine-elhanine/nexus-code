#!/usr/bin/env python3
"""PowerPoint package toolbox for Nexus skills (pure Python standard library).

Subcommands:
  extract <deck.pptx> [--json]
      Print slide order + text + speaker notes without extra dependencies.
  unpack <deck.pptx> <dir>
      Extract the OPC package into a directory for XML editing.
  pack <dir> <out.pptx>
      Zip an unpacked directory back into a valid .pptx ([Content_Types].xml first).
  duplicate-slide <unpacked_dir|deck.pptx> <slideN.xml> [--after slideN.xml] [-o out.pptx]
      Clone an existing slide with all package bookkeeping (rels, content types,
      sldIdLst presentation entry). When the target is a file, -o is required.
  clean <unpacked_dir>
      Delete parts that are no longer reachable from the presentation graph —
      orphan slides (removed from <p:sldIdLst>), their media/charts/notes, and
      stale relationships/content-type overrides. Run AFTER finalizing sldIdLst.

Note: duplicating a slide shares its relationship targets (charts, media,
notes) with the source slide — edit one chart's data and both change. For
new slides built from a template layout use python-pptx's
`prs.slides.add_slide(layout)`.
"""

import argparse
import json
import os
import posixpath
import re
import shutil
import sys
import tempfile
import zipfile
import xml.etree.ElementTree as ET

NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"
NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
SLIDE_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"
SLIDE_REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide"


def die(message, code=1):
    print(f"error: {message}", file=sys.stderr)
    sys.exit(code)


def rels_path_for(source_part):
    if not source_part:
        return "_rels/.rels"
    folder, filename = posixpath.split(source_part)
    return posixpath.join(folder, "_rels", filename + ".rels")


def source_for_rels(rels_name):
    if rels_name == "_rels/.rels":
        return ""
    folder, filename = posixpath.split(rels_name)
    if not folder.endswith("_rels") or not filename.endswith(".rels"):
        return None
    return posixpath.join(posixpath.dirname(folder), filename[:-5])


def resolve_target(source_part, target):
    target = target.replace("\\", "/")
    if target.startswith("/"):
        return posixpath.normpath(target.lstrip("/"))
    base = posixpath.dirname(source_part) if source_part else ""
    return posixpath.normpath(posixpath.join(base, target))


def parse_rels_file(path):
    """Return list of dicts {id, type, target, mode} from a .rels file."""
    if not os.path.exists(path):
        return []
    root = ET.parse(path).getroot()
    rels = []
    for rel in root:
        if rel.tag.split("}", 1)[-1] != "Relationship":
            continue
        rels.append({
            "id": rel.attrib.get("Id", ""),
            "type": rel.attrib.get("Type", ""),
            "target": rel.attrib.get("Target", ""),
            "mode": rel.attrib.get("TargetMode", ""),
        })
    return rels


def write_rels_file(path, rels):
    ET.register_namespace("", NS_REL)
    root = ET.Element(f"{{{NS_REL}}}Relationships")
    for rel in rels:
        el = ET.SubElement(root, f"{{{NS_REL}}}Relationship")
        el.set("Id", rel["id"])
        el.set("Type", rel["type"])
        el.set("Target", rel["target"])
        if rel.get("mode"):
            el.set("TargetMode", rel["mode"])
    os.makedirs(os.path.dirname(path), exist_ok=True)
    data = ET.tostring(root, encoding="UTF-8", xml_declaration=True)
    with open(path, "wb") as handle:
        handle.write(data)


def parse_content_types(path):
    tree = ET.parse(path)
    root = tree.getroot()
    defaults, overrides = {}, []
    for child in root:
        kind = child.tag.split("}", 1)[-1]
        if kind == "Default":
            defaults[child.attrib.get("Extension", "").lower()] = child.attrib.get("ContentType", "")
        elif kind == "Override":
            overrides.append((child.attrib.get("PartName", ""), child.attrib.get("ContentType", "")))
    return defaults, overrides


def write_content_types(path, defaults, overrides):
    ET.register_namespace("", NS_CT)
    root = ET.Element(f"{{{NS_CT}}}Types")
    for ext in sorted(defaults):
        el = ET.SubElement(root, f"{{{NS_CT}}}Default")
        el.set("Extension", ext)
        el.set("ContentType", defaults[ext])
    for part_name, content_type in overrides:
        el = ET.SubElement(root, f"{{{NS_CT}}}Override")
        el.set("PartName", part_name)
        el.set("ContentType", content_type)
    data = ET.tostring(root, encoding="UTF-8", xml_declaration=True)
    with open(path, "wb") as handle:
        handle.write(data)


def unpack_pptx(pptx_path, dest_dir):
    if not os.path.isfile(pptx_path):
        die(f"file not found: {pptx_path}")
    try:
        zf = zipfile.ZipFile(pptx_path, "r")
    except zipfile.BadZipFile as error:
        die(f"not a readable .pptx: {error}")
    with zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            name = info.filename.replace("\\", "/")
            if name.startswith("/") or ".." in name.split("/"):
                die(f"unsafe path in archive: {name}")
            target = os.path.join(dest_dir, *name.split("/"))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with zf.open(info, "r") as src, open(target, "wb") as out:
                shutil.copyfileobj(src, out)


def pack_dir(dir_path, out_path):
    if not os.path.isdir(dir_path):
        die(f"not a directory: {dir_path}")
    if not os.path.isfile(os.path.join(dir_path, "[Content_Types].xml")):
        die("directory is missing [Content_Types].xml — not an unpacked pptx")
    files = []
    for root, _dirs, names in os.walk(dir_path):
        for name in names:
            full = os.path.join(root, name)
            rel = os.path.relpath(full, dir_path).replace(os.sep, "/")
            files.append(rel)
    files.sort()
    if "[Content_Types].xml" in files:
        files.remove("[Content_Types].xml")
        files.insert(0, "[Content_Types].xml")
    out_dir = os.path.dirname(os.path.abspath(out_path))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    tmp_out = out_path + ".tmp"
    with zipfile.ZipFile(tmp_out, "w", zipfile.ZIP_DEFLATED) as zf:
        for rel in files:
            zf.write(os.path.join(dir_path, *rel.split("/")), rel)
    os.replace(tmp_out, out_path)


def slide_order(unpacked):
    """Return slide part paths (relative, posix) in presentation order."""
    pres_path = os.path.join(unpacked, "ppt", "presentation.xml")
    if not os.path.isfile(pres_path):
        die("missing ppt/presentation.xml")
    xml_text = open(pres_path, "r", encoding="utf-8").read()
    rels = {rel["id"]: rel for rel in parse_rels_file(os.path.join(unpacked, "ppt", "_rels", "presentation.xml.rels"))}
    order = []
    for match in re.finditer(r'<p:sldId\b[^>]*\br:id="([^"]+)"', xml_text):
        rel = rels.get(match.group(1))
        if rel:
            order.append(resolve_target("ppt/presentation.xml", rel["target"]))
    return order


def extract_text(deck_path, as_json=False):
    with tempfile.TemporaryDirectory(prefix="pptx_extract_") as tmp:
        unpack_pptx(deck_path, tmp)
        order = slide_order(tmp)
        slides = []
        for index, part in enumerate(order, start=1):
            part_path = os.path.join(tmp, *part.split("/"))
            if not os.path.isfile(part_path):
                continue
            try:
                root = ET.parse(part_path).getroot()
            except ET.ParseError as error:
                slides.append({"index": index, "part": part, "error": str(error), "paragraphs": [], "notes": []})
                continue
            paragraphs = []
            for para in root.iter(f"{{{NS_A}}}p"):
                text = "".join((node.text or "") for node in para.iter(f"{{{NS_A}}}t")).strip()
                if text:
                    paragraphs.append(text)
            notes = []
            for rel in parse_rels_file(os.path.join(tmp, *rels_path_for(part).split("/"))):
                if rel["type"].endswith("/notesSlide") and rel["mode"].lower() != "external":
                    notes_part = resolve_target(part, rel["target"])
                    notes_path = os.path.join(tmp, *notes_part.split("/"))
                    if os.path.isfile(notes_path):
                        try:
                            notes_root = ET.parse(notes_path).getroot()
                            for sp in notes_root.iter(f"{{{NS_P}}}sp"):
                                ph = sp.find(f".//{{{NS_P}}}ph")
                                if ph is not None and ph.attrib.get("type") not in (None, "body"):
                                    continue
                                for para in sp.iter(f"{{{NS_A}}}p"):
                                    text = "".join((node.text or "") for node in para.iter(f"{{{NS_A}}}t")).strip()
                                    if text:
                                        notes.append(text)
                        except ET.ParseError:
                            pass
            slides.append({"index": index, "part": part, "paragraphs": paragraphs, "notes": notes})
    if as_json:
        print(json.dumps(slides, indent=2, ensure_ascii=False))
        return
    for slide in slides:
        print(f"=== Slide {slide['index']} ===")
        if slide.get("error"):
            print(f"[XML parse error: {slide['error']}]")
        for para in slide["paragraphs"]:
            print(para)
        for note in slide.get("notes", []):
            print(f"[Notes] {note}")
    print(f"\n({len(slides)} slides)")


def next_rid(rels):
    highest = 0
    for rel in rels:
        match = re.match(r"rId(\d+)$", rel["id"])
        if match:
            highest = max(highest, int(match.group(1)))
    return f"rId{highest + 1}"


def duplicate_slide_in_dir(unpacked, source_name, after_name=None):
    slides_dir = os.path.join(unpacked, "ppt", "slides")
    if not os.path.isdir(slides_dir):
        die("missing ppt/slides directory")
    source_rel = source_name.replace("\\", "/").lstrip("/")
    if "/" not in source_rel:
        source_rel = f"ppt/slides/{source_rel}"
    if not source_rel.startswith("ppt/slides/"):
        die(f"source must be a slide (e.g. slide2.xml), got: {source_name}")
    source_base = posixpath.basename(source_rel)
    if not re.match(r"^slide\d+\.xml$", source_base):
        die(f"source must look like slideN.xml, got: {source_name}")
    source_path = os.path.join(unpacked, *source_rel.split("/"))
    if not os.path.isfile(source_path):
        die(f"source slide not found: {source_rel}")

    existing_numbers = []
    for name in os.listdir(slides_dir):
        match = re.match(r"^slide(\d+)\.xml$", name)
        if match:
            existing_numbers.append(int(match.group(1)))
    new_number = (max(existing_numbers) if existing_numbers else 0) + 1
    new_base = f"slide{new_number}.xml"
    new_rel = f"ppt/slides/{new_base}"
    new_path = os.path.join(unpacked, "ppt", "slides", new_base)
    shutil.copyfile(source_path, new_path)

    # Copy the slide's relationships verbatim (same rIds → shared targets).
    src_rels = os.path.join(unpacked, *rels_path_for(source_rel).split("/"))
    new_rels = os.path.join(unpacked, *rels_path_for(new_rel).split("/"))
    if os.path.isfile(src_rels):
        os.makedirs(os.path.dirname(new_rels), exist_ok=True)
        shutil.copyfile(src_rels, new_rels)

    # Register the new part in [Content_Types].xml.
    ct_path = os.path.join(unpacked, "[Content_Types].xml")
    defaults, overrides = parse_content_types(ct_path)
    part_name = "/" + new_rel
    if not any(p.lower() == part_name.lower() for p, _ in overrides):
        overrides.append((part_name, SLIDE_CONTENT_TYPE))
        write_content_types(ct_path, defaults, overrides)

    # Add a presentation relationship for the new slide.
    pres_rels_path = os.path.join(unpacked, "ppt", "_rels", "presentation.xml.rels")
    pres_rels = parse_rels_file(pres_rels_path)
    source_pr_rel = next((rel for rel in pres_rels if rel["type"] == SLIDE_REL_TYPE and resolve_target("ppt/presentation.xml", rel["target"]) == source_rel), None)
    if source_pr_rel is None:
        source_pr_rel = next((rel for rel in pres_rels if resolve_target("ppt/presentation.xml", rel["target"]) == source_rel), None)
    if source_pr_rel is None:
        die(f"presentation.xml.rels has no relationship to {source_rel} — cannot place the copy")
    new_rid = next_rid(pres_rels)
    pres_rels.append({"id": new_rid, "type": SLIDE_REL_TYPE, "target": f"slides/{new_base}", "mode": ""})
    write_rels_file(pres_rels_path, pres_rels)

    # Insert the new <p:sldId> entry right after the source (or --after) slide.
    after_rel = None
    if after_name:
        after_base = posixpath.basename(after_name.replace("\\", "/"))
        if not re.match(r"^slide\d+\.xml$", after_base):
            die(f"--after expects a slideN.xml value, got: {after_name}")
        after_rel = f"ppt/slides/{after_base}"
        if not os.path.isfile(os.path.join(unpacked, *after_rel.split("/"))):
            die(f"--after slide not found: {after_name}")
    anchor_rel = after_rel or source_rel
    anchor_rel_id = None
    for rel in parse_rels_file(pres_rels_path):
        if rel["type"] == SLIDE_REL_TYPE and resolve_target("ppt/presentation.xml", rel["target"]) == anchor_rel:
            anchor_rel_id = rel["id"]
            break
    if anchor_rel_id is None:
        anchor_rel_id = source_pr_rel["id"]

    pres_path = os.path.join(unpacked, "ppt", "presentation.xml")
    pres_text = open(pres_path, "r", encoding="utf-8").read()
    slide_ids = [int(value) for value in re.findall(r'<p:sldId\b[^>]*\bid="(\d+)"', pres_text)]
    new_slide_id = max(slide_ids + [255]) + 1
    entry = f'<p:sldId id="{new_slide_id}" r:id="{new_rid}"/>'
    empty_list = re.search(r"<p:sldIdLst\s*/>", pres_text)
    if empty_list:
        pres_text = pres_text[:empty_list.start()] + f"<p:sldIdLst>{entry}</p:sldIdLst>" + pres_text[empty_list.end():]
    else:
        lst = re.search(r"(<p:sldIdLst\b[^>]*>)(.*?)(</p:sldIdLst>)", pres_text, re.S)
        if not lst:
            die("presentation.xml has no <p:sldIdLst> to insert the slide into")
        inner = lst.group(2)
        anchor_pattern = re.compile(r'<p:sldId\b[^>]*\br:id="' + re.escape(anchor_rel_id) + r'"[^>]*/>')
        match = anchor_pattern.search(inner)
        if match:
            new_inner = inner[:match.end()] + entry + inner[match.end():]
        else:
            new_inner = inner + entry
        pres_text = pres_text[:lst.start()] + lst.group(1) + new_inner + lst.group(3) + pres_text[lst.end():]
    with open(pres_path, "w", encoding="utf-8", newline="") as handle:
        handle.write(pres_text)
    return new_rel, new_slide_id, new_rid


def duplicate_slide(target, source, after=None, out=None):
    if os.path.isdir(target):
        new_rel, new_id, new_rid = duplicate_slide_in_dir(target, source, after)
        print(f"Created {new_rel} (slide id {new_id}, relationship {new_rid}) from {posixpath.basename(source)}")
        return
    if not os.path.isfile(target):
        die(f"target not found: {target}")
    if not out:
        die("when duplicating inside a .pptx file you must pass -o <out.pptx> (never rewrite the input in place)")
    if os.path.abspath(out) == os.path.abspath(target):
        die("-o must differ from the input deck (work on a copy)")
    with tempfile.TemporaryDirectory(prefix="pptx_dup_") as tmp:
        unpack_dir = os.path.join(tmp, "unpacked")
        unpack_pptx(target, unpack_dir)
        new_rel, new_id, new_rid = duplicate_slide_in_dir(unpack_dir, source, after)
        pack_dir(unpack_dir, out)
        print(f"Created {new_rel} (slide id {new_id}, relationship {new_rid}) in {out}")


def clean_unpacked(unpacked):
    if not os.path.isdir(unpacked) or not os.path.isfile(os.path.join(unpacked, "[Content_Types].xml")):
        die("not an unpacked pptx directory")
    pres_path = os.path.join(unpacked, "ppt", "presentation.xml")
    pres_rels_path = os.path.join(unpacked, "ppt", "_rels", "presentation.xml.rels")
    if not os.path.isfile(pres_path):
        die("missing ppt/presentation.xml")
    pres_text = open(pres_path, "r", encoding="utf-8").read()
    referenced_rids = set(re.findall(r'<p:sldId\b[^>]*\br:id="([^"]+)"', pres_text))
    pres_rels = parse_rels_file(pres_rels_path)
    pruned = []
    removed_rels = []
    for rel in pres_rels:
        if rel["type"] == SLIDE_REL_TYPE and rel["id"] not in referenced_rids:
            removed_rels.append(rel["target"])
            continue
        pruned.append(rel)
    if removed_rels:
        write_rels_file(pres_rels_path, pruned)

    # Reachability BFS from package roots; slides only reachable through the
    # pruned presentation relationships (so removed slides + their assets die).
    reachable = {"[Content_Types].xml"}
    queue = []
    for rel in parse_rels_file(os.path.join(unpacked, "_rels", ".rels")):
        if rel["mode"].lower() == "external":
            continue
        target = resolve_target("", rel["target"])
        if target and target not in reachable:
            reachable.add(target)
            queue.append(target)
    reachable.add("_rels/.rels")

    def mark(part):
        if part and part not in reachable:
            reachable.add(part)
            queue.append(part)

    # presentation.xml is always kept and traversed (root rels normally point at it).
    mark("ppt/presentation.xml")
    while queue:
        part = queue.pop(0)
        rels_name = rels_path_for(part)
        if not os.path.isfile(os.path.join(unpacked, *rels_name.split("/"))):
            continue
        reachable.add(rels_name)
        for rel in parse_rels_file(os.path.join(unpacked, *rels_name.split("/"))):
            if rel["mode"].lower() == "external":
                continue
            target = resolve_target(part, rel["target"])
            if target and os.path.isfile(os.path.join(unpacked, *target.split("/"))):
                mark(target)

    all_files = []
    for root, _dirs, names in os.walk(unpacked):
        for name in names:
            full = os.path.join(root, name)
            rel = os.path.relpath(full, unpacked).replace(os.sep, "/")
            all_files.append(rel)
    removed = []
    for rel in sorted(all_files):
        if rel in reachable:
            continue
        try:
            os.remove(os.path.join(unpacked, *rel.split("/")))
            removed.append(rel)
        except OSError:
            pass
    # Prune .rels files that now belong to removed parts.
    for rel in sorted(removed):
        if rel.endswith(".rels"):
            continue
        rels_name = rels_path_for(rel)
        if rels_name in all_files and rels_name not in reachable and os.path.isfile(os.path.join(unpacked, *rels_name.split("/"))):
            os.remove(os.path.join(unpacked, *rels_name.split("/")))
            if rels_name not in removed:
                removed.append(rels_name)

    # Drop content-type overrides for removed (or already missing) parts.
    ct_path = os.path.join(unpacked, "[Content_Types].xml")
    defaults, overrides = parse_content_types(ct_path)
    removed_set = {name for name in removed}
    kept_overrides = [
        (p, t) for p, t in overrides
        if p.lstrip("/") not in removed_set and os.path.isfile(os.path.join(unpacked, *p.lstrip("/").split("/")))
    ]
    pruned_overrides = len(overrides) - len(kept_overrides)
    if len(kept_overrides) != len(overrides):
        write_content_types(ct_path, defaults, kept_overrides)

    if removed:
        print(f"Removed {len(removed)} orphaned part(s):")
        for name in sorted(removed):
            print(f"  - {name}")
    else:
        print("No orphaned parts to remove — package graph is already clean.")
    if removed_rels:
        print(f"Removed {len(removed_rels)} unreferenced slide relationship(s) from presentation.xml.rels.")
    if pruned_overrides:
        print(f"Pruned {pruned_overrides} stale content-type override(s).")


def main():
    parser = argparse.ArgumentParser(description="PowerPoint package toolbox (stdlib only).")
    sub = parser.add_subparsers(dest="command", required=True)

    p_extract = sub.add_parser("extract", help="Print slide text + notes in presentation order")
    p_extract.add_argument("deck")
    p_extract.add_argument("--json", action="store_true")

    p_unpack = sub.add_parser("unpack", help="Extract a .pptx into a directory")
    p_unpack.add_argument("deck")
    p_unpack.add_argument("dir")

    p_pack = sub.add_parser("pack", help="Zip an unpacked directory into a .pptx")
    p_pack.add_argument("dir")
    p_pack.add_argument("out")

    p_dup = sub.add_parser("duplicate-slide", help="Clone a slide with package bookkeeping")
    p_dup.add_argument("target", help="Unpacked directory or .pptx file")
    p_dup.add_argument("source", help="slideN.xml (or ppt/slides/slideN.xml)")
    p_dup.add_argument("--after", help="Insert the copy after this slideN.xml instead of after the source")
    p_dup.add_argument("-o", "--out", help="Output .pptx (required when target is a file)")

    p_clean = sub.add_parser("clean", help="Remove unreachable parts after editing sldIdLst")
    p_clean.add_argument("dir")

    args = parser.parse_args()
    if args.command == "extract":
        extract_text(args.deck, args.json)
    elif args.command == "unpack":
        if os.path.exists(args.dir) and os.listdir(args.dir):
            die(f"destination directory is not empty: {args.dir}")
        os.makedirs(args.dir, exist_ok=True)
        unpack_pptx(args.deck, args.dir)
        print(f"Unpacked {args.deck} → {args.dir}")
    elif args.command == "pack":
        pack_dir(args.dir, args.out)
        print(f"Packed {args.dir} → {args.out}")
    elif args.command == "duplicate-slide":
        duplicate_slide(args.target, args.source, args.after, args.out)
    elif args.command == "clean":
        clean_unpacked(args.dir)


if __name__ == "__main__":
    main()
