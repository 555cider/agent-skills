import base64
import mimetypes
import os
import re

RE_IMG = re.compile(r'^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)(?:\{width=(\d+)\})?\s*$')
NUM = r"(-?\d+(?:\.\d+)?)%"
RE_POS = re.compile(rf"^{NUM}\s+{NUM}(?:\s*(?:->|→)\s*{NUM}\s+{NUM})?$")
# Narrowest shot column on a desktop (981px window with a table of contents) and its marker size.
NARROW, BADGE = 330, 26


def natural_size(data, path):
    """Pixel size from the file header, or None."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24:
        return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return int.from_bytes(data[6:8], "little"), int.from_bytes(data[8:10], "little")
    if data[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < len(data) and data[i] == 0xFF:
            kind, size = data[i + 1], int.from_bytes(data[i + 2:i + 4], "big")
            if kind in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                return int.from_bytes(data[i + 7:i + 9], "big"), int.from_bytes(data[i + 5:i + 7], "big")
            i += 2 + size
        return None
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        chunk = data[12:16]
        if chunk == b"VP8X":
            return 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
        if chunk == b"VP8 ":
            return int.from_bytes(data[26:28], "little") & 0x3FFF, int.from_bytes(data[28:30], "little") & 0x3FFF
        if chunk == b"VP8L":
            b = int.from_bytes(data[21:25], "little")
            return (b & 0x3FFF) + 1, ((b >> 14) & 0x3FFF) + 1
        return None
    if path.lower().endswith(".svg"):
        m = re.search(rb"<svg\b[^>]*>", data)
        if not m:
            return None
        tag = m.group(0).decode("utf-8", "replace")
        num = lambda k: re.search(rf'\b{k}\s*=\s*["\']\s*([\d.]+)\s*(?:px)?\s*["\']', tag)
        w, h = num("width"), num("height")
        if w and h:
            return float(w.group(1)), float(h.group(1))
        vb = re.search(r'viewBox\s*=\s*["\']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)', tag)
        if vb:
            return float(vb.group(1)), float(vb.group(2))
    return None


def shot(api, alt, src, width):
    """Same rules as a Markdown image in build.py: local file inlined as a data URI."""
    size = None
    if re.match(r"https?://", src):
        api.err(f"remote image '{src}': save it locally so the document stays self-contained")
        uri = src
    else:
        path = os.path.join(api.doc.src_dir, src)
        if not os.path.isfile(path):
            api.err(f"image not found: {src}")
            uri = ""
        else:
            with open(path, "rb") as f:
                data = f.read()
            size = natural_size(data, path)
            mime = mimetypes.guess_type(path)[0] or "application/octet-stream"
            uri = f"data:{mime};base64," + base64.b64encode(data).decode()
    if not alt:
        api.warn(f"image '{src}' has no alt text")
    shown = int(width) if width else (round(size[0]) if size else None)
    aspect = size[1] / size[0] if size and size[0] else None
    tag = f'<img src="{uri}" alt="{api.esc(alt)}"{f" width={chr(34)}{shown}{chr(34)}" if shown else ""} loading="lazy">'
    return tag, shown, aspect


def render(api, label, attrs, lines):
    body = [ln for ln in lines if ln.strip()]
    img = RE_IMG.match(body[0].strip()) if body else None
    if not img:
        api.err(":::callout needs the screenshot as its first line: ![대체 문구](shot.png){width=640}")
        return ""
    tag, shown, aspect = shot(api, img.group(1), img.group(2), img.group(4))
    cap = api.caption(label or img.group(3) or "")
    marks = []
    for ln in body[1:]:
        m = api.items(ln)
        if not m:
            api.err(":::callout lines after the image are '- X% Y% | 제목 | 설명'")
            continue
        parts = api.cells(m.group(1))
        n = len(marks) + 1
        pos = RE_POS.match(parts[0])
        if not pos:
            api.err(f":::callout marker {n}: position '{parts[0]}' is not 'X% Y%' "
                    f"(or 'X% Y% -> X% Y%' to point at a spot away from the number)")
            continue
        vals = [float(v) for v in pos.groups() if v is not None]
        out = [v for v in vals if not 0 <= v <= 100]
        if out:
            api.err(f":::callout marker {n}: {out[0]:g}% is outside the image (0–100%)")
            continue
        title = parts[1] if len(parts) > 1 else ""
        if not title:
            api.err(f":::callout marker {n} has no title, so the list has no entry {n}; "
                    f"write '- {parts[0]} | 제목 | 설명'")
            continue
        marks.append((vals, title, parts[2] if len(parts) > 2 else ""))
    if not marks:
        api.err(":::callout needs '- X% Y% | 제목 | 설명' lines after the image")
        return ""
    if aspect:
        w = min(shown or NARROW, NARROW)
        for i in range(len(marks)):
            for j in range(i):
                (xa, ya, *_), (xb, yb, *_) = marks[i][0], marks[j][0]
                if ((xa - xb) * w / 100) ** 2 + ((ya - yb) * w * aspect / 100) ** 2 < (BADGE + 2) ** 2:
                    api.warn(f":::callout markers {j + 1} and {i + 1} overlap on a narrow screen; "
                             f"move one and point at its spot with '->'")
    lead, dots, badges, items = [], [], [], []
    for n, (vals, title, desc) in enumerate(marks, 1):
        x, y = vals[0], vals[1]
        if len(vals) == 4:
            tx, ty = vals[2], vals[3]
            lead.append(f'<line x1="{x:g}" y1="{y:g}" x2="{tx:g}" y2="{ty:g}"/>')
            dots.append(f'<i class="co-dot" style="left:{tx:g}%;top:{ty:g}%"></i>')
        badges.append(f'<span class="co-mk" data-n="{n}" style="left:{x:g}%;top:{y:g}%">{n}</span>')
        items.append(f'<li data-n="{n}"><span class="co-n" aria-hidden="true">{n}</span><div><b>{api.inline(title)}</b>'
                     f'{f"<span>{api.inline(desc)}</span>" if desc else ""}</div></li>')
    svg = (f'<svg class="co-lead" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">'
           f'<g class="halo">{"".join(lead)}</g><g>{"".join(lead)}</g></svg>') if lead else ""
    vars_ = ";".join(v for v in (f"--w:{shown}px" if shown else "", f"--ar:{1 / aspect:.4f}" if aspect else "") if v)
    style = f' style="{vars_}"' if vars_ else ""
    return (f'<figure class="fig fig-callout">{cap}<div class="co"{style}>'
            f'<div class="fig-art co-shot">{tag}{svg}{"".join(dots)}<span aria-hidden="true">{"".join(badges)}</span></div>'
            f'<ol class="co-list">{"".join(items)}</ol></div>\x03</figure>')
