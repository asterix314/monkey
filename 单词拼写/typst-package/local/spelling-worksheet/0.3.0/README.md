# spelling-worksheet

A4 四线格英语描红练习纸，做成 **show rule**：你在正文里写标题和单词，包负责排版。

## 用法

```typst
#import "@local/spelling-worksheet:0.3.0": spellsheet, default, sepia, sky

#set text(font: "LXGW WenKai")   // 中文/页眉字体在这里设

#show: spellsheet.with(
  spelling-font: "Playwrite NZ Basic",
  spelling-size: 20pt,
)

= 剑桥一级词汇拼写练习   ← 文档标题（页眉左）

== 闯关1                        ← 一个关卡，右侧自动带“日期：___”

happy                           ← 每行一个单词
sad
```

一级标题 `=` 是文档标题（页眉左），二级标题 `==` 是“闯关”（居中显示，右侧带“日期：___”），
标题下的每一行是一个单词。音组与中文释义从包内 `dict.toml` 查表，查不到的词原样输出。

也可以在一行里写多个词（用 `|` 分隔）：

```typst
== 闯关1
happy | sad | boy | girl
```

⚠️ 标题和正文之间要留一个空行，否则 Typst 会把标题后的内容并进标题。

页面尺寸和边距全部由你自己的 `#set page` 决定：

```typst
#set page(paper: "a4", margin: (x: 22mm, top: 18mm, bottom: 16mm))
#show: spellsheet.with()
```

不写 `#set page` 时按 Typst 默认的 2.5cm 边距排版。左侧中文栏固定 1em（按中文字号换算），
再留 0.8em 空隙接四线格；右侧不再镜像留白，四线格一直顶到右边距。

## 每个单词的版式

```
hap·py   happy      ← 第 1 行：示范（带音节点）+ 描红
happy               ← 第 2 行：描红，后面留空自己写
```

左侧竖排中文释义（逆时针 90°），**顶对齐**（与第一行四线格顶端齐平），
右缘与四线格之间固定留 0.8em（按中文字号）；6 字以内单列，超过才折两列。

## 字体与字号

中文和页眉字体**来自你自己的 `#set text(font: ...)`**，包里没有 `font-cn` 参数。
拼写字体 `spelling-font`，拼写字号 `spelling-size`（默认 20pt）；中文字号自动取拼写字号的一半、
向上取整（20pt → 10pt），无需单独设置。

## 间距参数

```typst
line-spacing: 0.8em, // 所有四线格行之间的间距（长度，默认 0.8em）
level-space: 0.3em, // 关卡标题与下面第一个词之间的留白
```

> `line-spacing` 现在是一个**长度**（如 `0.8em`、`16pt`），默认 `0.8em`。
> 注意：`em` 在调用处解析——若调用方字号是 10pt，`0.8em` = 8pt；若想按拼写字号（20pt）算，请直接写 `16pt`。

### 统一的格线间距

`line-spacing` 是**所有相邻四线格行之间**的间距——不管这两行属于同一个词，
还是分别属于前后两个词，间距完全一致（默认 `0.8em`）。
旧的 `gap` 和 `word-spacing` 两个参数已合并为这一个。

注意：由于间距完全均匀，相邻词的四线格在视觉上会连成连续的格线带——
这是"统一间距"的必然结果。

关卡标签（“闯关 N”）**居中显示在页面上方**，右侧是日期栏。标题下方**没有横线**，
标签本身就是一个完整的视觉单元。一级标题（`= 文档标题`）**不在正文渲染**，只显示在页眉左端，也没有横线。

中文释义与四线格之间的留白固定为 **0.8em**（按中文字号），中文竖排每列最多 **6 个字**——
这两个值是排版常量，不再是参数。中文释义**顶对齐**，与第一行四线格顶端齐平。

### 分页

排版走 Typst 原生流式分页，不用手算页码：

- **关卡可以跨页拆分**；只有单个单词的两行四线格是不可拆的（`breakable: false`），绝不把同一个词拆到两页
- 每个关卡内容下方固定留 **1em × 拼写字号** 的空白（常量，无参数）
- 页眉左端显示一级标题（正文里的 `= 文档标题`），没有 `title` 参数

## 主题

主题是一个颜色字典，内置三套（默认 `default` 为**灰度**，全部中性灰）。底层是一份 `base-theme`，每套主题只是叠加一份覆盖字典，
所以你也可以只改一两个颜色：

```typst
#import "@local/spelling-worksheet:0.3.0": spellsheet, default, sepia, sky, base-theme

#show: spellsheet.with(theme: default)   // 灰度（默认，打印省墨）
#show: spellsheet.with(theme: sepia)     // 宣纸 · 暖褐手账
#show: spellsheet.with(theme: sky)       // 晴空 · 冷蓝

// 只改描红色
#show: spellsheet.with(theme: (trace: rgb("#4a90d9")))
```

字段：`ink` 示范字 / `trace` 描红 / `grid` 四线格 / `tag-bg` `tag-fg` 关卡标签 / `cn` 中文 /
`rule` 分隔线 / `gray` 辅助文字 / `footer` 页码 / `date-rule` 日期横线。

## 词典

`dict.toml` 是音组与中文释义，2000+ 条（覆盖剑桥小学阶段常用词）：

```toml
[words]
"happy" = { syl = "hap·py", zh = "开心的" }
"in front of" = { syl = "in front of", zh = "在…前面" }
```

`syl` 直接用 Webster 中点分词。要手动指定音节分隔，直接在正文里写中点（`hap·py`），
它会覆盖词典里的 `syl`；示范行显示中点，下面两行描红/留空只写完整拼写（`happy`）。
词典里查不到的词原样输出、不显示中文；加词只需补一行。

## 参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `spelling-font` | Playwrite NZ Basic | 英文手写体 |
| `spelling-size` | 20pt | 拼写字号，四线格自动跟随 |
| `theme` | default | 颜色主题（字典或 `default`/`sepia`/`sky`） |
| `line-spacing` | 0.8em | 所有相邻四线格行之间的间距（长度） |
| `level-space` | 0.3em | 关卡标题与下面第一个词之间的留白 |

中文/页眉字体由你的 `#set text(font: ...)` 决定；中文字号固定为 `spelling-size` 的一半向上取整，
中文栏宽固定 1em、与四线格之间留 0.8em。页眉中间的提示语“先看示范 · 再描红 · 最后在四线格上自己写”
固定显示，不可关闭。

## 字体

需要 **Playwrite NZ Basic**（含 Light）和 **LXGW WenKai**。四线格按 Playwrite 的字形度量绘制，
换英文字体需同时调 `cap`/`xh`/`dsc`，否则格线错位。

## 安装

```bash
./install.sh                          # 装到 Typst 本地包目录
typst compile --package-path typst-package x.typ   # 或直接指定包路径
```

## 许可

MIT
