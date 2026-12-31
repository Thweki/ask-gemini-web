# ask-gemini-web

[English](README.md) | [简体中文](README.zh-CN.md) · [MIT](LICENSE)

让你的 agent 通过 Gemini 网页账号提问、写稿，自动选择模型并取回结果。

核心用途是把网页问答和写稿交给 Gemini，减少主 agent 的生成工作，节省 agent 套餐额度；也为所在地区不支持反重力（Antigravity）应用、但能正常使用 Gemini 网页的用户提供入口。任务仍使用 Gemini 网页额度，并受其使用资格限制；agent 的协调和结果处理仍可能消耗部分套餐额度。

```mermaid
flowchart TD
    A["Agent 提交问题或写作请求"] --> B{"模型与思考等级"}
    B -->|"自动选择"| C["根据任务匹配网页可用选项"]
    B -->|"用户指定"| D["检查指定选项"]
    C --> E["通过 Gemini 网页提交提示词"]
    D -->|"可用"| E
    D -->|"不可用"| F["向 agent 返回错误"]
    E --> G["将回复保存为 Markdown"]
    G --> H["向 agent 返回结果和实际选择"]
```

## 让 agent 安装

把下面这句话发给你的 agent 即可。

> 请从 https://github.com/thweki/ask-gemini-web 安装 ask-gemini-web，通过我的 Gemini 网页账号写一篇关于城市花园的文章。请按任务选择模型和思考等级，需要我登录时再叫我。

agent 会负责准备环境并执行任务，你只需在所选 Chrome 浏览器的 Google 页面亲自登录。登录态保存在本地 profile 并在重启后复用，Google 偶尔仍可能要求验证。无需 API key，消耗 Gemini 网页额度。

## For agents · 给 agent

使用 Node.js 22.12 或更高版本，从 GitHub 克隆并安装：

```sh
git clone https://github.com/thweki/ask-gemini-web.git
cd ask-gemini-web
npm ci
npm run build
npm run install:skill
```

如果已经安装过，最后一步使用 `npm run install:skill -- --update`。加载 [SKILL.md](skills/ask-gemini-web/SKILL.md)，解析内置 runner 路径，并传入 UTF-8 JSON 任务文件执行一次调用（Windows 首选）：

```text
node <skill>/scripts/ask-gemini-web.mjs run job.json
```

```json
{"prompt":"写一篇关于城市花园的短文。"}
```

```text
draft({ prompt, model?, thinking?, task? }) → { id, state, promptSha256, result, selection }
```

未指定选项时，按任务和网页实时可用能力进行本地路由；显式指定参数时优先遵从，不可用则直接报错（如 `"model":"Gemini 4 Hydrogen","thinking":"medium"` 可同时锁定两项）。启动浏览器、选择配置、提交与保存均在该次调用内完成，无需额外的模型驱动浏览器循环。

`run --stdin` 保留给已确认支持 UTF-8 的管道。PowerShell 5.1 可能在 Node 收到输入前把中文静默替换为 `?`，因此 Windows 优先使用文件。返回的 `promptSha256` 对应最终渲染的提示词。`--compact`/`--json` 不向 stderr 输出进度；`--quiet` 隐藏人工模式的进度信息。

仅在需要时按需加载参考文档：[环境/API/恢复](skills/ask-gemini-web/references/api.md)、[路由策略](skills/ask-gemini-web/references/routing.md) 或[带日期的 benchmark 记录](skills/ask-gemini-web/references/benchmarks.md)。常规写稿前不要前置诊断调用。使用 `plan` 预览；提交状态不明时用 `resume <id>` 恢复原任务，切勿新建任务重发。本机 Chrome/CDP 访问走宿主常规权限流程。

依赖 Node.js 22.12+、Chrome 及 Gemini 访问权限。安装器会为 Codex 和 Agent Skills 目录配置独立运行时。profile 与任务数据仅留存本地，不包含在分发包中——切勿导出密码或 Cookie。

支持常规单轮文本与基础 Markdown，暂不支持 Canvas、Deep Research 工作流、二进制文件上传及逐字复现。实机测试环境为 Windows、Chrome 157 与 Gemini 中文界面，其他环境可能需要适配调整。基于 [MIT](LICENSE) 许可开源。

安装时只有显式传入 `--cdp` 或 CDP 环境变量才会在 skill 的 `connection.json` 中保存 `explicitCdp: true`；runner 仅为带此标记的地址传递 `--cdp`。普通安装只保存 home，旧版 `{ home, endpoint }` 未带 `explicitCdp` 的连接通过 `--remembered-cdp` 将端点作为首个隐式候选尝试，不可达时继续发现；`--update` 后仍保留此行为。更新会保留已有显式标记；取消固定地址的方法见 API 参考。

显式 CDP 地址（`--cdp`、`ASK_GEMINI_WEB_CDP` 或旧变量 `GEMINI_DRAFT_CDP` 回退）只连接指定浏览器；不可达时返回 `CDP_UNAVAILABLE`（退出码 2），不继续发现、不启动 Chrome、不改写 `connection.json`。请启动该地址上的 Chrome，或移除选项/环境变量以使用自动发现。隐式发现顺序为：记忆/配置端点 → 本机常用端口 9222、9333 → Chrome/Chromium 进程命令行提示（Linux/macOS/Windows）→ 常见及专用 profile 下的 `DevToolsActivePort` → 本机同 UID 的 Chrome/Chromium 拥有的 TCP 监听端口（Linux `/proc`，无需 `ss`）→ 启动专用 profile。首个端点按 `--remembered-cdp` → 所选 home 的 `connection.json` → 项目 `ask-gemini-web.config.json` / `gemini-draft.config.json` 的 `cdp` → 默认 `http://127.0.0.1:9222` 选择。Linux 进程提示和监听端口仅接受真实 UID 与当前用户相同的进程；UID 状态缺失或不可读时跳过。保留 NUL 分隔参数原样，仅对 Chrome 重写的单段空格拼接命令行进行线性分词。参数或内联选项值开头的引号可保护空格，路径中间的单引号按字面保留；未加引号的 profile 路径遇到后续选项或 HTTP(S) URL 时停止。其他未加引号的位置参数仍有歧义，可能被纳入 profile 路径；请给 profile 加引号以明确边界。仅接受本机 HTTP 地址，按 origin 去重并跳过无效候选；`localhost`、`127.0.0.1` 和 IPv6 `[::1]` 是三个独立的去重键，即使端口相同也分别探测；仅跳过规范化后完全相同的 origin（包括末尾斜线归一化）。

保留首个可达浏览器，即使尚未登录：`AUTH_LOGGED_OUT`（退出码 3）会报告端点，请运行 `ask-gemini-web login`，在同一个浏览器的 Google 页面手动登录，不会静默换成空 profile。已登录的 agent 浏览器通过**新标签页**复用，不聚焦或导航已有标签页；断开后保留 Chrome。结果已保存（包括导出待重试）或明确未发送时关闭任务标签页；发送不确定或采集未完成时保留原标签页供 `resume` 恢复。`accounts.google.com` 账号页面优先分类为未登录或需要人工验证，即使存在可见或隐藏的 reCAPTCHA 也不会被判为异常流量阻断。`AUTH_BLOCKED_SORRY`（退出码 3）仅适用于 Google 搜索/sorry 主机：`google.com`、`google.co.<cc>`、`google.com.<cc>`、`google.<ccTLD>`（两字母国家代码），均可带 `www.`、`ipv4.` 或 `ipv6.` 前缀。这些主机上的 `/sorry` 或 `/sorry/...` URL 无需表单即可触发；其他路径仅在 `#captcha-form`、`form[action*="/sorry/"]` 或 reCAPTCHA iframe 可见时触发。隐藏元素和 Gmail、Docs、Gemini 等其他服务不会触发此状态；确实被阻断时保留标签页。单凭文本不会触发此状态，包括采集过程中 Gemini 历史记录、标题、输入框或回复中的异常流量文案；请在该浏览器手动完成验证，或使用已经登录的浏览器。工具不会解验证码或点击绕过。登录超时和 `login --no-wait` 都保留新标签页供人工登录。仅在使用隐式地址且没有可达 CDP 浏览器时才启动专用 `chrome-profile`；端口被占用时选择空闲回环端口，并以 0600 权限写入 `connection.json`。绝不复制或导出凭证、Cookie 或 profile；本机浏览器访问遵循宿主常规权限流程。

标准命令与 runner 为 `ask-gemini-web` 和 `scripts/ask-gemini-web.mjs`。旧 `gemini-draft` 命令与 runner 仍可使用，但会在 stderr 输出弃用提示；`--json`/`--compact` 的 stdout 保持可解析。仅在新文件不存在时读取 `gemini-draft.config.json`；仅在对应新变量未设置时读取 `GEMINI_DRAFT_CDP` / `GEMINI_DRAFT_HOME` / `GEMINI_DRAFT_CHROME`（runner 的 APP 变量同理）。

home 顺序：`--home` → 新/旧 HOME 环境变量 → 项目 `home` → 已存在的 `.ask-gemini-web` → 已存在的新平台目录 → 已存在的 `.gemini-draft` 或旧平台目录 → 新平台默认目录。平台默认值为 `~/.local/share/ask-gemini-web` 或 `%LOCALAPPDATA%\ask-gemini-web`（无 LOCALAPPDATA 时用用户目录）；旧目录使用 `gemini-draft`。若隐式项目 `home` 指向尚不存在的 `.ask-gemini-web` 或 `ask-gemini-web`，但同级 `.gemini-draft` 或 `gemini-draft` 已存在，则回退到旧目录并输出弃用提示；显式命令行/环境变量 home 路径始终优先。保留所选 home 的 `connection.json`、`chrome-profile` 和任务记录，不自动复制或迁移 profile。CDP 顺序为命令行 `--cdp` → 新/旧 CDP 环境变量 → `--remembered-cdp` → 所选 home 的 `connection.json` → 项目 `cdp` → 默认值。

## 分批处理多个任务

复用单任务的 JSON 或 YAML 文件。先预览，确认后再准备。保存准备命令返回的批次 ID。

```sh
ask-gemini-web batch prepare examples/auto.yaml examples/article.yaml --dry-run
ask-gemini-web batch prepare examples/auto.yaml examples/article.yaml
ask-gemini-web batch list --limit 10
ask-gemini-web batch status <批次ID>
ask-gemini-web batch run <批次ID> --next
ask-gemini-web batch run <批次ID>
```

每批支持 1–20 个任务。准备前统一检查任务内容和输出冲突。预览只显示摘要、哈希和字节数，不写文件。正式准备会在本地保存渲染后的提示词与素材快照。只有 `batch run` 会连接 Gemini，`--next` 仅处理下一个未完成项。

任务按输入顺序执行，遇到错误立即停止。排查后用原批次 ID 继续，已完成的任务会跳过，提交状态不明确的任务沿用原会话恢复。请勿重复准备同一批次来重试，否则会生成独立的新任务。网页本身的用量限制仍然适用。

关掉终端后，可在同一数据目录执行 `batch list` 找回批次 ID。列表按本地清单修改时间从新到旧排列，默认显示 20 组，可用 `--limit` 指定 1 到 100 组。正常记录只显示 ID、创建时间、进度和状态。损坏的记录显示为 `unreadable`，不影响其余条目。继续前先用 `batch status` 核对具体任务。

使用本机 Chromium 跑离线测试时，可以在 `npm test` 前设置 `TEST_CHROME_PATH`，仅测试进程使用这个路径。
