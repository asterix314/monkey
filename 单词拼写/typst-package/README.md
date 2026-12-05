# spelling-worksheet 包

A4 四线格描红练习纸，做成 Typst **show rule**。

```
typst-package/
├── install.sh
└── local/spelling-worksheet/0.2.0/
    ├── typst.toml
    ├── lib.typ        # spellsheet show rule + 两套主题
    ├── dict.toml      # 903 条音组 + 中文
    ├── README.md
    └── LICENSE
```

## 快速开始

```bash
./install.sh
```

```typst
#import "@local/spelling-worksheet:0.2.0": spellsheet, default

#show: spellsheet.with(theme: default)

= 闯关1

happy
sad

= 闯关2

table
chair
```

不安装也可以：

```bash
typst compile --package-path typst-package 你的文件.typ
```

本仓库的 `剑桥一级词汇拼写练习.typ` 是完整示例（71 关 / 304 词）：

```bash
typst compile --package-path typst-package 剑桥一级词汇拼写练习.typ
```

细节见包内 `README.md`。
