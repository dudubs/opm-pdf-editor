# OPM PDF protocol

A PDF producer tells the OPM editor which parts of a page are features by storing one JSON text in the
document **Info dictionary**, key `/OPM`. Other viewers ignore it; the file looks the same everywhere.

## v1

```json
{
  "v": 1,
  "areas": [
    { "id": "a1", "kind": "x-amount-price", "page": 0,
      "rect": [412, 530, 440, 544],
      "data": { "amount": 12, "text": "x12" },
      "result": { "mode": "unit", "price": 12.5 } }
  ]
}
```

| Field | Meaning |
|---|---|
| `v` | Protocol version. The editor ignores `/OPM` if `v` is missing or newer than it knows. |
| `areas[].id` | Unique string chosen by the producer. Links results to areas. |
| `areas[].kind` | The feature. Unknown kinds are ignored but kept when the editor saves. |
| `areas[].page` | 0-based page index. |
| `areas[].rect` | `[x1, y1, x2, y2]` in PDF points, origin bottom-left, the page's own unrotated space (what ReportLab uses). CropBox offsets are not handled in v1. |
| `areas[].data` | Whatever the kind needs. |
| `areas[].result` | Written **by the editor on save**, never by the producer. Removed when the user deletes the answer. |

The editor keeps everything else you write (unknown fields, unknown kinds, top-level keys).

### Kind `x-amount-price`

The user taps the area; the editor asks for a price and puts a text stamp next to it. Re-tapping the area or the stamp
edits it again.

- `data.amount`: number, e.g. `12`. `data.text`: label shown in the form (default `"x" + amount`).
- `result`: `{ "mode": "unit" | "all", "price": number }` (`unit` = per piece, `all` = for the whole amount).

### Relation to the old text search

The editor can also find amounts like `x12` by searching the page text. That search is switched off for a file only
when its `/OPM` has at least one `x-amount-price` area. Files without `/OPM`, or with other kinds only, behave as before.

## Reserved for v2 (not implemented)

Top-level `apps` (HTML files embedded in the PDF) and per-area `handler` (`"app:<name>"`). A v1 editor ignores both
and keeps them when saving.

## Python

See `examples/opm-protocol/mark_amounts.py` (needs `pip install pypdf`).
