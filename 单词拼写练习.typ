
#set page(
  paper: "a4",
  margin: (x: 1cm, bottom: 2cm),
  header: {
    set text(font: "YouYuan", size: 14pt)
    (
      box(
        image("xhs.svg", width: 100%),
        fill: red,
        height: 20pt,
        width: 46pt,
        inset: 2pt,
        baseline: 5pt,
        radius: 6pt,
      )
        + [ | 奇宝爹]
    )
    h(1fr)
    [英文拼写练习]
  },

  footer: context {
    set text(font: "YouYuan", size: 14pt)
    align(center)[-- #counter(page).display() --]
  },
)

#set text(12pt, font: ("Noto Serif SC") )


= 闯关1

happy


boy

girl


