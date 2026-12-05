// spelling-worksheet — A4 四线格描红练习纸
//
// 用法（show rule）：
//   #import "@local/spelling-worksheet:0.2.0": spellsheet, default, sepia
//   #show: spellsheet.with(theme: default)
//
//   = 我的单词表        ← 一级标题：页眉左
//   == 第一关           ← 二级标题：按 Typst 默认样式，右侧日期栏
//   happy
//   sad
//
// 每个单词行 → 两行四线格：示范+描红 / 描红+空行
// 音组用 Webster 式中点（hap·py），词典查不到的词原样输出

#let _dict = toml("dict.toml")

// ─────────────────────────── 词典 ───────────────────────────

#let lookup(word) = {
  let k = lower(word)
  let hit = _dict.words.at(k, default: none)
  if hit == none {
    let parts = k.split(" ")
    if parts.len() > 1 {
      let syls = ()
      let zhs = ()
      let ok = true
      for p in parts {
        let h = _dict.words.at(p, default: none)
        if h == none { ok = false } else {
          syls.push(h.syl)
          zhs.push(h.zh)
        }
      }
      if ok { return (syl: syls.join(" "), zh: zhs.join("")) }
    }
    return none
  }
  hit
}

// 词典里已用中点；手动输入允许用下划线代替
#let dotted(syl) = syl.replace("_", "·")

// 拆成两列竖排中文。
// 单列最多 max-per-col 个字；优先在 / ， ； ） 之后断，其次在（之前断。
// 括号里的内容整体不拆（“（外）祖父”要么一行，要么断成“（外）”+“祖父”）。
#let _split-cn(zh, max-per-col: 6) = {
  let cs = zh.clusters()
  let n = cs.len()
  if n <= max-per-col { return (zh, "") }
  let cands = ()
  for i in range(n) {
    let ch = cs.at(i)
    if ch == "/" or ch == "，" or ch == "；" or ch == "）" { cands.push(i + 1) }
    if ch == "（" and i > 0 { cands.push(i) }
  }
  for c in cands {
    if c >= 1 and c < n and c <= max-per-col and n - c <= max-per-col {
      return (cs.slice(0, c).join(), cs.slice(c).join())
    }
  }
  // 没有自然断点：尽量对半分，但不要把一个括号组劈开
  let c = calc.div-euclid(n, 2)
  (cs.slice(0, c).join(), cs.slice(c).join())
}

// ─────────────────────────── 主题 ───────────────────────────

// 冷灰蓝：默认，素净、打印省墨
#let default = (
  ink: rgb("#000000"),        // 示范字
  trace: rgb("#F0A8A8"),      // 描红
  grid: rgb("#A6BCCB"),       // 四线格
  tag-bg: rgb("#EDF4EE"),     // 闯关标签底色
  tag-fg: rgb("#3F6B4F"),     // 闯关标签文字
  cn: rgb("#7a7a7a"),         // 中文释义
  rule: rgb("#A8C3AE"),       // 标题下的装饰线
  gray: rgb("#777777"),       // “日期：”
  footer: rgb("#9a9a9a"),     // 页码
  date-rule: rgb("#8f8f8f"),  // 日期横线
  subtitle: rgb("#8a8a8a"),   // 副标题
)

// 暖褐宣纸：偏手账气质，描红用陶土色
#let sepia = (
  ink: rgb("#2A2521"),
  trace: rgb("#C8927E"),
  grid: rgb("#C8BEB0"),
  tag-bg: rgb("#F2EBE0"),
  tag-fg: rgb("#6B4E3D"),
  cn: rgb("#8A7E70"),
  rule: rgb("#B08968"),
  gray: rgb("#8A7E70"),
  footer: rgb("#A79A8C"),
  date-rule: rgb("#B8AC9E"),
  subtitle: rgb("#9A8E80"),
)

#let themes = (default: default, sepia: sepia)

// ─────────────────────────── 解析正文 ───────────────────────────

// 递归取内容里的纯文本
#let _text-of(c) = {
  if c == none { return "" }
  if type(c) == str { return c }
  if c.has("text") { return c.text }
  if c.has("children") { return c.children.map(_text-of).join("") }
  if c.has("body") { return _text-of(c.body) }
  ""
}

// 解析正文：
//   一级标题 (=)  → 文档标题（显示在页眉左）
//   二级标题 (==) → 一个关卡，按 Typst 默认 heading 样式显示
//   标题下的每一行 → 一个单词
// 注意：Typst 把源码里的换行变成独立的 space 节点，词内空格留在 text 节点里。
// 闭包捕获的是值副本，不能靠 helper 改外层数组，所以这里全部内联。
#let parse(body) = {
  let levels = ()
  let words = ()
  let cur-body = none   // 当前二级标题的 body（内容块）
  let cur-text = ""     // 当前二级标题的纯文本（页眉右用）
  let buf = ()
  let doc-title = ""    // 一级标题纯文本（页眉左用）
  let doc-body = none   // 一级标题的 body（正文按默认样式渲染）

  for c in body.children {
    let f = repr(c.func())
    if f == "heading" {
      if buf.len() > 0 {
        let line = buf.map(x => x.text).join("").trim()
        buf = ()
        if line != "" and cur-body != none {
          for w in line.split("|").map(w => w.trim()).filter(w => w != "") { words.push(w) }
        }
      }
      if c.depth == 1 {
        // 新的一级标题：结束上一关，记录文档标题
        if cur-body != none { levels.push((body: cur-body, text: cur-text, words: words)); words = () }
        cur-body = none
        cur-text = ""
        doc-title = _text-of(c.body).trim()
        doc-body = c.body
      } else if c.depth == 2 {
        if cur-body != none { levels.push((body: cur-body, text: cur-text, words: words)); words = () }
        cur-body = c.body
        cur-text = _text-of(c.body).trim()
      }
    } else if f == "text" {
      buf.push(c)
    } else if f == "space" or f == "parbreak" {
      if buf.len() > 0 {
        let line = buf.map(x => x.text).join("").trim()
        buf = ()
        if line != "" and cur-body != none {
          for w in line.split("|").map(w => w.trim()).filter(w => w != "") { words.push(w) }
        }
      }
    }
  }
  if buf.len() > 0 {
    let line = buf.map(x => x.text).join("").trim()
    if line != "" and cur-body != none {
      for w in line.split("|").map(w => w.trim()).filter(w => w != "") { words.push(w) }
    }
  }
  if cur-body != none { levels.push((body: cur-body, text: cur-text, words: words)) }
  (doc-title: doc-title, doc-body: doc-body, levels: levels)
}// ─────────────────────────── 主体 ───────────────────────────

#let spellsheet(
  body,
  spelling-font: "Playwrite NZ Basic",
  spelling-size: 20pt,
  theme: default,
  gap: 0.55em,         // 词内两行之间 = 词与词之间（按 spelling-size 缩放）
  level-gap: 0.5em,    // 关卡与上一组之间
  cn-gap: 4mm,         // 中文与四线格之间的留白
  cn-per-col: 6,       // 竖排中文每列最多几个字
) = context {
  // 页面尺寸与边距全部沿用调用方的 #set page。
  let pw = page.width
  let ph = page.height
  let pm = page.margin
  // page.margin 可能是 auto / 单个长度 / 字典三种形式，统一拆成四边。
  // 未设时退回 Typst 的 A4 默认值 2.5cm。
  let default-pad = 2.5cm
  let pad-left = if pm == auto {
    default-pad
  } else if type(pm) == dictionary {
    pm.at("left", default: default-pad)
  } else {
    pm
  }
  let pad-right = if pm == auto {
    default-pad
  } else if type(pm) == dictionary {
    pm.at("right", default: default-pad)
  } else {
    pm
  }
  let pad-top = if pm == auto {
    default-pad
  } else if type(pm) == dictionary {
    pm.at("top", default: default-pad)
  } else {
    pm
  }
  let pad-bottom = if pm == auto {
    default-pad
  } else if type(pm) == dictionary {
    pm.at("bottom", default: default-pad)
  } else {
    pm
  }
  // 中文字号 = 拼写字号的一半，向上取整；中文与页眉沿用用户的全局 #set text 字体
  let fs = spelling-size
  let cn-size = calc.ceil(fs / 2pt) * 1pt
  let cn-font = text.font
  set text(size: fs)
  set par(leading: 0pt, spacing: 0pt)
  let th = if type(theme) == str { themes.at(theme, default: default) } else { theme }

  let cap = 0.890 * fs
  let xh = 0.516 * fs
  let dsc = 0.375 * fs
  // 相邻两条“顶线”之间的间距恒为 row-h；
  // 同一单词的两行、不同单词之间都按这个节距排，视觉上完全均分。
  let row-h = cap + dsc + gap
  let item-h = 2 * row-h
  // 关卡标题区：标签本身约 1.6em，上下各留 0.75em，
  // 保证标签底边离下面第一条四线格有足够空隙。
  let hdr-h = 1.0em     // 二级标题（Typst 默认样式）后的留白
  let gap-above = 0.3em
  let content-w = pw - pad-left - pad-right
  // 中文栏宽 1em（按中文字号），多列释义向左挺进是刻意设计；
  // 右侧不做镜像留白，四线格一直顶到右边距。
  set text(size: cn-size)
  let cn-w = measure(block(width: 0pt, height: 1em)).height
  set text(size: fs)
  let grid-x = cn-w + cn-gap
  let grid-w = content-w - grid-x
  let page-h = ph - pad-top - pad-bottom
  let grid-top = gap / 2
  let base = grid-top + cap

  let parsed = parse(body)
  let levels = parsed.levels
  let doc-title = parsed.doc-title
  let doc-body = parsed.doc-body

  // 一行四线格；o 是该行在整块内的纵向起点
  let guides-at(o) = [
    #place(dx: grid-x, dy: o + grid-top)[#line(length: grid-w, stroke: 0.5pt + th.grid)]
    #place(dx: grid-x, dy: o + grid-top + cap - xh)[#line(length: grid-w, stroke: 0.5pt + th.grid)]
    #place(dx: grid-x, dy: o + base)[#line(length: grid-w, stroke: 0.5pt + th.grid)]
    #place(dx: grid-x, dy: o + base + dsc)[#line(length: grid-w, stroke: 0.5pt + th.grid)]
  ]

  let cnlabel(zh) = {
    let (m1, m2) = _split-cn(zh, max-per-col: cn-per-col)
    let body-cn = {
      set par(leading: 0.45em)
      set text(font: cn-font, size: cn-size, fill: th.cn)
      if m2 == "" [#m1] else [#m1#linebreak()#m2]
    }
    rotate(-90deg, reflow: true, body-cn)
  }

  let trace-word(w) = text(
    font: spelling-font, fill: th.trace, weight: "light", size: fs,
    top-edge: "baseline", bottom-edge: "baseline",
  )[#w.en]

  // 一个单词：两行四线格
  //   第 1 行 示范（带音节点）+ 描红
  //   第 2 行 描红 + 留空
  let wordblock(w) = block(width: content-w, height: 2 * row-h, inset: 0pt, fill: none)[
    #guides-at(0mm)
    #guides-at(row-h)
    #if w.zh != "" [
      // 中文右缘停在四线格起点左侧 cn-gap 处
      #place(dx: 0mm, dy: 0mm, block(width: grid-x - cn-gap, height: 2 * row-h)[
        #align(right + horizon)[#cnlabel(w.zh)]
      ])
    ]
    #place(dx: 0mm, dy: 0mm, context {
      let model = text(
        font: spelling-font, fill: th.ink, stroke: 0.42pt + th.ink, size: fs,
        top-edge: "baseline", bottom-edge: "baseline",
      )[#dotted(w.syl)]
      place(dx: grid-x, dy: base, model)
      let mw = measure(model).width
      place(dx: grid-x + mw + 8mm, dy: base, trace-word(w))
    })
    #place(dx: grid-x, dy: row-h + base, trace-word(w))
  ]

  // 二级标题：按 Typst 默认 heading 样式显示，日期靠右
  let level-tab(body-lv) = block(width: content-w)[
    #grid(
      columns: (1fr, auto),
      align: (left + top, right + top),
      [ #heading(level: 2)[#body-lv] ],
      box(move(dy: -3.1mm)[
        #text(font: cn-font, size: 9pt, fill: th.gray)[日期：]
        #box(width: 22mm, height: 3.6mm, stroke: (bottom: 0.5pt + th.date-rule))
      ]),
    )
  ]

  // 预处理：查词典
  let prepared = levels.map(lv => {
    let items = lv.words.map(line => {
      let hit = lookup(line)
      if hit == none { (en: line, syl: line, zh: "") }
      else { (en: line, syl: hit.syl, zh: hit.zh) }
    })
    (body: lv.body, text: lv.text, items: items)
  })

  // 分页：按“块”流式排；只保证一个单词的两行不被拆开，
  // 关卡标题后至少跟一个单词，避免标题孤零零落在页底。
  let pages = ()
  let cur = ()
  // 分页要比较绝对长度，先把含 em 的量解析成 pt
  let abs(x) = measure(block(width: 1pt, height: x)).height
  let page-h-abs = abs(page-h)
  let hdr-h-abs = abs(hdr-h)
  let item-h-abs = abs(item-h)
  let level-gap-abs = abs(level-gap)
  // 第一页顶部要放一级标题（按 Typst 默认样式），另加一点间距
  let h1-h-abs = if doc-body == none { 0pt } else { measure(heading(level: 1)[#doc-body]).height }
  let first-gap-abs = abs(1.5em)
  let y = h1-h-abs + first-gap-abs
  for lv in prepared {
    // 标题后至少要跟两个词，避免标题孤零零留在页底
    let need = hdr-h-abs + 2 * item-h-abs
    if y + need > page-h-abs {
      pages.push(cur)
      cur = ()
      y = 0mm
    }
    cur.push((kind: "header", body: lv.body, text: lv.text, y: y))
    y += hdr-h-abs
    for (i, w) in lv.items.enumerate() {
      if y + item-h-abs > page-h-abs {
        pages.push(cur)
        cur = ()
        y = 0mm
      }
      cur.push((kind: "word", w: w, y: y))
      y += item-h-abs
    }
    y += level-gap-abs
  }
  if cur.len() > 0 { pages.push(cur) }

  let footer = context align(center)[
    #text(font: cn-font, size: 8pt, fill: th.footer)[· #counter(page).display() ·]
  ]

  // 每页的二级标题：取该页第一个关卡；若该页没有标签，沿用上一页的
  let page-labels = ()
  let carried = ""
  for page-items in pages {
    let label = ""
    for it in page-items {
      if it.kind == "header" and label == "" { label = it.text }
    }
    if label == "" { label = carried } else { carried = label }
    page-labels.push(label)
  }

  // 页眉：左=一级标题，中=说明，右=二级标题；下方一条横线
  let page-head(label) = context {
    set text(font: cn-font, size: 8pt, fill: th.gray)
    block(width: 100%, below: 1.5mm, stroke: (bottom: 0.5pt + th.date-rule), inset: (bottom: 1.5mm))[
      #grid(
        columns: (1fr, auto, 1fr),
        align: (left + horizon, center + horizon, right + horizon),
        [#doc-title],
        [先看示范 · 再描红 · 最后在四线格上自己写],
        [#label],
      )
    ]
  }

  let pg = page.with(
    width: pw,
    height: ph,
    margin: (left: pad-left, right: pad-right, top: pad-top, bottom: pad-bottom),
    footer: footer,
  )

  for (pi, page-levels) in pages.enumerate() [
    #pg(header: page-head(page-labels.at(pi)))[
      #if pi == 0 and doc-body != none [
        #place(dx: 0mm, dy: 0mm)[#heading(level: 1)[#doc-body]]
      ]
      #metadata(none)
      #for it in page-levels [
        #if it.kind == "header" [
          #place(dx: 0mm, dy: it.y + gap-above, level-tab(it.body))
        ] else [
          #place(dx: 0mm, dy: it.y, wordblock(it.w))
        ]
      ]
    ]
  ]
}
