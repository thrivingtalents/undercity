#!/usr/bin/env python3
"""
HAVEN-9 — page check for the twelve-page visual binders in "NEW BINDER/".

Exports every binder to PDF with Word (hidden), then reads the PDF back with
PyMuPDF: each page title is the only text set at 18 pt, so the page it is
found on is the page it starts on. Any drift, or a total other than planned,
fails the run. With --png DIR it also writes one PNG per page there.

    python tools/kit/check_new_binder.py ["NEW BINDER"] [build/new_binder_pages.json] [--bw] [--png DIR]

The PDFs land in "<kit>/PDF/" and are print-ready in their own right.
"""
import json
import subprocess
import sys
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parents[2]
args = [a for a in sys.argv[1:]]
BW = "--bw" in args
PNG = None
if "--png" in args:
    i = args.index("--png")
    PNG = Path(args[i + 1])
    del args[i:i + 2]
args = [a for a in args if a != "--bw"]
KIT = ROOT / (args[0] if args else "NEW BINDER")
PLAN = ROOT / (args[1] if len(args) > 1 else ("build/new_binder_pages.bw.json" if BW else "build/new_binder_pages.json"))
SUFFIX = "_BW" if BW else ""
PDF_DIR = KIT / "PDF"
SECTORS = ["POW", "WTR", "MED", "TRN", "AGR", "COM"]
TITLE_PT = 18

EXPORT_PS = r"""
$ErrorActionPreference = "Stop"
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0   # a Word alert on a hidden window would hang the export
try {
  foreach ($code in @(%s)) {
    $src = "%s\HAVEN-9_Binder_$($code)%s.docx"
    if (-not (Test-Path -LiteralPath $src)) { continue }
    $doc = $word.Documents.Open($src, $false, $true)
    try { $doc.ExportAsFixedFormat("%s\HAVEN-9_Binder_$($code)%s.pdf", 17) } finally { $doc.Close($false) }
  }
} finally { $word.Quit() }
"""


def export_pdfs():
    PDF_DIR.mkdir(parents=True, exist_ok=True)
    for code in SECTORS:
        old = PDF_DIR / f"HAVEN-9_Binder_{code}{SUFFIX}.pdf"
        if old.exists():
            old.unlink()
    script = EXPORT_PS % (", ".join(f'"{c}"' for c in SECTORS), str(KIT), SUFFIX, str(PDF_DIR), SUFFIX)
    r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(f"check_new_binder: Word export failed\n{r.stderr}")


def title_pages(doc):
    found = {}
    for i, page in enumerate(doc, 1):
        for block in page.get_text("dict")["blocks"]:
            for ln in block.get("lines", []):
                text = "".join(s["text"] for s in ln["spans"] if abs(s["size"] - TITLE_PT) < 0.6).strip()
                if text:
                    found.setdefault(text, i)
    return found


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    plans = json.loads(PLAN.read_text(encoding="utf-8"))
    export_pdfs()
    bad = 0
    checked = 0
    for code in SECTORS:
        pdf = PDF_DIR / f"HAVEN-9_Binder_{code}{SUFFIX}.pdf"
        if code not in plans:
            continue
        if not pdf.exists():
            bad += 1
            print(f"{code}: Word produced no PDF  <-- MISSING")
            continue
        checked += 1
        doc = pymupdf.open(pdf)
        found = title_pages(doc)
        plan = plans[code]
        total = len(doc)
        flag = "" if total == plan[-1]["page"] else "  <-- TOTAL DRIFT"
        bad += bool(flag)
        print(f"{code}: {total} pages (planned {plan[-1]['page']}){flag}")
        for entry in plan:
            title = entry["title"]
            key = title if title in found else next((k for k in found if title.startswith(k[:18]) or k.startswith(title[:18])), None)
            page = found.get(key)
            mark = "  <-- NOT FOUND" if page is None else ("" if page == entry["page"] else f"  <-- DRIFT (planned {entry['page']})")
            bad += bool(mark)
            print(f"   p.{page if page else '?':>2}  {title}{mark}")
        if PNG:
            PNG.mkdir(parents=True, exist_ok=True)
            for i, page in enumerate(doc, 1):
                page.get_pixmap(dpi=70).save(PNG / f"{code}{SUFFIX}_{i:02d}.png")
    if not checked:
        sys.exit("PAGE CHECK FAILED: no binder was checked")
    if bad:
        sys.exit(f"PAGE CHECK FAILED: {bad} problem(s)")
    print("PAGE CHECK OK: every page starts where planned")


if __name__ == "__main__":
    main()
