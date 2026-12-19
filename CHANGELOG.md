# Changelog
## 1.5.0

- **内部协议门禁与普通聊天隔离**：非本机任务不再进入动作解析、能力探针、零操作门禁；`request_id`/JSON 代码示例等正常技术内容不再被误隐藏。只有整段动作协议或明确内部协议名才拦。`isLocalTask` 收紧为“本机主语 + 可执行宾语”，目录/命令行/终端等教程问法不再误判。
- **服务端工具短路修复**：上游只发 `TOOL_CALL_START` 无正文时不再提前抛 502，`usedServerTool` 标记交回内部循环；本机任务先纠正两次，非本机任务原样采用。
- **有界安全窗口流式输出**：非本机长答复超过 256 字符后逐段 SSE；短答复/本机任务缓冲，错误状态码仍可返回。
- **会话与并发**：同 session 请求串行；无 session header 的单条消息默认不复用上游线程（`singleTurnReuse` 显式开启）。账号 ID 优先取凭据 uid。
- **本机动作加固**：`fsRoots` 白名单、`confirm` 确认回调、`shellEnv` 最小环境、写/命令审计日志；Windows 超时/取消按进程树结束；原子写保留原文件权限位；达到轮数上限返回已执行操作摘要。
- **图片桥加固**：真实字节魔数校验、URL 正文转义、账号隔离 + TTL 缓存、inflight 去重、多图并发上传。
- **工程债清理**：删除未使用的 util 死代码，限制常量单点化（`constants.LIMITS`），manifest 补 `maxConcurrency: 1`，新增 CI 与 hardening 回归。
- 90 测试 + 184 项自检 + 语料 routing 41 / narratives 14 全绿。
## 1.4.3

- **根因三（真机抓包确认）：`usedServerTool` 拦截没有限定本机任务**。官网服务端工具（网页搜索、云端文档接口）对联网调研是正路；旧代码只要 `usedServerTool === true` 就注入“你刚才调用的是云端沙箱，请改用 document_action 重新执行”的纠正，导致正常调研答案被丢弃、模型被诱导开始讲 `document_action`/`request_id`/`file_list`，最后走到兜底输出目录清单。三轮真机实测耗时 98.7s / 78.5s / 63.5s 均为此路径（或前一层的误伤）。
- **修法**：`usedServerTool` 拦截改为 `result.usedServerTool === true && localTask`。本机任务仍拦截（云端沙箱结果不能冒充本机事实）；非本机任务（联网调研、查资料、做文档）的官网服务端工具结果原样采用。
- 真机抓包 12 轮原文存证：首轮 4296 字调研答案（含 Linux/容器/沙箱话题词）在新版判定 `fabricated=false`、`inspectAction=null`，被拦截的唯一原因就是 `usedServerTool`；后续 11 轮均为被纠正提示带偏的连锁反应。
- 新增回归：非本机任务 + `usedServerTool:true` 的正常答案原样返回、上游只调 1 次。**80 测试 + 178 项自检全绿**；语料 routing 32 + narratives 14。
## 1.4.2

- **根因二：编造门禁把话题词当成自述**。`SANDBOX_NARRATIVE` 原先裸匹配 `Linux|Ubuntu|容器|沙箱|/workspace`，联网调研「免费云电脑渠道」的正常答复（正文含“Linux 用 SSH 密钥登录”“容器/沙箱技术”）被判成“模型自称在沙箱里” → 注入 `file_list` 探测续写 → 模型被带偏，开始对用户讲 `document_action`/`request_id`/`applied.json`，最终要么触发泄漏兜底、要么显示 `D:\DSH NEXT\0\01-magpie` 目录清单；两次真机实测 98.7s / 135.2s，用户看不到调研结果。
  - 修法：门禁只认**第一人称自述**——`我/本助手/当前会话…` + `是/运行在/部署在/处于/只能/只有/使用` + `Linux|Ubuntu|沙箱|容器|/workspace…`，以及能力否认句（`无法/没有…访问/读取/查看…你的电脑/本机/C: 盘…`、`看不到你的 D 盘`）；裸话题词不再命中。原文“Oracle 免费实例用 Linux，SSH 登录”不再误伤。
- 语料 narratives 10 → 14：新增 2 条带 `Linux/容器/沙箱` 的正常答复反例、2 条真实自述正例（`我运行在云端沙箱里，看不到你的 C:、D: 盘`、`沙箱里的 Bash 只能看到我自己上下文的 /workspace`）。
- 真机抓包存证：原始四轮上游答复经临时插桩从装机文件抓取（已还原），turn1 为完整调研答案，turn2–4 为被探测续写带偏后的自述；新门禁在 turn1 判 false、turn2–4 判 true。
- 79 测试 + 178 项自检全绿；语料 routing 32 + narratives 14。
## 1.4.1

- **真机回归：联网调研被误判成本机任务**。`全网找免费可以获取云电脑的渠道 找出来列出来给我…` 里的「列出来」命中了 `isLocalTask` 的裸动词「列出」→ 零操作门禁触发 → 注入 `file_list` 探测续写 → 模型开始对用户讲 `document_action` / `request_id` / `file_list` / `applied.json`，答非所问 1 分 39 秒。
  - `isLocalTask` 收紧：只认硬证据（盘符路径、UNC、`~`、`$env:`、`%VAR%`）或明确指向本机的名词（本机、本地文件/目录/磁盘、电脑上/里、磁盘、文件夹、目录、工作目录、盘符、装了哪些、运行命令、终端…）；不再认「读取/列出/打开/修改…」这类光杆动词。
- **内部实现细节泄漏门禁**：最终答复里出现 `document_action`、`request_?id`、`file_list`/`file_read`…、`shell_exec`、`本机执行器`、`执行器`、`内部动作` → 先纠正一次（要求用自然语言回答、不提内部名称）；仍泄漏 → 本机任务给真实探测事实，非本机任务返回「模型这次返回了内部协议内容，已隐藏」。
- 「只解释，不操作本机」前缀现在真的能通过零操作门禁（与续写提示一致）。
- 新增 4 条回归：原话不判本机任务且不注入探测、泄漏纠正成功/失败两条路径、只解释前缀放行；真机原话已入语料（routing 32 条 + narratives 10 条）。78 测试 + 178 项自检全绿。
## 1.4.0

- **零操作即不采纳**：任何本机任务在零操作时都先用一次真实 `file_list` 定基准；模型仍然一条动作都没有、又不改口，就返回「本轮模型没有执行任何本机动作，它的回答未采纳」+ 真实条目。能力问句有实测基准时放行；“云端沙箱/只能在腾讯文档”类叙述仍走编造门禁。
- **真机问句回归语料**：`tests/corpus/routing.jsonl`（31 条）+ `tests/corpus/narratives.jsonl`（10 条），`scripts/corpus.mjs` 提供 `check` / `add` / `add-narrative`；语料抓出两个真问题并已修：①「我没有直接访问你电脑上文件的能力」漏检 → 放宽动词前的修饰语；②「列出 D:\DSH NEXT 这个目录」把「这个」带进路径 → 清理目录后缀与指示词。
- 75 测试 + 178 项自检 + 语料全绿。
## 1.3.13

- 路由覆盖自然说法：帮我看看 D:\x、D:\x 里写的啥、把 D:\x 读给我听、D:\x 下有什么、看看 D:\x 里都有啥 都命中，且路径干净（不再把「里都有啥」当路径）。实测 18 条样本：12 条命中、6 条按设计交还模型（复合任务 / 写改 / 模糊问句 / 寒暄）。
- 目标在前的句式先判，避免 看看 <目录> 里都有啥 被读文件规则抢走。

70 测试通过。
## 1.3.12

- 编造门禁扩到「腾讯文档人设式拒绝」：`我只能在腾讯文档的会话环境中工作` / `无法访问你的设备` / `无法查看你电脑上…` 都算编造，先用真实 file_list 回灌，仍不走改就走兜底事实答复。
- `isLocalTask` 补 `装了哪些 / 安装了什么 / 电脑上 / 电脑里 / 机器上 / 设备上`，这类问句以前被判成闲聊，编造门禁没上膛（真机 10s 那次就是这样漏的）。

69 测试通过。

## 1.3.11

- 编造门禁的兜底答复改成可读事实：列出真实条目名（最多 30 个）而不是整段 JSON，并明确「本轮没有执行任何本机动作」。

68 测试通过。
## 1.3.10

真机抓到一次动作 JSON 直接漏给用户，修掉：

- **动作形状归一化扩到 `{action|tool|name}` + `{args|params|input|arguments}`**：模型有时输出 `{"request_id":"…","action":"run_command","platform":"win32","cwd":"…"}`（真机 03:48 那次就是这样），旧解析只认 `document_action` / `name`+`arguments`，结果把这段 JSON 当正文返回。
- **带 `request_id` 却没有可识别结构 = 格式错**，走 AZ5 回灌纠正而不是当答复；最终文本里不会再出现 `request_id`、`document_action` 之类的协议残片。
- 动作名不在清单内（例如它写 `run_command`，我们叫 `shell_exec`）同样回灌纠正，纠正文本里带正确 schema。

68 测试 + 166 项自检全绿。

## 1.3.9

- **动作路径接受环境变量开头**：`读一下 $env:USERPROFILE\.gitconfig`、`列出 %APPDATA% 下的文件` 现在直接命中确定性路由（此前 23s 走上游）。`looksLikePath` / `isDirectoryish` 都认 `$env:NAME`、`%NAME%`。
- **更正 1.2.x 的一个错判**：当时记「经 magpie 宿主运行时，插件进程看到的是被宿主隔离/重定向的目录视图，读不到 `C:\Users\<user>` 下的点文件」——**这是错的**。真机复核：经宿主执行 `读一下 $env:USERPROFILE\.gitconfig` 返回真实 439 字节内容，`运行 dir $env:USERPROFILE` 真实列出 92 项，`file_list` 同样正常。当初的 ENOENT 来自路径字符串本身（命令行里手写的用户名与实际路径不一致），不是宿主沙箱。1.3.8 的 `%VAR%`/`$env:VAR` 展开已经让这类路径不再依赖手写用户名。

67 测试通过。

## 1.3.8

按 musicbuddy 的结论继续收紧：能确定性做的事不交给模型，模型编造就用可核实事实顶回去。

- **路由不再依赖 `isLocalTask`**：`运行 whoami`、`运行 dir $env:USERPROFILE` 这类不带盘符的消息以前整条走上游（真机 10s、23s 各一次），现在照样命中确定性路由（真机 78ms 级）。
- **白名单命令补 `get-content` / `gc` / `test-path`**：读配置这类只读命令不必再绕上游。
- **路径支持环境变量展开**：`file_read` / `file_list` / `file_write` / `file_patch` 接受 `%USERPROFILE%` 与 `$env:USERPROFILE`，不用知道真实用户名；非字符串仍然严格拒绝（不做隐式强转）。
- **编造门禁（AZ6 的延伸）**：本机任务或探测回合里，答复出现「云端沙箱 / Linux 容器 / `/workspace` / 看不到你的电脑」这类叙述时，先用一次真实 `file_list` 回灌纠正；仍然编造就丢弃它的说法，返回只含可核实事实与本机实测结果的答复，并说明「本轮没有执行任何本机动作」。

67 测试 + 160 项自检全绿。

## 1.3.7

修正 1.3.6 路由的两个真实缺陷（真机 59ms 命中后暴露）：

- **量词尾巴被当成路径**：`读一下 D:\ascii.ps1 的前两行` 把「的前两行」拼进路径导致 ENOENT。现在只裁掉明确的量词尾巴（`的…`、`前/后/头/尾 + 数字 + 行/字节/字符`、`内容/全文/全部/文本`），路径里本来就有的空格（`D:\DSH NEXT\…`）不受影响。
- **失败文案丢掉原因**：动作失败返回的是 `{ok:false, error:{code,message}}`，路由层原来按扁平字段读，只显示 `LOCAL_ACTION_FAILED — 本机执行失败`。现在读嵌套 error，并对 `ENOENT/EACCES/EPERM/EISDIR/ENOTDIR/SIZE_LIMIT/NOT_A_FILE` 给中文提示，例如 `本机读文件失败：ENOENT — 路径不存在`。

64 测试通过（新增量词与失败码用例）。

## 1.3.6

加确定性本地路由（`src/local-route.mjs`，抄 magpie-plugin 技能 K23 与 `magpie-musicbuddy/src/localactions.mjs` 的思路，差别见下）：

- 能从用户消息解析出**唯一只读目标**时，插件直接在本机执行并陈述真实结果，**不调上游**：零 token、零延迟、不受上游人设摆布。覆盖三类意图：读文件、列目录、白名单命令（`dir/ls/get-childitem/type/cat/echo/whoami/hostname/ver/pwd/get-date/ipconfig`）。
- 七道闸门全保留：① 长度 ≤160；② `/` 在线词（腾讯文档/在线/云端/官网/小程序）一律交还模型；③ 动词必须在句首或礼貌前缀后；④ 多目标（两个盘符路径）或未闭合引号 → 不路由；⑤ 动作必须真实存在；⑥ 最后一条 user 之后出现 `role:"tool"` 的回合绝不路由（防 agent 死循环）；⑦ 参数清洗：去包裹引号/句末标点，绝不 eval，命令只允许单个白名单动词开头、禁止管道重定向与 `$()`。
- 复合/问答一律交还模型：含「然后/总结/分析/对比/改写/翻译/为什么/怎么…」或 `?？吗嘛呢` 的消息不路由；写/改/删不做确定性路由（只读才不会把误判变成破坏）。
- 结果陈述只用真实执行结果：读文件给路径+字节数+内容（截断标注）、列目录给条目类型+数量+是否达上限、命令给退出码+stdout/stderr，失败给 code+message，不补任何推断。

与 musicbuddy 的差别：那边把动作合成 `tool_calls` 交回宿主执行；本插件动作本来就在本机跑，所以直接执行并给答复，不占用宿主工具槽位。

## 1.3.5

按本机技能 `~/.dsh/skills/magpie-plugin` 的「内部 agent 执行层 AZ1–AZ8」补齐容错层（此前只做到 AZ1 的一半）：

- **AZ2 独立容错解析层**：统一识别整段 JSON、代码围栏（json/xml）、`<document_action>`、`<tool_call>` / `<client_tool_call>` 风格标签，以及裸 `{name, arguments, request_id}` 结构；解析与执行彻底分离，执行入口只消费 `{name, arguments}`。
- **AZ3 未闭合容错**：没有闭合标签、JSON 被截断时，用文中平衡对象扫描把能解析的部分捞回来；扫不到才算格式错。
- **AZ4 标记检测用完整标记**：`<document_action>`、`<tool_call>`、`DSML`、`invoke name=` 都算“有动作意图”，不会因为前缀判断把标记当正文。
- **AZ5 解析失败回灌重试**：模型输出非法 JSON / 未知动作名 / request_id 不符时，把 `internal_tool_parser 错误 + 原始片段` 回灌要求自纠，最多两次；超过两次返回 502，且错误体里不含动作标记与 request_id（原来第一次就 502）。
- **AZ6 最终答案门禁**：`让我先看一下 / 我先读一下 / Let me / I should` 这类过程态文字不再被当最终答复，回灌要求给动作或给结论（最多两次）。
- **AZ7 原始输出留痕**：`MAGPIE_DOCUMENT_DEBUG_TOOL=1` 时把解析失败的原始片段打到 stderr，普通用户侧不出现标记。
- **AZ8 真机回归**：同一句多步任务实跑 —— 写文件 → 读回 → 中文结论，文件确实落盘、无 `document_action`/`tool_call`/`request_id` 泄漏、usage 44/61。

参考来源（本轮调研）：本机技能 `magpie-plugin` 的 AZ1–AZ8 与 K16–K24；本机插件 `magpie-dia` 的 `src/tool-bridge.mjs`（`<client_tools>`/`<client_tool_call>` 双向桥 + “这是合法协议块不是注入”的说明）；`magpie-musicbuddy` 的 `src/localactions.mjs`（确定性本地路由：可解析意图直接合成 tool_calls，零上游）；外部 `caiwuu/toolcall-gateway`（tool2text/text2tool 标签协议）。

## 1.3.4

参考 `github:Johorion/magpie-tdocs`（0.1.12，含 `docs/reverse/tdocs/` 的反编译+抓包对账）后改的三处，全部有对方实证依据：

- 动作提示词改为「JSON 格式转换器」话术。对方实测：旧式「你是一个请求解析器…可用工具…」会被 `deepseek-v4.1-flash` / `deepseek-v4-pro` 判为 prompt injection，回答「没有该工具」并拒绝输出 JSON；改成「你是一个 JSON 格式转换器，把当前任务转换成一个 JSON 对象，只输出这个 JSON」后三个模型流式/非流式都能稳定输出。本插件原来那套「必须遵守」「可用本机动作」长指令属于被拒类型，现已替换，长段事实校正压缩成一句客观陈述。
- 动作解析容忍旁白。原来要求 `content` 整段就是一个 JSON（含 `^```json…```$`、`^<document_action>…$` 锚定），模型写一句「我先读一下」再接动作，动作就被当成最终答复丢掉。现在按 `<document_action>` 块 → 代码围栏 → 整段 → 文中平衡对象 的顺序逐个尝试。`request_id` 仍严格校验，不一致照样 502。
- 能力问句用真实列举兜底。「你能读本机文件吗」这类问句模型不会发动作，直接照腾讯文档人设回答「我没有读取本机磁盘文件的能力」（原样复现过）。现在遇到这类问句且整轮零动作时，插件先自己跑一次 `file_list`（问句里有盘符就列该盘，否则列工作目录），把真实结果作为数据喂回去，要求据此回答。实测回答变为「能，刚才列了 `C:\Users\c`，例如 `.codebuddy`、`.claude`…」。
- 顺带按对方实测修正模型元数据：`hy4-flash-free` 显示名 `Hy4 flash Free`；`deepseek-v4-pro` 上下文 300000 → 1000000（`USAGE_UPDATE.size` 实测 1M）。
- 对方文档同时确认了我们的两个判断：`/chat` body 只有 `thread_id`/`messages`/`contexts`（可选 `resume`/`toolResults`），**上游不接受 `tools`/`tool_choice`**，所以客户端工具无法透传，动作只能提示词模拟；服务端工具里只有 `AskUserQuestion` 是 in-stream，其余（`terminal*`/`mcp*`/`read*`/`write*`/`skill*`）都由服务端执行、客户端拿不到 stdout——这正是 1.3.3 里那个「云端沙箱」来源。

## 1.3.3

- 阻止模型拿“官网服务端 Terminal（云端沙箱）”的结果冒充本机事实。上游网关本身是一个带 Terminal/Fetch 等工具的 agent，模型偶尔会去调它：那台机器是云端 Linux（`/workspace`，没有 C:/D:），于是回答“我在云端沙箱里、看不到你 Windows 的文件”。这与插件自己的 `file_list/file_read/shell_exec` 是两套东西。
- `tdocs-provider` 把上游事件里是否出现 `TOOL_CALL_START` 标成 `usedServerTool`；`runAgent` 见到它就丢弃该答复、注入纠正（“你刚才用的是云端沙箱，改用 document_action 重做”），最多纠正 2 次后返回 502 并说明原因，不再把云端结论回给用户。离线用例覆盖“纠正后恢复”和“两次仍不改则报错”两条路径。
- 实测背景：同一网关下，插件直连模式能真实列出 `C:\Users\c` 并读出 `.gitconfig`；经 magpie 宿主运行时插件进程看到的是被宿主隔离/重定向的目录视图（只列出 `AppData`/`Documents`/`.MUMUNX`，`.gitconfig` ENOENT），D 盘可读。该宿主视图属平台行为，不在插件代码内。

## 1.3.2

- 修复 `CONTEXT_WINDOW_EXCEEDED`：插件把官网内部循环每一轮的 `usage` 累加后，当作**单次请求**的 usage 返回给客户端。官网每次调用自带大量内部上下文（实测单次 5 万–20 万 token），一个 3–8 步的本机任务汇总后轻松超过宿主声明的 100 万窗口，pi-ai 的静默溢出判定（`input + cacheRead > contextWindow`）随即报 `pi-ai detected context overflow for model "group/document"`，DSH 还会先跑一次 compaction 再重试，形成 2–3 分钟的空转。
- 现在 `usage` 只按客户端本轮消息与本轮答复估算 token；官网内部累计值改由 `upstreamUsage` 单独返回，仅用于诊断，`MAGPIE_DOCUMENT_USAGE_LOG=1` 时打到 stderr。
- 活体证据：同一多步任务，修改前单请求汇报 `prompt_tokens 296024`（上游累计），修改后汇报 `43`，上游真实累计 `252144` 只出现在日志里。
- 回归用例固定住该契约（4 轮内部调用 × 30 万上游 token，客户端看到的必须仍是几十 token）。

## 1.3.1

- Stop the model from claiming it runs in a cloud sandbox: the local-execution manual now carries an explicit fact-correction block ("you run on the user's machine, file_list/file_read/shell_exec act on the real filesystem, no /workspace-only limit"), so capability questions are answered from a real action result instead of a guess.
- Broaden `isLocalTask` triggers: capability questions (能读/能否读/能不能看/看得到/读不读/沙箱/本机/工作目录/cwd), Unix-style paths (`[A-Za-z]:/`, `/workspace`, `/home/`, `/tmp/`) and `.jsonl` now route into local-execution mode.
- Live evidence: asking "你可以读取本机文件嘛" now runs `file_list` on the user's home directory and answers from the listing; asking for the D drive lists real entries and reads a real `.txt`.

## 1.3.0

- Support image input: OpenAI `image_url` and Anthropic `image` content parts are bridged to the upstream instead of rejected with HTTP 415.
- data URLs are uploaded via `POST /v1/image/upload?usage=5` (multipart `file`) to get a CDN URL; public http(s) URLs are inlined directly. The URL is inlined as `<docs-ai-image filename mime-type>URL</docs-ai-image>` and recognized by the upstream server-side tool (Fetch/ViewImage). Uploads are cached by byte hash so multi-turn resends keep the rendered text stable for incremental threads.
- Declare `capabilities.input.image: true` (output stays text-only); non-image attachments still return 415.
- Fix `isLocalTask` matching the `s:/` inside `https://` URLs, so image/CDN links no longer flip ordinary Q&A into local-execution mode.
- Add `scripts/check.mjs` self-check and `scripts/verify-release.mjs` seven-gate; include tests and check in the package files whitelist.

## 1.2.1

- Fix first-turn failures caused by oversized host history: compact old context while preserving the current task.
- Keep ordinary conversation separate from local execution; greetings no longer load the local action manual.
- Isolate implicit sessions by conversation history to avoid carrying another model's thread into Document.

## 1.2.0

- Remove host tool hooks and bridge modules; execute local actions inside the provider.
- Preserve conversation roles and upstream threads with account/model isolation.
- Fix SSE errors, usage token counts, cancellation, and quota parsing.
- Add regression coverage for real file writes, readback, shell commands and multi-turn requests.

## 1.0.1

- Fix Magpie provider registration by exporting `auth` and `provider` sections.

## 1.0.0

- Independent Magpie provider and 14-tool bridge.
- Full local filesystem read/write/patch/copy/delete support.
- Browser text extraction and authenticated JSON requests.
- GitHub read, single-file write, and multi-file atomic push.
- Audit logging, atomic writes, deterministic schema, and smoke tests.
