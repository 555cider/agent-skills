import math

from figs import _textfit as fit

LINKED = ("new", "del", "ask", "hold")  # marks about whether a step exists colour its arrows too
GX, GY, PAD, INSET = 24, 16, 14, 10  # INSET keeps the corner number badges inside the stage
NARROW = 600  # the narrowest desktop column (981px window with a table of contents) is 605px


def josa_ro(word):
    t = fit.plain(word).strip()
    c = ord(t[-1]) if t else 0
    if 0xAC00 <= c <= 0xD7A3:
        tail = (c - 0xAC00) % 28
        return "로" if tail in (0, 8) else "으로"
    return "(으)로"


def layout(n, bw, bh, nw, nh):
    """Pick the start angle and vertical radius that let the loop draw at the narrowest width.

    Box centres sit on an ellipse whose horizontal radius follows the stage width
    ((W - bw) / 2 - INSET) and whose vertical radius ry is fixed in px, so every overlap
    test reduces to a minimum stage width W. The flattest loop that still draws at NARROW
    wins; failing that, the one that draws at the narrowest width."""
    best = None
    for off in ((0, .5) if n % 2 == 0 else (0,)):
        ang = [math.radians(-90 + (i + off) * 360 / n) for i in range(n)]
        cs, sn = [math.cos(a) for a in ang], [math.sin(a) for a in ang]
        mids = [math.radians(-90 + (i + off + .5) * 360 / n) for i in range(n)]
        for ry in range(int(max(bh * .9, 56)), int(3 * bh + 80), 2):
            need, ok = bw * 2.0, True

            def apart(dc, half):  # stage width at which two centres |dc| apart in cos are 'half' px apart
                nonlocal ok
                if dc < 1e-6:
                    ok = False
                    return 0
                return bw + 2 * INSET + 2 * half / dc
            for i in range(n):
                for j in range(i + 1, n):
                    if abs(sn[i] - sn[j]) * ry < bh + GY:
                        need = max(need, apart(abs(cs[i] - cs[j]), bw + GX))
                for b in (i, (i + 1) % n):
                    if abs(math.sin(mids[i]) - sn[b]) * ry < bh / 2 + 10:
                        need = max(need, apart(abs(math.cos(mids[i]) - cs[b]), bw / 2 + 10))
                if nw and abs(sn[i]) * ry < (bh + nh) / 2 + 12:
                    need = max(need, apart(abs(cs[i]), (bw + nw) / 2 + 16))
            if not ok:
                continue
            key = (need > NARROW, ry if need <= NARROW else need, need)
            if best is None or key < best[0]:
                best = (key, off, ry, need)
    if best is None:  # no start angle and radius keep every pair apart: the list shows at every width
        return 0, int(3 * bh + 80), fit.HI + 1
    return best[1], best[2], best[3]


def render(api, label, attrs, lines):
    cap = api.caption(label)
    steps, note, start = [], "", api.doc.line
    for k, ln in enumerate(lines):
        if not ln.strip():
            continue
        api.doc.line = api.base + k + 1
        m = api.items(ln)
        if not m:
            if note:
                api.err(f":::cycle takes one plain line for the centre note; '{ln.strip()}' is a second")
            note = note or ln.strip()
            continue
        cells = api.cells(m.group(1))
        name = cells[0]
        if ln[:1].isspace():
            api.err(f":::cycle steps are one flat list; '{name}' is nested")
            continue
        if not name:
            api.err(f":::cycle step with no name: '{ln.strip()}'")
        if len(cells) > 3:
            api.err(f":::cycle step '{name}' has {len(cells)} fields; use '단계 | 설명 | mark'")
        mark = cells[2] if len(cells) > 2 else ""
        steps.append({"name": name, "desc": cells[1] if len(cells) > 1 else "", "mark": mark,
                      "cls": api.mark(mark, "cycle") if mark else ""})
    api.doc.line = start
    n = len(steps)
    if not 3 <= n <= 8:
        api.err(f":::cycle needs 3 to 8 steps, got {n}" + ("; two steps that alternate read better as :::flow" if n == 2 else ""))
        return ""

    def pill(s):
        return f'<em class="pill">{api.MARKS[s["mark"]]}</em>' if s["cls"] else ""

    def text(s):
        d = f'<span>{api.inline(s["desc"])}</span>' if s["desc"] else ""
        return f'<b>{api.inline(s["name"])}{pill(s)}</b>{d}'

    # one width for every box: wide enough for each name and, up to 200px, each description on one line
    inner = max([140.0] + [max(min(fit.px(s["name"], 14) + (fit.px(api.MARKS[s["mark"]], 11) + 20 if s["cls"] else 0), 200),
                               fit.widest_word(s["name"], 14), min(fit.px(s["desc"], 12), 200),
                               fit.widest_word(s["desc"], 12)) for s in steps])
    bw = math.ceil(inner + 28)
    bh = max(16 + 4 + fit.lines(s["name"], 14, inner) * 19 + (fit.lines(s["desc"], 12, inner) * 17 + 2 if s["desc"] else 0)
             for s in steps)
    nw = nh = 0
    if note:
        nw = min(fit.px(note, 13) + 22, 260)
        nh = fit.lines(note, 13, nw - 22) * 20
    off, ry, need = layout(n, bw, bh, nw, nh)
    at = fit.bucket(need)
    if at is None:
        api.warn(f":::cycle '{label or steps[0]['name']}' is too wide to draw as a loop at any width "
                 f"({n} steps, {bw}px boxes); it shows as a numbered list. Shorten step names or descriptions")
    h = 2 * ry + bh + 2 * PAD
    cy = h / 2
    cap_w = max(need, 2 * 2.6 * ry + bw + 2 * INSET)
    ang = [math.radians(-90 + (i + off) * 360 / n) for i in range(n)]

    def left(c):
        return f"calc(50% {'-' if c < 0 else '+'} {abs(c):.4f} * (50% - {bw / 2 + INSET:g}px))"

    def arc_mark(i):
        for s in (steps[(i + 1) % n], steps[i]):
            if s["mark"] in LINKED:
                return f"m-{s['mark']}"
        return ""

    def cls(*names):
        names = " ".join(c for c in names if c)
        return f' class="{names}"' if names else ""
    pt = lambda a: (100 + 100 * math.cos(a), ry + ry * math.sin(a))
    paths, arrows, boxes = [], [], []
    for i in range(n):
        a0, a1 = ang[i], ang[i] + 2 * math.pi / n
        (x0, y0), (x1, y1), am = pt(a0), pt(a1), (a0 + a1) / 2
        paths.append(f'<path{cls(arc_mark(i))} d="M{x0:.2f} {y0:.2f}A100 {ry} 0 0 1 {x1:.2f} {y1:.2f}"/>')
        turn = f"atan2({ry * math.cos(am):.2f}px, calc({-math.sin(am):.4f} * (50cqw - {bw / 2 + INSET:g}px)))"
        arrows.append(f'<i{cls("cy-ar", arc_mark(i))} style="left:{left(math.cos(am))};'
                      f'top:{cy + ry * math.sin(am):.1f}px;--turn:{turn}"></i>')
    for i, s in enumerate(steps):
        boxes.append(f'<div{cls("cy-n", s["cls"])} style="left:{left(math.cos(ang[i]))};'
                     f'top:{cy + ry * math.sin(ang[i]):.1f}px"><i class="cy-no">{i + 1}</i>{text(s)}</div>')
    note_html = f'{api.icon("refresh", 16)}<span>{api.inline(note)}</span>' if note else ""
    centre = f'<p class="cy-c" style="top:{cy:.1f}px;width:{nw:g}px">{note_html}</p>' if note else ""
    svg = (f'<svg viewBox="0 0 200 {2 * ry}" preserveAspectRatio="none" aria-hidden="true" '
           f'style="top:{cy - ry:g}px;height:{2 * ry}px">{"".join(paths)}</svg>')
    draw = (f'<div class="cy-draw" style="--bw:{bw + 2 * INSET}px;--w:{bw}px;--bh:{bh}px;height:{h:g}px;max-width:{math.ceil(cap_w)}px">'
            f'{svg}{"".join(arrows)}{"".join(boxes)}{centre}</div>')
    items = "".join(f'<li{cls(s["cls"])}><i class="cy-no">{i + 1}</i><div>{text(s)}</div></li>'
                    for i, s in enumerate(steps))
    first = steps[0]["name"]
    back = (f'1 {api.inline(first)}{josa_ro(first)} 돌아감' if api.lang == "ko"
            else f'back to 1 {api.inline(first)}')
    top = f'<p class="cy-note">{note_html}</p>' if note else ""
    alt = (f'<div class="cy-alt">{top}<ol class="cy-list">{items}</ol>'
           f'<p class="cy-back">{api.icon("corner-down-right", 16)}<span>{back}</span></p></div>')
    swap = f"cy-at-{at}" if at else "cy-list-only"
    return (f'<figure class="fig fig-cycle">{cap}<div class="fig-art"><div class="cy {swap}">{draw}{alt}</div></div>'
            f'\x03</figure>')
