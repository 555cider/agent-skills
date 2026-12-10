import re
from collections import defaultdict

LAYER_SYN = "'+++ 층 | 상자, 상자:mark'"
EDGE_SYN = "'- 출발 -> 도착, 도착 | 설명? | mark?'"
ARROW = re.compile(r"^(.+?)\s*(<->|-->|<--|<-|->)\s*(.+)$")

# x runs in units of a 1000-wide stage (0.1 % each), y in CSS px. Every px rule is checked at the
# narrowest stage the diagram is drawn at (WMIN); wider stages only move things further apart.
U, WMIN = 1000.0, 600.0
K = WMIN / U
BOX_FS, BOX_LH, BOX_PX, BOX_PY, BOX_BD, BOX_LINES = 14, 18, 10, 8, 2, 3
BAND_PAD, LAYER_FS, LAYER_LH = 12, 13, 17.5
CH_PAD, TRACK, MIN_CH, TOP_PAD = 10, 10, 44, 2
LB_FS, LB_H, LB_GAP = 12, 16, 3
PORT_SEP, LANE_SEP, CLR, SAME_X = 12, 10, 8, 6
RX, RY = 9.0, 6.0
BIDIR = ('<svg class="ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
         'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
         '<path d="M4 8h15"/><path d="m15 4 4 4-4 4"/><path d="M20 16H5"/><path d="m9 12-4 4 4 4"/></svg>')


def u(px):
    return px / K


def plain(s):
    return re.sub(r"[`*]", "", s)


def text_w(s, size):
    w = 0.0
    for ch in s:
        o = ord(ch)
        if 0xAC00 <= o <= 0xD7A3 or 0x3130 <= o <= 0x318F or 0x4E00 <= o <= 0x9FFF or ch in "·…":
            w += 1.0
        elif ch == " ":
            w += 0.3
        elif ch in "iIl.,:;|!'`":
            w += 0.32
        elif ch in "mwMW":
            w += 0.92
        elif ch in "()[]{}/-":
            w += 0.42
        elif ch.isupper() or ch.isdigit():
            w += 0.7
        else:
            w += 0.6
    return w * size


def wrap(s, size, width):
    lines, cur, widest = 0, 0.0, 0.0
    for word in plain(s).split():
        ww = text_w(word, size)
        widest = max(widest, ww)
        if cur and cur + text_w(" ", size) + ww <= width:
            cur += text_w(" ", size) + ww
        else:
            lines, cur = lines + 1, ww
    return max(lines, 1), widest


class Spec:
    def __init__(self):
        self.layers, self.boxes, self.edges = [], {}, []


def parse(api, attrs, lines):
    sp, raw, bad = Spec(), [], False
    for ln in api.lines(lines):
        s = ln.strip()
        if not s:
            continue
        if s.startswith("+++"):
            name, bar, rest = s[3:].partition("|")
            name = name.strip()
            if not name:
                api.err(f":::arch layer line needs a name: {LAYER_SYN}")
                bad = True
                continue
            if any(ly["name"] == name for ly in sp.layers):
                api.err(f":::arch layer '{name}' is listed twice")
                bad = True
                continue
            items = [b.strip() for b in rest.split(",")] if bar else []
            if not any(items):
                api.err(f":::arch layer '{name}' has no boxes: write '+++ {name} | 상자, 상자'")
                bad = True
                continue
            row = []
            for it in items:
                if not it:
                    api.err(f":::arch layer '{name}' has an empty box name between commas")
                    bad = True
                    continue
                m = re.match(r"^(.*?)\s*:([a-z]+)$", it)
                nm, mk = (m.group(1).strip(), m.group(2)) if m else (it, "")
                if nm in sp.boxes:
                    api.err(f":::arch box '{nm}' appears twice (layers '{sp.boxes[nm]['layer']}' and '{name}')")
                    bad = True
                    continue
                cls = api.mark(mk, "arch box") if mk else ""
                sp.boxes[nm] = {"layer": name, "mk": mk if cls else "", "cls": cls}
                row.append(nm)
            if row:
                sp.layers.append({"name": name, "boxes": row})
            continue
        m = api.items(ln)
        parts = api.cells(m.group(1)) if m else []
        a = ARROW.match(parts[0]) if parts else None
        if not a:
            api.err(f":::arch lines are {LAYER_SYN} or {EDGE_SYN}")
            bad = True
            continue
        src, kind = a.group(1).strip(), a.group(2)
        if kind not in ("->", "<->"):
            api.err(f":::arch arrow '{kind}' in '{parts[0]}': use '->' or '<->' (a removed line is marked del)")
            bad = True
            continue
        dsts = [d.strip() for d in a.group(3).split(",")]
        if not all(dsts):
            api.err(f":::arch edge '{parts[0]}' has an empty target between commas")
            bad = True
            continue
        extra = parts[1:]
        if len(extra) > 2:
            api.err(f":::arch edge '{parts[0]}' has {len(parts)} fields: {EDGE_SYN}")
            bad = True
            continue
        label, mk = "", ""
        if len(extra) == 1:
            if extra[0] in api.MARKS:
                mk = extra[0]
            else:
                label = extra[0]
        elif len(extra) == 2:
            label, mk = extra
        raw.append((src, kind, dsts, label, mk))
    if not sp.layers:
        if not bad:
            api.err(f":::arch needs {LAYER_SYN} lines")
        return None
    for src, kind, dsts, label, mk in raw:
        for d in dsts:
            missing = [x for x in (src, d) if x not in sp.boxes]
            if missing:
                api.err(f":::arch edge '{src} {kind} {d}': no box named '{missing[0]}'")
                bad = True
                continue
            if src == d:
                api.err(f":::arch edge '{src} {kind} {d}' points at its own box")
                bad = True
                continue
            emk = mk
            gone = [x for x in (src, d) if sp.boxes[x]["mk"] == "del"]
            if gone and not mk:
                emk = "del"
            elif gone and mk not in ("del", "ask", "hold"):
                api.warn(f":::arch edge '{src} {kind} {d}' is marked {mk} but box '{gone[0]}' is deleted")
            cls = api.mark(emk, "arch edge") if emk else ""
            sp.edges.append({"a": src, "b": d, "bi": kind == "<->", "label": label, "cls": cls, "arrow": kind})
    order = attrs.get("order", "auto")
    if order not in ("auto", "fixed"):
        api.err(f":::arch order '{order}' is not auto or fixed")
        bad = True
    sp.fixed = order == "fixed"
    return None if bad else sp


def place_row(n, C, prefs):
    G = [g / 2 for g in range(2 * C - 1)]
    base = (C - n) / 2

    def cost(j, p):
        c = abs(p - (base + j))
        return c * 0.01 + (abs(p - prefs[j]) if prefs[j] is not None else c * 0.5)

    INF = float("inf")
    dp = [[INF] * len(G) for _ in range(n)]
    back = [[-1] * len(G) for _ in range(n)]
    for g, p in enumerate(G):
        dp[0][g] = cost(0, p)
    for j in range(1, n):
        best, bi = INF, -1
        for g, p in enumerate(G):
            if g >= 2 and dp[j - 1][g - 2] < best:
                best, bi = dp[j - 1][g - 2], g - 2
            if bi >= 0:
                dp[j][g], back[j][g] = best + cost(j, p), bi
    g = min(range(len(G)), key=lambda x: dp[n - 1][x])
    out = [0.0] * n
    for j in range(n - 1, -1, -1):
        out[j] = G[g]
        g = back[j][g]
    return out


class Net:
    def __init__(self, k, xin, xout, tops, bots, lab):
        self.k, self.xin, self.xout, self.tops, self.bots, self.lab = k, xin, xout, tops, bots, lab
        self.l, self.r = min(tops + bots), max(tops + bots)
        self.track = (self.r - self.l) > u(2) or bool(lab)
        self.reach = u(text_w(plain(lab), LB_FS) * 1.06 + 8) if lab else 0.0
        self.y = None

    def region(self, xs):
        return sum(1 for x in xs if self.l - self.reach < x < self.r + self.reach)


def layout(sp, order, lw, rm=0.0, roomy=frozenset(), force=False):
    L = len(order)
    C = max(len(r) for r in order)
    x0, x1 = lw, U - u(14) - rm
    col = min((x1 - x0) / C, 330.0)
    start = x0 + ((x1 - x0) - C * col) / 2
    gap = max(col * 0.24, u(34))
    bw = min(col - gap, 260.0)
    hw = bw / 2
    where = {nm: (li, j) for li, row in enumerate(order) for j, nm in enumerate(row)}
    pos = {nm: (C - len(row)) / 2 + j for row in order for j, nm in enumerate(row)}
    nbr = defaultdict(list)
    for e in sp.edges:
        if where[e["a"]][0] != where[e["b"]][0]:
            nbr[e["a"]].append(e["b"])
            nbr[e["b"]].append(e["a"])
    for li in list(range(L)) + list(range(L - 1, -1, -1)) + list(range(L)):
        row = order[li]
        if len(row) < C:
            prefs = [sum(pos[n] for n in nbr[nm]) / len(nbr[nm]) if nbr[nm] else None for nm in row]
            for nm, p in zip(row, place_row(len(row), C, prefs)):
                pos[nm] = p
    cx = {nm: start + (pos[nm] + 0.5) * col for nm in where}

    pair = defaultdict(int)
    for e in sp.edges:
        pair[frozenset((e["a"], e["b"]))] += 1
    E = []
    for k, e in enumerate(sp.edges):
        (la, ja), (lb, jb) = where[e["a"]], where[e["b"]]
        d = {"k": k, "a": e["a"], "b": e["b"], "la": la, "lb": lb, "nets": [], "ch": None}
        if la == lb:
            n_pair = pair[frozenset((e["a"], e["b"]))]
            fits = not e["label"] or (n_pair == 1 and text_w(plain(e["label"]), LB_FS) * 1.06 + 16 <= gap * K)
            if abs(ja - jb) == 1 and n_pair <= 2 and fits:
                d["kind"] = "side"
            else:
                d["kind"], d["ch"] = "u", (la - 1 if la == 0 and L > 1 else la)
        else:
            d["kind"] = "down" if la < lb else "up"
        E.append(d)

    sides = defaultdict(list)
    for d in E:
        a, b, k = d["a"], d["b"], d["k"]
        if d["kind"] == "down":
            sides[(a, "B")].append((cx[b], k, 0))
            sides[(b, "T")].append((cx[a], k, 1))
        elif d["kind"] == "up":
            sides[(a, "T")].append((cx[b], k, 0))
            sides[(b, "B")].append((cx[a], k, 1))
        elif d["kind"] == "u":
            s = "T" if d["ch"] < d["la"] else "B"
            sides[(a, s)].append((cx[b], k, 0))
            sides[(b, s)].append((cx[a], k, 1))

    def ports(lane):
        warns, port, port_at = [], {}, {}
        for (nm, sd), lst in sorted(sides.items()):
            lst = sorted(lst, key=lambda t: (lane.get(t[1], t[0]), t[1], t[2]))
            n = len(lst)
            step = min(bw * 0.72 / (n - 1), bw * 0.3) if n > 1 else 0.0
            if n > 1 and step * K < PORT_SEP:
                warns.append(f":::arch box '{nm}' has {n} lines on one side; too many to keep apart")
            for i, (_, k, end) in enumerate(lst):
                port[(k, end)] = cx[nm] + (i - (n - 1) / 2) * step
                port_at[(k, end)] = (nm, sd)
        for d in E:
            if d["kind"] not in ("down", "up") or abs(d["la"] - d["lb"]) != 1:
                continue
            k, a, b = d["k"], d["a"], d["b"]
            lone = [len(sides[port_at[(k, e)]]) == 1 for e in (0, 1)]
            if all(lone):
                lo, hi = max(cx[a], cx[b]) - 0.36 * bw, min(cx[a], cx[b]) + 0.36 * bw
                if lo <= hi:
                    port[(k, 0)] = port[(k, 1)] = min(max((cx[a] + cx[b]) / 2, lo), hi)
            elif lone[0] and abs(port[(k, 1)] - cx[a]) <= 0.36 * bw:
                port[(k, 0)] = port[(k, 1)]
            elif lone[1] and abs(port[(k, 0)] - cx[b]) <= 0.36 * bw:
                port[(k, 1)] = port[(k, 0)]
        # a line arriving from above must not share an x with another line leaving the box above it: the two
        # stubs would read as one line or run along each other
        for (nm, sd), lst in sorted(sides.items()):
            if sd != "T":
                continue
            li = where[nm][0]
            for _, k, end in lst:
                above = [port[q] for q, (n2, s2) in port_at.items() if s2 == "B" and where[n2][0] == li - 1 and q[0] != k]
                x = port[(k, end)]
                if all(abs(x - q) >= u(SAME_X) for q in above):
                    continue
                mine = [port[(k2, e2)] for _, k2, e2 in lst if (k2, e2) != (k, end)]
                for step in (1, -1, 2, -2, 3, -3):
                    nx = x + step * u(PORT_SEP)
                    if abs(nx - cx[nm]) <= 0.42 * bw and all(abs(nx - o) >= u(PORT_SEP) for o in mine) \
                            and all(abs(nx - q) >= u(SAME_X) for q in above):
                        port[(k, end)] = nx
                        break
        return warns, port, port_at

    blocked = defaultdict(list)
    for nm, (li, _) in where.items():
        blocked[li].append((cx[nm] - hw - u(CLR), cx[nm] + hw + u(CLR)))
    for d in E:
        if d["kind"] == "side":
            lo, hi = sorted((cx[d["a"]], cx[d["b"]]))
            blocked[d["la"]].append((lo + hw, hi - hw))
    lo_lim, hi_lim = lw + u(4), U - u(6)
    skips = sorted((d for d in E if d["kind"] in ("down", "up") and abs(d["la"] - d["lb"]) >= 2),
                   key=lambda d: (abs(d["la"] - d["lb"]), d["k"]))

    def lanes(port, port_at):
        occupied, lane, need = defaultdict(list), {}, 0
        for d in skips:
            k, la, lb = d["k"], d["la"], d["lb"]
            mids = range(min(la, lb) + 1, max(la, lb))
            xa, xb = port[(k, 0)], port[(k, 1)]
            bad = [iv for li in mids for iv in blocked[li]]
            bad += [(x - u(LANE_SEP), x + u(LANE_SEP)) for li in mids for x in occupied[li]]
            sa, sb = ("B", "T") if d["kind"] == "down" else ("T", "B")
            near_a, near_b = [], []
            for key, (nm, sd) in port_at.items():
                if key[0] == k:
                    continue
                if where[nm][0] == la and sd == sa:
                    near_a.append(port[key])
                elif where[nm][0] == lb and sd == sb:
                    near_b.append(port[key])
            bad += [(x - u(LANE_SEP), x + u(LANE_SEP)) for x in near_a + near_b]
            cands = [xa, xb, lo_lim, hi_lim] + [v for iv in bad for v in iv]
            ok = [c for c in cands if lo_lim <= c <= hi_lim and not any(p < c < q for p, q in bad)]

            def cost(c):
                # every other port passed on the way to or from the lane is a likely crossing
                cut = sum(1 for x in near_a if min(xa, c) < x < max(xa, c))
                cut += sum(1 for x in near_b if min(xb, c) < x < max(xb, c))
                return (round(cut * u(60) + abs(xa - c) + abs(c - xb), 6), abs(c - xa), c)
            if ok:
                x = min(ok, key=cost)
            else:
                need += 1
                x = hi_lim
            lane[k] = x
            for li in mids:
                occupied[li].append(x)
        return lane, need

    warns, port, port_at = ports({})
    lane, need = lanes(port, port_at)
    if need and not force:
        return None, need
    if lane:
        warns, port, port_at = ports(lane)
        lane, need = lanes(port, port_at)
        if need and not force:
            return None, need

    nets = defaultdict(list)
    for d in E:
        k, la, lb = d["k"], d["la"], d["lb"]
        lab = sp.edges[k]["label"]
        if d["kind"] == "u":
            xa, xb = port[(k, 0)], port[(k, 1)]
            nt = Net(k, xa, xb, [xa, xb], [], lab) if d["ch"] == la else Net(k, xa, xb, [], [xa, xb], lab)
            d["nets"] = [(d["ch"], nt)]
        elif d["kind"] == "down":
            xa, xb = port[(k, 0)], port[(k, 1)]
            if lb == la + 1:
                d["nets"] = [(la, Net(k, xa, xb, [xa], [xb], lab))]
            else:
                xl = lane[k]
                d["nets"] = [(la, Net(k, xa, xl, [xa], [xl], lab))]
                d["nets"] += [(c, Net(k, xl, xl, [xl], [xl], "")) for c in range(la + 1, lb - 1)]
                d["nets"].append((lb - 1, Net(k, xl, xb, [xl], [xb], "")))
        elif d["kind"] == "up":
            xa, xb = port[(k, 0)], port[(k, 1)]
            if la == lb + 1:
                d["nets"] = [(lb, Net(k, xa, xb, [xb], [xa], lab))]
            else:
                xl = lane[k]
                d["nets"] = [(la - 1, Net(k, xa, xl, [xl], [xa], lab))]
                d["nets"] += [(c, Net(k, xl, xl, [xl], [xl], "")) for c in range(la - 2, lb, -1)]
                d["nets"].append((lb, Net(k, xl, xb, [xb], [xl], "")))
        for c, nt in d["nets"]:
            nets[c].append(nt)

    def cost(e, f):
        c = sum(1 for x in e.bots if f.l < x < f.r) + sum(1 for x in f.tops if e.l < x < e.r)
        c += 1000 * sum(1 for x in e.bots for y in f.tops if abs(x - y) < u(SAME_X))
        # a label sits just above its own track: stubs reaching below it from the top, or leaving an
        # upper track downward, would run through the label
        return c + 0.3 * (e.region(f.tops) if e.reach else 0) + 0.3 * (f.region(e.bots) if f.reach else 0)

    def apart(e, f, m):
        if f.l - m < e.r and e.l < f.r + m:
            return True
        if e.reach and f.reach:
            return f.l - f.reach < e.r + e.reach and e.l - e.reach < f.r + f.reach
        return bool((e.reach and e.region(f.tops)) or (f.reach and f.region(e.tops)))

    ch_h = {}
    for c in range(-1, L):
        T = [nt for nt in nets[c] if nt.track]
        rem, seq = list(T), []
        while rem:
            best = min(rem, key=lambda e: (sum(cost(e, f) - cost(f, e) for f in rem if f is not e), e.l, e.k))
            seq.append(best)
            rem.remove(best)
        pc = {(id(e), id(f)): cost(e, f) for e in seq for f in seq if e is not f}

        def total(s):
            return sum(pc[(id(s[i]), id(s[j]))] for i in range(len(s)) for j in range(i + 1, len(s)))
        for _ in range(4):
            moved = False
            for e in list(seq):
                rest = [f for f in seq if f is not e]
                trial = min((rest[:p] + [e] + rest[p:] for p in range(len(seq))), key=total)
                if total(trial) < total(seq):
                    seq, moved = trial, True
            if not moved:
                break
        level, m = {}, u(LANE_SEP)
        for i, e in enumerate(seq):
            level[id(e)] = max([level[id(f)] + 1 for f in seq[:i] if apart(e, f, m)], default=0)
        nlev = max(level.values(), default=-1) + 1
        labeled = {level[id(e)] for e in T if e.lab}
        below = {level[id(e)] for e in T if e.lab and e.k in roomy}
        ys, y = [], CH_PAD
        for t in range(nlev):
            if t in labeled:
                y += LB_H + LB_GAP + (LB_GAP if t else 0)
            elif t:
                y += TRACK
            if t - 1 in below:
                y += LB_H + LB_GAP
            ys.append(y)
        end = (ys[-1] + CH_PAD + (LB_H + LB_GAP if nlev - 1 in below else 0)) if ys else 0
        used = bool(nets[c])
        h = max(MIN_CH, end) if (used or 0 <= c < L - 1) else 0
        shift = (h - end) / 2 if ys else 0
        for e in T:
            e.y = ys[level[id(e)]] + shift
        ch_h[c] = h

    lines_max, warn_box = 1, []
    inner = bw * K - 2 * BOX_PX - 2 * BOX_BD
    for nm in where:
        n, widest = wrap(nm, BOX_FS, inner)
        if widest > inner:
            warn_box.append(nm)
        lines_max = max(lines_max, n)
    for nm in warn_box:
        warns.append(f":::arch box '{nm}' does not fit {C} boxes in a row; shorten the name or move a box to another layer")
    if lines_max > BOX_LINES:
        warns.append(f":::arch a box name needs {lines_max} lines at {C} boxes in a row; shorten it")
    box_h = round(lines_max * BOX_LH + 2 * BOX_PY + 2 * BOX_BD)
    band_h = box_h + 2 * BAND_PAD

    y = TOP_PAD
    ch_top, band_top = {}, []
    ch_top[-1] = y
    y += ch_h[-1]
    for li in range(L):
        band_top.append(y)
        y += band_h
        ch_top[li] = y
        y += ch_h[li]
    H = y + TOP_PAD
    btop = {nm: band_top[where[nm][0]] + BAND_PAD for nm in where}

    paths = []
    for d in E:
        k, a, b = d["k"], d["a"], d["b"]
        if d["kind"] == "side":
            same = [e for e in E if e["kind"] == "side" and {e["a"], e["b"]} == {a, b}]
            off = 0 if len(same) == 1 else (-6 if same[0] is d else 6)
            yy = btop[a] + box_h / 2 + off
            sgn = 1 if cx[b] > cx[a] else -1
            pts = [(cx[a] + sgn * hw, yy), (cx[b] - sgn * hw, yy)]
        else:
            first = d["nets"][0][1]
            if d["kind"] == "down" or (d["kind"] == "u" and d["ch"] == d["la"]):
                y0 = btop[a] + box_h
            else:
                y0 = btop[a]
            if d["kind"] == "up" or (d["kind"] == "u" and d["ch"] == d["la"]):
                y1 = btop[b] + box_h
            else:
                y1 = btop[b]
            x = first.xin
            pts = [(x, y0)]
            for c, nt in d["nets"]:
                if nt.track:
                    nt.y += ch_top[c]
                    pts += [(x, nt.y), (nt.xout, nt.y)]
                    x = nt.xout
            pts.append((x, y1))
        paths.append(simplify(pts))

    segs = [list(zip(p, p[1:])) for p in paths]
    cross = clash = 0
    for i in range(len(segs)):
        for j in range(i + 1, len(segs)):
            for s in segs[i]:
                for t in segs[j]:
                    c, o = meet(s, t)
                    cross += c
                    clash += o
    rects = {nm: (cx[nm] - hw, btop[nm], cx[nm] + hw, btop[nm] + box_h) for nm in where}
    for ss in segs:
        for (p, q) in ss:
            for (rx0, ry0, rx1, ry1) in rects.values():
                if hits(p, q, rx0 + 0.5, ry0 + 0.5, rx1 - 0.5, ry1 - 0.5):
                    clash += 1
    return {"order": order, "rm": rm, "cross": cross, "clash": clash, "E": E, "paths": paths, "cx": cx, "hw": hw, "bw": bw,
            "btop": btop, "box_h": box_h, "band_top": band_top, "band_h": band_h, "H": H, "nets": nets,
            "ch_top": ch_top, "ch_h": ch_h, "warns": warns, "lw": lw, "gap": gap, "C": C}, 0


def meet(s, t):
    (ax, ay), (bx, by) = s
    (cx_, cy), (dx, dy) = t
    sh, th = abs(ay - by) < 1e-6, abs(cy - dy) < 1e-6
    e = 1e-6
    if sh and not th:
        return int(min(ax, bx) + e < cx_ < max(ax, bx) - e and min(cy, dy) + e < ay < max(cy, dy) - e), 0
    if th and not sh:
        return meet(t, s)
    if sh and th:
        same = abs(ay - cy) < 1.5 and min(max(ax, bx), max(cx_, dx)) - max(min(ax, bx), min(cx_, dx)) > 1
        return 0, int(same)
    same = abs(ax - cx_) < u(1.5) and min(max(ay, by), max(cy, dy)) - max(min(ay, by), min(cy, dy)) > 1
    return 0, int(same)


def hits(p, q, x0, y0, x1, y1):
    (ax, ay), (bx, by) = p, q
    return max(ax, bx) > x0 and min(ax, bx) < x1 and max(ay, by) > y0 and min(ay, by) < y1


def simplify(pts):
    out = []
    for p in pts:
        if out and abs(out[-1][0] - p[0]) < 1e-6 and abs(out[-1][1] - p[1]) < 1e-6:
            continue
        if len(out) >= 2:
            (ax, ay), (bx, by) = out[-2], out[-1]
            if (abs(ax - bx) < 1e-6 and abs(bx - p[0]) < 1e-6) or (abs(ay - by) < 1e-6 and abs(by - p[1]) < 1e-6):
                out[-1] = p
                continue
        out.append(p)
    return out


def path_d(pts):
    def seg_len(p, q):
        return abs(p[0] - q[0]) if abs(p[1] - q[1]) < 1e-6 else abs(p[1] - q[1])

    def toward(p, q, r):
        if abs(p[1] - q[1]) < 1e-6:
            return (p[0] + (r if q[0] > p[0] else -r), p[1])
        return (p[0], p[1] + (r if q[1] > p[1] else -r))

    def rad(p, q, n_ends):
        horiz = abs(p[1] - q[1]) < 1e-6
        return min(RX if horiz else RY, seg_len(p, q) / n_ends)

    out = [f"M{pts[0][0]:.1f} {pts[0][1]:.1f}"]
    for i in range(1, len(pts) - 1):
        a, c, b = pts[i - 1], pts[i], pts[i + 1]
        r1 = rad(c, a, 1 if i == 1 else 2)
        r2 = rad(c, b, 1 if i == len(pts) - 2 else 2)
        p1, p2 = toward(c, a, r1), toward(c, b, r2)
        out.append(f"L{p1[0]:.1f} {p1[1]:.1f}Q{c[0]:.1f} {c[1]:.1f} {p2[0]:.1f} {p2[1]:.1f}")
    out.append(f"L{pts[-1][0]:.1f} {pts[-1][1]:.1f}")
    return "".join(out)


def tip(p, q):
    if abs(p[0] - q[0]) < 1e-6:
        return "d" if q[1] > p[1] else "u"
    return "r" if q[0] > p[0] else "l"


def inversions(order, base):
    n = 0
    for row, ref in zip(order, base):
        r = [ref.index(x) for x in row]
        n += sum(1 for i in range(len(r)) for j in range(i + 1, len(r)) if r[i] > r[j])
    return n


def evaluate(sp, order, lw):
    rm = 0.0
    for _ in range(6):
        res, need = layout(sp, order, lw, rm)
        if res:
            return res
        rm += u(LANE_SEP) * need + u(8)
    return layout(sp, order, lw, rm, force=True)[0]


def search(sp, lw):
    base = [ly["boxes"][:] for ly in sp.layers]
    first = evaluate(sp, base, lw)
    if sp.fixed:
        return first, first
    score = lambda r: (r["clash"], r["cross"], inversions(r["order"], base))
    best = first
    where = {nm: li for li, row in enumerate(base) for nm in row}
    adj = defaultdict(list)
    for e in sp.edges:
        adj[e["a"]].append(e["b"])
        adj[e["b"]].append(e["a"])
    cur = [row[:] for row in base]

    def sweep(rng, above):
        for li in rng:
            rank = {nm: (j + 0.5) / len(cur[lj]) for lj in range(len(cur)) for j, nm in enumerate(cur[lj])}

            def key(nm):
                ns = [rank[n] for n in adj[nm] if (where[n] < li if above else where[n] > li)]
                return sum(ns) / len(ns) if ns else rank[nm]
            cur[li] = sorted(cur[li], key=key)

    L = len(base)
    for _ in range(2):
        for rng, above in ((range(1, L), True), (range(L - 2, -1, -1), False)):
            sweep(rng, above)
            r = evaluate(sp, [row[:] for row in cur], lw)
            if r and score(r) < score(best):
                best = r
    budget = 300
    for _ in range(4):
        better = False
        for li in range(L):
            for j in range(len(best["order"][li]) - 1):
                budget -= 1
                if budget < 0:
                    return best, first
                o = [row[:] for row in best["order"]]
                o[li][j], o[li][j + 1] = o[li][j + 1], o[li][j]
                r = evaluate(sp, o, lw)
                if r and score(r) < score(best):
                    best, better = r, True
        if not better:
            break
    return best, first


def place_labels(sp, R):
    # checked at WMIN: a centred label keeps its % centre and a pinned one its px gap, so wider stages only
    # move everything else away from it
    warns, out, failed = [], [], []
    obst = []
    for k, p in enumerate(R["paths"]):
        for (a, b) in zip(p, p[1:]):
            x0, x1 = sorted((a[0] * K, b[0] * K))
            y0, y1 = sorted((a[1], b[1]))
            obst.append(((x0 - 2.5, y0 - 2.5, x1 + 2.5, y1 + 2.5), k))
            if y0 == y1:
                # a label must not read as the label of another edge's horizontal run
                obst.append(((x0 - 2.5, y0 - 7, x1 + 2.5, y1 + 7), -1 - k))
    for nm, x in R["cx"].items():
        obst.append((((x - R["hw"]) * K, R["btop"][nm], (x + R["hw"]) * K, R["btop"][nm] + R["box_h"]), None))
    for t in R["band_top"]:
        obst.append(((0, t, R["lw"] * K, t + R["band_h"]), None))
    left, right = R["lw"] * K + 4, WMIN - 4

    def free(rc, own):
        return rc[0] >= left and rc[2] <= right and not any(
            rc[0] < o[2] and o[0] < rc[2] and rc[1] < o[3] and o[1] < rc[3] for o, k in obst if k != -1 - own)

    todo = [d for d in R["E"] if sp.edges[d["k"]]["label"]]
    todo.sort(key=lambda d: (d["kind"] != "side", abs(d["nets"][0][1].xout - d["nets"][0][1].xin) if d["nets"] else 0, d["k"]))
    for d in todo:
        text = sp.edges[d["k"]]["label"]
        w = text_w(plain(text), LB_FS) * 1.06 + 8
        cands = []
        if d["kind"] == "side":
            p, q = R["paths"][d["k"]][0], R["paths"][d["k"]][-1]
            cands.append(("c", (p[0] + q[0]) / 2, p[1] - LB_GAP - LB_H, 0))
        else:
            for n, (_, nt) in enumerate(x for x in d["nets"] if x[1].track):
                lo, hi = sorted((nt.xin, nt.xout))
                rows = ((nt.y - LB_GAP - LB_H, nt.tops, 0), (nt.y + LB_GAP, nt.bots, 1000))
                for top, stubs, pen in rows:
                    pen += 2000 * n
                    if (hi - lo) * K > 2:
                        mid, steps = (lo + hi) / 2, max(int((hi - lo) * K / 3), 1)
                        cands += [("c", x, top, pen + abs(x - mid) * K)
                                  for x in [mid] + [lo + (hi - lo) * i / steps for i in range(steps + 1)]]
                    for x in stubs:
                        cands += [("r", x, top, pen + 500), ("l", x, top, pen + 500)]
        best = None
        for mode, x, top, pen in cands:
            px = x * K
            rc = {"c": (px - w / 2, top, px + w / 2, top + LB_H), "r": (px + 4, top, px + 4 + w, top + LB_H),
                  "l": (px - 4 - w, top, px - 4, top + LB_H)}[mode]
            sc = (0 if free(rc, d["k"]) else 1, round(pen, 3), x, mode)
            if best is None or sc < best[0]:
                best = (sc, rc, mode, x, top)
        if best[0][0]:
            failed.append(d["k"])
            warns.append(f":::arch label '{plain(text)}' has no free spot; shorten it")
        obst.append((best[1], None))
        out.append((d["k"], best[2], best[3], best[4]))
    return out, warns, failed


def render(api, label, attrs, lines):
    sp = parse(api, attrs, lines)
    if sp is None:
        return ""
    need = 56.0
    for ly in sp.layers:
        t = plain(ly["name"])
        ww = max(text_w(w, LAYER_FS) for w in t.split())
        need = max(need, ww, min(text_w(t, LAYER_FS), max(ww, text_w(t, LAYER_FS) / 2 + LAYER_FS)))
    need = min(need, 150.0)
    lw = u(need + 26)
    R, first = search(sp, lw)
    labels, lwarn, failed = place_labels(sp, R)
    if failed:
        # room under the tracks whose label found no spot above, then a second try; lines keep their shape
        R2 = layout(sp, R["order"], lw, R["rm"], frozenset(failed), force=True)[0]
        second = place_labels(sp, R2)
        if len(second[2]) < len(failed):
            R, (labels, lwarn, failed) = R2, second
    for ly in sp.layers:
        n, widest = wrap(ly["name"], LAYER_FS, need)
        if widest > need or n * LAYER_LH > R["band_h"] - 4:
            api.warn(f":::arch layer name '{plain(ly['name'])}' is too long for the layer column; shorten it")
    for w in R["warns"] + lwarn:
        api.warn(w)
    if R["clash"]:
        api.warn(":::arch could not route every line clear of boxes and other lines; split a layer or drop an edge")

    pct = lambda x: f"{x / 10:.2f}%"
    H = R["H"]
    art = []
    for ly, t in zip(sp.layers, R["band_top"]):
        art.append(f'<div class="ar-band" style="top:{t:.0f}px;height:{R["band_h"]}px">'
                   f'<span style="width:{pct(R["lw"])}">{api.inline(ly["name"])}</span></div>')
    svg = []
    tips = []
    for d, pts in zip(R["E"], R["paths"]):
        e = sp.edges[d["k"]]
        cls = f' class="{e["cls"]}"' if e["cls"] else ""
        svg.append(f'<path{cls} data-e="{d["k"]}" d="{path_d(pts)}"/>')
        ends = [(pts[-2], pts[-1])] + ([(pts[1], pts[0])] if e["bi"] else [])
        for p, q in ends:
            tips.append(f'<i class="ar-tip {tip(p, q)}{" " + e["cls"] if e["cls"] else ""}" '
                        f'style="left:{pct(q[0])};top:{q[1]:.1f}px"></i>')
    art.append(f'<svg class="ar-svg" viewBox="0 0 {U:.0f} {H:.0f}" preserveAspectRatio="none" '
               f'style="height:{H:.0f}px" aria-hidden="true">{"".join(svg)}</svg>')
    for nm, x in R["cx"].items():
        b = sp.boxes[nm]
        cls = f' {b["cls"]}' if b["cls"] else ""
        art.append(f'<div class="ar-box{cls}" style="left:{pct(x - R["hw"])};top:{R["btop"][nm]:.0f}px;'
                   f'width:{pct(R["bw"])};height:{R["box_h"]}px"><b>{api.inline(nm)}</b></div>')
    art += tips
    for k, mode, x, top in labels:
        e = sp.edges[k]
        cls = f' {e["cls"]}' if e["cls"] else ""
        art.append(f'<span class="ar-lb {mode}{cls}" style="left:{pct(x)};top:{top:.1f}px">'
                   f'{api.inline(e["label"])}</span>')
    stage = (f'<div class="ar" style="height:{H:.0f}px" data-crossings="{R["cross"]}" '
             f'data-crossings-as-written="{first["cross"]}">{"".join(art)}</div>')

    calls = defaultdict(list)
    for e in sp.edges:
        calls[e["a"]].append(e)

    def li(cls, body):
        return f'<li class="{cls}">{body}</li>' if cls else f"<li>{body}</li>"

    listing = []
    for ly in sp.layers:
        items = []
        for nm in ly["boxes"]:
            to = []
            for e in calls[nm]:
                icon = BIDIR if e["bi"] else api.icon("arrow-right", 15)
                note = f'<small>{api.inline(e["label"])}</small>' if e["label"] else ""
                to.append(li(e["cls"], f'{icon}<span>{api.inline(e["b"])}</span>{note}'))
            sub = f'<ul class="ar-to">{"".join(to)}</ul>' if to else ""
            items.append(li(sp.boxes[nm]["cls"], f"<b>{api.inline(nm)}</b>{sub}"))
        listing.append(f'<div class="ar-ll"><b>{api.inline(ly["name"])}</b><ul>{"".join(items)}</ul></div>')
    return (f'<figure class="fig fig-arch">{api.caption(label)}<div class="fig-art">{stage}</div>'
            f'<div class="ar-list">{"".join(listing)}</div>\x03</figure>')
