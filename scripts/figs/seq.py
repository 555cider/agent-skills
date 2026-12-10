import re

SYNTAX = "'- 보내는 쪽 -> 받는 쪽 | 내용 | mark?' (--> for a reply)"
ARROW = re.compile(r"^(.+?)\s*(-->|->)\s*(.+)$")


def render(api, label, attrs, lines):
    cap = api.caption(label)
    declared, msgs, frames, frame = None, [], [], None
    for ln in api.lines(lines):
        s = ln.strip()
        if not s:
            continue
        if s.startswith("="):
            if declared is not None:
                api.err(":::seq has more than one '=' participant line")
                continue
            declared = [p for p in api.cells(s[1:]) if p]
            dup = sorted({p for p in declared if declared.count(p) > 1})
            if dup:
                api.err(f":::seq participant '{dup[0]}' is listed twice on the '=' line")
            continue
        if s.startswith("+++"):
            t = s[3:].strip()
            if frame is not None:
                frames.append(frame)
            elif not t:
                api.err(":::seq '+++' closes no open frame")
            frame = {"label": t, "msgs": []} if t else None
            continue
        m = api.items(ln)
        a = ARROW.match(m.group(1).split("|", 1)[0].strip()) if m else None
        if not a:
            api.err(f":::seq lines are {SYNTAX}, '+++ 묶음 이름' … '+++' frames or '= 참여자 | …'")
            continue
        parts = api.cells(m.group(1))
        src, kind, dst = a.group(1).strip(), a.group(2), a.group(3).strip()
        text = parts[1] if len(parts) > 1 else ""
        if not text:
            api.err(f":::seq message '{src} {kind} {dst}' needs a label: {SYNTAX}")
            continue
        mk = parts[2] if len(parts) > 2 else ""
        msg = {"src": src, "dst": dst, "reply": kind == "-->", "text": text, "mk": mk,
               "cls": api.mark(mk, "seq") if mk else "", "frame": frame}
        msgs.append(msg)
        if frame is not None:
            frame["msgs"].append(msg)
    if frame is not None:
        frames.append(frame)
    for f in frames:
        if not f["msgs"]:
            api.err(f":::seq frame '{f['label']}' has no messages")
    if not msgs:
        api.err(f":::seq needs {SYNTAX} lines")
        return ""
    used = []
    for msg in msgs:
        for p in (msg["src"], msg["dst"]):
            if p not in used:
                used.append(p)
    if declared is not None:
        missing = [p for p in used if p not in declared]
        for p in missing:
            api.err(f":::seq participant '{p}' is not on the '=' line")
        for p in declared:
            if p not in used:
                api.warn(f":::seq participant '{p}' sends and receives nothing")
        if missing:
            return ""
        actors = declared
    else:
        actors = used
    if len(actors) < 2:
        api.err(":::seq needs at least two participants")
        return ""
    col = {p: k + 1 for k, p in enumerate(actors)}
    n = len(actors)

    def who(p):
        return f"<b>{api.inline(p)}</b>"

    cells, row, last_frame = [], 2, None
    for k, msg in enumerate(msgs, 1):
        f = msg["frame"]
        if f is not None and f is not last_frame:
            f["row"] = row
            cells.append(f'<div class="sq-fh" style="grid-row:{row}"><span>{api.inline(f["label"])}</span></div>')
            row += 1
        last_frame = f
        a, b = col[msg["src"]], col[msg["dst"]]
        cls = ["sq-m"]
        if msg["reply"]:
            cls.append("sq-reply")
        if a == b:
            cls.append("sq-self")
            if a == n:
                cls.append("sq-lft")
                span = f"{a - 1}/{a + 1}"
            else:
                span = f"{a}/{a + 2}"
            whom = f'{who(msg["src"])}<i class="sq-loop"></i>'
        else:
            lo, hi = sorted((a, b))
            if a > b:
                cls.append("sq-rev")
            span = f"{lo}/{hi + 1};--s:{hi - lo + 1}"
            whom = f'{who(msg["src"])}<i class="sq-mini"></i>{who(msg["dst"])}'
        if msg["cls"]:
            cls.append(msg["cls"])
        if f is not None:
            cls.append("sq-in")
            if msg is f["msgs"][-1]:
                cls.append("sq-fend")
                f["end"] = row + 1
        pill = f'<em class="pill">{api.MARKS[msg["mk"]]}</em>' if msg["cls"] else ""
        cells.append(f'<div class="{" ".join(cls)}" style="grid-row:{row};grid-column:{span}">'
                     f'<span class="sq-who">{whom}</span>'
                     f'<span class="sq-lb"><span class="sq-no">{k}</span>{api.inline(msg["text"])}{pill}</span>'
                     f'<i class="sq-ln"></i></div>')
        row += 1
    boxes = [f'<div class="sq-f" style="grid-row:{f["row"]}/{f["end"]}"></div>' for f in frames if f["msgs"]]
    foot = len(msgs) > 6
    end = row + 1 if foot else row
    head = "".join(f'<div class="sq-a" style="grid-column:{k + 1}">{api.inline(p)}</div>' for k, p in enumerate(actors))
    tail = "".join(f'<div class="sq-a sq-bot" style="grid-column:{k + 1};grid-row:{row}" aria-hidden="true">'
                   f'{api.inline(p)}</div>' for k, p in enumerate(actors)) if foot else ""
    life = "".join(f'<div class="sq-l{" sq-foot" if foot else ""}" style="grid-column:{k + 1};grid-row:1/{end}"></div>'
                   for k in range(n))
    return (f'<figure class="fig fig-seq">{cap}<div class="fig-art"><div class="sq" style="--n:{n}">'
            f'{life}{"".join(boxes)}{head}{"".join(cells)}{tail}</div></div>\x03</figure>')
