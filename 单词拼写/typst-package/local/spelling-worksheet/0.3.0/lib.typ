// spelling-worksheet — A4 four-line spelling/tracing worksheet (show rule)
//
//   #import "@local/spelling-worksheet:0.3.0": spellsheet, default, sepia, sky
//   #show: spellsheet.with(theme: default)
//
//   = My word list      ← level-1 heading: only shown in the page header
//   == Level 1          ← level-2 heading: one level (centered tag, date line)
//   hap·py              ← one word per line; "·" is a manual syllable
//                          delimiter that overrides the dictionary's syl
//   sad                 ← without "·" the dictionary's syl is used; unknown
//                          words are printed as-is, without a translation
//
// Each word becomes two rows of guide lines: row 1 model (with syllable
// dots) + tracing, row 2 tracing + empty space.
//
// Layout of this package (one concern per file):
//   lib.typ      the show rule: pages, header/footer, guide-line geometry,
//                word blocks and levels
//   theme.typ    color themes (base theme + overrides); re-exported here
//   helpers.typ  dictionary lookup / Chinese column split / body parsing
// Pagination is left to Typst's native flow; only the two rows of a single
// word are kept together (breakable: false).

// The names imported here double as the package's public API — this is
// what users get when they import the package entry point.
#import "theme.typ": base-theme, default, sepia, sky, resolve
#import "helpers.typ": lookup, plain, split-cn, text-of, parse

// The fixed hint shown in the middle of the page header.
#let _hint = [先看示范 · 再描红 · 最后在四线格上自己写]

#let spellsheet(
  body,
  spelling-font: "Playwrite NZ Basic",
  spelling-size: 20pt,
  theme: default,
  line-spacing: 0.8em,  // gap between all neighboring guide-line rows (length)
) = context {
  let th = resolve(theme)
  let cn-font = text.font
  // Space between a level heading and its first word (fixed 0.4em; no
  // set text has run yet, so the em resolves against the caller's font
  // size).
  let level-space = 0.4em

  // ── Page geometry ─────────────────────────────────────────
  // Page size and margins follow the caller's #set page; fall back to
  // Typst's A4 default of 2.5cm when unset.
  let pw = page.width
  let pm = page.margin
  let default-pad = 2.5cm
  // page.margin may be auto, a single length, or a dictionary —
  // normalize it per side.
  let pad-of(side) = {
    if pm == auto { default-pad }
    else if type(pm) == dictionary { pm.at(side, default: default-pad) }
    else { pm }
  }
  let pad-left = pad-of("left")
  let pad-right = pad-of("right")
  let content-w = pw - pad-left - pad-right

  // ── Font sizes ────────────────────────────────────────────
  let fs = spelling-size                     // spelling font size
  let cn-size = calc.ceil(fs / 2pt) * 1pt    // Chinese = half of it, rounded up

  // ── Guide-line geometry (drawn to Playwrite's glyph metrics) ──
  // line-spacing is a length (e.g. 0.8em) resolved at the call site.
  // All neighboring guide-line groups — the two rows of one word as well
  // as the boundary between words — share this single pitch, so the rows
  // are visually even throughout.
  let spacing = line-spacing
  let cap = 0.890 * fs    // top line to baseline
  let xh = 0.516 * fs     // x-height line to baseline
  let dsc = 0.375 * fs    // baseline to bottom line
  let row-h = cap + dsc + spacing
  let grid-top = spacing / 2
  let base = grid-top + cap
  // Space below each level's content = 1em of the spelling font size
  // (fixed value, not a parameter).
  let level-after = fs

  set text(font: cn-font, size: cn-size)
  // The Chinese column is 1em wide at the Chinese font size (one vertical
  // character). Switch to the Chinese size just for this measurement,
  // then restore the spelling size.
  let cn-w = measure(block(width: 0pt, height: 1em)).height
  set text(size: fs)
  // Space between the Chinese translation and the guide lines = 0.8em at
  // the Chinese font size (fixed value, not a parameter).
  let cn-gap = 0.8 * cn-size
  let grid-x = cn-w + cn-gap         // guide-line origin
  let grid-w = content-w - grid-x    // guide-line width

  // Horizontal space between the model and the tracing word in row 1.
  let model-trace-gap = 8mm

  let parsed = parse(body)
  let level-list = parsed.levels
  let doc-title = parsed.doc-title

  // ── Header / footer ───────────────────────────────────────

  // Header: left = document title, center = fixed hint, right = the level
  // shown on this page. The level name is found via a query over the
  // <ws-level> markers: take the first marker on this page; if the page
  // has none, carry over the previous page's.
  let page-head = context {
    set text(font: cn-font, size: 11pt, fill: th.gray)
    let marks = query(<ws-level>)
    let here-page = here().page()
    let on-page = marks.filter(m => m.location().page() == here-page)
    let label = if on-page.len() > 0 {
      text-of(on-page.first().value)
    } else {
      let before = query(selector(<ws-level>).before(here()))
      if before.len() > 0 { text-of(before.last().value) } else { "" }
    }
    block(width: 100%, below: 0.6em,
      stroke: (bottom: 0.6pt + th.rule), inset: (bottom: 0.5em))[
      #grid(
        columns: (1fr, auto, 1fr),
        align: (left + horizon, center + horizon, right + horizon),
        [#doc-title],
        _hint,
        [#strong(label)],
      )
    ]
  }

  let footer = context align(center)[
    #text(font: cn-font, size: 8pt, fill: th.footer)[· #counter(page).display() ·]
  ]

  set page(header: page-head, footer: footer)

  // ── Building blocks ───────────────────────────────────────

  // One row of guide lines: top / x-height / baseline / bottom.
  // o is the row's vertical origin within the word block.
  let guides-at(o) = for dy in (grid-top, grid-top + cap - xh, base, base + dsc) {
    place(dx: grid-x, dy: o + dy)[#line(length: grid-w, stroke: 0.5pt + th.grid)]
  }

  // The vertical Chinese translation on the left: rotated 90° counter-
  // clockwise; long translations are split into two columns.
  let cnlabel(zh) = {
    let (m1, m2) = split-cn(zh, max-per-col: 6)
    let body-cn = {
      set par(leading: 0.45em)
      set text(font: cn-font, size: cn-size, fill: th.cn)
      if m2 == "" [#m1] else [#m1#linebreak()#m2]
    }
    rotate(-90deg, reflow: true, body-cn)
  }

  // The word for the two tracing lines: dots stripped, plain spelling.
  let trace-word(w) = text(
    font: spelling-font, fill: th.trace, weight: "light", size: fs,
    top-edge: "baseline", bottom-edge: "baseline",
  )[#plain(w.en)]

  // One word: two rows of guide lines
  // (row 1 model + tracing, row 2 tracing + empty space).
  //   * breakable: false keeps only this word's two rows together; a
  //     level may still break across pages;
  //   * first: adds level-space above (the word below a level heading);
  //   * last:  adds level-after below (the level's last word, closing
  //     space).
  let wordblock(w, first: false, last: false) = {
    let top-pad = if first { level-space } else { 0pt }
    let below-pad = if last { level-after } else { 0pt }
    block(
      width: content-w, height: 2 * row-h + top-pad,
      inset: 0pt, fill: none, breakable: false,
      below: below-pad, above: 0pt,
    )[
      #guides-at(top-pad)
      #guides-at(top-pad + row-h)
      #if w.zh != "" [
        // Align the top of the Chinese text with the top guide line:
        // the line sits at top-pad + grid-top, so shift down by grid-top.
        #place(dx: 0pt, dy: top-pad + grid-top, block(width: grid-x - cn-gap, height: 2 * row-h)[
          #align(right + top)[#cnlabel(w.zh)]
        ])
      ]
      #place(dx: 0pt, dy: 0pt, context {
        // The model word carries the syllable dots; a thin stroke around
        // the glyphs fakes a bold weight (Playwrite has none).
        let model = text(
          font: spelling-font, fill: th.ink, stroke: 0.42pt + th.ink, size: fs,
          top-edge: "baseline", bottom-edge: "baseline",
        )[#w.syl]
        place(dx: grid-x, dy: top-pad + base, model)
        let mw = measure(model).width
        place(dx: grid-x + mw + model-trace-gap, dy: top-pad + base, trace-word(w))
      })
      #place(dx: grid-x, dy: top-pad + row-h + base, trace-word(w))
    ]
  }

  // A level heading: the tag pill is centered, the date line sits on the
  // right. The block itself stays compact; it is bound to the first word
  // in an unbreakable block (see the body loop below). The metadata label
  // <ws-level> is what the page header queries.
  let level-tab(title, text-label) = {
    block(width: content-w, below: 0.1em)[
      #metadata(text-label) <ws-level>
      #grid(
        columns: (1fr, auto, 1fr),
        align: (left + horizon, center + horizon, right + horizon),
        [],
        [
          #box(
            fill: th.tag-bg, stroke: 0.6pt + th.rule, inset: (x: 0.7em, y: 0.15em),
            radius: 2pt,
          )[#text(font: cn-font, size: cn-size, fill: th.tag-fg, weight: "bold")[#title]]
        ],
        [
          #text(font: cn-font, size: 9pt, fill: th.gray)[日期：]
          #box(width: 22mm, height: 3.6mm, stroke: (bottom: 0.5pt + th.date-rule))
        ],
      )
    ]
  }

  // ── Body (native flow pagination) ─────────────────────────
  // Word blocks have a fixed height and zero spacing above and below —
  // all rhythm comes from the block heights. Disable the default
  // paragraph leading/spacing so no extra space creeps between rows.
  set par(leading: 0pt, spacing: 0pt)

  for lv in level-list [
    #let items = lv.words.map(line => {
      let hit = lookup(line)
      // "·" is a manual syllable delimiter and overrides the dictionary's
      // syl; otherwise the dictionary's syl is used. Unknown words are
      // printed in the given order, without a translation.
      let syl = if line.contains("·") { line } else if hit != none { hit.syl } else { line }
      let zh = if hit != none { hit.zh } else { "" }
      (en: line, syl: syl, zh: zh)
    })
    #if items.len() > 0 [
      // The heading and its first word are bound into one unbreakable
      // block so the heading never sits alone at the bottom of a page.
      // (With a single word it is also the last one, so it carries the
      // closing space.)
      #block(breakable: false)[
        #level-tab(lv.title, lv.text)
        #wordblock(items.first(), first: true, last: items.len() == 1)
      ]
      // The remaining words flow freely as their own blocks; the last
      // one carries the level's closing space of 1em.
      #for (i, item) in items.slice(1).enumerate(start: 1) [
        #wordblock(item, last: i == items.len() - 1)
      ]
    ] else [
      #level-tab(lv.title, lv.text)
    ]
  ]
}
