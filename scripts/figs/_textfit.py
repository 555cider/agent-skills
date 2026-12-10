"""Text width estimates and container-width buckets shared by :::tree and :::cycle.

Widths err on the wide side (Hangul at 1em, the widest fallback font), so a drawing
whose estimate fits never overflows its column; the cost is switching to the list a
little early.
"""
import math
import re

STEP = 40
LO, HI = 320, 1040  # HI: the widest document column (1080px less the section indent)


def plain(text):
    t = re.sub(r":\w+\[([^\]|]*)(?:\|[^\]]*)?\]", r"\1", text)
    t = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", t)
    return re.sub(r"[`*]|<[^>]+>", "", t)


def px(text, size):
    w = 0.0
    for c in plain(text):
        o = ord(c)
        if o >= 0x1100:
            w += 1.0
        elif c == " ":
            w += .3
        elif c in "·.,:;'|!ilj()[]/":
            w += .38
        elif c.isupper() or c in "mw@%&":
            w += .74
        else:
            w += .58
    return w * size


def widest_word(text, size):
    return max((px(t, size) for t in plain(text).split()), default=0.0)


def lines(text, size, width):
    n, used = 1, 0.0
    for t in plain(text).split():
        w = px(t, size)
        if used and used + px(" ", size) + w > width:
            n, used = n + 1, w
        else:
            used += (px(" ", size) if used else 0) + w
    return n


def bucket(need):
    """Smallest bucket width >= need, or None when no width up to HI is enough.

    assets/figs/tree.css and cycle.css hold one @container rule per bucket from LO to HI."""
    if need > HI:
        return None
    return max(LO, int(math.ceil(need / STEP)) * STEP)

