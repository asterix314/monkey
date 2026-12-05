// 手写练习格线模板（Guides 字体的 “_” 当格线）
// ─────────────────────────────────────────────────────────
// 编译：
//     typst compile --font-path fonts 手写练习.typ 手写练习.pdf
//
// 每行 = 行首示范词（Playwrite NZ Basic，无格线版，笔画有粗细变化）
//       + 右侧用 “Playwrite NZ Basic Guides” 的 “_” 铺满整行的四条格线。
//
// 为什么用 “_”：Guides 字体里每个字符都自带四条格线，“_” 本身几乎不画笔画、
// 只保住四条线，字宽恰为 0.3em。连续写就是一条不断线、末端整整齐齐的格线带。
// 若想要原字体那样“每个 0.3em 一个小缺口”的虚线效果，把下面的
// guide-cell 改成 (NU + " ") 即可（空格宽 0.3em）。
//
// 注意：
//  * “_” 在 Typst 里是下划线标记。手写的字面量可以用转义 “\_”，
//    但本模板的格线是用代码重复字符串 (NU * n) 生成的，
//    代码里的可变文本仍会被当作标记解析，所以必须
//    #set text(fallback: false) 关掉这条标记规则。
//  * 示范词与格线是两段不同字体的文字，Typst 会把示范词基线抬高约 0.015em（16pt 时约 0.24pt）。
//    只有放大到 600dpi 以上才看得出来，可以忽略；请勿给示范词单独 move()。
//
// 改内容：改 words；改字号：改 size；行距：改 line-gap。
// ─────────────────────────────────────────────────────────

#set page(paper: "a4", margin: (x: 15mm, y: 12mm))
#set text(size: 16pt)

#let words = (
  "apple", "banana", "cat", "dog", "egg",
  "fish", "goat", "hat", "ice", "jam",
  "king", "lion", "moon", "nest", "orange",
  "pen", "queen", "red", "sun", "tree",
)

#let size = 16pt
#let line-gap = 4mm          // 行与行之间额外留白（给下伸字母 g j p q y 留空间）
#let guide-color = rgb(150, 150, 150)
#let word-font = "Playwrite NZ Basic"           // 示范词：无格线版
#let guide-font = "Playwrite NZ Basic Guides"   // 格线：带格线版

#let NU = str.from-unicode(95)      // “_”：格线本身（占 0.3em）；不能直接写 "_"，见上方注释
#let guide-cell = NU                // 虚线效果可改成 NU + " "

// A4 宽 210mm，左右页边距各 15mm
#let row-width = 210mm - 30mm

#let practice-row(word) = context {
  // 量出一个格线单元的宽度，多取 2 个，多出的部分会被裁掉
  let unit = measure(text(size: size, font: guide-font, fallback: false, guide-cell)).width
  let n = int(calc.ceil(row-width / unit)) + 2
  box(width: 100%, height: size * 1.65, clip: true)[
    // 格线：Guides 字体的 “_”，压在示范词下面
    #place(top + left)[
      #set text(size: size, font: guide-font, fallback: false, fill: guide-color)
      #(guide-cell * n)
    ]
    // 示范词：无格线字体，同一基线
    #place(top + left)[
      #set text(size: size, font: word-font)
      #word
    ]
  ]
}

// ── 正文 ─────────────────────────────────────────────────────────
#align(center)[
  #set text(size: 18pt, weight: "bold")
  Name: #box(width: 60mm, stroke: (bottom: 0.6pt))[]  Date: #box(width: 35mm, stroke: (bottom: 0.6pt))[]
]
#v(8mm)

#{
  set par(leading: 0pt)
  stack(dir: ttb, spacing: line-gap, ..words.map(w => practice-row(w)))
}