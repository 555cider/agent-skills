import html
import re


def render(api, label, attrs, lines):
    cap = api.caption(label)
    items = api.items
    srcs, dsts = [], {}
    for ln in lines:
        m = items(ln)
        d = re.match(r"^\s*=\s+(.*)$", ln)
        if m:
            parts = [p.strip() for p in m.group(1).split("|")]
            if len(parts) < 3 or not parts[2]:
                api.err(":::merge lines are '- 출발 | 설명 | 도착 | mark?'")
                continue
            mk = parts[3] if len(parts) > 3 else ""
            srcs.append((parts[0], parts[1], parts[2], mk, api.mark(mk, "merge") if mk else ""))
            dsts.setdefault(parts[2], "")
        elif d:
            t, _, sub = d.group(1).partition("|")
            dsts[t.strip()] = sub.strip()
        elif ln.strip():
            api.err(":::merge lines are '- 출발 | 설명 | 도착 | mark?' or '= 도착 | 설명'")
    if not srcs:
        api.err(":::merge needs '- 출발 | 설명 | 도착 | mark?' lines")
        return ""
    order = list(dsts)
    srcs.sort(key=lambda s: order.index(s[2]))
    n, pitch, h = len(srcs), 52, 44
    height = n * pitch - (pitch - h)
    rows_of = {t: [k for k, s in enumerate(srcs) if s[2] == t] for t in order}
    mid = lambda k: k * pitch + h / 2
    left = "".join(f'<li class="{cls}" style="grid-row:{k + 1}"><b>{api.inline(a)}</b>'
                   f'{f"<span>{api.inline(sub)}</span>" if sub else ""}</li>'
                   for k, (a, sub, _, _, cls) in enumerate(srcs))
    right, paths = [], []
    for t in order:
        ks = rows_of[t]
        if not ks:
            api.err(f":::merge destination '{t}' has no source line")
            continue
        y = (mid(ks[0]) + mid(ks[-1])) / 2
        gone = all(srcs[k][3] in ("del", "ask") for k in ks)
        clamp, tip = max(1, (len(ks) * pitch - 39) // 16), html.escape(re.sub(r"[`*]", "", dsts[t]))
        note = f'<span style="--clamp:{clamp}" title="{tip}">{api.inline(dsts[t])}</span>' if dsts[t] else ""
        right.append(f'<li class="{"bin" if gone else "home"}" style="grid-row:{ks[0] + 1} / {ks[-1] + 2}">'
                     f'<b>{api.inline(t)}</b>{note}</li>')
        for k in ks:
            paths.append(f'<path class="{srcs[k][4] or "m-keep"}" d="M0 {mid(k):g} C50 {mid(k):g} 50 {y:g} 100 {y:g}"/>')
    svg = (f'<svg viewBox="0 0 100 {height}" preserveAspectRatio="none" aria-hidden="true">'
           f'{"".join(paths)}</svg>')
    return (f'<figure class="merge" style="--rows:{n}">{cap}<div class="mg"><ol class="mg-src">{left}</ol>{svg}'
            f'<ol class="mg-dst">{"".join(right)}</ol></div>\x03</figure>')
