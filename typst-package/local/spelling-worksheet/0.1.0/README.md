# spelling-worksheet

A4 四线格英语描红练习纸生成器（Typst）。

特点：

- 标题、居中的“闯关”小标签、右侧“日期：___”
- 每个单词一行：第一遍加粗示范（黑 / 红两色，红色由 0/1 掩码标记发音字母组合），第二遍浅红细体描红
- Playwrite NZ Basic 手写体 + 按字体度量对齐的四线格，格线一直延伸到右边距
- 中文释义逆时针旋转 90°，放在四线格左侧的 13mm 边栏；5–6 个字的释义自动折成两列
- 9 个字母以上的长单词自动多给一行空白四线格
- 每个“闯关”整组不跨页，页脚自动页码

## 安装

把 `spelling-worksheet/0.1.0` 整个目录放进 Typst 的本地包目录：

- Linux / macOS：`~/.local/share/typst/packages/local/spelling-worksheet/0.1.0/`
- Windows：`%APPDATA%\typst\packages\local\spelling-worksheet\0.1.0\`

或者编译时用 `--package-path` 指向包含 `local/` 的目录：

```bash
typst compile --package-path ./typst-package example.typ
```

## 最小示例

```typst
#import "@local/spelling-worksheet:0.1.0": spelling-worksheet

#spelling-worksheet(levels: (
  (n: 1, words: (
    (en: "happy", zh: "开心的", red: "11100"),
    (en: "sad",   zh: "伤心的", red: "011"),
  )),
  (n: 2, words: (
    (en: "table", zh: "桌子", red: "01001"),
  )),
))
```

会生成两页（或更多）A4 练习纸。

## 数据格式

每个 word 是一个字典：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `en` | str | 英文单词/短语 |
| `zh` | str | 中文释义；超过 4 个字会自动拆成两列竖排（按 `/`、`，`、`）`、`（`、`...` 优先断句） |
| `red` | str | 与 `en` 等长的 `0`/`1` 掩码，`1` 表示该字母用红色（发音组合），缺省全黑；空格位写 `0` |

每个 level 是 `(n: 1, words: (...))`；`n` 显示为“闯关 n”。

## 常用参数

```typst
#spelling-worksheet(
  levels: levels,
  title: "剑桥一级词汇拼写练习",
  subtitle: "先看示范 · 再描红 · 最后在四线格上自己写",
  level-prefix: "闯关",
  date-label: "日期：",
  font-en: "Playwrite NZ Basic",
  font-cn: "LXGW WenKai",
  font-size: 20pt,
  cn-size: 10pt,
  long-threshold: 9,      // 多少个字母以上加一行练习空行
  extra-line: true,
  accent: rgb("#C62828"), // 示范字红色
  ink: rgb("#000000"),    // 示范字黑色
  trace: rgb("#F0A8A8"),  // 描红浅红
  grid-color: rgb("#A6BCCB"),
  page-margin: (x: 16mm, top: 13mm, bottom: 15mm),
  numbered: true,
)
```

`subtitle: ""` 可去掉标题下的说明行；`numbered: false` 去掉页码。

## 字体

默认需要：

- **Playwrite NZ Basic**（Google Fonts，含 Light 字重，用于描红）
- **LXGW WenKai / 霞鹜文楷**（中文）

字体没装会回退到其他字体，四线格对齐会不准；可用 `font-en` / `font-cn` 换成本机已有的字体。

## 示例

`template/main.typ` + `template/data.typ` 是剑桥一级 71 关 / 304 词的完整示例：

```bash
typst compile --package-path . local/spelling-worksheet/0.1.0/template/main.typ out.pdf
```

## 许可

MIT
