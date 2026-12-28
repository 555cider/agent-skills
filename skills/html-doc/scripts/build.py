#!/usr/bin/env python3
"""Build one self-contained HTML document from a html-doc Markdown source.

usage: build.py SRC.md [-o OUT.html] [--strict]
"""
import argparse
import base64
import html
import importlib
import json
import mimetypes
import os
import re
import sys
from html.parser import HTMLParser

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
ASSETS = os.path.join(HERE, "..", "assets")

STATES = {
    "ok": "check-circle",
    "info": "info",
    "warn": "alert-triangle",
    "bad": "x-circle",
    "off": "minus-circle",
}
MARKS = {"keep": "유지", "chg": "변경", "new": "신규", "del": "삭제", "ask": "결정 대기", "hold": "보류"}
MARKS_EN = {"keep": "Kept", "chg": "Changed", "new": "New", "del": "Removed", "ask": "Undecided", "hold": "On hold"}
KEY_COL_MAX = 8  # first-column labels up to this many characters do not wrap


def marks(doc):
    return MARKS if doc.lang == "ko" else MARKS_EN
CONTAINERS = {"steps", "notes", "warn", "kv", "cards", "cols", "details", "tabs", "compare", "bars", "speaker"}
THEMES = ("plain", "dark", "soft")
INERT_TITLES = {"개요", "한계", "확인 방법", "결론", "마치며", "향후 과제", "참고 사항", "맺음말", "한눈에", "한눈에 보기"}
JOSA = r"(?:으로|로|를|을|은|는|와|과|의|에서|에|가|이다)"


class Doc:
    def __init__(self, src_path, icons):
        self.src_dir = os.path.dirname(os.path.abspath(src_path))
        self.icons = icons
        self.errors = []
        self.warnings = []
        self.ids = {}
        self.anchors = []
        self.line = 0
        self.lang = "ko"
        self.slides = False
        self.marks = set()
        self.in_grid = False
        self.last_fig = None

    def err(self, msg, line=None):
        self.errors.append((line or self.line, msg))

    def warn(self, msg, line=None):
        self.warnings.append((line or self.line, msg))

    def icon(self, name, size=20, cls="ic"):
        body = self.icons.get(name)
        if body is None:
            self.err(f"unknown icon '{name}' (see assets/icons.json)")
            body = self.icons.get("file-text", "")
        return (f'<svg class="{cls}" width="{size}" height="{size}" viewBox="0 0 24 24" fill="none" '
                f'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" '
                f'aria-hidden="true">{body}</svg>')

    def new_id(self, want, text):
        base = want or slug(text) or "s"
        out, n = base, 2
        while out in self.ids:
            if want:
                self.err(f"duplicate id '#{want}'")
            out = f"{base}-{n}"
            n += 1
        self.ids[out] = True
        return out


def slug(text):
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"[^\w가-힣\s-]", "", text).strip().lower()
    return re.sub(r"[\s_]+", "-", text)[:48]


def parse_attrs(s):
    out = {}
    if not s:
        return out
    for tok in re.findall(r'#[\w가-힣-]+|\.[\w-]+|[\w-]+="[^"]*"|[\w-]+=[^\s}]+|[\w-]+', s):
        if tok.startswith("#"):
            out["id"] = tok[1:]
        elif tok.startswith("."):
            out.setdefault("class", []).append(tok[1:])
        elif "=" not in tok:
            out.setdefault("class", []).append(tok)
        else:
            k, v = tok.split("=", 1)
            out[k] = v.strip('"')
    return out


def split_attrs(text):
    m = re.search(r"\s*\{([^{}]*)\}\s*$", text)
    if m and re.search(r"(^|\s)(#|\.|[\w-]+=)", m.group(1)):
        return text[: m.start()], parse_attrs(m.group(1))
    return text, {}


def fm_value(v):
    v = v.strip()
    m = re.match(r"""^(["'])(.*?)\1""", v)
    if m:
        return m.group(2)
    return re.sub(r"(?:^|\s+)#.*$", "", v)


def ask_box(doc, ask):
    if not ask:
        return ""
    if isinstance(ask, list):
        items = "".join(f"<li>{inline(doc, x)}</li>" for x in ask)
        return (f'<div class="ask">{doc.icon("flag", 18)}<div><b>결정 요청 {len(ask)}건</b>'
                f'<ol>{items}</ol></div></div>')
    return f'<div class="ask">{doc.icon("flag", 18)}<div><b>결정 요청</b> {inline(doc, ask)}</div></div>'


def parse_frontmatter(lines):
    meta, kv, i = {}, [], 0
    if not lines or lines[0].strip() != "---":
        return meta, kv, 0
    i = 1
    in_meta = in_ask = False
    while i < len(lines) and lines[i].strip() != "---":
        raw = lines[i]
        item = re.match(r"^[ \t]+-\s+(.*)$", raw)
        if in_ask and item:
            meta["ask"].append(fm_value(item.group(1)))
        elif in_meta and raw.startswith((" ", "\t")) and ":" in raw:
            k, v = raw.strip().split(":", 1)
            kv.append((k.strip(), fm_value(v)))
        elif ":" in raw:
            k, v = raw.split(":", 1)
            k, v = k.strip(), fm_value(v)
            in_meta = k == "meta" and not v
            in_ask = k == "ask" and not v
            if not in_meta:
                meta[k] = [] if in_ask else v
        i += 1
    return meta, kv, i + 1


def inline(doc, text):
    codes = []

    def keep_code(m):
        c = html.escape(m.group(2))
        if len(m.group(2)) > 14:
            c = re.sub(r"([_./])(?=\w)", r"\1<wbr>", c)
        codes.append(f"<code>{c}</code>")
        return f"\x00{len(codes) - 1}\x00"

    text = re.sub(r"(`+)(.+?)\1", keep_code, text)
    text = html.escape(text, quote=False)
    text = re.sub(r"&lt;(/?)(kbd|br|sub|sup|mark|s|u)\s*/?&gt;", r"<\1\2>", text)

    def img(m):
        return image_tag(doc, html.unescape(m.group(1)), html.unescape(m.group(2)), None)

    text = re.sub(r'!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;|\s+"[^"]*")?\)', img, text)

    def link(m):
        label, href = m.group(1), html.unescape(m.group(2))
        if link_scheme_refused(doc, href):
            pass
        elif href.startswith("#"):
            doc.anchors.append((doc.line, href[1:]))
        elif not re.match(r"[a-z][a-z0-9+.-]*:", href, re.I):
            doc.warn(f"relative link '{href}' will break once the HTML is sent elsewhere")
        links.append(f'<a href="{html.escape(href)}">{label}</a>')
        return f"\x01{len(links) - 1}\x01"

    def autolink(m):
        url, rest = m.group(0), ""
        while url[-1] in ".,;:!?" and not url.endswith("&amp;"):
            url, rest = url[:-1], url[-1] + rest
        return f'<a href="{url}">{url}</a>{rest}'

    links = []
    text = re.sub(r"\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)", link, text)
    text = re.sub(r"(?<![\w\"'=])https?://(?:[A-Za-z0-9\-._~:/?#@!$+,;=%]|&amp;)+", autolink, text)
    text = re.sub(r"\x01(\d+)\x01", lambda m: links[int(m.group(1))], text)

    def directive(m):
        name, label = m.group(1), m.group(2)
        if name in STATES:
            return f'<span class="tag {name}" data-state="{name}">{doc.icon(STATES[name], 13)}{label}</span>'
        if name in MARKS:
            doc.marks.add(name)
            t, _, d = label.partition("|")
            return (f'<span class="mk m-{name}" title="{marks(doc)[name]}"><b>{t.strip()}</b>'
                    f'{f"<small>{d.strip()}</small>" if d.strip() else ""}</span>')
        if name == "meter":
            mm = re.match(r"^\s*([\d.]+)\s*/\s*([\d.]+)\s*(.*)$", label)
            if not mm or float(mm.group(2)) <= 0:
                doc.err(":meter[value/total] needs two numbers")
                return label
            v, t = float(mm.group(1)), float(mm.group(2))
            full = " full" if v >= t else ""
            return (f'<span class="meter-w"><span class="meter{full}" title="{mm.group(1)}/{mm.group(2)}"><i style="width:{min(v / t, 1) * 100:.0f}%"></i></span>'
                    f'<span class="meter-v">{mm.group(1)}/{mm.group(2)}{(" " + mm.group(3)) if mm.group(3) else ""}</span></span>')
        if name == "icon":
            icon_name, _, rest = label.partition("|")
            state, _, tip = rest.partition("|")
            state, tip = state.strip(), html.escape(tip.strip(), quote=True)
            if not state:
                return doc.icon(icon_name.strip(), 16, "ic inl")
            if state not in STATES:
                doc.err(f":icon[{icon_name}|{state}] state must be one of {', '.join(STATES)}")
            aria = f' role="img" aria-label="{tip}" title="{tip}"' if tip else ""
            return f'<span class="ic-st {state}"{aria}>{doc.icon(icon_name.strip(), 16, "ic inl")}</span>'
        if name == "kbd":
            return f"<kbd>{label}</kbd>"
        if name == "term":
            word, _, tip = label.partition("|")
            if not tip.strip():
                doc.err(":term[word|definition] needs a definition after '|'")
            return (f'<span class="term" tabindex="0">{word.strip()}'
                    f'<span class="tip" role="tooltip">{tip.strip()}</span></span>')
        doc.err(f"unknown inline directive ':{name}[...]'")
        return m.group(0)

    text = re.sub(r"(?<![\w:/]):([a-z]+)\[([^\]]*)\]", directive, text)
    text = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", text)
    text = re.sub(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])", r"<em>\1</em>", text)
    text = nobreak(text)
    return re.sub(r"\x00(\d+)\x00", lambda m: codes[int(m.group(1))], text)


# Chunks a line must not split: a date (with the parentheses around it), a number joined by
# hyphens (1-1, A31-002-01), a number and its spaced unit (3 m). The browser breaks after a
# hyphen and at every space, so they get white-space:nowrap instead of invisible characters.
UNITS = r"(?:mm|cm|km|m²|m³|m|kg|g|°C|℃|°|ms|min|s|h|kHz|MHz|GHz|Hz|KB|kB|MB|GB|TB|px|pt|dpi|kWh|kW|W|V|mA|dB|fps)"
NUM = r"\d+(?:[.,]\d+)*"
RE_NOBREAK = re.compile(
    r"(?<![A-Za-z0-9_\x00])\d{4}\.\s?\d{1,2}\.\s?\d{1,2}\.?"
    r"|(\()?(?<![A-Za-z0-9_\x00-])[A-Za-z]*\d[A-Za-z0-9]*(?:-[A-Za-z0-9]+)+(?![A-Za-z0-9_-])(?(1)\))"
    rf"|(?<![A-Za-z0-9_\x00.,]){NUM}(?:\s?[~–]\s?{NUM})?\s{UNITS}(?![A-Za-z0-9_²³])")


def nobreak(text):
    out, in_link = [], 0
    for part in re.split(r"(<[^>]*>)", text):
        if part.startswith("<"):
            in_link += 1 if re.match(r"<a[\s>]", part) else -1 if part.startswith("</a") else 0
        elif not in_link:
            part = RE_NOBREAK.sub(lambda m: m.group(0) if len(m.group(0)) > 24
                                  else f'<span class="nw">{m.group(0)}</span>', part)
        out.append(part)
    return "".join(out)


def image_tag(doc, alt, src, caption, width=None):
    if re.match(r"https?://", src):
        doc.err(f"remote image '{src}': save it locally so the document stays self-contained")
        data = src
    else:
        path = os.path.join(doc.src_dir, src)
        if not os.path.isfile(path):
            doc.err(f"image not found: {src}")
            data = ""
        else:
            mime = mimetypes.guess_type(path)[0] or "application/octet-stream"
            with open(path, "rb") as f:
                data = f"data:{mime};base64," + base64.b64encode(f.read()).decode()
    if not alt:
        doc.warn(f"image '{src}' has no alt text")
    size = f' width="{width}"' if width else ""
    tag = f'<img src="{data}" alt="{html.escape(alt)}"{size} loading="lazy">'
    if caption is None:
        return tag
    cap = f"<figcaption>{inline(doc, caption)}</figcaption>" if caption else ""
    return f"<figure>{tag}{cap}</figure>"


RE_FENCE = re.compile(r"^(\s*)(```+|~~~+)\s*([\w+-]*)(?:\s+([^`]+?))?\s*$")
RE_OPEN = re.compile(r"^:::\s*([a-z]+)(?:\[(.*?)\])?\s*(?:\{(.*)\})?\s*$")
RE_HEAD = re.compile(r"^(#{1,4})\s+(.*?)\s*$")
RE_ITEM = re.compile(r"^(\s*)([-*]|\d+[.)])\s+(.*)$")
RE_TROW = re.compile(r"^\s*\|.*\|\s*$")
RE_TSEP = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$")
RE_IMG_ONLY = re.compile(r'^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)(?:\{width=(\d+)\})?\s*$')
UNSAFE_LINK_SCHEMES = ("javascript", "vbscript", "data")
RE_SCHEME = re.compile(r"([a-z][a-z0-9+.-]*):", re.I)
RE_REMOTE_URL = re.compile(r"(?:[a-z][a-z0-9+.-]*:)?//", re.I)
RE_CSS_REMOTE = re.compile(r"""url\(\s*['"]?\s*(?:[a-z][a-z0-9+.-]*:)?//|@import\b""", re.I)
RESOURCE_ATTRS = ("src", "poster", "data", "background")
URL_ATTRS = {"href", "xlink:href", "action", "formaction", "to", "from", "values"}


def url_scheme(value):
    m = RE_SCHEME.match(re.sub(r"[\x00-\x20]", "", value))
    return m.group(1).lower() if m else ""


def link_scheme_refused(doc, href, line=None):
    scheme = url_scheme(href)
    if scheme in UNSAFE_LINK_SCHEMES:
        doc.err(f"link '{href}' uses {scheme}:, which a shared document must not carry; "
                "link to an https:// page or a #section", line)
        return True
    return False


class RawHtmlCheck(HTMLParser):
    def __init__(self, doc, first_line):
        super().__init__(convert_charrefs=False)
        self.doc, self.first_line, self.in_style = doc, first_line, False

    def line(self, extra=0):
        return self.first_line + self.getpos()[0] - 1 + extra

    def remote(self, what, extra=0):
        self.doc.err(f"raw HTML loads a remote resource ({what}); keep the document self-contained", self.line(extra))

    def script(self, what):
        self.doc.err(f"raw HTML runs script ({what}); keep the document self-contained", self.line())

    def css(self, text, what, multiline=False):
        m = RE_CSS_REMOTE.search(text)
        if m:
            self.remote(what, text[:m.start()].count("\n") if multiline else 0)

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.script("<script>")
        elif tag == "link":
            self.remote("<link>")
        self.in_style = tag == "style"
        for name, value in attrs:
            name, value = name.lower(), value or ""
            if name.startswith("on"):
                self.script(f"{tag} {name}")
            elif name == "style":
                self.css(value, f"{tag} style url()")
            elif name in ("href", "xlink:href") and tag in ("a", "area"):
                link_scheme_refused(self.doc, value, self.line())
            elif (name in RESOURCE_ATTRS or name in URL_ATTRS) and url_scheme(value) in ("javascript", "vbscript"):
                self.script(f"{tag} {name}")
            elif name in RESOURCE_ATTRS or name in ("href", "xlink:href"):
                if RE_REMOTE_URL.match(value.strip()):
                    self.remote(f"{tag} {name}")
            elif name in ("srcset", "imagesrcset"):
                if any(RE_REMOTE_URL.match(c.strip()) for c in value.split(",")):
                    self.remote(f"{tag} {name}")

    handle_startendtag = handle_starttag

    def handle_endtag(self, tag):
        if tag == "style":
            self.in_style = False

    def handle_data(self, data):
        if self.in_style:
            self.css(data, "<style> url() or @import", True)


def check_raw_html(doc, raw, first_line):
    checker = RawHtmlCheck(doc, first_line)
    checker.feed(raw)
    checker.close()


RE_RAW_BLOCK = re.compile(
    r"</?(address|article|aside|audio|blockquote|canvas|details|dialog|div|dl|fieldset|figcaption|figure|footer|"
    r"form|h[1-6]|header|hr|iframe|img|link|main|nav|ol|p|picture|pre|script|section|style|summary|svg|table|"
    r"ul|video)(?=[\s/>]|$)", re.I)


def lead(s):
    t = s.expandtabs(2)
    return len(t) - len(t.lstrip())


def dedent(s, n):
    k = w = 0
    while k < len(s) and s[k] in " \t" and w < n:
        w += 2 if s[k] == "\t" else 1
        k += 1
    return s[k:]


def blocks(doc, lines, base):
    doc.last_fig = None
    out = []
    i = 0
    para = []

    def flush():
        if para:
            doc.line = base + i
            out.append(f"<p>{inline(doc, ' '.join(s.strip() for s in para))}</p>")
            para.clear()

    pending = {}
    while i < len(lines):
        doc.line = base + i + 1
        ln = lines[i]
        s = ln.strip()
        if not s:
            flush()
            i += 1
            continue
        if not para and re.match(r"^\{[^{}]*\}$", s):
            pending = parse_attrs(s[1:-1])
            i += 1
            continue
        m = RE_FENCE.match(ln)
        if m:
            flush()
            fence, lang = m.group(2), (m.group(4) or ("" if m.group(3) in ("", "text", "plain", "txt") else m.group(3)))
            j = i + 1
            while j < len(lines) and not lines[j].strip().startswith(fence):
                j += 1
            if j >= len(lines):
                doc.err("unclosed code fence")
            body = html.escape("\n".join(dedent(l, lead(ln)) for l in lines[i + 1:j]))
            label = f'<span class="lang">{html.escape(lang)}</span>' if lang else ""
            out.append(f'<div class="code">{label}<button type="button" class="copy" title="복사" aria-label="복사">'
                       f'{doc.icon("copy", 15)}</button><pre><code>{body}</code></pre></div>')
            i = j + 1
            continue
        m = RE_OPEN.match(s)
        if m:
            flush()
            name, label, attrs = m.group(1), m.group(2), parse_attrs(m.group(3))
            depth, j, in_fence = 1, i + 1, None
            while j < len(lines):
                t = lines[j].strip()
                fm = RE_FENCE.match(lines[j])
                if fm:
                    in_fence = None if in_fence and t.startswith(in_fence) else (in_fence or fm.group(2))
                elif not in_fence and RE_OPEN.match(t):
                    depth += 1
                elif not in_fence and t == ":::":
                    depth -= 1
                    if depth == 0:
                        break
                j += 1
            if j >= len(lines):
                doc.err(f"unclosed ':::{name}'")
            out.append(container(doc, name, label, attrs, lines[i + 1:j], base + i + 1))
            i = j + 1
            continue
        if s == ":::":
            doc.err("':::' without an open container")
            i += 1
            continue
        m = RE_HEAD.match(s)
        if m:
            flush()
            level = len(m.group(1))
            text, attrs = split_attrs(m.group(2))
            if level <= 2:
                doc.err(f"'{m.group(1)}' heading inside a section or container; sections are top-level '##'")
            hid = doc.new_id(attrs.get("id"), text)
            lint_heading(doc, re.sub(r"[`*]", "", text).strip(), doc.line, doc.lang)
            tag = "h3" if level <= 3 else "h4"
            out.append(f'<{tag} id="{hid}">{inline(doc, text)}</{tag}>')
            i += 1
            continue
        if re.match(r"^(-{3,}|\*{3,})$", s):
            flush()
            out.append("<hr>")
            i += 1
            continue
        if RE_TROW.match(ln) and i + 1 < len(lines) and RE_TSEP.match(lines[i + 1]):
            flush()
            j = i + 2
            while j < len(lines) and RE_TROW.match(lines[j]):
                j += 1
            out.append(table(doc, lines[i:j], pending))
            pending = {}
            i = j
            continue
        if s.startswith(">"):
            flush()
            j = i
            q = []
            while j < len(lines) and lines[j].strip().startswith(">"):
                q.append(re.sub(r"^\s*>\s?", "", lines[j]))
                j += 1
            out.append(f"<blockquote>{blocks(doc, q, base + i)}</blockquote>")
            i = j
            continue
        m = RE_ITEM.match(ln)
        if m and (not para or not m.group(2)[0].isdigit() or int(m.group(2)[:-1]) == 1):
            flush()
            ind0, ordered = lead(ln), m.group(2)[0].isdigit()

            def belongs(t):
                mt = RE_ITEM.match(t)
                if mt and lead(t) <= ind0:
                    return mt.group(2)[0].isdigit() == ordered
                return bool(mt) or (bool(t.strip()) and lead(t) >= ind0 + 2)

            j = i + 1
            while j < len(lines):
                k = j
                while k < len(lines) and not lines[k].strip():
                    k += 1
                if k >= len(lines) or not belongs(lines[k]):
                    break
                j = k + 1
            out.append(listing(doc, lines[i:j], base + i))
            i = j
            continue
        m = RE_IMG_ONLY.match(s)
        if m and not para:
            out.append(image_tag(doc, m.group(1), m.group(2), m.group(3) or "", m.group(4)))
            i += 1
            continue
        if not para and RE_RAW_BLOCK.match(s):
            j = i
            while j < len(lines) and lines[j].strip():
                j += 1
            raw = "\n".join(lines[i:j])
            check_raw_html(doc, raw, base + i + 1)
            out.append(raw)
            i = j
            continue
        para.append(ln)
        i += 1
    flush()
    doc.last_fig = None
    return "\n".join(out)


def parse_items(lines):
    items = []
    if not lines:
        return items
    indent0 = len(RE_ITEM.match(lines[0]).group(1).expandtabs(2))
    for ln in lines:
        m = RE_ITEM.match(ln)
        if m and len(m.group(1).expandtabs(2)) <= indent0:
            items.append({"marker": m.group(2), "first": m.group(3), "rest": []})
        elif items:
            items[-1]["rest"].append(dedent(ln, indent0 + len(items[-1]["marker"]) + 1) if ln.strip() else "")
    return items


def item_body(doc, it, base, steps=False):
    first = it["first"]
    cond = ""
    task = re.match(r"^\[( |x|X)\]\s+(.*)$", first)
    if task:
        first = task.group(2)
        it["task"] = task.group(1) != " "
    if steps:
        m = re.match(r"^\[([^\]]+)\](?!\()\s*(.*)$", first)
        if m:
            cond = f'<span class="cond">{inline(doc, m.group(1))}</span>'
            first = m.group(2)
    then = []
    rest = []
    later = []
    fence = None
    for r in it["rest"]:
        f = RE_FENCE.match(r)
        if f and fence is None:
            fence = f.group(2)
        elif fence and r.strip().startswith(fence):
            fence = None
        elif fence is None and re.match(r"^\s*(->|↳)\s*", r):
            text = re.sub(r"^\s*(->|↳)\s*", "", r)
            if not rest:
                then.append(text)
            else:
                rest += ["", f"\x02{len(later)}\x02", ""]
                later.append(text)
            continue
        rest.append(r)
    lines = [first] + rest
    if not rest and not then:
        return cond + inline(doc, first)
    body = blocks(doc, lines, base) if rest else f"<p>{inline(doc, first)}</p>"
    for k, t in enumerate(later):
        body = body.replace(f"<p>\x02{k}\x02</p>", f'<p class="then">{doc.icon("corner-down-right", 14)}<span>{inline(doc, t)}</span></p>')
    if cond:
        body = cond + body
    for t in then:
        body = body.replace("</p>", f'</p><p class="then">{doc.icon("corner-down-right", 14)}<span>{inline(doc, t)}</span></p>', 1) \
            if not rest else body + f'<p class="then">{doc.icon("corner-down-right", 14)}<span>{inline(doc, t)}</span></p>'
    return body


def listing(doc, lines, base, steps=False, check=False):
    items = parse_items(lines)
    ordered = bool(items) and items[0]["marker"][0].isdigit()
    tag = "ol" if ordered or steps else "ul"
    lis = []
    for it in items:
        body = item_body(doc, it, base, steps)
        if "task" in it or (steps and check):
            box = f'<input type="checkbox"{" checked" if it.get("task") else ""} aria-label="완료 표시">'
            lis.append(f'<li class="task"><label class="tick" title="완료 표시">{box}</label><div>{body}</div></li>')
        else:
            lis.append(f"<li>{body}</li>")
    lis = "".join(lis)
    first = int(items[0]["marker"][:-1]) if ordered else 1
    start = f' start="{first}"' if first != 1 and not steps else ""
    return f"<{tag}{start}>{lis}</{tag}>"


def table(doc, rows, attrs=None):
    def cells(r):
        r = r.strip()
        r = r[1:] if r.startswith("|") else r
        r = r[:-1] if r.endswith("|") and not r.endswith("\\|") else r
        out, cur, depth, k = [], "", 0, 0
        while k < len(r):
            ch = r[k]
            if ch == "\\" and r[k + 1:k + 2] == "|":
                cur += "|"
                k += 2
                continue
            if ch == "[" and (depth or re.search(r"(?<![\w:/]):[a-z]+$", r[max(0, k - 12):k])):
                depth += 1
            if ch == "]" and depth:
                depth -= 1
            if ch == "|" and not depth:
                out.append(cur.strip())
                cur = ""
            else:
                cur += ch
            k += 1
        out.append(cur.strip())
        return out

    head = cells(rows[0])
    aligns = []
    for c in cells(rows[1]):
        aligns.append("right" if c.endswith(":") and not c.startswith(":") else
                      "center" if c.startswith(":") and c.endswith(":") else "")
    flags = set((attrs or {}).get("class", []))
    if doc.in_grid:
        flags |= {"nosort", "nofilter"}
    n_rows = len(rows) - 2
    cls = ["stack"] if len(head) >= 4 and "nostack" not in flags else []
    if ("sort" in flags or n_rows >= 5) and "nosort" not in flags:
        cls.append("sortable")
    filt = ("filter" in flags or n_rows >= 10) and "nofilter" not in flags
    head_html = [inline(doc, h) for h in head]
    labels = [html.escape(html.unescape(re.sub(r"<[^>]+>", "", h))) for h in head_html]
    th = "".join(f'<th{align_attr(aligns, k)}>{h}</th>' for k, h in enumerate(head_html))
    def plain(c):
        return html.unescape(re.sub(r"<[^>]+>", "", inline(doc, c)))
    # later columns of short labels (area, state) stay on one line too; the first is `keycol`
    short = {k for k in range(1, len(head))
             if all(len(plain(c)) <= KEY_COL_MAX for c in [(cells(r) + [""] * len(head))[k] for r in rows[2:]])}
    body = []
    for r in rows[2:]:
        cs = cells(r)
        if len(cs) != len(head):
            doc.warn(f"table row has {len(cs)} cells, header has {len(head)}")
        cs = (cs + [""] * len(head))[: len(head)]
        body.append("<tr>" + "".join(
            f'<td data-label="{labels[k]}"{align_attr(aligns, k)}{" class=nw" if k in short else ""}>'
            f"{inline(doc, c)}</td>" for k, c in enumerate(cs)) + "</tr>")
    firsts = [re.sub(r"<[^>]+>", "", inline(doc, cells(r)[0])) for r in rows[2:]]
    if len(head) >= 2 and firsts and max(len(html.unescape(f)) for f in firsts) <= KEY_COL_MAX:
        cls.append("keycol")  # short row labels stay on one line
    if doc.in_grid:
        cls.append("grid")
    cols = ""
    if (attrs or {}).get("cols"):
        widths = attrs["cols"].split(",")
        if len(widths) == len(head) and all(re.fullmatch(r"[1-9]\d*", w) for w in widths):
            total = sum(map(int, widths))
            cols = "<colgroup>" + "".join(f'<col style="width:{int(w) * 100 / total:.2f}%">' for w in widths) + "</colgroup>"
            cls.append("fixed")
        else:
            doc.err(f"table cols={attrs['cols']} needs {len(head)} whole numbers separated by commas")
    return (f'<div class="tbl"{" data-filter" if filt else ""}><table class="{" ".join(cls)}">{cols}<thead><tr>{th}</tr></thead>'
            f'<tbody>{"".join(body)}</tbody></table></div>')


def align_attr(aligns, k):
    a = aligns[k] if k < len(aligns) else ""
    return f' class="{"num" if a == "right" else "mid"}"' if a else ""


def mark_of(doc, s, what):
    s = s.strip()
    if s and s not in MARKS:
        doc.err(f"{what} mark '{s}' is not one of {', '.join(MARKS)}")
        return ""
    if s:
        doc.marks.add(s)
    return f"m-{s}" if s else ""


def top_level(lines):
    """Yield (line, outside any nested container or code fence), so a nested figure's own '+++' lines stay inside it."""
    depth, in_fence = 0, None
    for ln in lines:
        t = ln.strip()
        fm = RE_FENCE.match(ln)
        top = depth == 0 and not in_fence
        if fm:
            in_fence = None if in_fence and t.startswith(in_fence) else (in_fence or fm.group(2))
        elif not in_fence and RE_OPEN.match(t):
            depth += 1
        elif not in_fence and t == ":::" and depth:
            depth -= 1
        yield ln, top


# Figures that print the mark's name on each marked item: one kind needs no legend there.
SELF_LABELLED = {"tree", "cycle", "timeline", "seq", "metro"}


def legend(doc, used, least=2):
    keys = [k for k in MARKS if k in used]
    if len(keys) < least or keys == ["keep"]:
        return ""
    return '<div class="legend">' + "".join(f'<span class="lg m-{k}"><i></i>{marks(doc)[k]}</span>' for k in keys) + "</div>"


def diagram(doc, name, label, attrs, lines, base):
    if name == doc.last_fig:
        doc.warn(f":::{name} right after another :::{name} in this section; merge them or pick each by the relationship it shows (references/diagrams.md)")
    outer, doc.marks = doc.marks, set()
    try:
        body = FIGS[name].render(FigAPI(doc, base), label, attrs, lines)
        return body.replace("\x03", legend(doc, doc.marks, 2 if name in SELF_LABELLED else 1))
    finally:
        doc.marks = outer | doc.marks
        doc.last_fig = name


def load_figs():
    figs = {}
    for f in sorted(os.listdir(os.path.join(HERE, "figs"))):
        if f.endswith(".py") and not f.startswith("_"):
            figs[f[:-3]] = importlib.import_module(f"figs.{f[:-3]}")
    return figs


FIGS = load_figs()
CONTAINERS |= set(FIGS)


class FigAPI:
    esc = staticmethod(html.escape)

    def __init__(self, doc, base):
        self.doc, self.base = doc, base
        self.lang = doc.lang
        self.MARKS = marks(doc)

    def inline(self, text):
        return inline(self.doc, text)

    def err(self, msg):
        self.doc.err(msg)

    def warn(self, msg):
        self.doc.warn(msg)

    def mark(self, s, what):
        return mark_of(self.doc, s, what)

    def icon(self, name, size=16):
        return self.doc.icon(name, size)

    def blocks(self, lines):
        return blocks(self.doc, lines, self.base)

    def caption(self, label):
        # one span: the caption row is flex, and loose text beside a kept-together 24 px gets its gap
        return f"<figcaption><span>{inline(self.doc, label)}</span></figcaption>" if label else ""

    def lines(self, lines):
        start = self.doc.line
        try:
            for k, ln in enumerate(lines):
                self.doc.line = self.base + k + 1
                yield ln
        finally:
            self.doc.line = start

    @staticmethod
    def items(line):
        return re.match(r"^\s*[-*]\s+(.*)$", line)

    @staticmethod
    def cells(text):
        return [p.strip() for p in text.split("|")]


def container(doc, name, label, attrs, lines, base):
    if name in FIGS:
        return diagram(doc, name, label, attrs, lines, base)
    if name not in CONTAINERS:
        doc.err(f"unknown container ':::{name}' (known: {', '.join(sorted(CONTAINERS))})")
        return blocks(doc, lines, base)
    lab = inline(doc, label) if label else ""
    if name == "steps":
        items = [ln for ln in lines if ln.strip()]
        if not items or not RE_ITEM.match(items[0]):
            doc.err(":::steps needs a numbered list")
            return ""
        icon = doc.icon(attrs.get("icon", "list-checks"))
        check = "check" in attrs.get("class", []) or "check" in attrs
        prog = '<span class="prog" aria-live="polite"></span>' if check and len(parse_items(lines)) > 1 else ""
        head = f'<div class="box-h">{icon}<b>{lab or "절차"}</b>{prog}</div>'
        return f'<div class="steps">{head}{listing(doc, lines, base, steps=True, check=check)}</div>'
    if name == "notes":
        return (f'<div class="notes"><div class="notes-h">{doc.icon("info", 16)}{lab or "알아 둘 점"}</div>'
                f'{blocks(doc, lines, base)}</div>')
    if name == "warn":
        return (f'<div class="warnbox"><div class="box-h">{doc.icon("alert-triangle")}<b>{lab or "주의"}</b></div>'
                f'{blocks(doc, lines, base)}</div>')
    if name == "kv":
        pairs = []
        for ln in lines:
            m = re.match(r"^\s*[-*]\s+([^:]+?)\s*:\s*(.*)$", ln)
            if m:
                pairs.append((m.group(1), m.group(2)))
            elif ln.strip():
                doc.err(":::kv lines are '- key: value'")
        return kv(doc, pairs, "kv")
    if name == "cards":
        out = []
        for ln in lines:
            m = re.match(r"^\s*[-*]\s+(.*)$", ln)
            if not m:
                continue
            parts = [p.strip() for p in m.group(1).split("|")]
            state = parts[3] if len(parts) > 3 else ""
            if state and state not in STATES:
                doc.err(f"card state '{state}' is not one of {', '.join(STATES)}")
            num, title = parts[0], parts[1] if len(parts) > 1 else ""
            sub = parts[2] if len(parts) > 2 else ""
            if not re.search(r"\d", num):
                doc.warn(f"card '{num}' has no digit; write a word or a state as a sentence or a table row")
            was, arrow, now = num.partition("→")
            if arrow and not (was.strip() and now.strip()):
                doc.err(f"card number '{num}' needs a value on both sides of →")
            num_html = (f'<s>{inline(doc, was.strip())}</s>{inline(doc, now.strip())}' if arrow and was.strip() and now.strip()
                        else inline(doc, num))
            size = len(re.sub(r"<[^>]+>|\s", "", num_html))
            out.append(f'<div class="card {state}"><span class="n{" xlong" if size > 9 else " long" if size > 6 else ""}">{num_html}</span>'
                       f'<b>{inline(doc, title)}</b><span class="s">{inline(doc, sub)}</span></div>')
        return f'<div class="cards" style="--n:{min(len(out), 4) or 1}">{"".join(out)}</div>'
    if name == "cols":
        parts, cur = [], []
        for ln, top in top_level(lines):
            if top and ln.strip() == "+++":
                parts.append(cur)
                cur = []
            else:
                cur.append(ln)
        parts.append(cur)
        inner = "".join(f'<div class="col">{blocks(doc, p, base)}</div>' for p in parts)
        return f'<div class="cols" style="--n:{len(parts)}">{inner}</div>'
    if name == "tabs":
        parts, cur, label_now = [], None, None
        for ln, top in top_level(lines):
            m = re.match(r"^\+\+\+\s*(.*)$", ln.strip()) if top else None
            if m:
                if cur is not None:
                    parts.append((label_now, cur))
                label_now, cur = m.group(1) or f"탭 {len(parts) + 1}", []
            elif cur is not None:
                cur.append(ln)
            elif ln.strip():
                doc.err(":::tabs content must start with '+++ label'")
        if cur is not None:
            parts.append((label_now, cur))
        tid = doc.new_id(None, "tabs")
        tabs = "".join(f'<button type="button" role="tab" id="{tid}-t{k}" aria-controls="{tid}-p{k}">{inline(doc, lb)}</button>'
                       for k, (lb, _) in enumerate(parts))
        panels = "".join(f'<div role="tabpanel" id="{tid}-p{k}" aria-labelledby="{tid}-t{k}" tabindex="0">'
                         f'<div class="print-label">{inline(doc, lb)}</div>{blocks(doc, body, base)}</div>'
                         for k, (lb, body) in enumerate(parts))
        group = f' data-group="{html.escape(attrs["group"])}"' if attrs.get("group") else ""
        klass = attrs.get("class", [])
        cls = "tabs toggle" if "toggle" in klass else "tabs pages" if "pages" in klass else "tabs"
        if cls == "tabs pages" and doc.slides:
            doc.err(":::tabs{.pages} is for a document; a deck already has one slide per ## section")
        if cls == "tabs toggle" and not 2 <= len(parts) <= 3:
            doc.err(":::tabs{.toggle} is for two or three mutually exclusive views; use plain tabs")
        return f'<div class="{cls}"{group}><div role="tablist">{tabs}</div>{panels}</div>'
    if name == "compare":
        imgs = [RE_IMG_ONLY.match(ln.strip()) for ln in lines if ln.strip()]
        if len(imgs) != 2 or not all(imgs):
            doc.err(":::compare needs exactly two image lines (before, after)")
            return ""
        a, b = (image_tag(doc, m.group(1), m.group(2), None) for m in imgs)
        la, lb2 = (html.escape(m.group(3) or m.group(1)) for m in imgs)
        cap = f"<figcaption>{lab}</figcaption>" if lab else ""
        return (f'<figure class="compare-fig"><div class="compare"><div class="after">{b}</div><div class="before">{a}</div>'
                f'<span class="lbl l">{la}</span><span class="lbl r">{lb2}</span>'
                f'<input type="range" min="0" max="100" value="50" aria-label="전후 비교 위치"></div>{cap}</figure>')
    if name == "bars":
        rows, vals = [], []
        for ln in lines:
            m = re.match(r"^\s*[-*]\s+(.*)$", ln)
            if not m:
                continue
            parts = [p.strip() for p in m.group(1).split("|")]
            try:
                v = float(parts[1].replace(",", ""))
            except (IndexError, ValueError):
                doc.err(":::bars lines are '- label | number | state?'")
                continue
            st = parts[2] if len(parts) > 2 else ""
            if st and st not in STATES:
                doc.err(f"bar state '{st}' is not one of {', '.join(STATES)}")
            rows.append((parts[0], parts[1], v, st))
            vals.append(v)
        top = max(vals) if vals and max(vals) > 0 else 1
        unit = html.escape(attrs.get("unit", ""))
        body = "".join(f'<div class="bar {st}"><span class="bl">{inline(doc, l)}</span>'
                       f'<span class="bt"><span class="bf" style="width:{v / top * 100:.1f}%"></span></span>'
                       f'<span class="bv">{html.escape(raw)}{unit}</span></div>' for l, raw, v, st in rows)
        cap = f'<figcaption><span>{lab}</span></figcaption>' if lab else ""
        return f'<figure class="bars">{cap}{body}</figure>'
    if name == "speaker":
        if not doc.slides:
            doc.warn(":::speaker notes only show in 'layout: slides'; dropped from this document")
            return ""
        return f'<aside class="speaker">{blocks(doc, lines, base)}</aside>'
    if name == "details":
        return (f'<details><summary>{lab or "자세히"}</summary>'
                f'<div class="details-body">{blocks(doc, lines, base)}</div></details>')
    return ""


def kv(doc, pairs, cls):
    if not pairs:
        return ""
    rows = "".join(f"<dt>{inline(doc, k)}</dt><dd>{inline(doc, v)}</dd>" for k, v in pairs)
    return f'<dl class="{cls}">{rows}</dl>'


def sections(doc, lines, base):
    intro, secs, cur = [], [], None
    in_fence = None
    for k, ln in enumerate(lines):
        m = RE_FENCE.match(ln)
        if m:
            in_fence = None if in_fence and ln.strip().startswith(in_fence) else (in_fence or m.group(2))
        h = None if in_fence or m else RE_HEAD.match(ln.strip())
        if h and len(h.group(1)) == 1:
            doc.err("'#' title belongs in the front matter 'title:'", base + k + 1)
            continue
        if h and len(h.group(1)) == 2:
            text, attrs = split_attrs(h.group(2))
            cur = {"title": text, "attrs": attrs, "lines": [], "line": base + k + 1}
            secs.append(cur)
            continue
        (cur["lines"] if cur else intro).append(ln)
    return intro, secs


def lint_heading(doc, plain, line, lang):
    if plain in INERT_TITLES:
        doc.warn(f"section '{plain}' is a habit heading; name it after what the reader looks for", line)
    if lang == "ko" and re.search(r"하기$", plain):
        doc.warn(f"heading '{plain}' ends in '~하기'; use a noun ('설치', '설정')", line)
    if re.search(r"(니다|[한된했였었았있없겠]다|이다|[어아해에예세까]요|죠|했음|[있없]음|됨|하자|[.?!])$", plain) \
            or len(plain) > 32:
        doc.warn(f"heading '{plain}' reads as a sentence; use a short topic noun phrase", line)


def lint_text(doc, raw_lines, base, lang):
    in_fence = None
    for k, ln in enumerate(raw_lines):
        n = base + k + 1
        m = RE_FENCE.match(ln)
        if m:
            in_fence = None if in_fence and ln.strip().startswith(in_fence) else (in_fence or m.group(2))
            continue
        if in_fence:
            continue
        prose = re.sub(r"`[^`]*`", "", ln)
        cells = re.split(r"(?<!\\)\|", prose) if RE_TROW.match(prose) else [prose]
        if any(re.search(r"\S\s+(—|--)\s+\S", c.strip()) for c in cells):
            doc.warn("sentence joined with an em dash; use a comma, parentheses or a colon", n)
        if re.search("[\u2060\u00a0\u200b\ufeff]", ln):
            doc.warn("invisible character (U+2060/U+00A0/U+200B/U+FEFF)", n)
        if any(not re.search(r"(?i)(?:\bv|version|버전|node|python|판)\s*$", prose[: m.start()])
               for m in re.finditer(r"(?<![\w.])\d{2}[./](?:0[1-9]|1[0-2])[./](?:0[1-9]|[12]\d|3[01])(?!\d|\.\d)", prose)):
            doc.warn("two-digit year; write YYYY-MM-DD", n)
        if re.search(r"%TEMP%|AppData[\\/]Local[\\/]Temp|\.worktrees[\\/]", prose):
            doc.warn("working path from the author's machine; the reader cannot open it", n)
        if lang == "ko":
            if re.search(rf"[A-Za-z0-9`)\]]\s{JOSA}(?=[\s.,)]|$)", ln):
                doc.warn("space between a Latin word and its Korean particle (write 'JPEG로')", n)


def split_slides(lines):
    parts, cur, fence, depth = [], [], None, 0
    for ln in lines:
        t = ln.strip()
        m = RE_FENCE.match(ln)
        if m:
            fence = None if fence and t.startswith(fence) else (fence or m.group(2))
        elif not fence:
            if RE_OPEN.match(t):
                depth += 1
            elif t == ":::" and depth:
                depth -= 1
            elif depth == 0 and re.match(r"^-{3,}$", t):
                parts.append(cur)
                cur = []
                continue
        cur.append(ln)
    parts.append(cur)
    return parts


def build_slides(doc, meta, meta_kv, title, lang, intro, secs, start, css, js):
    if meta.get("theme"):
        doc.warn("theme: only applies to documents; slides keep their own look", 1)
    kicker = " · ".join(html.escape(x) for x in (meta.get("kind", ""), meta.get("date", "")) if x)
    lead = f'<p class="lead">{inline(doc, meta["lead"])}</p>' if meta.get("lead") else ""
    ask = ask_box(doc, meta.get("ask"))
    intro_html = blocks(doc, intro, start) if any(x.strip() for x in intro) else ""
    slides = [f'<section class="slide cover" id="s1" data-title="{html.escape(re.sub(r"[`*]", "", title))}">'
              f'{f"<div class=kicker>{kicker}</div>" if kicker else ""}<h1>{inline(doc, title)}</h1>{lead}{ask}'
              f'{kv(doc, meta_kv, "kv info")}{intro_html}</section>']
    for s in secs:
        doc.line = s["line"]
        title_html = inline(doc, s["title"])
        plain = re.sub(r"<[^>]+>", "", title_html).strip()
        lint_heading(doc, plain, s["line"], lang)
        icon_name = s["attrs"].get("icon")
        if s["attrs"].get("class"):
            doc.warn(f"section '{plain}': stray words {' '.join(s['attrs']['class'])!r} in {{…}}; quote values with spaces (sub=\"2 TB\")", s["line"])
        if not icon_name:
            doc.warn(f"slide '{plain}' has no icon=; using file-text", s["line"])
            icon_name = "file-text"
        doc.new_id(s["attrs"].get("id"), plain)
        sub = s["attrs"].get("sub")
        sub_html = f'<span class="h-sub">{html.escape(sub)}</span>' if sub else ""
        for k, part in enumerate(split_slides(s["lines"])):
            n = len(slides) + 1
            body = blocks(doc, part, s["line"])
            bullets = sum(1 for ln in part if RE_ITEM.match(ln))
            if bullets > 7:
                doc.warn(f"slide '{plain}' has {bullets} list items; split it with '---' or move detail to :::speaker", s["line"])
            cls = "slide cont" if k else "slide"
            slides.append(f'<section class="{cls}" id="s{n}" data-title="{html.escape(plain)}">'
                          f'<h2>{doc.icon(icon_name, 28)}<span>{title_html}</span>{sub_html}</h2>'
                          f'<div class="slide-body">{body}</div></section>')
    for line, target in doc.anchors:
        if not re.match(r"^s\d+$", target) and target not in doc.ids:
            doc.err(f"link to '#{target}' has no target", line)
    total = len(slides)
    ui = (f'<div class="deck-ui" role="toolbar" aria-label="발표 조작">'
          f'<div class="deck-prog" aria-hidden="true"><span></span></div>'
          f'<button type="button" class="tool" data-act="prev" title="이전 (←)" aria-label="이전">{doc.icon("arrow-left", 18)}</button>'
          f'<span class="count" aria-live="polite">1 / {total}</span>'
          f'<button type="button" class="tool" data-act="next" title="다음 (→, Space)" aria-label="다음">{doc.icon("arrow-right", 18)}</button>'
          f'<span class="gap"></span><span class="rotate">가로로 돌리면 크게 보임</span>'
          f'<button type="button" class="tool" data-act="overview" title="전체 장 보기 (O)" aria-label="전체 장 보기">{doc.icon("grid", 18)}</button>'
          f'<button type="button" class="tool" data-act="notes" title="발표자 노트 (N)" aria-label="발표자 노트">{doc.icon("message-square", 18)}</button>'
          f'<button type="button" class="tool" data-act="full" title="전체 화면 (F)" aria-label="전체 화면">{doc.icon("maximize", 18)}</button>'
          f'<button type="button" class="tool" data-act="print" title="한 장씩 PDF로 저장" aria-label="인쇄·PDF">{doc.icon("printer", 18)}</button>'
          f'</div><div class="notes-panel" hidden aria-live="polite"></div>')
    return (f'<!doctype html><html lang="{lang}"><head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width,initial-scale=1">'
            f"<title>{html.escape(re.sub(r'[`*]', '', title))}</title><style>{css}@media print{{@page{{size:960px 540px;margin:0;@bottom-center{{content:none}}}}}}</style></head>"
            f'<body class="slides"><main class="deck" aria-roledescription="발표 자료">{"".join(slides)}</main>{ui}'
            f'<dialog class="lightbox"><button type="button" class="close" title="닫기" aria-label="닫기">'
            f'{doc.icon("x", 20)}</button></dialog><script>{js}</script></body></html>')


def build(src_path, icons, css, js):
    with open(src_path, encoding="utf-8-sig") as f:
        raw = f.read().replace("\r\n", "\n").split("\n")
    doc = Doc(src_path, icons)
    meta, meta_kv, start = parse_frontmatter(raw)
    lang = meta.get("lang") or ("ko" if re.search("[가-힣]", "\n".join(raw)) else "en")
    doc.lang = lang
    review = meta.get("review", "").lower() in ("on", "true", "yes")
    title = meta.get("title", "").strip()
    if not title:
        doc.err("front matter needs 'title:'", 1)
    lint_text(doc, raw[start:], start, lang)
    intro, secs = sections(doc, raw[start:], start)
    toc_mode = meta.get("toc", "auto")
    theme = meta.get("theme", "plain")
    if theme not in THEMES:
        doc.err(f"theme '{theme}' is not one of {', '.join(THEMES)}", 1)
        theme = "plain"
    print_mode = meta.get("print", "groups")
    if print_mode not in ("groups", "sections"):
        doc.err(f"print '{print_mode}' is not groups or sections", 1)
        print_mode = "groups"
    layout = meta.get("layout", "doc")
    if layout not in ("doc", "slides"):
        doc.err(f"layout '{layout}' is not doc or slides", 1)
    if layout == "slides":
        doc.slides = True
        if review:
            doc.warn("review: on has no effect in slides", 1)
        if meta.get("date") and not re.match(r"^\d{4}-\d{2}-\d{2}$", meta["date"]):
            doc.warn("front matter 'date:' should be YYYY-MM-DD", 1)
        return doc, build_slides(doc, meta, meta_kv, title, lang, intro, secs, start, css, js)

    sec_html, nav = [], []
    for s in secs:
        doc.line = s["line"]
        title_html = inline(doc, s["title"])
        plain = re.sub(r"<[^>]+>", "", title_html).strip()
        lint_heading(doc, plain, s["line"], lang)
        icon_name = s["attrs"].get("icon")
        if s["attrs"].get("class"):
            doc.warn(f"section '{plain}': stray words {' '.join(s['attrs']['class'])!r} in {{…}}; quote values with spaces (sub=\"2 TB\")", s["line"])
        if not icon_name:
            doc.warn(f"section '{plain}' has no icon=; using file-text", s["line"])
            icon_name = "file-text"
        sid = doc.new_id(s["attrs"].get("id"), plain)
        body = blocks(doc, s["lines"], s["line"])
        memo_btn = (f'<button type="button" class="memo-btn" title="이 절에 메모" aria-label="이 절에 메모" '
                    f'aria-expanded="false">{doc.icon("message-square", 15)}</button>'
                    if review else "")
        memo_box = ('<div class="memo" hidden><textarea rows="3" placeholder="이 절에 대한 메모" '
                    'aria-label="이 절에 대한 메모"></textarea></div>' if review else "")
        sub = s["attrs"].get("sub")
        sub_html = f'<span class="h-sub">{html.escape(sub)}</span>' if sub else ""
        sec_html.append(f'<section class="sec" id="{sid}" data-spy><h2>{doc.icon(icon_name)}'
                        f'<span>{title_html}</span>{sub_html}<button type="button" class="anchor" title="이 절 링크 복사" '
                        f'aria-label="이 절 링크 복사">{doc.icon("link", 15)}</button>{memo_btn}</h2>'
                        f'{memo_box}<div class="sec-body">{body}</div></section>')
        nav.append(f'<a href="#{sid}"><span class="no">{len(nav) + 1:02d}</span><span>{title_html}</span></a>')

    for line, target in doc.anchors:
        if target not in doc.ids:
            doc.err(f"link to '#{target}' has no target", line)

    show_toc = toc_mode != "off" and (toc_mode == "on" or len(secs) >= 5)
    toc = (f'<nav class="toc" aria-label="목차">{"".join(nav)}</nav>'
           if show_toc else "")
    kicker = " · ".join(html.escape(x) for x in (meta.get("kind", ""), meta.get("date", "")) if x)
    if meta.get("date") and not re.match(r"^\d{4}-\d{2}-\d{2}$", meta["date"]):
        doc.warn("front matter 'date:' should be YYYY-MM-DD", 1)
    lead = f'<p class="lead">{inline(doc, meta["lead"])}</p>' if meta.get("lead") else ""
    ask = ask_box(doc, meta.get("ask"))
    tools = [f'<button type="button" class="tool" data-act="print" title="인쇄하거나 PDF로 저장">{doc.icon("printer", 16)}<span>인쇄·PDF</span></button>']
    if review:
        tools.insert(0, f'<button type="button" class="tool" data-act="save" title="메모와 체크를 담은 사본을 내려받아 작성자에게 보냄">'
                        f'{doc.icon("download", 16)}<span>메모 포함 저장</span></button>')
    if any("<details" in h for h in sec_html):
        tools.insert(0, f'<button type="button" class="tool" data-act="expand" title="접힌 내용 모두 펼치기">{doc.icon("chevrons-up-down", 16)}<span>모두 펼치기</span></button>')
    header = (f'<header class="top{" has-side" if ask else ""}"><div class="head"><div class="toolbar">{"".join(tools)}</div>'
              f'<div class="kicker">{kicker}</div>'
              f"<h1>{inline(doc, title)}</h1>{lead}</div>"
              f'{f"<aside class=side>{ask}</aside>" if ask else ""}{kv(doc, meta_kv, "kv info")}</header>')
    intro_html = blocks(doc, intro, start) if any(x.strip() for x in intro) else ""
    page = (f'<!doctype html><html lang="{lang}"><head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width,initial-scale=1">'
            f"<title>{html.escape(re.sub(r'[`*]', '', title))}</title><style>{css}</style></head>"
            f'<body class="theme-{theme}{" review" if review else ""}{" print-sections" if print_mode == "sections" else ""}"><div class="layout{" has-toc" if show_toc else ""}">{toc}<main>{header}'
            f'{f"<div class=intro>{intro_html}</div>" if intro_html else ""}'
            f'{"".join(sec_html)}</main></div>'
            f'<dialog class="lightbox"><button type="button" class="close" title="닫기" aria-label="닫기">'
            f'{doc.icon("x", 20)}</button></dialog>'
            f'{"<script type=application/json id=reader-state>{}</script>" if review else ""}'
            f'<script>{js}</script></body></html>')
    return doc, page


def main():
    ap = argparse.ArgumentParser(description="Build a self-contained HTML document from html-doc Markdown.")
    ap.add_argument("src")
    ap.add_argument("-o", "--out")
    ap.add_argument("--strict", action="store_true", help="treat warnings as errors")
    a = ap.parse_args()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    with open(os.path.join(ASSETS, "icons.json"), encoding="utf-8") as f:
        icons = json.load(f)
    with open(os.path.join(ASSETS, "style.css"), encoding="utf-8") as f:
        css = f.read()
    figcss = os.path.join(ASSETS, "figs")
    for name in sorted(os.listdir(figcss)) if os.path.isdir(figcss) else []:
        if name.endswith(".css"):
            with open(os.path.join(figcss, name), encoding="utf-8") as f:
                css += f.read()
    with open(os.path.join(ASSETS, "doc.js"), encoding="utf-8") as f:
        js = f.read()
    doc, page = build(a.src, icons, css, js)
    for n, msg in sorted(doc.warnings):
        print(f"{a.src}:{n}: warning: {msg}", file=sys.stderr)
    for n, msg in sorted(doc.errors):
        print(f"{a.src}:{n}: error: {msg}", file=sys.stderr)
    if doc.errors or (a.strict and doc.warnings):
        return 1
    out = a.out or os.path.splitext(a.src)[0] + ".html"
    data = page.encode("utf-8")
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "wb") as f:
        f.write(data)
    print(f"{os.path.abspath(out)}  ({len(data) // 1024} KB, {len(doc.warnings)} warnings)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
