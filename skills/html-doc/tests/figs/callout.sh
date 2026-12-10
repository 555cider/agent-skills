# :::callout, sourced by tests/run.sh

cp "$HERE/figs/callout-report.svg" "$WORK/shot.svg"

cat <<'EOF' | doc callout
:::callout[보고서 화면 부위]
![회의 보고서 화면](shot.svg){width=640}
- 3.4% 20.4% | 머리말 | 회의명·일시 자동 채움
- 3.4% 42.3% | 화자 표시
- 68.5% 94.5% -> 77% 94.5% | PDF 내보내기 | A4 한 부
:::
EOF
expect_markup "callout: screenshot is inlined" callout 'src="data:image/svg+xml;base64,' 1
expect_markup "callout: width suffix sets the shown width" callout 'width="640"' 1
expect_markup "callout: shot column follows the shown width and aspect" callout 'style="--w:640px;--ar:1.4159"' 1
expect_markup "callout: one marker per line" callout 'class="co-mk"' 3
expect_markup "callout: one list entry per marker" callout '<li data-n=' 3
expect_markup "callout: marker and entry share the number" callout '<li data-n="3"><span class="co-n" aria-hidden="true">3</span>' 1
expect_markup "callout: marker sits at its position" callout 'data-n="1" style="left:3.4%;top:20.4%"' 1
expect_markup "callout: '->' draws a line to the spot" callout '<line x1="68.5" y1="94.5" x2="77" y2="94.5"/>' 2
expect_markup "callout: '->' marks the spot" callout 'class="co-dot" style="left:77%;top:94.5%"' 1
expect_markup "callout: entry without a description has only a title" callout '<b>화자 표시</b></div>' 1
expect_markup "callout: list sits outside the drawing" callout '</span></div><ol class="co-list">' 1

printf ':::callout\n![화면](shot.svg)\n- 10%% 10%% | 머리말\n- 11%% 11%% | 제목\n:::\n' | doc callout-close
expect_warning callout-close ":::callout markers 1 and 2 overlap on a narrow screen"
printf ':::callout\n![](shot.svg)\n- 10%% 10%% | 머리말\n:::\n' | doc callout-alt
expect_warning callout-alt "image 'shot.svg' has no alt text"

printf ':::callout\n![화면](nope.png)\n- 10%% 10%% | 머리말\n:::\n' | doc callout-missing
expect_error callout-missing "image not found: nope.png"
printf ':::callout\n![화면](https://example.com/a.png)\n- 10%% 10%% | 머리말\n:::\n' | doc callout-remote
expect_error callout-remote "remote image 'https://example.com/a.png'"
printf ':::callout\n- 10%% 10%% | 머리말\n:::\n' | doc callout-no-image
expect_error callout-no-image ":::callout needs the screenshot as its first line"
printf ':::callout\n![화면](shot.svg)\n- 120%% 10%% | 머리말\n:::\n' | doc callout-range
expect_error callout-range ":::callout marker 1: 120% is outside the image (0–100%)"
printf ':::callout\n![화면](shot.svg)\n- 10%% 10%% -> 50%% -5%% | 머리말\n:::\n' | doc callout-range-spot
expect_error callout-range-spot ":::callout marker 1: -5% is outside the image (0–100%)"
printf ':::callout\n![화면](shot.svg)\n- 10%% 10%% | 머리말\n- 50%% 50%%\n:::\n' | doc callout-untitled
expect_error callout-untitled ":::callout marker 2 has no title, so the list has no entry 2"
printf ':::callout\n![화면](shot.svg)\n- 10 10 | 머리말\n:::\n' | doc callout-units
expect_error callout-units ":::callout marker 1: position '10 10' is not 'X% Y%'"
printf ':::callout\n![화면](shot.svg)\n머리말 설명\n:::\n' | doc callout-stray
expect_error callout-stray ":::callout lines after the image are '- X% Y% | 제목 | 설명'"
printf ':::callout\n![화면](shot.svg)\n:::\n' | doc callout-empty
expect_error callout-empty ":::callout needs '- X% Y% | 제목 | 설명' lines after the image"
