import html
import re


def render(api, label, attrs, lines):
    cap = api.caption(label)
    items = api.items
    cols, cur = [], None
    for ln in lines:
        if ln.strip().startswith("+++"):
            t, _, d = ln.strip()[3:].partition("|")
            cur = [t.strip(), d.strip(), []]
            cols.append(cur)
            continue
        m = items(ln)
        if m and cur is not None:
            parts = [p.strip() for p in m.group(1).split("|")]
            mk = api.mark(parts[2], "lanes") if len(parts) > 2 else ""
            d = parts[1] if len(parts) > 1 else ""
            cur[2].append(f'<li class="{mk}"><b>{api.inline(parts[0])}</b>'
                          f'{f"<span>{api.inline(d)}</span>" if d else ""}</li>')
        elif ln.strip():
            api.err(":::lanes needs '+++ 제목 | 부제' columns with '- 항목 | 설명 | mark?' lines")
    out = "".join(f'<div class="lane"><div class="ln-h"><b>{api.inline(t)}</b>'
                  f'{f"<span>{api.inline(d)}</span>" if d else ""}</div><ol>{"".join(its)}</ol></div>'
                  for t, d, its in cols)
    return f'<figure class="lanes" style="--n:{len(cols)}">{cap}<div class="ln-cols">{out}</div>\x03</figure>'
