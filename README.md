# IDEA Search Everywhere

把 IntelliJ IDEA 的 **Search Everywhere** 搬到 VS Code：一个悬浮窗，一次搜索类型、函数、符号、文本、文件与功能。

- 索引在独立进程里，不占用编辑器内存；大仓库也能边索引边搜。
- 悬浮窗浮在编辑器之上，不打开标签页。
- 排序与匹配算法来自 [OpenIDEA](https://github.com/l0ng-ai/openidea)，图标是 JetBrains 的原版资源。

## 怎么用

| 标签页 | 默认快捷键 | 搜什么 |
|---|---|---|
| 全部 | `Shift Shift` | 六个分组融合后的结果 |
| 类型 | `Ctrl+Shift+N` | 类、接口、结构体、枚举、trait、类型别名 |
| 函数 | | 函数、方法、构造器、事件、运算符 |
| 文本 | `Ctrl+Shift+Alt+F` | 整行匹配 |
| 符号 | | 字段、属性、变量、常量、模块等其余符号 |
| 文件 | `Ctrl+Alt+Shift+P` | 文件与文件夹 |
| 功能 | `Ctrl+Shift+Alt+A` | 命令（等同于命令面板） |

- 窗口打开时，`Tab` / `Shift+Tab` 在标签页之间切换。
- 唤起窗口时，如果编辑器里有选中内容，就用它作为搜索词；否则自动带出**上一次的搜索词**并选中，直接输入即可替换，同时列表展示上一次的搜索结果。
- `Esc` 或点击窗口外的区域直接关闭。
- 列表底部有「显示更多…」，回车继续加载。
- 右上角漏斗按钮打开过滤面板，`…` 按钮里可以重建索引、重置过滤器。

## 过滤面板

面板里的勾选框勾上表示**隐藏**，回车生效，按工作区记住。

**排除的文件**（对所有标签页生效）

- `ideaSearchEverywhere.excludeFiles` 里配置的每一条 glob，可以单独开关。
- 「忽略 gitignore 文件」：勾上后，被 `.gitignore` / `.ignore` 忽略的文件、文件夹、符号与文本内容都不再出现；取消勾选即可看到它们。

**不在全部中显示**（只影响「全部」标签页）

- 勾选某个分组后，它不再出现在「全部」里；直接切到它自己的标签页搜索，照常显示。

## 设置

| 设置项 | 默认值 | 作用 |
|---|---|---|
| `ideaSearchEverywhere.excludeFiles` | `[]` | 要排除的 glob，作用于所有标签页，并且不会进入索引 |
| `ideaSearchEverywhere.symbolIndexIncludes` | `[]` | 这些 glob 命中的被忽略文件仍然解析符号（不填则只按文件名索引） |
| `ideaSearchEverywhere.maxIndexFileMb` | `2` | 超过这个大小的文件只按文件名索引 |
| `ideaSearchEverywhere.showInternalCommands` | `false` | 「功能」标签页里列出 `_` 开头的内部命令 |

glob 写法：`/` 开头表示锚定在工作区根目录；不含 `/` 的名字在任意层级匹配；`**` 可以跨目录，`*` 和 `?` 不能跨 `/`。文件夹本身也算命中。

`files.exclude` 里设为 `true` 的条目同样生效。

被排除的路径完全不会进入索引，也不会被文本搜索读取，因此大仓库里排除 `node_modules` 之类的目录能明显加快索引。

## 环境要求

VS Code 1.146 及以上。Windows 与 Linux（x64）都支持，安装包会自动清理用不到的那一份。

## 许可

Apache-2.0。内置的 OpenIDEA 代码与图标资源保留其原始许可，详见 `LICENSE-OpenIDEA` 与 `NOTICE-OpenIDEA`。
