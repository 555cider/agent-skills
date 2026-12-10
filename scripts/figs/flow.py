import html
import re


def render(api, label, attrs, lines):
    cap = api.caption(label)
    items = api.items
    rows, cur = [], None
    for ln in lines:
        m = items(ln)
        if m:
            if cur is None:
                cur = ["", []]
                rows.append(cur)
            parts = [p.strip() for p in m.group(1).split("|")]
            mk = parts[2].strip() if len(parts) > 2 else ""
            cls = api.mark(mk, "flow") if mk else ""
            d = parts[1] if len(parts) > 1 else ""
            pill = f'<em class="pill">{api.MARKS[mk]}</em>' if cls else ""
            cur[1].append(f'<li{f" class={chr(34)}{cls}{chr(34)}" if cls else ""}><i class="dot"></i><b>{api.inline(parts[0])}</b>'
                          f'{f"<span>{api.inline(d)}</span>" if d else ""}{pill}</li>')
        elif ln.strip():
            cur = [ln.strip(), []]
            rows.append(cur)
    for t, ns in rows:
        if t and not ns:
            api.err(f":::flow row '{t}' has no '- 단계' lines")
    rows = [r for r in rows if r[1]]
    if not rows:
        api.err(":::flow needs '- 단계 | 설명 | mark?' lines")
        return ""
    n = max(len(r[1]) for r in rows)
    labelled = any(t for t, _ in rows)
    out = "".join(f'<div class="fl-row">{f"<span class=fl-label>{api.inline(t)}</span>" if labelled else ""}'
                  f'<ol class="flow" style="--n:{n}">{"".join(ns)}</ol></div>' for t, ns in rows)
    return f'<figure class="flows{" labelled" if labelled else ""}">{cap}{out}</figure>'
