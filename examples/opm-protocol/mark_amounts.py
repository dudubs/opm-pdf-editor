"""Mark x-amount areas in a PDF, or read back the prices the editor saved.

  python mark_amounts.py mark in.pdf out.pdf        # area list is built below (edit AREAS)
  python mark_amounts.py read saved.pdf
"""
import json
import sys

from pypdf import PdfReader, PdfWriter

# rect = [x1, y1, x2, y2] in PDF points, origin bottom-left (same as reportlab).
AREAS = [
    {"id": "a1", "kind": "x-amount-price", "page": 0, "rect": [412, 530, 440, 544], "data": {"amount": 12}},
]


def mark(src: str, dst: str) -> None:
    writer = PdfWriter(clone_from=PdfReader(src))
    writer.add_metadata({"/OPM": json.dumps({"v": 1, "areas": AREAS}, ensure_ascii=False)})
    with open(dst, "wb") as f:
        writer.write(f)


def read(path: str) -> None:
    opm = json.loads(PdfReader(path).metadata["/OPM"])
    for a in opm["areas"]:
        print(a["id"], a["kind"], a.get("result"))


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "mark" and len(sys.argv) == 4:
        mark(sys.argv[2], sys.argv[3])
    elif cmd == "read" and len(sys.argv) == 3:
        read(sys.argv[2])
    else:
        sys.exit(__doc__)
