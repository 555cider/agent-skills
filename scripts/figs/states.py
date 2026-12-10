import itertools
import math
import re

MAX_STATES = 12
NAME_PX, NAME_LH, DESC_PX, DESC_LH, LBL_PX, LBL_LH = 14, 19, 12, 16, 12, 16
PAD_X, PAD_Y = 12, 9
MIN_BOX, MIN_BOX_TB = 88, 120
MIN_GAP, MIN_GAP_TB = 48, 40
CGAP, CGAP_TB = 68, 56
LANE, SLOT, LOOP, START_GAP, MARGIN = 30, 18, 28, 40, 6
TARGET_W, MAX_LR = 860, 1040
BUCKET, MIN_FIT, MAX_FIT, FIT_SCALE = 40, 400, 1080, .85
HEAD = re.compile(r"^(.+?)\s*(<->|->)\s*(.+)$")
INIT = "[*]"
GAP, MIN_SEP = 3, 12
MASKS = itertools.count(1)
LINE_FORMS = "'- 상태 -> 상태 | 사건 | mark?' or '= 상태 | 설명 | mark?'"


def plain(s):
    s = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", s)
    return re.sub(r"[`*]", "", s)


def char_w(ch):
    o = ord(ch)
    if 0x1100 <= o <= 0x11FF or 0x2E80 <= o <= 0xA4CF or 0xAC00 <= o <= 0xD7A3 or 0xF900 <= o <= 0xFAFF \
            or 0xFF00 <= o <= 0xFF60:
        return 1.0
    if ch == " ":
        return .3
    if ch in "il.,:;'|!·()[]":
        return .38
    if ch in "mwMW%@":
        return .92
    if ch.isupper():
        return .7
    if ch.isascii():
        return .6
    return 1.0


def text_w(s, px, bold=False):
    return sum(char_w(c) for c in plain(s)) * px * (1.05 if bold else 1)


def wrap(s, px, limit, bold=False):
    lines, cur = [], ""
    for w in plain(s).split():
        t = f"{cur} {w}" if cur else w
        if cur and text_w(t, px, bold) > limit:
            lines.append(cur)
            cur = w
        else:
            cur = t
    return lines + [cur] if cur else lines or [""]


def fit(s, px, n, bold=False):
    lo = max((text_w(w, px, bold) for w in plain(s).split()), default=0)
    hi = text_w(s, px, bold)
    w = math.ceil(lo)
    while w < hi and len(wrap(s, px, w, bold)) > n:
        w += 2
    return min(max(w, lo), hi)


def label_size(text, limit):
    one = text_w(text, LBL_PX)
    w = one if one <= limit else fit(text, LBL_PX, max(1, len(wrap(text, LBL_PX, limit))))
    lines = len(wrap(text, LBL_PX, w + .5))
    return w + 10, lines * LBL_LH + 2, lines > 1


def parse(api, lines):
    states, edges, seen, start, ends = {}, [], set(), [], []

    def state(name):
        if name not in states:
            states[name] = {"desc": "", "cls": "", "declared": False}
        return states[name]

    for ln in api.lines(lines):
        if not ln.strip():
            continue
        d = re.match(r"^\s*=\s+(.*)$", ln)
        m = api.items(ln)
        if d:
            parts = api.cells(d.group(1))
            if not parts[0] or parts[0] == INIT or len(parts) > 3:
                api.err(":::states state lines are '= 상태 | 설명 | mark?'")
                continue
            st = state(parts[0])
            if st["declared"]:
                api.err(f":::states state '{parts[0]}' is declared twice")
                continue
            st["declared"] = True
            st["desc"] = parts[1] if len(parts) > 1 else ""
            st["cls"] = api.mark(parts[2], "states") if len(parts) > 2 and parts[2] else ""
            continue
        parts = api.cells(m.group(1)) if m else []
        h = HEAD.match(parts[0]) if parts else None
        if not h or len(parts) > 3:
            api.err(f":::states lines are {LINE_FORMS}")
            continue
        a, op, b = h.group(1).strip(), h.group(2), h.group(3).strip()
        text = parts[1] if len(parts) > 1 else ""
        cls = api.mark(parts[2], "states") if len(parts) > 2 and parts[2] else ""
        if a == INIT and b == INIT or op == "<->" and INIT in (a, b):
            api.err(f":::states '{a} {op} {b}': '[*]' only starts ('[*] -> 상태') or ends ('상태 -> [*]')")
            continue
        if a == INIT:
            state(b)
            start.append(b)
            continue
        if b == INIT:
            state(a)
            ends.append(a)
            continue
        pair = [(a, b, text)]
        if op == "<->":
            ev = [t.strip() for t in text.split(" · ")] if text else ["", ""]
            if len(ev) != 2 or a == b:
                api.err(f":::states '{a} <-> {b}' takes two events: '가는 사건 · 오는 사건'")
                continue
            pair = [(a, b, ev[0]), (b, a, ev[1])]
        for x, y, t in pair:
            state(x)
            state(y)
            if (x, y) in seen:
                api.err(f":::states transition '{x} -> {y}' is given twice; put both events on one line")
                continue
            seen.add((x, y))
            edges.append({"a": x, "b": y, "text": t, "cls": cls, "n": len(edges)})
    return states, edges, start, ends


def longest_path(names, edges, start, ends):
    idx = {s: i for i, s in enumerate(names)}
    succ = [[] for _ in names]
    for e in edges:
        a, b = idx[e["a"]], idx[e["b"]]
        if a != b and b not in succ[a]:
            succ[a].append(b)
    s = idx[start]
    parent = {(1 << s, s): None}
    frontier = [(1 << s, s)]
    while True:
        nxt = []
        for mask, v in frontier:
            for w in succ[v]:
                key = (mask | 1 << w, w)
                if not mask >> w & 1 and key not in parent:
                    parent[key] = (mask, v)
                    nxt.append(key)
        if not nxt:
            break
        frontier = nxt
    final = {idx[e] for e in ends}
    key = next((k for k in frontier if k[1] in final), frontier[0])
    path = []
    while key:
        path.append(names[key[1]])
        key = parent[key]
    return path[::-1]


def seg_hits_rect(p, q, r):
    x0, y0, x1, y1 = r
    (px, py), (qx, qy) = p, q
    t0, t1, dx, dy = 0.0, 1.0, qx - px, qy - py
    for pp, qq in ((-dx, px - x0), (dx, x1 - px), (-dy, py - y0), (dy, y1 - py)):
        if pp == 0:
            if qq < 0:
                return False
            continue
        t = qq / pp
        if pp < 0:
            t0 = max(t0, t)
        else:
            t1 = min(t1, t)
        if t0 > t1:
            return False
    return True


def poly_hits_rect(pts, r):
    return any(seg_hits_rect(pts[i], pts[i + 1], r) for i in range(len(pts) - 1))


def rects_meet(a, b):
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def grow(r, d):
    return (r[0] - d, r[1] - d, r[2] + d, r[3] + d)


def cubic(p0, p1, p2, p3, t):
    u = 1 - t
    return tuple(u * u * u * p0[i] + 3 * u * u * t * p1[i] + 3 * u * t * t * p2[i] + t * t * t * p3[i] for i in (0, 1))


def other_end(e, s):
    return e["b"] if e["a"] == s else e["a"] if e["b"] == s else None


class Layout:

    def __init__(self, names, states, edges, main, tb):
        self.names, self.states, self.edges, self.main, self.tb = names, states, edges, main, tb
        self.col = {s: i for i, s in enumerate(main)}
        self.row = {s: 0 for s in main}
        self.measure()
        self.place_side()

    def ext(self, w, h):
        return (h, w) if self.tb else (w, h)

    def measure(self):
        if self.tb:
            need = max(text_w(s, NAME_PX, True) if text_w(s, NAME_PX, True) <= 170 else fit(s, NAME_PX, 2, True)
                       for s in self.names)
            self.bw = max(MIN_BOX_TB, math.ceil(need) + 2 * PAD_X + 4)
        else:
            self.bw = max(MIN_BOX, math.ceil(max(fit(s, NAME_PX, 2, True) for s in self.names)) + 2 * PAD_X + 4)
        inner = self.bw - 2 * PAD_X - 4
        lines = [(len(wrap(s, NAME_PX, inner, True)),
                  len(wrap(self.states[s]["desc"], DESC_PX, inner)) if self.states[s]["desc"] else 0)
                 for s in self.names]
        self.hb = max(2 * PAD_Y + 3 + n * NAME_LH + (d * DESC_LH + 2 if d else 0) for n, d in lines)
        self.hm, self.hc = (self.hb / 2, self.bw / 2) if self.tb else (self.bw / 2, self.hb / 2)

    def place_side(self):
        legs = set()
        for e in self.edges:
            if e["a"] in self.col and e["b"] in self.col and e["a"] != e["b"]:
                ca, cb = self.col[e["a"]], self.col[e["b"]]
                if cb < ca or cb > ca + 1:
                    legs |= {(-1 if cb < ca else 1, ca, 0), (-1 if cb < ca else 1, cb, 0)}
        n = len(self.main)
        pm, pc = 2 * self.hm + 80, 2 * self.hc + CGAP
        box = lambda cc, rr: (cc * pm - self.hm, rr * pc - self.hc, cc * pm + self.hm, rr * pc + self.hc)
        taken = {(0, c) for c in range(n)}
        side = [s for s in self.names if s not in self.col]
        while side:
            pick, anchor = side[0], None
            for s in side:
                anchor = next((o for e in self.edges for o in [other_end(e, s)] if o in self.col and o != s), None)
                if anchor:
                    pick = s
                    break
            side.remove(pick)
            a_col, a_row = (self.col[anchor], self.row[anchor]) if anchor else (0, 0)
            pref = -1 if a_row <= 0 else 1
            best = None
            for c in range(-1, n + 1):
                for sign in (-1, 1):
                    r = next(sign * d for d in range(1, len(self.names) + 2) if (sign * d, c) not in taken)
                    cost = 3 * abs(c - a_col) + 4 * (abs(r) - 1) + (0 if sign == pref else 1) + (0 if 0 <= c < n else 6)
                    cost += 30 * sum(1 for g, lc, d in legs if g == sign and lc == c and abs(r) > d)
                    me, new_legs = (c * pm, r * pc), []
                    for e in self.edges:
                        o = other_end(e, pick)
                        if o not in self.col or o == pick:
                            continue
                        oc = self.col[o]
                        if self.row[o] == r:
                            if abs(oc - c) > 1 or (r, min(c, oc) + 1) in taken:
                                new_legs += [(sign, c, abs(r)), (sign, oc, abs(r))]
                                cost += 40 * sum(1 for rr, cc in taken if rr * sign > abs(r) and cc in (c, oc))
                            continue
                        them = (oc * pm, self.row[o] * pc)
                        sg = 1 if them[1] > me[1] else -1
                        p1, p2 = (me[0], me[1] + sg * self.hc), (them[0], them[1] - sg * self.hc)
                        mid = (p1[1] + p2[1]) / 2
                        curve = [cubic(p1, (p1[0], mid), (p2[0], mid), p2, i / 12) for i in range(13)]
                        cost += 40 * sum(1 for t in self.col if t != o
                                         and poly_hits_rect(curve, grow(box(self.col[t], self.row[t]), -2)))
                    if best is None or cost < best[0]:
                        best = (cost, c, r, new_legs)
            _, c, r, new_legs = best
            self.col[pick], self.row[pick] = c, r
            taken.add((r, c))
            legs |= set(new_legs)

    def classify(self):
        by_row = {}
        for s in self.names:
            by_row.setdefault(self.row[s], []).append(self.col[s])
        straight, kinds = set(), {}
        on_main = lambda e: (self.row[e["a"]] == self.row[e["b"]] == 0 and self.col[e["b"]] == self.col[e["a"]] + 1)
        for e in sorted(self.edges, key=lambda e: (not on_main(e), self.col[e["b"]] < self.col[e["a"]], e["n"])):
            a, b = e["a"], e["b"]
            ra, rb, ca, cb = self.row[a], self.row[b], self.col[a], self.col[b]
            if a == b:
                kinds[e["n"]] = "loop"
            elif ra != rb:
                kinds[e["n"]] = "v" if ca == cb else "c"
            else:
                lo, hi = sorted((ca, cb))
                pair = frozenset((a, b))
                if pair not in straight and not any(lo < c < hi for c in by_row[ra]):
                    straight.add(pair)
                    kinds[e["n"]] = "h"
                else:
                    kinds[e["n"]] = "lo" if ra < 0 or ra == 0 and cb < ca else "hi"
        return kinds

    def gaps(self, kinds, gap_add):
        lo_c, hi_c = min(self.col.values()), max(self.col.values())
        n = hi_c - lo_c + 1
        hs = [e for e in self.edges if kinds[e["n"]] == "h" and e["text"]]
        if self.tb:
            self.hl = {e["n"]: 150 for e in hs}
            gaps = dict.fromkeys(range(lo_c, hi_c), MIN_GAP_TB + gap_add)
            for e in hs:
                lo, span = min(self.col[e["a"]], self.col[e["b"]]), abs(self.col[e["a"]] - self.col[e["b"]])
                if span == 1:
                    gaps[lo] = max(gaps[lo], label_size(e["text"], 150)[1] + 24 + gap_add)
            return gaps
        self.hl = {e["n"]: min(text_w(e["text"], LBL_PX), max(fit(e["text"], LBL_PX, 3), 150)) for e in hs}

        def spread():
            gaps = dict.fromkeys(range(lo_c, hi_c), MIN_GAP + gap_add)
            for e in hs:
                lo, span = min(self.col[e["a"]], self.col[e["b"]]), abs(self.col[e["a"]] - self.col[e["b"]])
                need = (self.hl[e["n"]] + 28 - (span - 1) * (self.bw + MIN_GAP)) / span
                for c in range(lo, lo + span):
                    gaps[c] = max(gaps[c], need + gap_add)
            return gaps

        gaps = spread()
        while START_GAP + 16 + n * self.bw + sum(gaps.values()) > TARGET_W:
            wide = [e for e in hs if fit(e["text"], LBL_PX, 2) < self.hl[e["n"]] - 4]
            if not wide:
                break
            e = max(wide, key=lambda e: (self.hl[e["n"]], -e["n"]))
            self.hl[e["n"]] = fit(e["text"], LBL_PX, 2)
            gaps = spread()
        return gaps

    def down_faces(self, kinds, M, C):
        hm, hc, out = self.hm, self.hc, {}
        box = lambda t: (M(t) - hm - 6, C(t) - hc - 6, M(t) + hm + 6, C(t) + hc + 6)
        for e in self.edges:
            a, b = e["a"], e["b"]
            if kinds[e["n"]] != "c" or bool(self.row[a]) == bool(self.row[b]):
                continue
            s, o = (a, b) if self.row[a] else (b, a)
            d = 1 if self.col[o] > self.col[s] else -1
            if abs(self.col[o] - self.col[s]) < 2 or any(
                    kinds[x["n"]] == "h" and s in (x["a"], x["b"]) and (self.col[other_end(x, s)] - self.col[s]) * d > 0
                    for x in self.edges):
                continue
            p1, p2 = (M(s) + d * hm, C(s)), (M(o), C(o) + (hc if self.row[s] > 0 else -hc))
            bend = (p2[0], p1[1])
            curve = [cubic(p1, bend, bend, p2, i / 16) for i in range(17)]
            if not any(t not in (s, o) and poly_hits_rect(curve, box(t)) for t in self.names):
                out[e["n"]] = (s, "mhi" if d > 0 else "mlo")
        return out

    def ports(self, kinds, loop_face):
        ends, vgroups = {}, {}
        for e in self.edges:
            k, a, b, en = kinds[e["n"]], e["a"], e["b"], e["n"]
            if k == "h":
                continue
            if k == "loop":
                ends.setdefault((a, loop_face[en]), []).extend(
                    [(2.5, 0, en, "out"), (2.5, 1, en, "mid"), (2.5, 2, en, "in")])
                continue
            if k == "v":
                vgroups.setdefault((self.col[a], self.row[a] + self.row[b] < 0), []).append(en)
            for s, o, role in ((a, b, "out"), (b, a, "in")):
                dx = self.col[o] - self.col[s]
                if self.mface.get(en, ("",))[0] == s:
                    ends.setdefault((s, self.mface[en][1]), []).append((9, abs(dx), en, role))
                    continue
                f = ("lo" if self.row[o] < self.row[s] else "hi") if k in ("v", "c") else k
                g = (2, 0) if k == "v" else ((0, dx) if dx < 0 else (4, dx)) if k == "c" else \
                    ((1, -dx) if dx < 0 else (3, -dx))
                ends.setdefault((s, f), []).append((g[0], g[1], en, role))
        voff = {}
        for ns in vgroups.values():
            for i, en in enumerate(sorted(ns)):
                voff[en] = (i - (len(ns) - 1) / 2) * SLOT * 1.3
        port, lim = {}, self.hm - 12
        for (s, f), lst in ends.items():
            lst.sort()
            if f in ("mlo", "mhi"):
                step = min(SLOT * 1.5, 2 * (self.hc - 12) / (len(lst) - 1)) if len(lst) > 1 else 0
                toward = -1 if self.row[s] > 0 else 1
                for i, t in enumerate(lst):
                    port[(t[2], t[3])] = toward * ((len(lst) - 1) / 2 - i) * step
                continue
            vs = [t for t in lst if t[0] == 2]
            left = [t for t in lst if t[0] < 2]
            right = [t for t in lst if t[0] > 2]
            if vs:
                lo_v, hi_v = min(voff[t[2]] for t in vs), max(voff[t[2]] for t in vs)
                for t in vs:
                    port[(t[2], t[3])] = voff[t[2]]
                sl = min(SLOT, (lim + lo_v) / len(left)) if left else SLOT
                sr = min(SLOT, (lim - hi_v) / len(right)) if right else SLOT
                for i, t in enumerate(reversed(left)):
                    port[(t[2], t[3])] = lo_v - sl * (i + 1)
                for i, t in enumerate(right):
                    port[(t[2], t[3])] = hi_v + sr * (i + 1)
            else:
                step = min(SLOT, 2 * lim / (len(lst) - 1)) if len(lst) > 1 else 0
                for i, t in enumerate(lst):
                    port[(t[2], t[3])] = (i - (len(lst) - 1) / 2) * step
        tight = set()
        for (s, f), lst in ends.items():
            offs = sorted(port[(t[2], t[3])] for t in lst)
            if any(b - a < MIN_SEP for a, b in zip(offs, offs[1:])):
                tight.add("c" if f in ("mlo", "mhi") else "m")
        return port, tight

    def route(self, gap_add, cgap_add):
        kinds = self.classify()
        count = {}
        for e in self.edges:
            k = kinds[e["n"]]
            for s, o in ((e["a"], e["b"]), (e["b"], e["a"])):
                if k in ("v", "c"):
                    f = "lo" if self.row[o] < self.row[s] else "hi"
                elif k in ("lo", "hi"):
                    f = k
                else:
                    continue
                count[(s, f)] = count.get((s, f), 0) + 1
        loop_face = {}
        for e in self.edges:
            if kinds[e["n"]] == "loop":
                s, r = e["a"], self.row[e["a"]]
                loop_face[e["n"]] = "lo" if r < 0 else "hi" if r > 0 else (
                    "lo" if count.get((s, "lo"), 0) <= count.get((s, "hi"), 0) else "hi")
        for _ in range(20):
            hm, hc = self.hm, self.hc
            gaps = self.gaps(kinds, gap_add)
            ms = {min(gaps, default=0): START_GAP + 16 + hm}
            for c in sorted(gaps):
                ms[c + 1] = ms[c] + 2 * hm + gaps[c]
            vtext = [label_size(e["text"], 150)[0] for e in self.edges if kinds[e["n"]] == "v" and e["text"]]
            cgap = (max([CGAP_TB] + [w + 28 for w in vtext]) if self.tb else CGAP) + cgap_add
            M = lambda s: ms[self.col[s]]
            C = lambda s: self.row[s] * (2 * hc + cgap)
            self.mface = self.down_faces(kinds, M, C)
            port, tight = self.ports(kinds, loop_face)
            if not tight:
                break
            self.hm += 4 * ("m" in tight)
            self.hc += 4 * ("c" in tight)
            (self.hb, self.bw) = (2 * self.hm, 2 * self.hc) if self.tb else (2 * self.hc, 2 * self.hm)
        self.M, self.C = M, C
        face_c = lambda s, f: C(s) - hc if f == "lo" else C(s) + hc
        pt = lambda s, en, role, f: ((M(s) + port[(en, role)], face_c(s, f)) if f in ("lo", "hi") else
                                     (M(s) + (hm if f == "mhi" else -hm), C(s) + port[(en, role)]))

        c_lo = min(C(s) - hc for s in self.names)
        c_hi = max(C(s) + hc for s in self.names)
        lsize = {e["n"]: label_size(e["text"], 150) for e in self.edges if e["text"]}
        self.paths = []
        arcs = []
        for e in self.edges:
            k, en, a, b = kinds[e["n"]], e["n"], e["a"], e["b"]
            p = {"e": e, "kind": k}
            if k == "h":
                d = 1 if M(b) > M(a) else -1
                p1, p2 = (M(a) + d * hm, C(a)), (M(b) - d * hm, C(b))
                p.update(cmds=[("M", p1), ("L", p2)], pts=[p1, p2], head=(p2, "m+" if d > 0 else "m-"))
            elif k in ("v", "c"):
                f1 = "lo" if self.row[b] < self.row[a] else "hi"
                own = self.mface.get(en, ("", ""))
                fa = own[1] if own[0] == a else f1
                fb = own[1] if own[0] == b else "hi" if f1 == "lo" else "lo"
                p1, p2 = pt(a, en, "out", fa), pt(b, en, "in", fb)
                if k == "v":
                    p2 = (p1[0], p2[1])
                    p.update(cmds=[("M", p1), ("L", p2)], pts=[p1, p2])
                else:
                    if own[0]:
                        bend = (p2[0], p1[1]) if own[0] == a else (p1[0], p2[1])
                        bez = (p1, tuple(p1[i] + .8 * (bend[i] - p1[i]) for i in (0, 1)),
                               tuple(p2[i] + .8 * (bend[i] - p2[i]) for i in (0, 1)), p2)
                    else:
                        mid = (p1[1] + p2[1]) / 2
                        bez = (p1, (p1[0], mid), (p2[0], mid), p2)
                    p.update(cmds=[("M", p1), ("C", bez[1], bez[2], p2)], bez=bez,
                             pts=[cubic(*bez, i / 24) for i in range(25)])
                p["head"] = (p2, {"lo": "c+", "hi": "c-", "mlo": "m+", "mhi": "m-"}[fb])
            elif k == "loop":
                f = loop_face[en]
                p1, p2 = pt(a, en, "out", f), pt(a, en, "in", f)
                if p2[0] - p1[0] < 22:
                    p1 = (p2[0] - 24, p1[1])
                sg = -1 if f == "lo" else 1
                bez = (p1, (p1[0] - 6, p1[1] + sg * LOOP * 1.3), (p2[0] + 6, p2[1] + sg * LOOP * 1.3), p2)
                p.update(cmds=[("M", p1), ("C", bez[1], bez[2], p2)], bez=bez,
                         pts=[cubic(*bez, i / 24) for i in range(25)], head=(p2, "c+" if f == "lo" else "c-"),
                         apex=((p1[0] + p2[0]) / 2, p1[1] + sg * LOOP), sg=sg)
            else:
                p.update(p1=pt(a, en, "out", k), p2=pt(b, en, "in", k), face=k)
                arcs.append(p)
            self.paths.append(p)

        for f in ("lo", "hi"):
            group = sorted((p for p in arcs if p["face"] == f), key=lambda p: (abs(p["p2"][0] - p["p1"][0]), p["e"]["n"]))
            if not group:
                continue
            exts = [self.ext(*lsize[p["e"]["n"]][:2]) if p["e"]["text"] else (0, 0) for p in group]
            lanes = []
            for p, (em, _) in zip(group, exts):
                x0, x1 = sorted((p["p1"][0], p["p2"][0]))
                cx = (x0 + x1) / 2
                iv = (min(x0, cx - em / 2) - 8, max(x1, cx + em / 2) + 8)
                k = next((i for i, lane in enumerate(lanes) if not any(iv[0] < b and a < iv[1] for a, b in lane)), len(lanes))
                if k == len(lanes):
                    lanes.append([])
                lanes[k].append(iv)
                p["lane"] = k
            half = max(ec for _, ec in exts) / 2
            loops = any(loop_face.get(e["n"]) == f and face_c(e["a"], f) == (c_lo if f == "lo" else c_hi)
                        for e in self.edges)
            base = max(24, half + 8) + (LOOP + 6 if loops else 0)
            step = max(LANE, half + 12)
            sg = -1 if f == "lo" else 1
            for p in group:
                ly = (c_lo if f == "lo" else c_hi) + sg * (base + p["lane"] * step)
                (x1, y1), (x2, y2) = p["p1"], p["p2"]
                r = min(10, abs(x2 - x1) / 2)
                dx = 1 if x2 > x1 else -1
                p["ly"] = ly
                p["pts"] = [(x1, y1), (x1, ly), (x2, ly), (x2, y2)]
                p["cmds"] = [("M", (x1, y1)), ("L", (x1, ly - sg * r)), ("Q", (x1, ly), (x1 + dx * r, ly)),
                             ("L", (x2 - dx * r, ly)), ("Q", (x2, ly), (x2, ly - sg * r)), ("L", (x2, y2))]
                p["head"] = ((x2, y2), "c+" if f == "lo" else "c-")

        s0 = self.main[0]
        self.start = (M(s0) - hm - START_GAP, C(s0))
        self.start_cmds = [("M", (self.start[0] + 6, C(s0))), ("L", (M(s0) - hm, C(s0)))]
        self.heads = [(p["head"], p["e"]["cls"]) for p in self.paths] + [(((M(s0) - hm, C(s0)), "m+"), "")]
        self.boxes = {s: (M(s) - hm, C(s) - hc, M(s) + hm, C(s) + hc) for s in self.names}
        return self.place_labels(lsize)

    def place_labels(self, lsize):
        blocks = [grow(r, 3) for r in self.boxes.values()]
        blocks += [(q[0] - 7, q[1] - 7, q[0] + 7, q[1] + 7) for (q, _), _ in self.heads]
        sx, sy = self.start
        blocks.append((sx - 8, sy - 8, sx + 8, sy + 8))
        lines = [(p["e"]["n"], p["pts"]) for p in self.paths] + [(-1, [(sx, sy), (self.boxes[self.main[0]][0], sy)])]
        self.labels, failed = [], []
        prio = {"h": 0, "v": 1, "lo": 2, "hi": 2, "c": 3, "loop": 4}
        for p in sorted(self.paths, key=lambda p: (prio[p["kind"]], p["e"]["n"])):
            e, k = p["e"], p["kind"]
            if not e["text"]:
                continue
            w, h, wrapped = label_size(e["text"], self.hl.get(e["n"], 150) if k == "h" else 150)
            em, ec = self.ext(w, h)
            cands = []
            if k == "h":
                (x1, y), (x2, _) = p["pts"]
                cands = [((x1 + x2) / 2, 0, y, -5 - ec / 2, False), ((x1 + x2) / 2, 0, y, 5 + ec / 2, False)]
            elif k == "v":
                (x, y1), (_, y2) = p["pts"]
                side = -1 if p["pts"][0][0] < self.M(e["a"]) else 1
                for t in (.5, .35, .65):
                    y = y1 + (y2 - y1) * t
                    cands += [(x, side * (6 + em / 2), y, 0, False), (x, -side * (6 + em / 2), y, 0, False)]
                cands.append((x, 0, (y1 + y2) / 2, 0, True))
            elif k in ("lo", "hi"):
                x1, x2 = p["pts"][0][0], p["pts"][3][0]
                cands = [(x1 + (x2 - x1) * t, 0, p["ly"], 0, True) for t in (.5, .3, .7, .15, .85)]
            elif k == "c":
                for t in (.5, .4, .6, .3, .7, .2, .8):
                    x, y = cubic(*p["bez"], t)
                    cands.append((x, 0, y, 0, True))
                for t in (.5, .35, .65, .2, .8):
                    x, y = cubic(*p["bez"], t)
                    cands += [(x, 0, y, 6 + ec / 2, False), (x, 0, y, -6 - ec / 2, False),
                              (x, 8 + em / 2, y, 0, False), (x, -8 - em / 2, y, 0, False)]
            else:
                ax, ay = p["apex"]
                beyond = p["sg"] * (6 + ec / 2)
                cands = [(ax, dm, ay, beyond, False) for dm in (0, 16 - em / 2, em / 2 - 16)]
                cands += [(ax, 22 + em / 2, ay, 0, False), (ax, -22 - em / 2, ay, 0, False)]
            best = None
            for ax, dm, ay, dc, online in cands:
                cx, cy = ax + dm, ay + dc
                r = (cx - em / 2, cy - ec / 2, cx + em / 2, cy + ec / 2)
                score = 100 * (sum(rects_meet(r, b) for b in blocks) + sum(rects_meet(r, grow(l["rect"], 2)) for l in self.labels))
                score += sum(poly_hits_rect(pts, grow(r, 1)) for n, pts in lines if not (online and n == e["n"]))
                if best is None or score < best[0]:
                    best = (score, cx, cy, r)
                if not score:
                    break
            if best[0]:
                failed.append(e)
            done = best[1:]
            cx, cy, r = done
            self.labels.append({"e": e, "at": (cx, cy), "w": w, "wrap": wrapped, "rect": r})
        return failed

    def crossings(self):
        return [(p["e"], s) for p in self.paths for s, r in self.boxes.items()
                if s not in (p["e"]["a"], p["e"]["b"]) and poly_hits_rect(p["pts"], grow(r, -2))]


def layout(names, states, edges, main, tb):
    lay = Layout(names, states, edges, main, tb)
    best = None
    for i in range(6):
        failed = lay.route(24 * i, 16 * i)
        if not failed:
            return lay, failed
        if best is None or len(failed) < best[1]:
            best = (i, len(failed))
    return lay, lay.route(24 * best[0], 16 * best[0])


def render(api, label, attrs, lines):
    cap = api.caption(label)
    states, edges, start, ends = parse(api, lines)
    if not edges:
        api.err(":::states needs '- 상태 -> 상태 | 사건' lines")
        return ""
    names = list(states)
    if len(names) > MAX_STATES:
        api.err(f":::states has {len(names)} states; at most {MAX_STATES} fit one diagram")
        return ""
    if len(set(start)) > 1:
        two = sorted(set(start), key=start.index)[:2]
        api.err(f":::states has {len(set(start))} starts ('[*] -> {two[0]}', '[*] -> {two[1]}'); keep one")
        return ""
    lonely = [s for s in names if not any(s in (e["a"], e["b"]) for e in edges)]
    if lonely:
        api.err(f":::states state '{lonely[0]}' has no transition")
        return ""
    first = start[0] if start else names[0]
    linked, todo = {first}, [first]
    while todo:
        s = todo.pop()
        for e in edges:
            o = other_end(e, s)
            if o and o not in linked:
                linked.add(o)
                todo.append(o)
    apart = [s for s in names if s not in linked]
    if apart:
        api.err(f":::states state '{apart[0]}' is not linked to '{first}'; draw a separate machine in its own :::states")
        return ""
    main = longest_path(names, edges, first, ends)
    lr, tb = layout(names, states, edges, main, False), layout(names, states, edges, main, True)
    rank = lambda c: (bucket(c[0]) is None, len(c[1]), extent(c[0])[2] > MAX_LR, c[0].tb, extent(c[0])[2])
    (lay, failed), other = sorted((lr, tb), key=rank)
    alt = other[0] if not lay.tb and not other[1] and not other[0].crossings() else None
    for e in failed:
        api.warn(f":::states event '{e['text']}' ({e['a']} -> {e['b']}) has no free spot and touches another "
                 "label or line; shorten it")
    if bucket(lay) is None:
        api.warn(":::states is too wide to draw at any width and shows only as a list; "
                 "shorten state names or split it into two :::states")
    for e, s in lay.crossings():
        api.warn(f":::states transition '{e['a']} -> {e['b']}' crosses state '{s}'; declare states in another order")
    return draw(api, cap, lay, alt, states, edges, set(ends), first)


def xy(lay, p):
    return (p[1], p[0]) if lay.tb else p


def xy_rect(lay, r):
    return (r[1], r[0], r[3], r[2]) if lay.tb else r


def extent(lay):
    rects = [xy_rect(lay, r) for r in list(lay.boxes.values()) + [l["rect"] for l in lay.labels]]
    pts = [xy(lay, q) for p in lay.paths for q in p["pts"]] + [xy(lay, lay.start)]
    x0 = min(min(r[0] for r in rects), min(q[0] for q in pts) - 8) - MARGIN
    y0 = min(min(r[1] for r in rects), min(q[1] for q in pts) - 8) - MARGIN
    x1 = max(max(r[2] for r in rects), max(q[0] for q in pts) + 8) + MARGIN
    y1 = max(max(r[3] for r in rects), max(q[1] for q in pts) + 8) + MARGIN
    return x0, y0, math.ceil(x1 - x0), math.ceil(y1 - y0)


def attr(cls):
    return f' class="{cls}"' if cls else ""


def path_d(lay, cmds):
    out = []
    for c, *ps in cmds:
        out.append(c + " ".join(f"{x:.1f} {y:.1f}" for x, y in (xy(lay, p) for p in ps)))
    return "".join(out)


ARROWS = {"m+": ("r", "d"), "m-": ("l", "u"), "c+": ("d", "r"), "c-": ("u", "l")}


def arrowhead(lay, pnt, d, cls):
    x, y = xy(lay, pnt)
    side = {"d": ((-5, -9), (5, -9)), "u": ((-5, 9), (5, 9)), "r": ((-9, -5), (-9, 5)), "l": ((9, -5), (9, 5))}
    pts = " ".join(f"{x + a:.1f},{y + b:.1f}" for a, b in ((0, 0),) + side[ARROWS[d][lay.tb]])
    return f'<polygon{attr(cls)} points="{pts}"/>'


def bucket(lay):
    need = math.ceil(extent(lay)[2] * FIT_SCALE / BUCKET) * BUCKET
    return max(MIN_FIT, need) if need <= MAX_FIT else None


def view(api, lay, states, ends, cls):
    x0, y0, W, H = extent(lay)
    mid = f"stm{next(MASKS)}"
    holes = "".join('<rect x="{:.1f}" y="{:.1f}" width="{:.1f}" height="{:.1f}"/>'.format(
        r[0], r[1], r[2] - r[0], r[3] - r[1]) for r in (xy_rect(lay, grow(l["rect"], GAP)) for l in lay.labels))
    svg = [f'<mask id="{mid}" maskUnits="userSpaceOnUse" x="{x0:.1f}" y="{y0:.1f}" width="{W}" height="{H}">'
           f'<rect x="{x0:.1f}" y="{y0:.1f}" width="{W}" height="{H}" fill="#fff"/>{holes}</mask>'
           f'<g mask="url(#{mid})">']
    svg += [f'<path{attr(p["e"]["cls"])} d="{path_d(lay, p["cmds"])}"/>' for p in lay.paths]
    svg.append(f'<path d="{path_d(lay, lay.start_cmds)}"/></g>')
    svg += [arrowhead(lay, pnt, d, c) for (pnt, d), c in lay.heads]
    sx, sy = xy(lay, lay.start)
    svg.append(f'<circle class="st-start" cx="{sx:.1f}" cy="{sy:.1f}" r="6"/>')
    art = [f'<svg viewBox="{x0:.1f} {y0:.1f} {W} {H}" aria-hidden="true">{"".join(svg)}</svg>']
    for s, r in lay.boxes.items():
        bx0, by0, bx1, by1 = xy_rect(lay, r)
        kind = " ".join(c for c in ("sb", "main" if lay.row[s] == 0 else "side", "end" if s in ends else "",
                                    states[s]["cls"]) if c)
        desc = f'<span>{api.inline(states[s]["desc"])}</span>' if states[s]["desc"] else ""
        art.append(f'<div class="{kind}" style="--x:{bx0 - x0:.1f};--y:{by0 - y0:.1f};--w:{bx1 - bx0:.1f};'
                   f'--h:{by1 - by0:.0f}"><b>{api.inline(s)}</b>{desc}</div>')
    for l in lay.labels:
        e = l["e"]
        cx, cy = xy(lay, l["at"])
        width = f";--w:{l['w']:.0f}" if l["wrap"] else ""
        art.append(f'<span class="{" ".join(c for c in ("st-ev", e["cls"]) if c)}" '
                   f'style="--x:{cx - x0:.1f};--y:{cy - y0:.1f}{width}">{api.inline(e["text"])}</span>')
    w_start, w_end = ("시작", "끝 상태") if api.lang == "ko" else ("Start", "End state")
    key = (f'<p class="st-key"><span><i></i>{w_start}</span><span><i class="k-end"></i>{w_end}</span></p>' if ends else "")
    return (f'<div class="st-view {cls}"><div class="st-stage{" tb" if lay.tb else ""}" '
            f'style="--u:min(1px,100cqw/{W});--sw:{W};--sh:{H}">{"".join(art)}</div>{key}</div>')


def draw(api, cap, lay, alt, states, edges, ends, first):
    n, a = bucket(lay), bucket(alt) if alt else None
    alt = alt if a and (not n or a < n) else None
    cls = " ".join(c for c in ("st", f"st-w{n}" if n else "", f"st-a{a}" if alt else "") if c)
    views = view(api, lay, states, ends, "main") + (view(api, alt, states, ends, "alt") if alt else "")
    return (f'<figure class="fig fig-states">{cap}<div class="fig-art"><div class="{cls}">{views}'
            f'{listing(api, lay, states, edges, ends, first)}</div></div>\x03</figure>')


def listing(api, lay, states, edges, ends, first):
    order = sorted(lay.names, key=lambda s: (lay.col[s], lay.row[s] != 0, abs(lay.row[s]), lay.row[s]))
    arrow, loop = api.icon("arrow-right", 14), api.icon("refresh", 14)
    out = []
    for s in order:
        w_start, w_end = ("시작", "끝 상태") if api.lang == "ko" else ("Start", "End state")
        tags = "".join(t for t, on in ((f"<em>{w_start}</em>", s == first), (f"<em>{w_end}</em>", s in ends)) if on)
        desc = f'<span class="sl-d">{api.inline(states[s]["desc"])}</span>' if states[s]["desc"] else ""
        moves = ""
        for e in edges:
            if e["a"] == s:
                ev = f'<span class="sl-ev">{api.inline(e["text"])}</span>' if e["text"] else ""
                moves += f'<li{attr(e["cls"])}>{ev}{loop if e["b"] == s else arrow}<b>{api.inline(e["b"])}</b></li>'
        out.append(f'<li{attr(states[s]["cls"])}><div class="sl-h"><b>{api.inline(s)}</b>{tags}</div>{desc}'
                   f'{f"<ul>{moves}</ul>" if moves else ""}</li>')
    return f'<ol class="st-list">{"".join(out)}</ol>'
