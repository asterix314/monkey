# spelling-worksheet 包

把这份练习纸做成了 Typst 本地包，可以换任意单词表复用。

## 目录

```
typst-package/
├── install.sh                  # 安装到 Typst 本地包目录
├── local/spelling-worksheet/0.1.0/
│   ├── typst.toml
│   ├── lib.typ                 # 生成器
│   ├── README.md               # 参数与数据格式说明
│   └── template/               # 剑桥一级 71 关 / 304 词示例
│       ├── main.typ
│       └── data.typ
```

## 快速开始

安装（WSL / Linux / macOS）：

```bash
./install.sh
```

之后任意目录下：

```typst
#import "@local/spelling-worksheet:0.1.0": spelling-worksheet

#spelling-worksheet(
  title: "剑桥一级词汇拼写练习",
  levels: (
    (n: 1, words: (
      (en: "happy", zh: "开心的", red: "11100"),
      (en: "sad",   zh: "伤心的", red: "011"),
    )),
  ),
)
```

不安装也可以直接用 `--package-path` 编译：

```bash
typst compile --package-path typst-package 你的文件.typ
```

或用模板新建一个项目：

```bash
typst init @local/spelling-worksheet:0.1.0 我的练习纸 --package-path typst-package
```

当前这份 27 页的剑桥一级练习纸由 `template/` 生成：

```bash
typst compile --package-path typst-package \
  typst-package/local/spelling-worksheet/0.1.0/template/main.typ \
  out.pdf
```

详细参数、字体和要求见包内 `local/spelling-worksheet/0.1.0/README.md`。
