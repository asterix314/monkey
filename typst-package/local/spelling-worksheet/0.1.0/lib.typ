// spelling-worksheet
// A4 four-line spelling / tracing worksheet with:
//   - a bold colour-coded model word and a light-red tracing copy
//   - hand-writing font aligned to a four-line grid
//   - a thin Chinese gloss rotated 90° CCW in the left gutter
//   - centered "level" tabs, right-aligned date line, extra practice line for long words

#let word(en, zh, red: "") = (en: en, zh: zh, red: red)
#let level(n, words) = (n: n, words: words)

// Turn a per-character mask ("11100") into coloured runs.
#let _runs(en, mask) = {
  let cs = en.clusters()
  let ms = mask.clusters()
  let out = ()
  let buf = ""
  let cur = false
  for i in range(cs.len()) {
    let is-red = i < ms.len() and ms.at(i) == "1"
    if buf != "" and is-red != cur {
      out.push((text: buf, red: cur))
      buf = ""
    }
    buf += cs.at(i)
    cur = is-red
  }
  if buf != "" { out.push((text: buf, red: cur)) }
  out
}

// Split a Chinese gloss into at most two vertical columns (<=4 chars each).
// Prefers natural boundaries: "/", "，", "）", "（", "..." then the middle.
#let _split-cn(zh) = {
  let cs = zh.clusters()
  let n = cs.len()
  if n <= 4 { return (zh, "") }
  let cands = ()
  for i in range(n) {
    let ch = cs.at(i)
    if ch == "/" or ch == "，" or ch == "）" { cands.push(i + 1) }
    if ch == "（" and i > 0 { cands.push(i) }
  }
  if n >= 3 {
    for i in range(n - 2) {
      if cs.at(i) == "." and cs.at(i + 1) == "." and cs.at(i + 2) == "." {
        cands.push(i + 3)
      }
    }
  }
  for c in cands {
    if c >= 1 and c < n and c <= 4 and n - c <= 4 {
      return (cs.slice(0, c).join(), cs.slice(c).join())
    }
  }
  let c = calc.div-euclid(n, 2)
  (cs.slice(0, c).join(), cs.slice(c).join())
}

#let spelling-worksheet(
  levels: (),
  title: "剑桥一级词汇拼写练习",
  subtitle: "先看示范 · 再描红 · 最后在四线格上自己写",
  level-prefix: "闯关",
  date-label: "日期：",
  font-en: "Playwrite NZ Basic",
  font-cn: "LXGW WenKai",
  font-size: 20pt,
  cn-size: 10pt,
  long-threshold: 9,
  extra-line: true,
  accent: rgb("#C62828"),
  ink: rgb("#000000"),
  trace: rgb("#F0A8A8"),
  grid-color: rgb("#A6BCCB"),
  tag-bg: rgb("#EDF4EE"),
  tag-fg: rgb("#3F6B4F"),
  cn-color: rgb("#7a7a7a"),
  rule-color: rgb("#A8C3AE"),
  gray: rgb("#777777"),
  footer-color: rgb("#9a9a9a"),
  page-margin: (x: 16mm, top: 13mm, bottom: 15mm),
  numbered: true,
) = {
  set par(leading: 0pt, spacing: 0pt)
  let fs = font-size
  let cap = 0.890 * fs
  let xh = 0.516 * fs
  let dsc = 0.375 * fs
  let row-h = 16mm
  let hdr-h = 14.5mm
  let title-h = 24mm
  let gap-above = 6mm
  let cn-w = 13mm
  let grid-x = 13mm
  let content-w = 210mm - page-margin.x * 2
  let grid-w = content-w - grid-x
  let page-h = 297mm - page-margin.top - page-margin.bottom
  let top = (row-h - cap - dsc) / 2
  let base = top + cap

  let guides = [
    #place(dx: grid-x, dy: top)[#line(length: grid-w, stroke: 0.5pt + grid-color)]
    #place(dx: grid-x, dy: top + cap - xh)[#line(length: grid-w, stroke: 0.5pt + grid-color)]
    #place(dx: grid-x, dy: base)[#line(length: grid-w, stroke: 0.5pt + grid-color)]
    #place(dx: grid-x, dy: base + dsc)[#line(length: grid-w, stroke: 0.5pt + grid-color)]
  ]

  let blankrow = block(width: content-w, height: row-h)[#guides]

  let cnlabel(zh) = {
    let (m1, m2) = _split-cn(zh)
    let body = {
      set par(leading: 0.5em)
      set text(font: font-cn, size: cn-size, fill: cn-color)
      if m2 == "" [#m1] else [#m1#linebreak()#m2]
    }
    rotate(-90deg, reflow: true, body)
  }

  let wordrow(w) = block(width: content-w, height: row-h)[
    #guides
    #place(dx: 0mm, dy: 0mm, block(width: cn-w, height: row-h)[
      #align(center + horizon)[#cnlabel(w.zh)]
    ])
    #context {
      let x = 0pt
      for r in _runs(w.en, w.at("red", default: "")) {
        let c = if r.red { accent } else { ink }
        let t = text(
          font: font-en, fill: c, stroke: 0.42pt + c, size: fs,
          top-edge: "baseline", bottom-edge: "baseline",
        )[#r.text]
        place(dx: grid-x + x, dy: base, t)
        x += measure(t).width
      }
      place(
        dx: grid-x + x + 8mm, dy: base,
        text(
          font: font-en, fill: trace, weight: "light", size: fs,
          top-edge: "baseline", bottom-edge: "baseline",
        )[#w.en],
      )
    }
  ]

  let header(n) = block(width: content-w)[
    #grid(
      columns: (1fr, auto, 1fr),
      align: (left + horizon, center + horizon, right + horizon),
      [],
      box(fill: tag-bg, radius: 1.6mm, inset: (x: 3.2mm, y: 1.2mm))[
        #text(font: font-cn, size: 11pt, weight: "medium", fill: tag-fg)[#level-prefix#n]
      ],
      [
        #text(font: font-cn, size: 9pt, fill: gray)[#date-label]
        #box(width: 25mm, height: 3.6mm, stroke: (bottom: 0.5pt + rgb("#8f8f8f")))
      ],
    )
  ]

  let titleblock = block(width: content-w)[
    #align(center)[#text(font: font-cn, size: 25pt, weight: "bold", fill: ink)[#title]]
    #v(4mm)
    #align(center)[#line(length: 44mm, stroke: 0.9pt + rule-color)]
    #if subtitle != "" [
      #v(2.5mm)
      #align(center)[#text(font: font-cn, size: 9pt, fill: rgb("#8a8a8a"))[#subtitle]]
    ]
  ]

  let prepared = levels.map(lv => {
    let rows = ()
    let ri = 0
    for w in lv.words {
      rows.push((w: w, i: ri))
      ri += 1
      let letter-count = w.en.clusters().filter(c => c != " " and c != "-" and c != "'").len()
      if extra-line and letter-count >= long-threshold {
        rows.push((w: none, i: ri))
        ri += 1
      }
    }
    (n: lv.n, rows: rows, h: hdr-h + rows.len() * row-h)
  })

  let pages = ()
  let cur = ()
  let y = title-h
  for lv in prepared {
    if cur.len() > 0 and y + lv.h > page-h {
      pages.push(cur)
      cur = ()
      y = 0mm
    }
    cur.push((lv: lv, y: y))
    y += lv.h
  }
  if cur.len() > 0 { pages.push(cur) }

  let footer = context align(center)[
    #text(font: font-cn, size: 8pt, fill: footer-color)[· #counter(page).display() ·]
  ]
  let pg = if numbered {
    page.with(paper: "a4", margin: page-margin, footer: footer)
  } else {
    page.with(paper: "a4", margin: page-margin)
  }

  for (pi, page-levels) in pages.enumerate() [
    #pg[
      #if pi == 0 [
        #place(dx: 0mm, dy: 0mm, titleblock)
      ]
      #for it in page-levels [
        #place(dx: 0mm, dy: it.y + gap-above, header(it.lv.n))
        #for r in it.lv.rows [
          #place(
            dx: 0mm,
            dy: it.y + hdr-h + r.i * row-h,
            if r.w == none { blankrow } else { wordrow(r.w) },
          )
        ]
      ]
    ]
  ]
}
