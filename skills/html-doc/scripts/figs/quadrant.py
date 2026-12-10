import math
import re

# Plot widths each mode must stay clean over (desktop, phone, slide canvas); heights match assets/figs/quadrant.css.
MODES = {"d": (540, 1040, 440), "p": (250, 930, 360), "s": (760, 800, 300)}
GAP, GAPV, DIAG, PAD, DOT, M, LEAD = 9, 13, 8, 3, 6, 2, 12
LINE = {"label": (13, False, 18), "name": (12, True, 16), "num": (11, True, 15)}
SIDES = ("r", "l", "b", "t", "rt", "rb", "lt", "lb", "b2", "t2", "rt2", "rb2", "lt2", "lb2", "b22", "t22", "rt22", "rb22", "lt22", "lb22")
CORNERS = (("tl", "tr", "bl", "br"), ("tr", "tl", "br", "bl"), ("bl", "br", "tl", "tr"), ("br", "bl", "tr", "tl"))
BUDGET = 60000


def text_width(text, size, bold):
    w = 0.0
    for ch in text:
        o = ord(ch)
        if 0x1100 <= o <= 0x11FF or 0x2E80 <= o <= 0xA4CF or 0xAC00 <= o <= 0xD7AF or 0xF900 <= o <= 0xFAFF or 0xFF00 <= o <= 0xFFEF:
            w += 1.0
        elif ch == " ":
            w += .32
        elif ch.isdigit():
            w += .62
        elif ch.isupper():
            w += .72
        elif ch.isalpha():
            w += .6
        else:
            w += .45
    return w * size * (1.07 if bold else 1) + 3


def x0(c, W):
    if c["kind"] == "lin":
        return c["a"] * W + c["b"]
    half = c["w"] / 2
    return max(c["lo"] * W + PAD + half, min(c["a"] * W, c["hi"] * W - PAD - half)) - half


def widths(mode, extra=0):
    lo, hi, _ = MODES[mode]
    return list(range(lo - extra, hi - extra, 16)) + [hi - extra]


def boxhit(p, q, ws):
    if p.get("none") or q.get("none"):
        return False
    if not (p["y"] < q["y"] + q["h"] + M and q["y"] < p["y"] + p["h"] + M):
        return False
    return any(x0(p, W) < x0(q, W) + q["w"] + M and x0(q, W) < x0(p, W) + p["w"] + M for W in ws)


def crosses(c, box, ws):
    """The leader of c, a segment from its point, passes through box (grown by M) at some width."""
    if box.get("none"):
        return False
    ax, ay, (nx, ny) = c["a"], c["py"], c["lead"]
    for W in ws:
        lo, hi = 0.0, 1.0
        px = ax * W
        for d, p0, a, b in ((nx, px, x0(box, W) - M, x0(box, W) + box["w"] + M),
                            (ny, ay, box["y"] - M, box["y"] + box["h"] + M)):
            if abs(d) < 1e-9:
                if not a < p0 < b:
                    break
                continue
            t1, t2 = sorted(((a - p0) / d, (b - p0) / d))
            lo, hi = max(lo, t1), min(hi, t2)
            if lo >= hi:
                break
        else:
            return True
    return False


def hit(p, q, ws):
    """Boxes overlap, or one label's leader line runs through the other label."""
    return (boxhit(p, q, ws) or ("lead" in p and crosses(p, q, ws))
            or ("lead" in q and crosses(q, p, ws)))


def leader(c, x, py):
    """Vector from the point to the nearest edge of its label, kept when the label sits away from the point."""
    top, bot = c["y"] - py, c["y"] - py + c["h"]
    ny = min(max(0, top), bot)
    nx = 0 if c["kind"] == "clamp" else min(max(0, c["b"]), c["b"] + c["w"])
    if math.hypot(nx, ny) <= LEAD:
        return
    c["lead"], c["py"] = (nx, ny), py


def inside(c, cell, ws):
    lo, hi, top, bot = cell
    if c["y"] < top + PAD or c["y"] + c["h"] > bot - PAD:
        return False
    return all(x0(c, W) >= lo * W + PAD - .01 and x0(c, W) + c["w"] <= hi * W - PAD + .01 for W in ws)


def cell_of(x, y):
    return (0 if y >= .5 else 2) + (1 if x >= .5 else 0)


def cell_box(q, H):
    return ((0, .5) if q % 2 == 0 else (.5, 1)) + ((0, H / 2) if q < 2 else (H / 2, H))


def around(x, py, w, h, kind, cell):
    lo, hi = cell[0], cell[1]
    out = []
    for s in SIDES:
        c = {"pos": s, "w": w, "h": h, "num": kind == "num", "kind": "lin", "a": x}
        ring = (h + 2) * (len(s) - len(s.rstrip("2")))
        if s == "r":
            c.update(b=GAP, y=py - h / 2, left=(x, GAP), tx="0")
        elif s == "l":
            c.update(b=-GAP - w, y=py - h / 2, left=(x, -GAP), tx="-100%")
        elif s[0] in "bt":
            c.update(kind="clamp", lo=lo, hi=hi, y=py + GAPV + ring if s[0] == "b" else py - GAPV - h - ring, tx="-50%")
        else:
            right = s[0] == "r"
            c.update(b=DIAG if right else -DIAG - w, y=py + DIAG + ring if s[1] == "b" else py - DIAG - h - ring,
                     left=(x, DIAG if right else -DIAG), tx="0" if right else "-100%")
        leader(c, x, py)
        out.append(c)
    return out


def name_spots(q, w, h, cell):
    lo, hi, top, bot = cell
    out = []
    for s in CORNERS[q]:
        left = s[1] == "l"
        out.append({"pos": s, "w": w, "h": h, "num": False, "kind": "lin", "a": lo if left else hi,
                    "b": 10 if left else -10 - w, "y": top + 8 if s[0] == "t" else bot - 8 - h,
                    "left": (lo if left else hi, 10 if left else -10), "tx": "0" if left else "-100%"})
    return out + [{"none": True, "num": True, "pos": "none"}]


def search(order, domains, ws, cost_cap, nodes):
    assign, cache = {}, {}

    def fits(c):
        for u in assign.values():
            key = (id(c), id(u))
            if key not in cache:
                cache[key] = not hit(c, u, ws)
            if not cache[key]:
                return False
        return True

    def rec(i, used):
        if i == len(order):
            return True
        nodes[0] += 1
        if nodes[0] > BUDGET:
            raise TimeoutError
        v = order[i]
        for c in domains[v]:
            if c["num"] and used >= cost_cap:
                continue
            if fits(c):
                assign[v] = c
                if rec(i + 1, used + c["num"]):
                    return True
                del assign[v]
        return False

    try:
        return dict(assign) if rec(0, 0) else None
    except TimeoutError:
        return None


def place(mode, pts, names, extra=0):
    """Choose one spot per quadrant name and point label so nothing overlaps at any plot width of the mode."""
    _, _, H = MODES[mode]
    ws = widths(mode, extra)
    dots = [{"kind": "lin", "a": x, "b": -DOT, "w": 2 * DOT, "y": (1 - y) * H - DOT, "h": 2 * DOT} for _, x, y, _ in pts]
    domains, order, every = {}, [], {}
    for q, nm in enumerate(names):
        size, bold, h = LINE["name"]
        cell = cell_box(q, H)
        spots = name_spots(q, text_width(nm, size, bold), h, cell)
        domains[("n", q)] = [c for c in spots if c.get("none") or (inside(c, cell, ws) and not any(boxhit(c, d, ws) for d in dots))]
        order.append(("n", q))
    crowd = []
    for k, (label, x, y, num) in enumerate(pts):
        cell = cell_box(cell_of(x, y), H)
        py = (1 - y) * H
        cands = []
        kinds = ("num",) if mode == "p" else ("label", "num")
        for kind in kinds:
            size, bold, h = LINE[kind]
            cands += around(x, py, text_width(label if kind == "label" else str(num), size, bold), h, kind, cell)
        domains[("p", k)] = [c for c in cands if inside(c, cell, ws) and not any(boxhit(c, d, ws) for d in dots)]
        every[("p", k)] = cands
        if mode == "p":
            for c in cands:
                c["num"] = False
        crowd.append((-sum(1 for _, x2, y2, _ in pts if abs(x2 - x) < .25 and abs(y2 - y) < .15), k))
    order += [("p", k) for _, k in sorted(crowd)]
    nodes = [0]
    for cap in range(len(order) + 1):
        got = search(order, domains, ws, cap, nodes)
        if got is not None:
            return got, True
        if nodes[0] > BUDGET:
            break
    got = {}
    for v in order:
        ok = [c for c in domains[v] if not any(hit(c, u, ws) for u in got.values())]
        got[v] = (ok or domains[v] or every[v])[0]
    return got, False


def css_pos(c, mode):
    k = "p" if mode == "p" else ""
    if c.get("none"):
        return ""
    if c["kind"] == "clamp":
        half = c["w"] / 2 + PAD
        left = f"clamp(calc({c['lo'] * 100:g}% + {half:.0f}px),{c['a'] * 100:.2f}%,calc({c['hi'] * 100:g}% - {half:.0f}px))"
    else:
        a, off = c["left"]
        left = f"calc({a * 100:.2f}% {'+' if off >= 0 else '-'} {abs(off):g}px)"
    out = f"--{k}l:{left};--{k}t:{c['y']:.0f}px;--{k}x:{c['tx']}"
    if "lead" in c:
        nx, ny = c["lead"]
        out += f";--{k}ll:{math.hypot(nx, ny):.1f}px;--{k}la:{math.degrees(math.atan2(ny, nx)):.1f}deg"
    return out


def plain(text):
    text = re.sub(r":[a-z]+\[([^|\]]*)(?:\|[^\]]*)?\]", r"\1", text)
    return re.sub(r"[*`]", "", text)


def axis(api, raw, what):
    title, _, ends = raw.partition("|")
    lo, _, hi = ends.partition("|")
    if not title.strip():
        api.err(f':::quadrant needs {what}="…" axis name, e.g. {{x="구현 비용" y="사용자 가치"}}')
    ko = api.lang == "ko"
    return (api.inline(title.strip()), api.inline(lo.strip() or ("낮음" if ko else "Low")),
            api.inline(hi.strip() or ("높음" if ko else "High")))


def render(api, label, attrs, lines):
    cap = api.caption(label)
    if attrs.get("class"):
        api.err(f":::quadrant: stray words {' '.join(attrs['class'])!r} in {{…}}; "
                f'quote axis names with spaces (x="구현 비용")')
    xt, xlo, xhi = axis(api, attrs.get("x", ""), "x")
    yt, ylo, yhi = axis(api, attrs.get("y", ""), "y")
    names, raw = [], []
    for ln in api.lines(lines):
        m = api.items(ln)
        n = re.match(r"^\s*=\s+(.*)$", ln)
        if n:
            names = api.cells(n.group(1))
            if len(names) != 4 or not all(names):
                api.err(f":::quadrant '=' line needs four quadrant names (top-left | top-right | bottom-left | "
                        f"bottom-right), got {len([x for x in names if x])}")
                names = []
        elif m:
            parts = api.cells(m.group(1))
            vals = re.match(r"^(-?\d*\.?\d+)\s*[,\s]\s*(-?\d*\.?\d+)$", parts[1]) if len(parts) > 1 else None
            if not parts[0] or not vals:
                api.err(f":::quadrant item '{parts[0]}' needs two numbers 'x y' between 0 and 1 (- 이름 | 0.3 0.8)")
                continue
            x, y = float(vals.group(1)), float(vals.group(2))
            bad = [v for v in (vals.group(1), vals.group(2)) if not 0 <= float(v) <= 1]
            if bad:
                api.err(f":::quadrant item '{parts[0]}' value {bad[0]} is outside 0–1")
                continue
            mk = parts[2] if len(parts) > 2 else ""
            raw.append((parts[0], x, y, api.mark(mk, "quadrant") if mk else ""))
        elif ln.strip():
            api.err(":::quadrant lines are '- 이름 | x y | mark?' or "
                    "'= 왼쪽 위 | 오른쪽 위 | 왼쪽 아래 | 오른쪽 아래'")
    if not raw:
        api.err(":::quadrant needs '- 이름 | x y' lines with x and y between 0 and 1")
        return ""
    by_cell = sorted(range(len(raw)), key=lambda k: (cell_of(raw[k][1], raw[k][2]), -raw[k][2], raw[k][1]))
    num = {k: i + 1 for i, k in enumerate(by_cell)}
    plain = lambda t: re.sub(r"[`*]|:[a-z]+\[|\]", "", t)
    pts = [(plain(t), x, y, num[k]) for k, (t, x, y, _) in enumerate(raw)]
    plain_names = [plain(n) for n in names]
    main = "s" if api.doc.slides else "d"
    modes = (main,) if main == "s" else ("d", "p")
    ywidth = max(20, math.ceil(max(text_width(re.sub(r"<[^>]+>", "", e), 12, False) for e in (ylo, yhi))))
    spots = {mode: place(mode, pts, plain_names, ywidth - 20) for mode in modes}
    if not spots[main][1]:
        api.warn(":::quadrant labels overlap on a wide screen; spread the values or shorten the names")
    elif "p" in spots and not spots["p"][1]:
        api.warn(":::quadrant point numbers overlap on a phone; spread the values of the points that share a spot")
    shown = lambda c: c is not None and not c.get("none")
    parts = []
    for q, nm in enumerate(names):
        cs = {m: spots[m][0].get(("n", q)) for m in modes}
        if not shown(cs[main]):
            api.warn(f":::quadrant name '{plain_names[q]}' does not fit its corner beside the points; shorten it")
        off = " ".join(f"{'p' if m == 'p' else 'd'}-off" for m in modes if not shown(cs[m]))
        style = ";".join(css_pos(cs[m], m) for m in modes if shown(cs[m]))
        parts.append(f'<span class="qd-nm q{q + 1}{" " + off if off else ""}" style="{style}">{api.inline(nm)}</span>')
    for k, (t, x, y, mk) in enumerate(raw):
        cs = [(m, spots[m][0].get(("p", k))) for m in modes]
        lines = ";".join(css_pos(c, m).split(";", 3)[3] for m, c in cs if c and "lead" in c)
        if lines:
            parts.append(f'<i class="qd-ld" style="left:{x * 100:.2f}%;top:{(1 - y) * 100:.2f}%;{lines}"></i>')
    for t, x, y, mk in raw:
        parts.append(f'<i class="qd-pt{" " + mk if mk else ""}" style="left:{x * 100:.2f}%;top:{(1 - y) * 100:.2f}%"></i>')
    fb = {k for k in range(len(raw)) if spots[main][0].get(("p", k), {}).get("num")}
    for k, (t, x, y, mk) in enumerate(raw):
        cs = {m: spots[m][0].get(("p", k)) for m in modes}
        style = ";".join(css_pos(cs[m], m) for m in modes if cs[m])
        cls = " ".join(c for c in ("qd-lb", "fb" if k in fb else "", mk) if c)
        parts.append(f'<span class="{cls}" style="{style}" title="{api.esc(plain(pts[k][0]))}"><span class="t">{api.inline(t)}</span>'
                     f'<span class="n">{num[k]}</span></span>')
    groups = []
    for q in range(4):
        ks = [k for k in by_cell if cell_of(raw[k][1], raw[k][2]) == q]
        head = api.inline(names[q]) if names else f"{yt} {yhi if q < 2 else ylo} · {xt} {xlo if q % 2 == 0 else xhi}"
        lis = "".join(f'<li class="{" ".join(c for c in ("fb" if k in fb else "", raw[k][3]) if c)}">'
                      f'<span class="n">{num[k]}</span><span>{api.inline(raw[k][0])}</span></li>' for k in ks)
        groups.append(f'<div class="qd-g"><b>{head}</b>{f"<ol>{lis}</ol>" if ks else ("<p>없음</p>" if api.lang == "ko" else "<p>None</p>")}</div>')
    art = (f'<div class="fig-art qd-wrap" style="--yw:{ywidth}px"><div class="qd-y"><span>{yhi}</span><b>{yt}</b><span>{ylo}</span></div>'
           f'<div class="qd">{"".join(parts)}</div>'
           f'<div class="qd-x"><span>{xlo}</span><b>{xt}</b><span>{xhi}</span></div></div>')
    return (f'<figure class="fig fig-quadrant{" has-fb" if fb else ""}">{cap}{art}'
            f'<div class="qd-key">{"".join(groups)}</div>\x03</figure>')
