import html
import re


def render(api, label, attrs, lines):
    cap = api.caption(label)
    items = api.items
    rows, cur = [], None
    for ln in lines:
        m = items(ln)
        if m:
            parts = [p.strip() for p in m.group(1).split("|")]
            try:
                v = float(parts[1].replace(",", ""))
            except (IndexError, ValueError):
                api.err(":::stack lines are '- label | number | mark?'")
                continue
            if cur is None:
                cur = ["", []]
                rows.append(cur)
            cur[1].append((parts[0], parts[1], v, api.mark(parts[2], "stack") if len(parts) > 2 else ""))
        elif ln.strip():
            cur = [ln.strip(), []]
            rows.append(cur)
    top = max((sum(s[2] for s in r[1]) for r in rows), default=1) or 1
    unit = html.escape(attrs.get("unit", ""))
    out = []
    for t, segs in rows:
        total = sum(s[2] for s in segs)
        tot = f"{total:g}"
        bar = "".join(
            f'<span class="seg {mk}" style="width:{v / total * 100:.3f}%" title="{html.escape(l)} {html.escape(raw)}{unit}">'
            f'{f"{api.inline(l)} " if v / top >= .14 else ""}{html.escape(raw)}</span>'
            for l, raw, v, mk in segs)
        small = [f"{api.inline(l)} {html.escape(raw)}" for l, raw, v, mk in segs if v / top < .14]
        key = f'<div class="st-key">{" · ".join(small)}</div>' if small else ""
        out.append(f'<div class="st-row"><span class="st-label">{api.inline(t)}<b>{tot}{unit}</b></span>'
                   f'<div><div class="st-bar" style="width:{total / top * 100:.1f}%">{bar}</div>{key}</div></div>')
    return f'<figure class="stackbar">{cap}{"".join(out)}\x03</figure>'
