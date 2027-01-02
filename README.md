# magpie-pirten-monitor

Pirten 开发者计划的 Magpie 本地监控插件，适用于 Codex CLI / Desktop。记录请求尝试、可见消息、已完成回合与上下文体积，提供交接提醒。

**除可选的发前敏感凭据脱敏（只处理所选供应商的请求副本，默认仅 `pirten`）外，所有网关请求与响应保持原样。插件的本地进度不替代 Pirten 的质量判定、冷静期和采用结果。**

## 功能

- 侧边栏完整监控台与 Pirten 供应商摘要卡片。
- 提供商身份以网关上下文或带前缀的路由为准。同名模型及无法确认提供商的裸模型请求不会被误计入。**主面板顶栏与设置抽屉均提供同步的「监控供应商」多选列表**，通过 `providers:list` 读取 Magpie 已配置供应商；勾选后立即自动保存，后台同时采集所选供应商，并合并展示会话、交接预警与风险提醒。至少保留一个监控供应商，同一客户端会话 ID 在不同供应商下仍分别统计。旧版单独保存的 `providerId` 会自动迁移为单元素 `monitorProviders`，不会丢失现有选择；监控多选与发前脱敏的 `redactProviders` 多选完全独立，首次安装未配置时才回退为 `pirten`。
- 用户会话与按任务特征识别的后台记忆任务分区显示。未归档记录和正在请求的会话分别计数。
- 剥离 Codex 的 AGENTS、环境、权限和中断包装；附件元数据中的实际请求用于生成脱敏标题。
- 分别显示用户消息数、完成的保守回合数、助手与工具条目数。仅有元数据、失败或未完成响应不增加完成回合。
- 请求开始时登记尝试次数，包含错误重试和中断。此数字用于保守预警，未扣除上游明确免计费的请求。
- 默认在 **70 次请求尝试（70% 预警线）、70 轮、220K 输入 token** 中任一条件触发时提醒交接；自动交接的触发红线只认 **真实请求尝试次数（默认 70 次）或上下文占用（默认 220K，达到就必须交接，可在设置中分别勾选开关）**，助手与工具条目数只做卡片黄色提醒、绝不单独触发自动交接或黄色预警。按最新公告，单会话硬上限恢复为 **100 轮 / 100 次调用**，交接预警阈值（上限 70%）为 **70 轮 / 70 次调用**，GPT 输入上限 250K、15 轮达标与 58–75 轮黄金区间保持不变。旧默认 78/75 与 56 会自动迁移为 70，其它显式自定义阈值不会被抬高。此外内置 **compact 保护**：仅对 Pirten 的上下文压缩（compact）请求把 `reasoning.effort=disabled` 修正为 `high`（普通对话与脱敏透传逻辑不变），避免桌面会话在接近 250K 自动触发压缩时因网关不支持 `disabled` 而报 HTTP 400 卡死。公告中的 12 小时免伤和短会话免计由官方网关执行，本插件不伪造官方计分或豁免。
- 子代理只在携带明确父会话 ID 时自动归并；也可选择已确认的父会话手动归并本地统计。独立会话中的代理工具说明不会触发归并。
- 嵌套子代理及归并、拆分期间的在途响应随所属分支移动；增量请求重试不会重复增加用户消息。
- 结构化压缩条目、独立压缩指令、模型路由变化、重复任务与疑似凭证分别提醒。风险提示不用于计算官方通过率。
- 可选「发前敏感凭据脱敏」：在请求发往所选供应商前，只对其请求副本清理常见 API Key、Token、数据库密码、PEM/PGP 私钥、认证头与误复制的 `pirten_ref:` 引用（保留 Magpie 原生占位符与长整型数字）。登录与存储凭据也在同一套规则内：识别 `snake_case`、`kebab-case`、驼峰及常见中文密码/令牌键名，覆盖 Cookie / Set-Cookie、Session、PIN / 常见验证码字段、`curl -u/--user`、HTTP(S)/Git 等 URL 内嵌密码、浏览器 localStorage / sessionStorage 调用、Cookie 导出与密码库 `{name,value}` / `{key,value}` 记录、按表头识别的密码 CSV 导出，以及 `.env`、`.netrc`、`.npmrc`、Docker/Kubernetes、AWS、服务账号嵌套 JSON 和简单 XML 中的敏感值。用户名、账号名、邮箱、URL 和普通非敏感设置保留，便于面板核对。默认只匹配 `pirten` 供应商（不随 `providerId` 设置变动）；面板会通过 Magpie 的 `providers:list` 权限读取供应商列表，你可以逐个勾选要对哪些供应商脱敏（`redactProviders`，可多选，也可全部取消）。供应商多选列表只保留在主面板「发前脱敏状态」条内（「脱敏供应商」一行），勾选自动保存；设置抽屉仅保留脱敏总开关，不再重复显示同一组供应商列表。未勾选的供应商请求原样透传。不折叠历史、不改写会话 ID / 请求头、不注入提醒；`/compact` 与含 `compaction` 项的请求原样透传；**不设置也不修改 `max_output_tokens`**。
- 仪表盘「发前脱敏状态」条：显示当前脱敏开关状态、脱敏针对的供应商、最近一次请求（标注来自哪个供应商）是否命中脱敏及命中分类/处数，以及累计与今日的检查次数、脱敏次数；同一状态条内还有一行「脱敏供应商」复选框和「重新读取供应商」按钮。「阈值与提醒设置」抽屉位于顶栏正下方，点击按钮即可在当前视口内展开（不会藏在页面底部）。脱敏预演在钩子侧用与中间件同一套规则计算（只统计，不修改请求）。
- 脱敏只记录次数：不再生成或展示「脱敏差异对比」面板，不保存原始请求、脱敏后副本、占位符上下文或请求历史列表。快照 `ui/live-state.js` 与 `data/state.json` 都只包含累计检查次数、脱敏次数/处数、今日脱敏次数、最近一次的分类计数与时间，未保存任何请求正文或差异片段。
- 「自动交接」折叠状态栏：提供**仅预演 / 半自动 / 全自动**三档，默认仅预演。只监听用户明确填写的项目绝对路径白名单，复用 75 次请求 / 220K 上下文等本地交接预警和五小节 HANDOFF 体系；自动发现 PATH、Codex Desktop 及 `.codex` 内的原生 CLI，经 Windows Terminal **新标签页**启动，不模拟当前终端按键，也不改写请求或会话 ID。详见下方「三档自动交接」。

## 安装

要求 [Magpie](https://usemagpie.ai) `>= 0.1.1273`，推荐 `0.1.3086+`。

```powershell
git clone https://github.com/Yjj0333/magpie-pirten-monitor.git
magpie plugin add ./magpie-pirten-monitor
```

也可直接安装仓库：

```powershell
magpie plugin add github:Yjj0333/magpie-pirten-monitor
```

安装后在侧边栏打开“Pirten 监控台”，或进入 Pirten 供应商详情查看摘要。

## 配置

在面板“阈值与提醒设置”修改，或使用 `magpie plugin options <安装时使用的插件标识>`。

| 配置键 | 默认值 | 含义 |
| --- | --- | --- |
| `monitorProviders` | `["pirten"]` | 要监控的供应商 id 数组，可多选、自动保存，至少保留一个。后台按真实请求路由采集所选供应商，面板合并统计其会话、交接预警与风险提醒；不影响 `redactProviders` |
| `providerId` | 首次安装为 `pirten` | 兼容旧版单选配置及多选列表的首选供应商；旧配置会自动折算为单元素 `monitorProviders`，新面板应直接修改 `monitorProviders` |
| `targetModel` | `gpt-6.3-astra` | 目标模型 |
| `warnCalls` / `dangerCalls` / `maxCalls` | `70` / `95` / `100` | 请求尝试建议交接预警（70%）、紧急提醒和 100 次硬上限预算；超过 100 自动钳制到 100 |
| `warnTokens` / `autoHandoffTriggerCalls` / `autoHandoffTriggerTokens` | `220000` / `true` / `true` | 上下文交接线默认 220K（达到即必交），请求次数与上下文两条触发线可在设置中独立勾选开关 |
| `warnTurns` / `dangerTurns` / `maxTurns` | `70` / `95` / `100` | 轮次参考预警与 100 轮硬上限展示；旧默认 56/78/85 自动迁移至新默认 |
| `warnTokens` / `dangerTokens` / `maxTokens` | `220000` / `240000` / `250000` | 输入上下文交接预警线（220K 到线必交）、紧急参考线（自动保持比预警线至少高 20K）与参考上限 |
| `minUserTurns` / `minQualifyRounds` | `2` / `15` | 本地用户消息与完成回合参考门槛 |
| `idleRescueMinutes` | `15` | 尚未满足本地条件的会话闲置提醒时间 |
| `desktopNotifications` | `true` | 系统桌面提醒（Windows 原生 Toast，失败回退托盘气泡） |
| `notificationSound` | `true` | 提醒时同时播放系统提示音两声；提示音先于弹窗播放，弹窗被系统「专注助手 / 勿扰」拦截时也能听到 |
| `autoMergeSubagents` | `true` | 根据明确父会话 ID 自动归并 |
| `autoHandoffMode` | `preview` | `preview` 仅预演、`semi` 半自动、`auto` 全自动；非法值回退到仅预演。主面板只有这一组三档控件，切换自动保存，全自动需二次点击确认 |
| `autoHandoffBackend` / `autoHandoffBackends` | `desktop` / 由前者派生 | 启动方式（设置面板支持**多选**同时生效）：`orca` 通过 Orca CLI 驱动 Orca 内的会话（聊天 Chat 或终端 CLI），`desktop` 走 Codex 桌面接口（原会话经桌面 App 原生 UI 输入框催写，**不再要求原会话 `approval=never`**：桌面端会话在 App 里续聊后会被记成 `on-request`，由桌面 App 自己的审批弹窗处理；新建的续接会话仍固定以 `approval=never` 通过官方 app-server 创建），`terminal`（Windows Terminal 兜底）不支持自动催写。多选时按会话来源自动分配：**Codex 桌面端会话（`originator=codex_work_desktop` / `source=vscode`）在勾选桌面接口时优先走 `desktop`**（不被 Orca 映射库里的残留映射误判成 Orca），其余 CLI/会话按 Orca 映射优先走 `orca`；单选时保持指定后端严格过滤。面板候选卡片会明确标注「来源：桌面端 / Orca 终端 / 终端 CLI」与实际「交接：桌面接口 / Orca CLI」，顶部依赖胶囊按多选数组分别展示两条链路说明 |
| `autoHandoffProjects` | `[]` | 允许监听并自动交接的项目绝对路径白名单数组；设置抽屉中每行一个，留空表示不监听任何项目 |
| `autoHandoffCodexPath` | 空 | 可选原生 `codex.exe` 绝对路径；留空依次检查显式配置、环境/PATH、`.codex` 副本和 Codex Desktop 常见路径 |
| `autoHandoffOrcaPath` | 空 | 可选 Orca CLI（`resources\bin\orca.exe`）绝对路径；留空依次检查显式配置、`ORCA_CLI_PATH`、PATH（兼容 `Path` 大小写）、常见安装目录、正在运行的 Orca 进程路径与 Windows 卸载注册表 |
| `autoHandoffOrcaSurface` | `auto` | Orca 交接后**新会话**的类型：`auto` 跟随原会话（原终端建终端、原聊天建聊天）、`chat` 强制新建 Orca 聊天（Chat）代理、`terminal` 强制新建终端 CLI 代理 |
| `autoHandoffApproveId` | 空 | 半自动一次性候选确认 ID，由面板二次确认后写入并被后端消费；不建议手工填写 |
| `autoHandoffResetId` | 空 | 半自动下一次性的“清除失败记录”请求 ID；只删除失败锁，不自动执行。全自动模式下为「手动单次重试该会话」请求 ID（面板二次确认后仅对这一个会话重跑一次） |
| `autoHandoffSessionLabels` | `{}` | 同项目并行会话的本地备注名映射（候选 ID → 最多 40 字备注），用于在面板区分会话，仅保存在本机配置中 |
| `pirtenRedactionEnabled` | `true` | 发前请求副本敏感凭据脱敏总开关；面板勾选后自动保存，无需再点保存 |
| `redactProviders` | `["pirten"]` | 要对哪些供应商做发前脱敏（供应商 id 数组）。主面板「发前脱敏状态」条的唯一「脱敏供应商」多选列表通过 `providers:list` 权限读取 Magpie 供应商列表并自动保存；设置抽屉只保留总开关。留空数组表示不脱敏任何供应商 |

用户消息数量无法证明交流有效性。应在同一会话内完成实际开发和验证，并给出真实的测试或验收反馈。

## 三档自动交接（桌面端：原生输入框真催写 → 写好 HANDOFF.md 并停下 → 新建会话）

自动交接按会话运行位置分两条真实链路执行：

- **Codex 桌面端会话（默认两段式真催写：发 70/70/220K 催写 → 写好 HANDOFF.md 停下 → 新建会话）**：桌面 App 常驻进程独占原会话写锁，外部临时 `app-server` 对原会话 `thread/resume` 会撞 `already has an active writer`（历史上外部催写 0/28 成功，原会话里根本看不到催写对话）。因此桌面端催写**改为通过桌面 App 自身 UI 的原生输入框（UIA）真实发送**，用户在原会话聊天里 100% 能看到这段催写与写交接过程：
  1. 达到交接红线后，先用系统原生无障碍（UIA）深链切到原会话，若当前回合正在运行则用原生「停止」按钮停住并**连续两次只读探测确认回到空闲**；若未确认停止直接报错，绝不新建会话。
  2. 在原会话自己的输入框中写入这版催写原文：`当前会话已达到建议交接条件（70 轮 / 70 次调用预警线或 220K tokens 上下文阈值，满足任一即可）……写完 HANDOFF.md 后请立即停下并告知我开新会话续接`（`ValuePattern.SetValue` 写入并读回校验，失败回退剪贴板粘贴），然后精确点击输入框右下角最靠下的「发送」按钮，并确认消息已提交（进入运行态或输入框已清空）。**安全保护**：若输入框里已有你手打未发的非催写草稿，绝不覆盖、绝不发送；只要催写消息未确认真实发进原会话，**绝不创建新会话**（面板直接报交接失败）。
  3. 催写真实发出后，轮询等待原会话生成**新的 5 节齐全且无敏感凭据的 `HANDOFF.md`** 并回到空闲停下（最长等 180 秒、新增请求最多 8 次封顶保护，防把会话烧到 100 次硬上限）。模型写完停下后，再次确认原会话已停止，才创建新会话并把读 `HANDOFF.md` 继续执行的续接指令作为**新会话第一句真实消息**发出。**兜底续接提示词已禁用**：若催写已发进原会话但超时/未写全 HANDOFF，先确认原会话已停，随后直接报错停在失败状态，不生成 `HANDOFF-FALLBACK-*.md`、不拼插件模板提示词、不自动新建会话，由用户手动处理。
  4. 新会话使用官方 `app-server`（`originator=codex_work_desktop`）创建，临时 `app-server` **只对新建会话操作、绝不 `thread/resume` 原会话**；等待新会话首轮真实执行完成再释放临时进程（不提前杀进程留空会话），并自动调用 `thread/name/set` 起形如 `续接·项目名·HH:mm·接xxxx` 的可区分会话名。**默认不强行切换当前桌面窗口**（`autoHandoffOpenDesktop` 默认 `false`）。项目归属优先继承原会话自身的 `projectId`，其次按 `project/list` 唯一匹配目录。

- **Orca 会话（先催写 HANDOFF.md，不再兜底续接）**：Orca CLI 能真实把指令送进原终端/原聊天界面，因此保留先催写并校验新 `HANDOFF.md`（文件更新、5 节齐全、无敏感凭据）；失败/超时/超预算（催写增量请求最多 4 次、90 秒封顶）或累计催写 ≥2 次时先打断原会话，随后直接报错而不再用本地最新记录续接或自动新建会话，绝不无限催写把会话烧到 100 次硬上限，也不生成插件兜底提示词。

1. 在主面板展开「自动交接」，点击「项目与启动设置」。每行填写一个需要监听的项目**绝对路径**；白名单为空时不会监听任何项目。启动方式默认是 **Codex 桌面同协议接口**；使用 Orca 的聊天代理或终端 CLI 代理时选择 **Orca 代理（聊天 Chat / 终端 CLI）**（自动识别 Orca CLI，也可填写 `resources\bin\orca.exe`）。Codex 路径通常留空即可，自动发现覆盖 PATH、`.codex/.sandbox-bin`、`.codex/plugins/.plugin-appserver` 和 Codex Desktop 常见安装目录。
2. 候选必须匹配同项目、属于监控范围的未归档 Codex 会话，并达到**自动交接红线**：请求尝试次数 `totalCalls >= warnCalls`（默认 70 次），或上下文占用达到 `warnTokens`（默认 220K，达到就必须交接；设置面板中「真实请求尝试次数」「上下文占用」两个触发条件可分别勾选开关）。**助手与工具条目数（`warnTurns` / 70）只用于卡片上的黄色预警提醒，绝不单独触发自动交接**——例如「54/95 次请求、上下文 163.7K 未达线，仅工具条目 62/56」这种情况只会提示预警，不会打断或新建会话。未达线的运行中会话会显示「运行中」继续观察，一旦达到红线即使在运行中也会立即进入催写交接。同一项目可同时列出多个候选：本轮观察到的运行中/曾运行会话、最近活跃会话、已有交接锁的会话以及**任何达到请求/上下文红线的会话**都会单独跟踪并参与交接（即使窗口已停下或不是最新活跃会话，只要上下文到 220K 也绝不漏交）；更早且未达线的空闲历史会话不会混入。每个候选显示脱敏标题（优先取本窗最近真实指令而非千篇一律的 HANDOFF 首句；桌面端 ask-user 的 `<send_user_message_question_reply>` 回答会提取 `answer` 正文显示，不再把 XML/JSON 包装糊到卡片上；只有整句是 HANDOFF 续接模板句时才回退到会话标题或「未命名会话」）、短标识、最近活跃时间、调用/回合/tokens 计数，主会话卡片还会显示项目目录、本窗最初任务、最近真实指令，并提供**自定义备注名输入框**（备注在主会话卡片与自动交接面板间共用，输入时自动刷新不会打断打字），可在面板直接给每个窗口起名（如「登录修复」）加以区分。**同一项目同一时间只执行一个交接**：一次交接完成后有 60 秒冷却期再评估下一个。
3. 选择模式：
   - **仅预演（默认）**：只显示会话、接口、权限与计划，绝不打断原会话或创建会话。
   - **半自动**：候选可交接时显示「开始交接」，点击后还需在 6 秒内再次点击确认；随后向原会话发送 70/70/220K 催写，等其写好 HANDOFF.md 并停下后再新建会话续接。每个旧会话最多自动/单次确认执行一次，不自动重试。
   - **全自动**：需要二次点击确认开启。开启后，满足条件的会话（包括正在运行中刚变红的会话）会自动执行交接；每个旧会话最多自动尝试一次。
4. **打断与催写（已禁用兜底续接提示词）**：
   - **先催写（默认）**：向原会话发送完整 5 节 HANDOFF.md 催写指令（`当前会话已达到建议交接条件（70 轮 / 70 次调用预警线或 220K tokens 上下文阈值，满足任一即可）…写完 HANDOFF.md 后请立即停下…`）。终端若正忙先 `--interrupt` 一次并等 `tui-idle` 回到提示符再发；随后用 `terminal send --text ... --enter --wait-submit 30` 发送（聊天代理用 `agent send`/`agent wait`），终端等待采用 5 秒短切片轮询 `HANDOFF.md` 更新与代理空闲（文件已更新且连续确认空闲即完成，不再单次长阻塞 8 分钟等 `tui-idle`）。写完且 5 节校验通过后，新会话直接收到读 `HANDOFF.md` 的续接指令。若需要纯「只打断不催写」模式，可在 `options` 手动设置 `autoHandoffNudgeFirst: false`。
   - **重启/热重载断点自动接管**：交接锁写入 `ownerToken` 并记录 worker 进程 PID（`runDir/worker.json`）。Magpie 重启或插件热重载后，若发现上次遗留的 `starting` 锁且未建出新会话：①若重启前 worker 实际已建好续接会话，只把锁同步为 `launched`，绝不重复新建；②若孤儿 worker 进程已死（或超 90 秒无状态推进卡死）导致锁悬空，新实例自动接管——先走完整 `validateCandidate` 补齐 `orcaSessionId`/后端映射，原会话已写好合格 `HANDOFF.md` 的直接复用该文件新建续接会话（不重复催写、不打断原会话；若原标签已关闭不在 Orca，只要权限配置合法也会在 Orca 直接新建干净续接会话读 HANDOFF），尚未写好的重新催写，仍未写出合规 `HANDOFF.md` 则直接报错、不生成兜底提示词不新建会话；③孤儿 worker 仍存活且在 90 秒内正常推进的，继续等待不插手；本实例自己正在跑的锁带 `ownerToken`，永远不会被误判为孤儿锁而双跑。
   - **多选后端分配严格执行**：启动方式多选（如 Orca + 桌面端）时，`validateCandidate` 按会话实际归属分配到 `candidate.backend` 后，`buildAutoHandoffCommand` 优先按该归属构建对应后端命令（不会在执行阶段又被单值 `autoHandoffBackend` 覆盖而误报“未找到 Orca 会话”）。
   - **兜底续接提示词已移除（v0.1.22 起）**：`src/handoff-fallback.mjs` 及对应测试已删除，worker 的 `prepareLocalFallback` 直接抛错。断点恢复找不到合规 HANDOFF、催写未写出/超预算/缺小节、`nudgeFirst:false`、Orca 催写失败等所有原本走兜底的路径，现在统一以「已禁用插件兜底续接提示词，未自动新建会话」明确失败，不再生成项目下的 `HANDOFF-FALLBACK-*.md`，不再拼「继续处理…/请立即接手…」模板提示词，也不再自动新建会话。历史遗留的 `HANDOFF-FALLBACK-*.md` 与旧会话不会自动清理，但新交接不会读取或覆盖它们。
5. **凭据保护**：手动开启 `autoHandoffNudgeFirst: true` 后的 HANDOFF 校验经过脱敏管道处理；一旦检出疑似真实密钥或敏感凭据，立即阻止新建并保留失败记录（绝不带着密钥新建会话）。
6. **新建会话续接**：Orca 方式调用 `orca agent launch --agent codex --worktree path:<项目> --surface <chat|terminal> --prompt ... --focus` 在同一项目新建会话（`--surface` 由 `autoHandoffOrcaSurface` 决定：默认 `auto` 时原终端 CLI 建终端、原聊天建聊天；也可强制指定 `chat` 聊天或 `terminal` 终端）并发送续接指令；桌面方式通过 `thread/start` + `turn/start` 新建桌面会话并发送同样的续接指令。工作进程发起成功后即返回，不阻塞等待新会话首轮跑完，避免长任务超时误判。
7. **失败与防重复**：每个旧会话在 `data/auto-handoff-locks.json` 中只建一次 `launched` 锁（新会话已创建绝不重复新建）。未建出新会话的失败锁持久化 `retryCount`：全自动模式下冷却 60 秒后可自动重试，**最多自动重试 3 次后彻底停止**（绝不每 60 秒无限重试建聊天）。失败候选在所有模式下都会显示「允许重试」按钮：仅预演/半自动下只清除该会话失败记录；全自动下点击需二次确认，确认后**只对这一个会话手动重试一次**，其他失败锁不受影响。新会话已创建后结果不明确时，按「可能已创建」处理并阻止重复创建。**桌面端 App 会话无论 `approval=never` 还是 `on-request` 都可以走桌面接口**（原会话催写由桌面 App 原生 UI 完成、审批由 App 弹窗确认；新建续接会话固定 `approval=never`）；非桌面端会话（不能也不该在桌面 App 里打开）走 Orca 或桌面后台接口时仍需 `approval=never`，否则会被阻止并提示人工复制催写指令，旧 Windows Terminal 启动方式也会被阻止。

桌面版内部的 `codex_app.create_thread` 已在本机操作记录中确认，但它使用每次会话独立的命名管道和令牌。插件不提取或复用该私有令牌，而是使用官方公开的 app-server 协议。

`data/auto-handoff-locks.json` 只保存原会话、候选状态、后端、错误摘要和时间，用于防重复；`data/auto-handoff-runs/` 保存单次协议状态及固定指令，不保存 HANDOFF 正文。快照只含项目路径、依赖诊断、会话短标识、脱敏标题、调用/回合/tokens 摘要、本地备注名与权限摘要。执行前和催写后都会复用敏感凭据规则检查当前 `HANDOFF.md`，疑似含真实密钥时停止。**面板不会仅凭接口返回或进程启动宣称续跑成功，仍需用户核对 Codex 桌面端。**

## 本地数据

`data/state.json` 保存计数、时间、脱敏短标题、重复任务比较指纹及风险事件。`ui/live-state.js` 提供前端同源快照。二者均忽略于 Git；完整提示词和源代码不写入 `data/state.json`，脱敏也只记录次数与分类计数，不保存请求正文或脱敏前后片段。

`data/notify.log` 是桌面提醒的诊断日志（自动轮转，约 256KB 上限）：每次派发记一行 `dispatch …`，随后由通知脚本补一行 `os-notify sound=… | toast=… | balloon=…`，可直接判断声音与弹窗各自是否成功。

### 桌面提醒排查要点

- 通知脚本必须以**非 detached** 方式启动 `powershell.exe`。实测 Windows 11 上 detached（`DETACHED_PROCESS`）会让 `powershell.exe` 约 90ms 内以退出码 0 结束、脚本完全不执行——表现就是「勾选了桌面提醒却从来没响过」。
- Toast 优先使用系统已注册的 Windows PowerShell AUMID；未注册的自定义 AppId 在 Windows 11 上会「不报错但静默丢弃」。
- 插件宿主每次启动后，会把**未归档且仍超线**会话上已经消耗过的交接提醒键（`HANDOFF_WARN` / `LIMIT_DANGER`）重新武装一次，因此重启后仍超线的会话会再提醒一次；同一运行内同一会话只提醒一次。

`lastRequestShape` 仅记录最近请求的协议、各类条目数量及是否增量请求，可用于对照计数差异。

已有计数可从本机 Codex 记录校正。先等待请求结束，并暂停该监控插件，然后执行：

```powershell
node scripts/repair-session-counts.mjs
```

脚本备份原统计文件，校正有匹配客户端记录的标题和计数，保留请求尝试、token、归档及关联关系；完成后重新启用插件。

已有历史被其他提供商污染时，可先暂停插件，再依据本机 Magpie 网关日志核对来源：

```powershell
node scripts/repair-provider-scope.mjs pirten
```

脚本先备份，仅移除日志能够明确证明全部属于其他提供商的记录。没有子代理的混合来源记录可按网关日志校正当前提供商的请求数，消息与回合保持待核对，不按总回合冒充当前提供商回合。

## 验证

零第三方运行时依赖。使用 Node.js 内置测试运行器：

```powershell
npm test
```

测试覆盖计数、后台任务分区、明确父子关联、响应绑定、交接预警、历史校正、持久化和前端投影。自动交接专项测试使用临时目录、合成 Codex rollout、内存假执行器及本地假 app-server，覆盖预演零执行、半自动一次性确认、全自动触发、两段式协议消息（`thread/resume` 催写、校验新 `HANDOFF.md`、`thread/start` 续接）、催写失败或文件未更新时不建新会话、交互审批阻止、同会话防重复、同项目多候选分别跟踪与备注名、同项目串行交接及 60 秒冷却、默认执行器参数顺序、失败锁手动清除后重试、敏感文件拦截、权限参数继承和不确定结果防重试；**不会打开真实 Windows Terminal，也不会创建真实 Codex 会话或发送真实催写/续接消息**。钩子测试使用临时目录，不写入正在使用的统计文件。

## 局限

- 尚未接入 Pirten 官方判卷和采用状态；本地门槛不等同于官方助手轮数公式。
- 后台记忆按已知任务特征识别。隐藏卡片或归并本地统计不改变已经发送到上游的 session ID。
- 没有匹配客户端记录的旧计数显示为待校正，后续完整请求可以重新校准；无法恢复未保存的原始对话。
- 待响应数量表示尚未收到完成回调的请求，不代表客户端当前仍在执行。
- 桌面接口两段式已在隔离临时项目中用真实 Codex `app-server` 完成端到端验证（原会话真实催写更新 `HANDOFF.md` → 以 `originator=codex_work_desktop` 新建桌面会话 → 新会话首轮完整跑完）。协议要点：`thread/resume` 不传 `model`/`modelProvider` 以沿用原会话自身的模型与 provider（避免 `Cannot change model provider`）；若原会话正被桌面 App 持有写锁（`already has an active writer`），外部 app-server 不硬抢锁——现有 `HANDOFF.md` 五节完整时直接复用续接（`handoffMode=reused-handoff`），不完整时直接报错而不再本地兜底，并把真实 `nudgeError` 记入 `status.json`；新会话统一等待首轮跑完（长任务超 8 分钟标记 `turnStatus=timeout` 但不判失败重试）后关闭临时 app-server 释放 writer，再通过 `explorer.exe codex://threads/<id>` 唤起桌面 App 打开新会话。
- 脱敏基于明确的凭据键名、头部、存储结构和常见 Token 格式，不是通用个人信息识别器，也无法解析浏览器 SQLite 等任意二进制密码库。没有可识别键名或格式的自定义密文不保证命中；不要把插件当作公开分享敏感数据前的唯一审计手段。

## License

[MIT](./LICENSE)
