# spelling-worksheet

A4 四线格英语描红练习纸，做成 **show rule**：你在正文里写标题和单词，包负责排版。

## 用法

```typst
#import "@local/spelling-worksheet:0.2.0": spellsheet, default, sepia

#set text(font: "LXGW WenKai")   // 中文/页眉字体在这里设

#show: spellsheet.with(
  spelling-font: "Playwrite NZ Basic",
  spelling-size: 20pt,
)

= 剑桥一级词汇拼写练习

== 闯关1

happy
sad
boy
girl

== 闯关2

table
chair
```

一级标题 `=` 是文档标题（页眉左），二级标题 `==` 是“闯关”，按 Typst 默认 heading 样式显示，右侧自动带“日期：___”。标题下的每一行是一个单词（也可用 `|` 分隔写成一行）。

每个单词占两行四线格：示范（带音节点）+ 描红，再一遍描红 + 留空。

每页页眉三段：**左=一级标题，中=“先看示范 · 再描红 · 最后在四线格上自己写”，右=当前关卡的二级标题**，下方有一条横线。

也可以用竖线把一行写成多个词：

```typst
= 闯关1
happy | sad | boy | girl
```

⚠️ 标题和正文之间要留一个空行，否则 Typst 会把标题后的内容并进标题。

## 每个单词的版式

```
hap·py   happy      ← 第 1 行：加粗示范（音组中点）+ 描红
happy               ← 第 2 行：描红，后面留空自己写
```

左侧竖排中文释义（逆时针 90°），跨两行居中，右缘与四线格之间留 `cn-gap`；6 字以内单列，超过才折两列。

## 页面尺寸与边距

全部由你自己的 `#set page` 决定，包里没有任何 margin 参数：

```typst
#set page(paper: "a4", margin: (x: 30mm, top: 25mm, bottom: 20mm))
#show: spellsheet.with()
```

不写 `#set page` 时按 Typst 默认的 2.5cm 边距排版。左侧中文栏固定 1em（按中文字号换算），右侧不再镜像留白，四线格一直顶到右边距。中文释义较长、折成多列时会向左挺进到页边距之外（刻意设计，一般最多三列仍在纸内）。

## 字体与字号

中文和页眉字体**来自你自己的 `#set text(font: ...)`**，包里没有 `font-cn` 参数。拼写字体现改名为 `spelling-font`，拼写字号改为 `spelling-size`（默认 20pt）；中文字号自动取拼写字号的一半、向上取整（20pt → 10pt），无需单独设置。

## 三种间距

```typst
gap: 0.55em,       // 词内两行之间 = 词与词之间（按 spelling-size 缩放）
level-gap: 0.5em,  // 关卡之间
```

`gap` 是四线格的节距余量：相邻两条格线（含同词两行之间、不同单词之间）的间距完全一致，视觉上均匀分布。格线内部的行距由字号决定，始终小于节距，所以能看清边界。

## 主题

主题是一个颜色字典，内置两套（中文栏宽 20mm，够放两列竖排、不必折行）：

```typst
theme: default   // 冷灰蓝，素净省墨
theme: sepia     // 暖褐宣纸，描红用陶土色
```

也可以直接传字典自定义：

```typst
#let mine = default
#let mine.ink = rgb("#1a1a1a")
#show: spellsheet.with(theme: mine)
```

字段：`ink` 示范字 / `trace` 描红 / `grid` 四线格 / `tag-bg` `tag-fg` 标签 / `cn` 中文 / `rule` 装饰线 / `gray` 日期 / `footer` 页码 / `date-rule` 日期横线 / `subtitle` 副标题。

## 词典

`dict.toml` 是音组与中文释义，2047 条（覆盖剑桥小学阶段常用词）：

```toml
[words]
"happy" = { syl = "hap·py", zh = "开心的" }
"in front of" = { syl = "in front of", zh = "在…前面" }
```

`syl` 直接用 Webster 中点分词。手动在正文里写单词时也可以用下划线代替中点（`hap_py`）。查不到的词原样输出、不显示中文；加词只需补一行。

## 参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `spelling-font` | Playwrite NZ Basic | 英文手写体 |
| `spelling-size` | 20pt | 拼写字号，四线格自动跟随 |
| `theme` | default | 颜色主题（字典或 `default`/`sepia`） |
| `gap` | 0.55em | 两行四线格间距 = 单词间距 |
| `level-gap` | 0.5em | 关卡间距 |
| `cn-gap` | 4mm | 中文与四线格之间的留白 |
| `cn-per-col` | 6 | 竖排中文每列最多几个字 |

中文/页眉字体由你的 `#set text(font: ...)` 决定；中文字号固定为 `spelling-size` 的一半向上取整，中文栏宽固定 1em，都不再是参数。

## 字体

需要 **Playwrite NZ Basic**（含 Light）和 **LXGW WenKai**。四线格按 Playwrite 的字形度量绘制，换英文字体需同时调 `cap`/`xh`/`dsc`，否则格线错位。

## 安装

```bash
./install.sh                      # 装到 Typst 本地包目录
typst compile --package-path . x.typ   # 或直接指定包路径
```

## 许可

MIT
