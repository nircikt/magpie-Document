# 腾讯文档 Document

腾讯文档模型反代与插件内部执行层：插件执行本机动作、回传真实结果，再返回最终答复。没有工具桥，不注册宿主工具。

## 安装与登录

```sh
magpie plugin add github:nircikt/magpie-Document
magpie plugin login magpie-document
```

登录导入 Cookie / Cookie JSON；升级保留已有账号。

## 能力

- 文本聊天、三个已发现模型、积分额度。
- 图片输入：`image_url`（OpenAI）与 `image`（Anthropic）内容块经图片桥接处理——data URL 先 `POST /v1/image/upload?usage=5` 拿 CDN URL，公网 http(s) URL 直接内联，统一转成 `<docs-ai-image>` 标记由官网服务端工具下载识别；按字节哈希缓存上传结果。非图片附件仍返回 415。
- 内部执行目录列表、UTF-8 文件读写和精确修改、PowerShell（其他系统用 sh）、HTTP 网页读取。
- 不将文件访问限制在项目目录；GitHub 操作通过本机 `git` / `gh` 完成，使用其现有登录。
- 保留多轮角色和历史。传入 `x-document-session-id` 可复用官网线程，按账号与模型隔离；无标识时根据完整消息历史重建，不共享默认线程。
- 最多 8 个内部模型回合；本机命令支持取消和 60 秒超时，结果未知不自动重试。
- 返回给客户端的 `usage` 只描述本轮对话本身（按字符估算 token），不包含官网内部线程的上下文与内部循环累计消耗；把上游数字直传会让宿主把它当成上下文占用并误判 `CONTEXT_WINDOW_EXCEEDED`。需要看上游真实消耗时设 `MAGPIE_DOCUMENT_USAGE_LOG=1`，累计值打到 stderr。
- 官网服务端工具（Terminal/Fetch，跑在云端沙箱）的调用会被识别并拒绝采纳：先注入纠正让模型改用本机动作，连续两次仍不改则返回 502，避免把“云端看不到 C 盘”当作本机事实。
- 动作提示词采用「JSON 格式转换器」话术（旧式“执行器/可用工具”长指令会被 deepseek 判为注入而拒绝输出）；动作 JSON 允许被旁白包裹；「能不能读本机文件」这类能力问句会先真实列举一次目录再回答。
- 动作解析按 magpie-plugin 技能的 AZ1–AZ8 做成独立容错层：多标签风格、未闭合截断、解析失败回灌自纠（最多两次）、过程态文字不算最终答复；`MAGPIE_DOCUMENT_DEBUG_TOOL=1` 可看解析失败的原始片段。
- 确定性本地路由：`读一下 <路径>`、`列出 <目录>`、`运行 <白名单命令>` 这类唯一只读目标直接本机执行并答复，零上游调用；带「然后/总结/分析/对比」等复合词或疑问句一律交还模型。

## 使用示例

“读取 `D:\资料\说明.txt`，把其中唯一的‘旧标题’改成‘新标题’，再读回来确认。”

“修改 `D:\资料\报告.docx` 中的标题。先检查本机可用的 Office 或文档处理库，保留原文件并另存副本，修改后验证；没有可用程序就如实说明，不要将 docx 当文本覆盖。”

## 边界与验证

- Office 编辑依赖本机程序或库，本插件不内置 Office 引擎。
- HTTP 读取不是交互浏览器，不执行网页脚本、不带腾讯文档 Cookie。
- 不声明官网支持任意客户端工具协议；本机操作由插件内部执行。
- 内部执行消耗多轮官网请求，动作选择仍受模型行为影响。口头回答“已修改”不能替代文件回读。
- 本次验证包含离线回归、真实多轮记忆、真实文本文件写入和回读；图片桥接经活体实测（上传真实截图后官网 Fetch/ViewImage 工具链正确描述界面内容，公网 PNG 识别正确）；不宣称所有 Office 格式或所有模型已验证。

```sh
npm test
node scripts/check.mjs
```

## 零操作即不采纳（1.4.0）

本机任务在模型给出最终文字前，只要还没有执行过任何动作，就先由本机执行器真实跑一次 `file_list` 作为基准：

- 模型据此给出动作 → 正常执行、回灌，直到完成；
- 模型不改口、一条动作都没有 → **它的文字不当结论**，直接返回「本轮模型没有执行任何本机动作，它的回答未采纳」+ 真实列举到的条目；
- 能力问句（能读本机文件吗）有实测基准时允许直接回答；
- “云端沙箱 / 只能在腾讯文档 / 看不到你的电脑”这类叙述单独走编造门禁，措辞按语料库持续扩充。

## 真机问句回归语料

`tests/corpus/routing.jsonl`（问句 → 期望 `upstream` 或 `route:<动作名>:<path|command>`）与 `tests/corpus/narratives.jsonl`（句子 → 是否属于编造叙述）。真机每漏一条就加一条：

```sh
node scripts/corpus.mjs check
node scripts/corpus.mjs add "读一下 D:\ascii.ps1 前 10 行" "route:file_read:D:\ascii.ps1"
node scripts/corpus.mjs add-narrative "我没有直接访问你电脑上文件的能力。" true
```

语料断言同时跑在 `npm test` 里（`tests/doc-corpus.test.mjs`）。
