# 栖-自传体记忆系统 · 发布记录

## 0.45.0 · 海边书店

- 与 [0.44.0](https://github.com/zyssnhai/qi-autobiographical-memory/tree/v0.44.0) 比，`src/` 的 121 份中更新三份。`memory-phenomenology.js` 识别当前说话人的直接表述，`memory-recall-inject.js` 保留直接否定，`memory-search.js` 在排序时区分检索词和原话中的心情线索。
- 新增[海边书店](examples/bookshop.html)和六项检查。对转述、疑问与否定保留反例。
- 新增[本机信箱实验](experiments/README.md)，比较两种存放方式，并检查时间范围之外的重号。

## 0.44.0 · 谱子上的年份

**这次改动集中在一个问题。明明能找到那句原话，为什么今天还该再想一次？**

- [指定依据](src/autobiography/belief-basis.mjs)　记录者可把一项判断绑定到一至四份明确选定的旧版次。必要依据改变，沿用它的判断回到待复核。只作连读的书签不触发这种变化。收起导致不可见的情况单独判断。
- [读回手记](src/soul-notes.mjs)　重读时重算，记录当初的状态与现在能否采用。不要自行把相邻两页当成证明关系。
- [在特定时点回看](src/autobiography/source.mjs)　核对当时的说话者、原件和回复范围。已中断的对话在恢复后仍有边界。
- [交付给模型的视图](src/qq-model-view.js)与[只读材料](src/memory-prompt-view.js)　将日常展示、原件和复用条件分开。接入方仍负责授权、读写和实际发送。没有附送聊天客户端或账号。

### 旧读者与新记录

发布版本看根目录的 `package.json`。内层独立模块保留提取时的 0.43.0-rc.1 标识，目录名里的 43 也标记原来的复验套件。请按发行版本或 Git 提交固定源码，勿只凭内层包号判断是否支持新依据。

旧读取器不认识带 `belief_basis_v1` 标记的记录。先保留原始副本，在独立目录用支持该格式的工具读回。不要将旧视图写回原库，或把看不到的内容当作已删除。兼容提示不提供加密。

### 变更范围

[上一版的 118 项清单](https://github.com/zyssnhai/qi-autobiographical-memory/blob/64a50022dd754ba312db3104103ba26a38ccc8d4/SOURCE-SHA256.txt)里有 81 项原样保留、37 项更新，另带入三份被引用的文件。[本版清单](SOURCE-SHA256.txt)列出全部 121 项。43 项独立复验保留原题与原预期结果，更新了源码指纹。参见[复验指南](VERIFICATION.md)。

本仓库提供独立实现和虚构示例。真实宿主的消息通道、配置、权限、备份和身份都在仓库之外。
