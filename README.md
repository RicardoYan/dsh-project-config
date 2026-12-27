# dsh-project-config

从工作区的 `.dsh/settings.yml` 为 DSH 加载项目级的子代理、命令、MCP 服务器和 hooks。

DSH 会读取项目里的 `AGENTS.md` 和 `.dsh/skills/`，但全局 MCP 管理器不读取项目的服务器清单。本插件让 MCP、子代理、命令和 hooks 的配置跟着项目走。

## 安装

`0.6.1` 适用于 DSH `>=0.4.0-rc.1 <0.5.0-0`。安装已发布版本：

```sh
dsh plugin --profile desktop add "github:RicardoYan/dsh-project-config#v0.6.1"
```

Web 端把 `desktop` 换成你的 profile 名（一般是 `web`）。装完重启 DSH。

卸载：`dsh plugin --profile desktop remove dsh-project-config`

## 配置

完整字段、hook 输入输出、从 Claude Code 迁移、常见坑和排查：**[docs/settings.md](docs/settings.md)**。

**从 v0.6.0 起**，可按服务器设置 `toolLoading: on-demand`，减少首轮请求携带的工具定义；不改配置仍按 `eager` 全量加载。v0.5.8 不识别这项配置。

在项目根目录放 `.dsh/settings.yml`（从会话的起始目录往上，取最近含 `.dsh/settings.yml` 或 `.git` 的目录）。多目录工作区不会自动加载或合并其余目录的配置：

```yaml
subagents:
  - toolName: code-reviewer              # 成为一个同名工具
    personaFile: agents/code-reviewer.md # 相对工作区根；frontmatter 的 description 用作用途
    toolFilter: { allow: [read, grep, mcp__github__search_code] }
    agentOptions: { reasoningEffort: high }  # 指定思考档；没写的字段继承主会话
commands:
  - name: release-notes                # /release-notes
    description: 生成发布说明
    handlerFile: tools/release-notes.mjs   # export default ({ rawInput, agent, workspaceRoot }) => '文本'
mcp:
  - serverName: github                 # 工具名 mcp__github__<工具>
    transport: stdio
    command: npx
    args: ['-y', '@modelcontextprotocol/server-github']
    toolLoading: on-demand               # 先列工具名和摘要，按需加载参数；省略则保持全量加载
    env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' }   # ${VAR} 取 DSH 进程的环境变量；也可以把 token 明文写进 settings.local.yml
hooks:
  tools/pre-execute:                   # 还支持 tools/post-execute、agent/pre-step、agent/turn-stopping、agent/created、agent/disposed、subagent/start、subagent/end
    - matcher: pwsh|bash
      command: node .dsh/hooks/check.mjs   # 在工作区根执行；stdin 收到 JSON；退出码 2 = 拦截，stderr 作为原因
```

- 个人配置（MCP 凭据、自己的 hooks）放 `.dsh/settings.local.yml`，**加进 `.gitignore`**：写法相同，同名条目整条覆盖 `settings.yml` 的，`enabled: false` 去掉 `settings.yml` 的同名条目，hooks 接在后面。只有 `settings.yml` 存在（可以是空文件）时才读取。详见 [docs/settings.md §8](docs/settings.md#8-settingslocalyml个人配置)
- skill 放 `.dsh/skills/<名字>/SKILL.md`，由 DSH 自己读取
- 项目 MCP 不注册到全局管理器。HTTP 由 DSH 官方客户端管理；stdio 仍由插件接管子进程的错误输出，防止它未经脱敏直接写入宿主日志。两种传输均支持 `on-demand`：只延后工具定义，不延后连接；代理只看到自己可用的目录，加载后从下一个模型步骤起可调用
- 若在 `settings.local.yml` 用同名条目覆盖服务器，**在 local 那条也写 `toolLoading: on-demand`**；它整条替换共享配置，不写就回到 `eager`。可用 `/project-config` 查看服务器是否标为按需加载
- 子代理、MCP、hooks 对子代理同样生效。子代理共用主会话的 MCP 连接，不继承主会话已经加载的工具；`toolFilter` 里写业务工具的完整公开名
- 子代理再派项目子代理：把对方的名字写进自己的 `allow`，并且对方的 `maxDepth` 要够（`maxDepth` 是它最多能出现在第几层，主会话直接派的是第 1 层）
- **按子代理指定模型/思考档**用 `agentOptions`：`provider` / `model` / `reasoningEffort` / `maxTokens`，四个都可选。写哪个就指定哪个，没写的继承主会话——只写 `reasoningEffort` 就只改思考档，模型跟着主会话；要指定模型则 `provider` 和 `model` 必须一起写。详见 [docs/settings.md §3](docs/settings.md#agentoptions)
- 预设继承的 `subagent` 和 `list_subagent_models` 也受 `toolFilter` 限制；嵌套层数仍由 DSH 的子代理层数上限控制
- `/project-config` 查看本会话加载了什么、哪些被跳过及原因，以及每个 MCP 服务器的连接状态
- `/project-config reload` 在当前会话里重挂已加载的内容，**不用新开会话**：

| 命令 | 做什么 |
|---|---|
| `/project-config reload` | 重读配置，全部重挂（子代理 + 命令 + MCP + hooks） |
| `/project-config reload subagents` | 只重挂子代理工具 |
| `/project-config reload commands` | 只重挂斜杠命令 |
| `/project-config reload mcp` | 重读 MCP 配置，全部服务器断开重连 |
| `/project-config reload mcp <名字>` | 只重建这一个服务器的连接（也从新配置读） |
| `/project-config reload hooks` | 只重挂 hooks |

  单挂一类时，别的类改了配置不会跟着生效，命令会提示「另有改动没有重挂」。reload 会中断正在进行的 MCP 调用，长任务期间别用；详见下方「reload 的风险」

## 安全边界

- 命令、MCP、hooks 会运行项目里的代码，**配置了就会在会话里运行**，没有确认步骤
- 配置里的路径相对工作区根解析，可以落在工作区外（例如经 `tools/` 这类目录链接）；只检查存在性与类型，不做范围限制
- 有 `settings.yml` 的工作区只读取自己的 `AGENTS.md` 和项目 skill，不再继承外层 git 仓库根目录的

## reload 的风险

1. **重建连接会中断该服务器上正在进行的调用**；若旧连接未确认关闭或清理失败，不在同一主会话启动替代连接。`reload`（不带参数）会影响全部项目 MCP，长任务期间不要执行
2. **钩子计数会归零**：`/project-config` 里的「已运行 N 次」统计的是当前挂着的 hooks，重挂后从头算
3. **正在跑的子代理会被迁移**：它们的 MCP 工具和 hooks 换到新挂载；按需工具在连接重建后需要重新加载。已经能派生的嵌套子代理清单保持 reload 前的样子，新派生的才用新配置
4. **删掉服务器后用 `/project-config reload mcp`**，不用重挂其他类型。带名字的命令只用于重建配置中仍存在的服务器
5. **子代理工具重挂后旧引用失效**：若某次调用正持有 reload 前的工具句柄，拿到的是过期定义

## 注意

- 插件依赖 DSH 接口（agent 事件、`dsh-tool-subagent`、`dsh-mcp-client` 的 `McpClientHost`、DSH 自带的 MCP SDK、`dsh-hook-protocol`、`dsh-skill-filesystem`、`dsh-agent-instructions`）；跨版本线前先核对兼容范围。
- 装上或卸下本插件后，已有会话继续时会多收到一份完整的 AGENTS.md（只一次）
- 改了 `settings.yml` 或 `settings.local.yml`：新开的会话生效；当前会话发 `/project-config reload` 也行（见上方风险）
- hooks 的 `command` 由 DSH 的 shell 执行：Windows 上是 PowerShell，带引号的程序路径前要加 `&`，如 `& "C:/Program Files/nodejs/node.exe" check.mjs`
- `/project-config` 和配置告警跟随 DSH 的语言设置，只显示中文或英文；字段名、事件名照原样显示
- 诊断日志：`%TEMP%\dsh-project-config.log`（超过 1MB 轮转）；MCP 的 `url`、`headers`、`env` 的值不会写进日志和 `/project-config`

## 许可证

MIT
