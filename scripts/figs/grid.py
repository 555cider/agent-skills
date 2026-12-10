import html
import re


def render(api, label, attrs, lines):
    cap = api.caption(label)
    items = api.items
    api.doc.in_grid = True
    try:
        inner = api.blocks(lines)
    finally:
        api.doc.in_grid = False
    return f'<figure class="grid-fig">{cap}{inner}\x03</figure>'
