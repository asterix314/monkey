# spelling-worksheet 包

A4 四线格描红练习纸，做成 Typst **show rule**。

```
typst-package/
├── install.sh
└── local/spelling-worksheet/0.3.0/
    ├── typst.toml
    ├── lib.typ        # spellsheet show rule + 页面/页眉/页脚
    ├── theme.typ      # 颜色主题（base-theme + 覆盖字典）
    ├── helpers.typ    # 词典 / 中文拆分 / 正文解析
    ├── dict.toml      # 2000+ 条音组 + 中文
    ├── README.md
    └── LICENSE
```

## 快速开始

```bash
./install.sh
```

```typst
#import "@local/spelling-worksheet:0.3.0": spellsheet, default, sepia, sky

#show: spellsheet.with(theme: default)

= 闯关1

happy
sad
```

在正文里写标题和单词即可，一级标题是文档标题，二级标题是一个关卡，每行一个单词。
音组与中文释义从包内 `dict.toml` 查表。不支持从外部 TOML 文件读词汇数据。

不安装也可以：

```bash
typst compile --package-path typst-package 你的文件.typ
```

本仓库的 `剑桥一级词汇拼写练习.typ` 是完整示例（71 关 / 304 词）：

```bash
typst compile --package-path typst-package 剑桥一级词汇拼写练习.typ
```

细节见包内 `README.md`。
