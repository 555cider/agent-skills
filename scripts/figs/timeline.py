import math
import re
from datetime import date, timedelta

SYNTAX = "'- 이름 | YYYY-MM-DD ~ YYYY-MM-DD | mark?' or '- 이름 | YYYY-MM-DD | mark?'"
DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
EN_MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()
MODES = (("d", 840), ("p", 470), ("m", 340))


def parse_day(api, s):
    try:
        if DAY.match(s):
            return date.fromisoformat(s)
    except ValueError:
        pass
    api.err(f":::timeline date '{s}' is not a YYYY-MM-DD date")
    return None


def render(api, label, attrs, lines):
    cap = api.caption(label)
    ko = getattr(getattr(api, "doc", None), "lang", "ko") == "ko"

    def md(d):
        return f"{d.month}월 {d.day}일" if ko else f"{EN_MONTHS[d.month - 1]} {d.day}"

    def ymd(d):
        return f"{d.year}년 {d.month}월 {d.day}일" if ko else f"{EN_MONTHS[d.month - 1]} {d.day}, {d.year}"

    today = None
    if "today" in attrs:
        today = parse_day(api, attrs["today"])
    rows, group = [], None
    for ln in api.lines(lines):
        s = ln.strip()
        if not s:
            continue
        if s.startswith("+++"):
            group = {"kind": "group", "name": s[3:].strip(), "n": 0}
            if not group["name"]:
                api.err(":::timeline '+++' needs a group name")
            rows.append(group)
            continue
        m = api.items(ln)
        parts = api.cells(m.group(1)) if m else []
        if len(parts) < 2 or not parts[0] or not parts[1]:
            api.err(f":::timeline lines are {SYNTAX}, or '+++ 묶음 이름'")
            continue
        a, sep, b = parts[1].partition("~")
        start = parse_day(api, a.strip())
        end = parse_day(api, b.strip()) if sep else start
        if start is None or end is None:
            continue
        if end < start:
            api.err(f":::timeline '{parts[0]}' ends ({end}) before it starts ({start})")
            continue
        mk = parts[2] if len(parts) > 2 else ""
        rows.append({"kind": "span" if sep else "point", "name": parts[0], "a": start, "b": end, "mk": mk,
                     "cls": api.mark(mk, "timeline") if mk else ""})
        if group is not None:
            group["n"] += 1
    for g in rows:
        if g["kind"] == "group" and g["name"] and not g["n"]:
            api.err(f":::timeline group '{g['name']}' has no lines")
    items = [r for r in rows if r["kind"] != "group"]
    if not items:
        api.err(f":::timeline needs {SYNTAX} lines")
        return ""
    lo = min(r["a"] for r in items)
    hi = max(r["b"] for r in items)
    if today:
        lo, hi = min(lo, today), max(hi, today)
    weekly = (hi - lo).days <= 70
    if weekly:
        t0 = lo - timedelta(days=lo.weekday())
        t1 = hi + timedelta(days=7 - hi.weekday())
        ticks, d = [], t0
        while d < t1:
            ticks.append(d)
            d += timedelta(days=7)
        strides = (1, 2, 3, 4, 6, 8)
    else:
        t0 = date(lo.year, lo.month, 1)
        t1 = date(hi.year + hi.month // 12, hi.month % 12 + 1, 1)
        ticks, d = [], t0
        while d < t1:
            ticks.append(d)
            d = date(d.year + d.month // 12, d.month % 12 + 1, 1)
        strides = (1, 2, 3, 6, 12, 24, 60)
    span = (t1 - t0).days

    def pos(d, half=0.0):
        return ((d - t0).days + half) / span * 100

    def shown(k, d, stride):
        if weekly:
            return k % stride == 0
        return ((d.year * 12 + d.month - 1) % stride) == 0

    show, stride_of = {}, {}
    room = 64 if weekly else 40
    for mode, width in MODES:
        most = width // (room * 1.2)
        stride = stride_of[mode] = next((s for s in strides if math.ceil(len(ticks) / s) <= most), strides[-1])
        show[mode] = [k for k, d in enumerate(ticks)
                      if shown(k, d, stride) and pos(d) <= 100 - room / width * 100]
    tick_html = []
    for k, d in enumerate(ticks):
        hide = [f"tl-h{mode}" for mode, _ in MODES if k not in show[mode]]
        if len(hide) == len(MODES):
            continue
        year_hide = []
        for mode, _ in MODES:
            ks = show[mode]
            if k not in ks or not (ks[0] == k or ticks[ks[ks.index(k) - 1]].year != d.year):
                year_hide.append(f"tl-h{mode}")
        ycls = f' class="{" ".join(year_hide)}"' if year_hide else ""
        year = f"<i{ycls}>{d.year}</i>" if len(year_hide) < len(MODES) else ""
        text = md(d) if weekly else (f"{d.month}월" if ko else EN_MONTHS[d.month - 1])
        tick_html.append(f'<span class="{" ".join(["tl-t"] + hide)}" style="left:{pos(d):.3f}%">{year}{text}</span>')
    path = "".join(f"M{pos(d):.3f} 0V1" for k, d in enumerate(ticks) if k and shown(k, d, stride_of["d"]))
    rule = (f'<svg class="tl-grid" viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true">'
            f'<path d="{path}"/></svg>' if path else "")

    def rng(r):
        if r["kind"] == "point":
            return md(r["a"])
        if r["a"].year != r["b"].year:
            return f"{ymd(r['a'])} – {ymd(r['b'])}"
        return f"{md(r['a'])} – {md(r['b'])}"

    body = []
    for r in rows:
        if r["kind"] == "group":
            body.append(f'<div class="tl-row tl-group"><div class="tl-lab"><b>{api.inline(r["name"])}</b></div>'
                        f'<div class="tl-trk">{rule}</div></div>')
            continue
        pill = f'<em class="pill">{api.MARKS[r["mk"]]}</em>' if r["cls"] else ""
        lab = (f'<div class="tl-lab"><b>{api.inline(r["name"])}{pill}</b>'
               f'<span>{rng(r)}</span></div>')
        if r["kind"] == "point":
            mark = f'<i class="tl-pt" style="left:{pos(r["a"], .5):.3f}%"></i>'
        else:
            left = pos(r["a"])
            mark = f'<i class="tl-bar" style="left:{left:.3f}%;width:{pos(r["b"], 1) - left:.3f}%"></i>'
        body.append(f'<div class="tl-row tl-{r["kind"]}{" " + r["cls"] if r["cls"] else ""}">{lab}'
                    f'<div class="tl-trk">{rule}{mark}</div></div>')
    now, badge = "", ""
    if today:
        p = pos(today, .5)
        now = f' style="--now:{p:.3f}%"'
        side = " tl-now-end" if p > 60 else ""
        badge = (f'<span class="tl-now{side}" style="left:{p:.3f}%">{"오늘" if ko else "Today"} '
                 f'{md(today)}</span>')
    axis = (f'<div class="tl-row tl-axis"><div class="tl-lab"></div>'
            f'<div class="tl-trk">{rule}{badge}{"".join(tick_html)}</div></div>')
    return (f'<figure class="fig fig-timeline">{cap}<div class="fig-art">'
            f'<div class="tl{" tl-has-now" if today else ""}"{now}>{axis}{"".join(body)}</div>'
            f'</div>\x03</figure>')
