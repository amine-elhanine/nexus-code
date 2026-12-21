#!/usr/bin/env python3
"""Render a .pptx to per-slide images (and optional contact-sheet grids).

Pipeline:
  1. PowerPoint on Windows (COM automation) when available, else
     LibreOffice (`soffice --headless --convert-to pdf`) + Poppler `pdftoppm`.
  2. Optional 4x3 labelled contact-sheet grids via Pillow (pip install pillow).

Nexus Home/Code already ship `inspect_artifact(file_path, render_preview=true)`
which does this automatically and writes grids under `.nexus/previews/` — use
that inside Nexus first. This script is the standalone fallback for Code-mode
workflows, headless runs, or when you want full-resolution slide images.

Usage:
  python render.py deck.pptx --out _pptx_preview [--dpi 150] [--no-grid]

Prints one absolute image path per line (grids first when Pillow is present).
Exit code 0 when at least one slide image was produced, 1 otherwise.
"""

import argparse
import glob
import os
import shutil
import subprocess
import sys
import tempfile


def die(message):
    print(f"error: {message}", file=sys.stderr)
    sys.exit(1)


def find_soffice(explicit=None):
    candidates = []
    if explicit:
        candidates.append(explicit)
    env = os.environ.get("SOFFICE_BIN")
    if env:
        candidates.append(env)
    for name in ("soffice", "libreoffice"):
        found = shutil.which(name)
        if found:
            candidates.append(found)
    if sys.platform == "darwin":
        candidates.append("/Applications/LibreOffice.app/Contents/MacOS/soffice")
    if sys.platform.startswith("win"):
        for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")):
            if base:
                candidates.append(os.path.join(base, "LibreOffice", "program", "soffice.exe"))
    candidates.extend(sorted(glob.glob("/opt/libreoffice*/program/soffice")))
    candidates.extend(["/usr/bin/soffice", "/usr/local/bin/soffice", "/snap/bin/libreoffice"])
    for candidate in candidates:
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def find_pdftoppm():
    found = shutil.which("pdftoppm")
    if found:
        return found
    if sys.platform.startswith("win"):
        # Poppler ships pdftoppm(.exe) inside a bin/ folder; look beside common roots.
        for base in (os.environ.get("ProgramFiles"), os.environ.get("LOCALAPPDATA"), "C:\\"):
            for pattern in ("poppler*/Library/bin/pdftoppm.exe", "poppler*/bin/pdftoppm.exe", "Program Files/poppler*/bin/pdftoppm.exe"):
                matches = glob.glob(os.path.join(base, pattern))
                if matches:
                    return matches[0]
    return None


def render_with_soffice(pptx, tmp_dir, dpi, soffice, pdftoppm):
    cmd = [soffice, "--headless", "--convert-to", "pdf", "--outdir", tmp_dir, pptx]
    try:
        subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
    except subprocess.TimeoutExpired:
        die("LibreOffice conversion timed out after 120s (try adding --env:UserInstallation=file:///tmp/lo_profile via SOFFICE_BIN wrapper or close other LibreOffice windows).")
    except subprocess.CalledProcessError as error:
        detail = (error.stderr or b"").decode("utf-8", "replace").strip()
        die(f"LibreOffice conversion failed: {detail[:400]}")
    pdfs = [f for f in os.listdir(tmp_dir) if f.lower().endswith(".pdf")]
    if not pdfs:
        die("LibreOffice did not produce a PDF (deck may be corrupted — run validate.py first).")
    pdf_path = os.path.join(tmp_dir, pdfs[0])
    base = os.path.join(tmp_dir, "slide")
    try:
        subprocess.run([pdftoppm, "-jpeg", "-r", str(dpi), pdf_path, base], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180)
    except subprocess.TimeoutExpired:
        die("pdftoppm timed out rendering slides.")
    except subprocess.CalledProcessError as error:
        detail = (error.stderr or b"").decode("utf-8", "replace").strip()
        die(f"pdftoppm failed: {detail[:400]}")
    return sorted(glob.glob(os.path.join(tmp_dir, "slide-*.jpg")) + glob.glob(os.path.join(tmp_dir, "slide-*.jpeg")))


def render_with_powerpoint(pptx, out_dir):
    if not sys.platform.startswith("win"):
        return []
    ps1_path = os.path.join(out_dir, "export.ps1")
    ps1 = "\r\n".join([
        "param([string]$Src, [string]$Out)",
        "$ErrorActionPreference = 'Stop'",
        "$app = $null; $pres = $null",
        "try {",
        "  $app = New-Object -ComObject PowerPoint.Application",
        "  $pres = $app.Presentations.Open($Src, $true, $false, $false)",
        "  $i = 1",
        "  foreach ($slide in $pres.Slides) {",
        "    $f = Join-Path $Out ('slide-{0:d3}.png' -f $i)",
        "    $slide.Export($f, 'PNG', 1280, 720)",
        "    $i++",
        "    if ($i -gt 60) { break }",
        "  }",
        "} finally {",
        "  if ($pres -ne $null) { try { $pres.Close() } catch {} }",
        "  if ($app -ne $null) { try { $app.Quit() } catch {} }",
        "}",
    ])
    with open(ps1_path, "w", encoding="utf-8") as handle:
        handle.write(ps1)
    try:
        subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1_path, "-Src", os.path.abspath(pptx), "-Out", out_dir],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=120,
        )
    except Exception:
        return []
    finally:
        try:
            os.remove(ps1_path)
        except OSError:
            pass
    return sorted(glob.glob(os.path.join(out_dir, "slide-*.png")))


def make_grids(image_paths, out_dir, cols=4, rows=3, cell_w=480):
    try:
        from PIL import Image, ImageDraw, ImageFont  # type: ignore
    except Exception:
        print("note: Pillow not installed — skipped contact-sheet grids (individual slides above). pip install pillow to enable grids.", file=sys.stderr)
        return []
    if not image_paths:
        return []
    try:
        font = ImageFont.truetype("arial.ttf", 16)
    except Exception:
        font = ImageFont.load_default()
    cell_h = int(cell_w * 9 / 16)
    pad, label_h = 14, 24
    per_sheet = cols * rows
    grids = []
    for sheet_index in range(0, len(image_paths), per_sheet):
        chunk = image_paths[sheet_index:sheet_index + per_sheet]
        sheet_w = cols * cell_w + (cols + 1) * pad
        rows_used = (len(chunk) + cols - 1) // cols
        sheet_h = rows_used * (cell_h + label_h) + (rows_used + 1) * pad
        sheet = Image.new("RGB", (sheet_w, sheet_h), (17, 19, 24))
        draw = ImageDraw.Draw(sheet)
        for slot, path in enumerate(chunk):
            number = sheet_index + slot + 1
            col, row = slot % cols, slot // cols
            x = pad + col * (cell_w + pad)
            y = pad + row * (cell_h + label_h + pad)
            try:
                with Image.open(path) as img:
                    img = img.convert("RGB")
                    img.thumbnail((cell_w, cell_h))
                    offset_x = x + (cell_w - img.width) // 2
                    offset_y = y + label_h + (cell_h - img.height) // 2
                    sheet.paste(img, (offset_x, offset_y))
            except Exception as error:  # noqa: BLE001
                draw.text((x + 4, y + label_h + 4), f"Slide {number}: {error}", fill=(240, 160, 160), font=font)
            draw.text((x + 4, y + 2), f"Slide {number}", fill=(205, 212, 224), font=font)
        grid_path = os.path.join(out_dir, f"grid-{sheet_index // per_sheet + 1}.jpg")
        sheet.save(grid_path, "JPEG", quality=85)
        grids.append(grid_path)
    return grids


def main():
    parser = argparse.ArgumentParser(description="Render a .pptx to per-slide images and contact-sheet grids.")
    parser.add_argument("deck")
    parser.add_argument("--out", help="Output directory (default: <deck-dir>/_pptx_preview)")
    parser.add_argument("--dpi", type=int, default=150, help="Slide raster DPI for the LibreOffice path (default 150)")
    parser.add_argument("--no-grid", action="store_true", help="Skip stacking slides into numbered 4x3 grids")
    parser.add_argument("--soffice", help="Explicit path to soffice/libreoffice")
    args = parser.parse_args()

    deck = os.path.abspath(args.deck)
    if not os.path.isfile(deck):
        die(f"file not found: {args.deck}")
    out_dir = os.path.abspath(args.out or os.path.join(os.path.dirname(deck), "_pptx_preview"))
    os.makedirs(out_dir, exist_ok=True)
    for old in glob.glob(os.path.join(out_dir, "slide-*")) + glob.glob(os.path.join(out_dir, "grid-*")):
        try:
            os.remove(old)
        except OSError:
            pass

    slide_files = []
    with tempfile.TemporaryDirectory(prefix="pptx_render_") as tmp:
        soffice = find_soffice(args.soffice)
        if soffice:
            pdftoppm = find_pdftoppm()
            if not pdftoppm:
                die("LibreOffice is installed but Poppler's pdftoppm was not found. Install poppler-utils / Poppler for Windows and add its bin/ folder to PATH (or use Nexus inspect_artifact with render_preview=true).")
            rendered = render_with_soffice(deck, tmp, args.dpi, soffice, pdftoppm)
            for index, source in enumerate(rendered, start=1):
                dest = os.path.join(out_dir, f"slide-{index:03d}{os.path.splitext(source)[1].lower()}")
                shutil.copyfile(source, dest)
                slide_files.append(dest)
        else:
            slide_files = render_with_powerpoint(deck, out_dir)

    if not slide_files:
        die(
            "No renderer available: neither LibreOffice (`soffice`) nor Windows PowerPoint COM produced slide images.\n"
            "  - In Nexus Home/Code: call inspect_artifact(file_path, render_preview=true) — it uses PowerPoint COM on Windows "
            "or LibreOffice+pdftoppm, and stitches .nexus/previews/ contact sheets automatically.\n"
            "  - Standalone: install LibreOffice (large download, e.g. https://www.libreoffice.org/download/ or winget/brew/apt) "
            "and Poppler (pdftoppm), make sure `soffice` and `pdftoppm` are on PATH, then re-run."
        )

    grids = [] if args.no_grid else make_grids(slide_files, out_dir)
    for path in grids + slide_files:
        print(os.path.abspath(path))
    if grids:
        print(f"note: {len(slide_files)} slide(s) rendered into {len(grids)} contact-sheet grid(s).", file=sys.stderr)


if __name__ == "__main__":
    main()
