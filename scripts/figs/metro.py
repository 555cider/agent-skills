import math

from figs import _textfit as fit

GAP, CAP_H, R, T = 8, 22, 10, 48  # trunk stroke spacing, shared stop height, branch stop radius, bend height
SHIFT = 96  # how far a branch leaves the trunk
LBL_MAX, LBL_PAD, PAD = 240, 14, 6
NAME, DESC = (15, 20), (13, 18)  # font size, line height
PLANNED = ("new", "del", "ask", "hold")  # marks about whether a stop exists draw it dashed


def wrap(words, width):
    n, used = 1, 0.0
    for w in words:
        if used and used + 5 + w > width:
            n, used = n + 1, w
        else:
            used += (5 if used else 0) + w
    return n


def render(api, label, attrs, lines):
    cap = api.caption(label)
    rows, start = [], api.doc.line
    for k, ln in enumerate(lines):
        if not ln.strip():
            continue
        api.doc.line = api.base + k + 1
        m = api.items(ln)
        if not m:
            api.err(f":::metro takes list lines only; '{ln.strip()}' is not one")
            continue
        rows.append((len(ln) - len(ln.lstrip()), api.cells(m.group(1)), api.doc.line))

    def stop(cells, line):
        api.doc.line = line
        if not cells[0]:
            api.err(f":::metro stop with no name: '{' | '.join(cells)}'")
        if len(cells) > 3:
            api.err(f":::metro stop '{cells[0]}' has {len(cells)} fields; use '단계 | 설명 | mark'")
        mk = cells[2] if len(cells) > 2 else ""
        return {"name": cells[0], "desc": cells[1] if len(cells) > 1 else "", "mark": mk,
                "cls": api.mark(mk, "metro") if mk else ""}

    names, segs, i = [], [], 0
    while i < len(rows):
        ind, cells, line = rows[i]
        kids = []
        while i + 1 < len(rows) and rows[i + 1][0] > ind:
            i += 1
            kids.append(rows[i])
        i += 1
        api.doc.line = line
        if ind:
            api.err(f":::metro '{cells[0]}' is indented under nothing")
            continue
        if not kids:
            segs.append(("stop", stop(cells, line)))
            continue
        if len(cells) > 1 and any(cells[1:]):
            api.err(f":::metro line '{cells[0]}' takes only its name; put its stops under it")
        if len({k[0] for k in kids}) > 1:
            api.err(f":::metro branch '{cells[0]}' nests deeper than one level")
        if cells[0] not in names:
            names.append(cells[0])
        li = names.index(cells[0])
        if not segs or segs[-1][0] != "split":
            segs.append(("split", {}))
        if li in segs[-1][1]:
            api.err(f":::metro line '{cells[0]}' branches twice in a row; put a shared stop between")
            continue
        segs[-1][1][li] = [stop(c, ln) for _, c, ln in kids]
    api.doc.line = start
    k = len(names)
    if not any(s[0] == "split" for s in segs):
        api.err(":::metro needs a line with its own stops nested under its name; one line reads better as :::flow")
        return ""
    if not 2 <= k <= 3:
        api.err(f":::metro needs 2 or 3 lines, got {k}" + (" ('" + "', '".join(names) + "')" if k else ""))
        return ""

    def pill(s):
        return f'<em class="pill">{api.MARKS[s["mark"]]}</em>' if s["cls"] else ""

    def text(s):
        d = f'<span>{api.inline(s["desc"])}</span>' if s["desc"] else ""
        return f'<b>{api.inline(s["name"])}{pill(s)}</b>{d}'

    def size(s):
        words = [fit.px(t, NAME[0]) for t in fit.plain(s["name"]).split()]
        if s["cls"]:
            words.append(fit.px(api.MARKS[s["mark"]], 11) + 20)
        w = min(max(sum(words) + 5 * (len(words) - 1), fit.px(s["desc"], DESC[0])), LBL_MAX)
        w = math.ceil(max(w, max(words, default=0), fit.widest_word(s["desc"], DESC[0])))
        h = wrap(words, w) * NAME[1] + (fit.lines(s["desc"], DESC[0], w) * DESC[1] + 2 if s["desc"] else 0)
        return w, h

    cap_w = (k - 1) * GAP + 24
    trunk = [(j - (k - 1) / 2) * GAP for j in range(k)]
    wide1 = max([size(s)[0] for seg in segs if seg[0] == "split" for s in seg[1].get(1, [])] or [0])
    col = [-SHIFT, SHIFT, SHIFT + R + LBL_PAD + wide1 + 24 + SHIFT // 2][:k]

    stops, labels, spans, y = [], [], [], 0.0  # spans: (y0, y1, branches) per split
    for n, (kind, val) in enumerate(segs):
        if kind == "stop":
            w, h = size(val)
            rh = max(CAP_H + 34, h + 28)
            yc = y + rh / 2
            stops.append(("cap", 0, yc, val, None))
            labels.append((cap_w / 2 + LBL_PAD, yc, w, val, None, False))
            y += rh
            continue
        y0 = y
        y += T if n else 0
        for j in range(max(len(v) for v in val.values())):
            here = [(li, br[j]) for li, br in sorted(val.items()) if j < len(br)]
            rh = max(2 * R + 34, max(size(s)[1] for _, s in here) + 28)
            yc = y + rh / 2
            for li, s in here:
                w, _ = size(s)
                stops.append(("dot", col[li], yc, s, li))
                x = col[li] - R - LBL_PAD - w if li == 0 else col[li] + R + LBL_PAD
                labels.append((x, yc, w, s, li, li == 0))
            y += rh
        y += T if n < len(segs) - 1 else 0
        spans.append((y0, y, n == 0, n == len(segs) - 1, val))
    # each line runs from its own first stop to its own last one, so no line ends past its stops
    ends = [[yc for kind, _, yc, _, l in stops if kind == "cap" or l == li] for li in range(k)]
    lo = min([x for x, *_ in labels] + [c - R for c in col] + [-cap_w / 2]) - PAD
    hi = max([x + w for x, _, w, *_ in labels] + [c + R for c in col] + [cap_w / 2]) + PAD
    width, height = math.ceil(hi - lo), math.ceil(y + 2)
    ox = -lo

    def f(v):
        return f"{v:.1f}".rstrip("0").rstrip(".")

    paths = []
    for li in range(k):
        tx = ox + trunk[li]
        x = ox + col[li] if spans[0][2] and li in spans[0][4] else tx
        d = [f"M{f(x)} {f(ends[li][0])}"]
        for y0, y1, first, last, val in spans:
            if li not in val:
                continue
            cx = ox + col[li]
            if not first:
                d.append(f"L{f(tx)} {f(y0)}C{f(tx)} {f(y0 + T / 2)} {f(cx)} {f(y0 + T / 2)} {f(cx)} {f(y0 + T)}")
            if not last:
                d.append(f"L{f(cx)} {f(y1 - T)}C{f(cx)} {f(y1 - T / 2)} {f(tx)} {f(y1 - T / 2)} {f(tx)} {f(y1)}")
            x = tx if not last else cx
        d.append(f"L{f(x)} {f(ends[li][-1])}")
        paths.append(f'<path class="ln l{li + 1}" d="{"".join(d)}"/>')

    def cls(*names):
        names = " ".join(c for c in names if c)
        return f' class="{names}"' if names else ""

    marks_svg = []
    for kind, x, yc, s, li in stops:
        dash = "dash" if s["mark"] in PLANNED else ""
        if kind == "cap":
            marks_svg.append(f'<rect{cls("cap", dash, s["cls"])} x="{f(ox - cap_w / 2)}" y="{f(yc - CAP_H / 2)}" '
                             f'width="{cap_w}" height="{CAP_H}" rx="{CAP_H // 2}"/>')
        else:
            marks_svg.append(f'<circle{cls("dot", f"l{li + 1}", dash, s["cls"])} cx="{f(ox + x)}" cy="{f(yc)}" r="{R}"/>')
    lbl = "".join(f'<div{cls("mt-lb", f"l{li + 1}" if li is not None else "", "lt" if left else "", s["cls"])} '
                  f'style="left:{f(ox + x)}px;top:{f(yc)}px;width:{w}px">{text(s)}</div>'
                  for x, yc, w, s, li, left in labels)
    svg = (f'<svg width="{width}" height="{height}" viewBox="0 0 {width} {height}" aria-hidden="true">'
           f'{"".join(paths)}{"".join(marks_svg)}</svg>')
    draw = f'<div class="mt-draw" style="width:{width}px;height:{height}px">{svg}{lbl}</div>'

    def item(s, glyph):
        return f'<li{cls("mt-s", s["cls"])}><i class="{glyph}"></i><div>{text(s)}</div></li>'
    alt = []
    for kind, val in segs:
        if kind == "stop":
            alt.append(item(val, "mt-cap"))
            continue
        alt.append('<li class="mt-sp">' + "".join(
            f'<div class="mt-br l{li + 1}"><p class="mt-bn">{api.inline(names[li])}</p>'
            f'<ol>{"".join(item(s, "mt-dot") for s in br)}</ol></div>' for li, br in sorted(val.items())) + "</li>")
    alt_html = f'<div class="mt-alt"><ol class="mt-list">{"".join(alt)}</ol></div>'

    fig_no = getattr(api.doc, "metro_n", 0) + 1
    api.doc.metro_n = fig_no
    ko = api.lang == "ko"
    opts = [("전체" if ko else "All", "")] + [(api.inline(nm), f'<i class="sw l{j + 1}"></i>') for j, nm in enumerate(names)]
    radios = "".join(
        f'<input type="radio" name="mt{fig_no}" id="mt{fig_no}-{j}" class="o{j}"{" checked" if j == 0 else ""}>'
        f'<label for="mt{fig_no}-{j}">{sw}{t}</label>' for j, (t, sw) in enumerate(opts))
    key = f'<span class="mt-key"><i class="mt-cap"></i>{"모든 노선이 지나는 단계" if ko else "Stop on every line"}</span>'
    bar = (f'<div class="mt-opts" role="radiogroup" aria-label="{"강조할 노선" if ko else "Line to highlight"}">'
           f'{radios}{key}</div>')
    at = fit.bucket(width)
    if at is None:
        api.warn(f":::metro '{label or names[0]}' is too wide to draw at any width ({width}px); it shows as a list. "
                 f"Shorten stop names or descriptions")
    swap = f"mt-at-{at}" if at else "mt-list-only"
    return (f'<figure class="fig fig-metro">{cap}<div class="fig-art"><div class="mt {swap}">{bar}{draw}{alt_html}</div></div>'
            f'\x03</figure>')
