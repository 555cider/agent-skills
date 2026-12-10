from figs import _textfit as fit

GAP = 44
SHAPE = ":::tree lines are '- 이름 | 설명 | mark?', nested by indenting"


def render(api, label, attrs, lines):
    cap = api.caption(label)
    nodes, stack, root_at, start = [], [], None, api.doc.line
    for k, ln in enumerate(lines):
        if not ln.strip():
            continue
        api.doc.line = api.base + k + 1
        m = api.items(ln)
        if not m:
            api.err(SHAPE)
            continue
        cells = api.cells(m.group(1))
        name = cells[0]
        if not name:
            api.err(f":::tree item with no name: '{ln.strip()}'")
        if len(cells) > 3:
            api.err(f":::tree item '{name}' has {len(cells)} fields; use '이름 | 설명 | mark'")
        ind = len(ln.expandtabs(4)) - len(ln.expandtabs(4).lstrip())
        popped = False
        while stack and stack[-1][0] > ind:
            stack.pop()
            popped = True
        if stack and stack[-1][0] == ind:
            stack.pop()
        elif (popped and stack) or (root_at is not None and not stack):
            api.err(f":::tree item '{name}' is indented to no earlier level; line it up with its siblings")
            continue
        root_at = ind if root_at is None else root_at
        mark = cells[2] if len(cells) > 2 else ""
        node = {"name": name, "desc": cells[1] if len(cells) > 1 else "", "mark": mark,
                "cls": api.mark(mark, "tree") if mark else "", "kids": [],
                "parent": stack[-1][1] if stack else None}
        node["depth"] = node["parent"]["depth"] + 1 if node["parent"] else 0
        if node["parent"]:
            node["parent"]["kids"].append(node)
        nodes.append(node)
        stack.append((ind, node))
    api.doc.line = start
    if not nodes:
        api.err(":::tree needs '- 이름 | 설명 | mark?' lines")
        return ""
    if len(nodes) < 2:
        api.err(":::tree needs at least two items: the whole and its parts")
        return ""

    row = 1

    def place(n):
        nonlocal row
        n["r0"] = row
        if n["kids"]:
            for c in n["kids"]:
                place(c)
        else:
            row += 1
        n["r1"] = row
    roots = [n for n in nodes if not n["parent"]]
    for r in roots:
        place(r)
    cols = max(n["depth"] for n in nodes) + 1

    def pill(n):
        return f'<em class="pill">{api.MARKS[n["mark"]]}</em>' if n["cls"] else ""

    def box(n):
        d = f'<span>{api.inline(n["desc"])}</span>' if n["desc"] else ""
        return f'<div class="tr-box"><b>{api.inline(n["name"])}{pill(n)}</b>{d}</div>'

    need = [0.0] * cols
    for n in nodes:
        w = max(min(fit.px(n["name"], 14), 220) + (fit.px(api.MARKS[n["mark"]], 11) + 20 if n["cls"] else 0),
                fit.widest_word(n["name"], 14), fit.widest_word(n["desc"], 12))
        need[n["depth"]] = max(need[n["depth"]], w + 28, 112)
    at = fit.bucket(sum(need) + GAP * (cols - 1))
    if at is None:
        api.warn(f":::tree '{label or nodes[0]['name']}' is too wide to draw as columns at any width "
                 f"({cols} levels); it shows as an indented list. Shorten names or split the tree")

    def cls(*names):
        names = " ".join(c for c in names if c)
        return f' class="{names}"' if names else ""

    sibs = lambda n: n["parent"]["kids"] if n["parent"] else roots
    draw, rows = [], []
    for n in nodes:
        s = sibs(n)
        pos = "only" if len(s) == 1 else "first" if n is s[0] else "last" if n is s[-1] else ""
        draw.append(f'<div{cls("tr-n", pos if n["parent"] else "root", "has" if n["kids"] else "", n["cls"])} '
                    f'style="grid-area:{n["r0"]}/{n["depth"] + 1}/{n["r1"]}/{n["depth"] + 2}">{box(n)}</div>')
        guides, a = [], n
        while a["parent"]:
            more = a is not sibs(a)[-1]
            guides.append(("t" if more else "l") if a is n else ("v" if more else ""))
            a = a["parent"]
        g = "".join(f'<i{cls("g", c)}></i>' for c in reversed(guides))
        rows.append(f'<li{cls("" if n["parent"] else "root", n["cls"])}>{g}{box(n)}</li>')
    swap = f"tr-at-{at}" if at else "tr-list-only"
    return (f'<figure class="fig fig-tree">{cap}<div class="fig-art"><div class="tr {swap}">'
            f'<div class="tr-draw" style="--cols:{cols}">{"".join(draw)}</div>'
            f'<ol class="tr-list">{"".join(rows)}</ol></div></div>\x03</figure>')
