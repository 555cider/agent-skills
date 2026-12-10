# :::tree and :::cycle samples, sourced by tests/run.sh.
# Box overlap, cycle arrows under boxes, cut text and split words at wide, narrow, phone and print
# widths, which render.mjs does not measure.
tc_node="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$tc_node" -ge 22 ] 2>/dev/null; then
  for tc_fig in tree cycle; do
    "$PY" "$BUILD" "$HERE/figs/$tc_fig.md" -o "$WORK/fig-$tc_fig.html" >/dev/null 2>&1
    node "$HERE/figs/tree-cycle-geometry.mjs" "$WORK/fig-$tc_fig.html" >"$WORK/fig-$tc_fig.geo" 2>"$WORK/fig-$tc_fig.geo.err"
    tc_ec=$?
    if [ "$tc_ec" = 2 ]; then printf 'SKIP  %s geometry: %s\n' "$tc_fig" "$(head -c 200 "$WORK/fig-$tc_fig.geo.err")"; continue; fi
    check "$tc_fig sample: no overlap, hidden arrow, cut text or split word in any state" "$tc_ec" \
      "$(tr '\n' '|' <"$WORK/fig-$tc_fig.geo.err" | head -c 400)"
  done
else
  printf 'SKIP  tree and cycle geometry: Node 22+ not found\n'
fi
