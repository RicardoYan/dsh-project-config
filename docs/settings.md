# `.dsh/settings.yml` 配置说明

本文是 dsh-project-config 的完整配置参考。快速上手看 [README](../README.md)；写配置、排查问题看这里。

**读者是项目维护者。** 插件只提供机制（读配置、挂载、运行），**不替项目写配置**。
从别的工具迁过来要自己换算，§9 有对照表和例子。

## 1. 先看这几条（最常踩的坑）

1. **文件名只认 `.dsh/settings.yml`**，外加个人用的 `.dsh/settings.local.yml`（见 §8）。其他文件名（如 `project-config.yml`）不读取，也不提示
2. **凭据写在 `settings.local.yml`，并把它加进 `.gitignore`**。`settings.yml` 会提交到 git，不要写 token
3. **改完配置**：新开会话生效；当前会话想立刻生效用 `/project-config reload`（不带参数全量，或只重挂某一类），它会重读配置文件。改了 mcp 的 url/token 之类，用 `reload mcp` 就够。当前会话发 `/project-config` 还能看读到了什么、哪些被跳过、为什么
4. **写错的字段不会报错**，只在 `/project-config` 里给一条 `⚠`。改完配置先看一眼
5. **工具名用 DSH 的名字**：`read`、`write`、`edit`、`grep`、`glob`、`pwsh`（Windows）/ `bash`（macOS、Linux），不是 `Read`、`Bash`。`toolFilter` 区分预设继承的工具和项目 MCP 工具（见 §3）；hooks 的 `matcher` 也要匹配实际工具名
6. **命令、MCP、hooks 只要配置了就会运行**，不额外询问；只在该工作区的会话里生效
7. **`skills` 字段已不支持**：skill 放 `.dsh/skills/<名字>/SKILL.md`，DSH 自己读
8. **hooks 的事件名是 DSH 的**（`tools/pre-execute`），不是 `PreToolUse`；Windows 上 hook 命令由 PowerShell 执行
9. **`backgroundMode` 字段已删除**（v0.4.0）：DSH 0.2.1 起子代理统一是「后台运行 + 可续聊」，没有前台/后台的开关。配置里留着这个字段只会得到一条「未知字段」警告，条目照常加载。删掉即可

## 2. 文件位置与工作区

- 项目根从会话的起始目录往上查找：取最近含 `.dsh/settings.yml` 或 `.git` 的目录；都没有时就是起始目录本身。DSH 工作区即使列了多个目录，本插件也不会合并其他目录的 MCP、命令、子代理或 hooks
- 只有工作区根下真有 `.dsh/settings.yml`，本插件才对该会话生效
- 配置里的所有路径（`personaFile`、`handlerFile`、MCP `cwd`）都**相对工作区根**解析，可以落在工作区外（常见情形是经 `tools/` 这类目录链接）
- 路径必须存在、类型相符；`personaFile` 和配置文件本身不超过 1MB
- `.dsh` 本身可以是指向别处的符号链接（含 Windows junction），比如几个项目共用一份配置：`settings.yml`、`.dsh/agents/` 和 `.dsh/skills/` 照常读取。工作区根仍是放链接的这个目录
- 有 `settings.yml` 的工作区只读自己的 `AGENTS.md` / `CLAUDE.md` 和 `.dsh/skills/`、`.agents/skills/`，**不再继承外层 git 仓库根目录的**。例如 monorepo 的子目录 `packages/app` 放了 `settings.yml`，它就是一个独立的工作区：外层仓库根的 `AGENTS.md` 不会被读到；`packages/shared` 对它来说也在工作区外
- `settings.yml`、`settings.local.yml` 和 persona 文件各不超过 1MB；YAML 顶层必须是映射

顶层只有四个字段，都可省略：

```yaml
subagents: []   # 子代理
commands: []    # 斜杠命令
mcp: []         # MCP 服务器
hooks: {}       # hooks
```

每个条目单独校验：一条写错只跳过这一条，不影响其他条目。

## 3. `subagents`：子代理

每个条目注册一个与 `toolName` 同名的工具，模型调用它就派出一个带指定 persona 的子代理。

子代理默认可以使用主会话可用的工具；按需 MCP 工具由每个代理独立加载（见 §5）。persona 挂在子代理自己的会话作用域上，会盖住主会话预设的 persona。`toolFilter` 用来裁剪可用工具，语义与 Claude Code 的 `tools` / `disallowedTools` 一致。

```yaml
subagents:
  - toolName: code-reviewer                 # 必填
    personaFile: .dsh/agents/code-reviewer.md   # 必填
    description: 审查代码改动并指出问题      # 可选
    toolFilter:                             # 可选，限制子代理能用哪些工具
      deny: [write, edit]                   # 只读角色：去掉写文件的工具
    maxDepth: 1                             # 可选，默认 1
    provider: spawn                         # 可选，默认 spawn，一般不用改
    agentOptions:                           # 可选，指定这个子代理的 LLM 参数
      reasoningEffort: high                 # 写了就指定；没写的字段继承主会话
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `toolName` | 是 | 小写字母开头，只含 `a-z 0-9 _ -`。不要与 DSH 自带工具同名，否则会把自带工具遮住 |
| `personaFile` | 是 | persona 文件（Markdown）。开头的 YAML frontmatter 会被去掉，正文作为子代理的系统提示 |
| `description` | 否 | 用途，显示在主会话的「项目子代理」清单里，模型据此选择。省略时用 persona frontmatter 的 `description` |
| `toolFilter` | 否 | 从继承来的工具池里裁剪：`allow` 白名单 / `deny` 黑名单。两个都写时都能生效。不写就是全部继承 |
| `maxDepth` | 否 | 这个子代理**最多能出现在第几层**。主会话直接派出的是第 1 层；默认 1，表示只有主会话能派它 |
| `provider` | 否 | DSH 的子代理提供方，默认 `spawn`（全新子会话，看不到主会话的对话） |
| `agentOptions` | 否 | 这个子代理的 LLM 配置：`provider` / `model` / `reasoningEffort` / `maxTokens`，四者均可选。只写 `reasoningEffort` 时模型继承主会话。见下 |

persona 文件示例：

```markdown
---
description: 审查代码改动并指出问题
---
你是代码审查员。只读代码，不修改文件。……
```

### `agentOptions`

给这个子代理指定 LLM 参数。四个字段都可选，**写了哪个就指定哪个**，没写的才继承主会话：

| 字段 | 类型 | 说明 |
|---|---|---|
| `provider` | 文字 | LLM 提供方 id（如 `deepseek`）。**必须与 `model` 同时写** |
| `model` | 文字 | 模型 id（如 `deepseek-flash`）。**必须与 `provider` 同时写** |
| `reasoningEffort` | 文字 | 思考档，直接指定。必须是该模型**声明过的**值，写错子代理启动时直接报错 |
| `maxTokens` | 正整数 | 输出上限 |

```yaml
subagents:
  # 1. 只指定思考档。provider/model 不写 → 跟着主会话走
  #    （persona 放在子目录里也行，路径相对工作区根）
  - toolName: code-auditor
    personaFile: .dsh/agents/audit/code-auditor.md
    maxDepth: 3
    agentOptions:
      reasoningEffort: high

  # 2. 只指定模型。provider 和 model 必须成对，思考档不写 → 跟着主会话走
  - toolName: cheap-scanner
    personaFile: .dsh/agents/cheap-scanner.md
    agentOptions:
      provider: deepseek
      model: deepseek-flash

  # 3. 模型和思考档都指定
  - toolName: deep-thinker
    personaFile: .dsh/agents/deep-thinker.md
    agentOptions:
      provider: deepseek
      model: deepseek-v4-pro
      reasoningEffort: max
```

**要点**：

- **每个字段都是直接指定的值**，不是相对主会话的加减。写 `reasoningEffort: high` 就是 `high`——主会话是 `max` 还是 `low` 都一样，也可以比主会话更高
- **没写的字段继承主会话**。所以只写 `reasoningEffort` 时，provider 和 model 都跟着主会话走；只写 `provider`+`model` 时，思考档跟着主会话走
- **`provider` 与 `model` 是一条路由的两半**，必须同时写。只写一半时另一半会从主会话继承，拼出来的组合可能根本不存在：跨 provider 时子代理启动就失败（`pi-ai provider "x" has no configured model "y"`），同一 provider 时则静默跑在你没预期的模型上。**本插件在配置期就拦掉**
- **`reasoningEffort` 的合法值取决于最终生效的模型**。指定了不一样的模型又不写 `reasoningEffort` 时，思考档仍从主会话继承，那个值在新模型上不一定存在——这种情况建议把 `reasoningEffort` 一起写上
- 写了个模型没有的档位，子代理**启动时直接报错**，不是静默忽略。查看某模型声明了哪些档位：在 DSH 的设置界面看模型详情，或翻 profile 的 `cordis.patch.yml` 里该模型的 `reasoningEfforts`
- 配了 `provider` / `model` / `reasoningEffort` 任一项，DSH 会在派发子代理前先做一次路由预检（`llm.resolveCallConfig()`），把不可用的组合拦在调用之前
- **`agentOptions` 里出现未知键、或写成空对象 `{}`，整条子代理条目会被跳过**并给一条 `⚠`，不是只忽略那个键

**改完怎么确认真的生效**：`/project-config` 只能证明配置被读进去了，证明不了子代理真的拿到了这些值。要确认得跑一次子代理，然后看它的会话日志——`~/.dsh/sessions/<工作区>/<子代理会话id>/session.v4.jsonl.zstd` 解压后，找 `type: "request/header"` 的事件，读 `data.header.config` 里的 `provider` / `model` / `reasoningEffort`。

### `toolFilter`

- 不写：子代理可用的项目 MCP 工具范围与主会话相同，但已加载清单不共享
- `allow` 是白名单：**没列出的都没有**。写了 `allow` 却漏掉 `read`，子代理就读不了文件
- `deny` 是黑名单：列出的去掉，其余照常继承。只读角色用 `deny: [write, edit]`，比 `allow` 少漏
- 两个都写时都生效：先按 `allow` 取白名单，再按 `deny` 去黑名单
- 对预设继承的工具，`allow` 里写了 DSH 不认识的名字时，子代理照常派出，但这条继承工具限制会被跳过；诊断日志有 `toolFilter not applied: ...`（见 §1 第 5 条）
- 项目 MCP 业务工具按**完整公开名**过滤，例如 `mcp__github__search_code`。按需模式只给子代理列出它获准使用的工具，不用再把加载器写进 `allow`；`deny` 显式列出 `mcp__github__load_tools` 则禁用这个服务器的加载入口
- 项目子代理自己的工具名（`toolName`）由本插件按「再派」规则管理；预设继承的 `subagent` / `list_subagent_models` 和其他内置工具一样可以用 `toolFilter` 限制

### 子代理再派项目子代理

`toolFilter.allow` 里可以同时写工具名和**下层项目子代理的名字**：工具名交给 `tools.restrict` 裁剪工具池，子代理名交给本插件决定「能不能再派它」。两个条件都要满足：

1. 上层子代理的 `allow` 里写了下层的名字（或不写 `toolFilter`）
2. 下层子代理的 `maxDepth` ≥ 它所在的层数

```yaml
subagents:
  - toolName: planner
    personaFile: .dsh/agents/planner.md
    toolFilter: { allow: [read, grep, glob, code-reviewer] }   # 1. 允许派 code-reviewer
  - toolName: code-reviewer
    personaFile: .dsh/agents/code-reviewer.md
    maxDepth: 2                                              # 2. planner 派出的 code-reviewer 在第 2 层
```

注意 `allow` 同时是工具白名单：上面 planner 的例子写了 `allow`，就只有 `read`、`grep`、`glob` 这三个工具，`pwsh` 会没有。只想限制「能派谁」而工具全都要时，改用 `deny` 列出不想要的下层名字，或者干脆不写 `toolFilter`。

## 4. `commands`：斜杠命令

在输入框发 `/<name>` 时运行工作区里的一个 JS 文件，结果只显示在界面上，**不发给模型**。只在主会话里有，子代理里没有。

```yaml
commands:
  - name: release-notes                  # 必填，/release-notes
    description: 生成发布说明             # 必填，命令列表里显示
    handlerFile: .dsh/commands/release-notes.mjs   # 必填
    input: { hint: '<版本号>' }          # 要带参数就必须写（见下）；attachments: true 允许带附件
```

处理文件按 ES 模块加载（建议用 `.mjs` 扩展名）：

```js
// 导出 default 函数，或命名导出 handler
export default async ({ rawInput, workspaceRoot, agent, attachments, signal }) => {
  const version = rawInput.trim();      // rawInput 是命令名之后的全部文字，含前面的空格
  if (!version) return { kind: 'error', text: '用法：/release-notes <版本号>' };
  return `v${version} 的发布说明……`;    // 返回字符串 = 成功
};
```

- **要接收参数，必须写 `input`**：没写 `input` 的命令只能单独发 `/<name>`；后面带了文字（如 `/release-notes 1.2`），DSH 输入框会把整行当普通消息发给模型，命令不会执行。写了 `input` 后，选中命令或输入 `/<name>` 加空格，输入框会显示 `hint`，接着输入参数再回车
- 返回值：字符串；或 `{ kind: 'success' | 'error', text }`；其他值按 JSON 显示；抛异常显示为错误
- 处理文件改了**不用新开会话**，下次执行时自动重新加载（`settings.yml` 本身改了仍要新开会话）
- 不要和 DSH 自带命令同名，否则在这个会话里会把自带命令遮住

## 5. `mcp`：MCP 服务器

**版本提示：**`toolLoading`、`catalogDescriptionMaxLength` 和官方 HTTP 客户端从 v0.6.0 起可用。v0.5.8 会忽略这两个字段，仍全量提供工具。

每个主会话为配置的每台服务器建立一条连接；**同一主会话下的子代理共用连接，不共用已加载清单**。项目服务器不注册进全局 MCP 管理器，不同主会话可以使用同名服务器。服务器说明仍进入系统提示，资源仍通过 DSH 的 MCP 资源工具读取。

`streamable-http` 由 DSH 官方 `McpClientHost` 管理连接。`stdio` 仍使用 DSH 自带的 MCP SDK，由插件接管子进程的标准错误输出：直接用当前官方客户端启动时，子进程的错误输出会未经插件脱敏就写到宿主。两种传输的工具命名、过滤和按需加载方式相同。

```yaml
mcp:
  - serverName: github                    # 必填，工具名为 mcp__github__<工具>
    transport: stdio                      # 必填：stdio 或 streamable-http
    command: npx                          # stdio 必填
    args: ['-y', '@modelcontextprotocol/server-github']
    env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' }
    cwd: tools                            # 可选，默认工作区根
  - serverName: docs
    transport: streamable-http
    url: http://localhost:3000/mcp        # streamable-http 必填
    headers: { Authorization: 'Bearer ${DOCS_TOKEN}' }
    toolLoading: on-demand                # 工具多时用：不预先发送完整参数定义
    catalogDescriptionMaxLength: 80       # 可选，每条目录摘要的长度上限
```

| 字段 | 说明 |
|---|---|
| `serverName` | 只含 `A-Z a-z 0-9 _ -`，最长 32 |
| `transport` | `stdio` 或 `streamable-http`（不支持单独的旧版 `sse` 传输） |
| `command` / `args` / `env` / `cwd` | 仅 stdio。直接启动程序，不经过 shell；`args` 里的相对路径相对 `cwd` |
| `url` / `headers` | 仅 streamable-http |
| `toolLoading` | `eager`（默认）：提供全部获准工具的定义；`on-demand`：先提供目录和加载器。两种传输都支持 |
| `catalogDescriptionMaxLength` | 整数，至少 `4`，默认 `160`。按需目录中**每个工具的摘要**长度上限，不是整个目录或完整工具定义的上限 |
| `toolCallTimeoutMs` | 每次调用超时，单位毫秒，默认 60000 |
| `failOnStartupError` | 默认 `false`；`true` 时首次连接或工具发现失败即停止该实例，修正后用 `/project-config reload mcp <名字>` 重建 |
| `maxInstructionBytes` | 服务器说明文字的 UTF-8 字节上限（含服务器标题），默认 32768；超过上限会让连接失败，不会截断说明 |
| `reconnect` | 自动重连：`enabled`（默认 true）、`initialDelayMs`（默认 500）、`maxDelayMs`（默认 30000）、`maxAttempts`（默认 10）。间隔从 `initialDelayMs` 起每次翻倍，最长 `maxDelayMs`；连续失败 `maxAttempts` 次后放弃，工具移除。连上后稳定超过 `maxDelayMs`，次数重新计算 |

**按需加载怎么用**

- `on-demand` 延后的是工具的完整参数定义，**不是服务器启动**。会话创建时仍启动 stdio 进程或连接 HTTP 服务器，并获取工具列表。适合工具多、参数长、每次只用少数工具的服务器；工具少且每次都要用时可以保留 `eager`。
- 模型先看到每个获准工具的名字和描述首行摘要。需要使用时，调用 `mcp__<serverName>__load_tools`，参数例如 `{"tools":["search_code","get_file"]}`。照目录里的名字填（特殊字符或超长名字可能已规范化），可一次加载多个。**下一模型步骤**才出现所选工具的完整参数并可调用，不需要用户再发一条消息。
- 父代理加载一个工具，不会替子代理加载，也不会把它加到兄弟代理的工具表里。子代理的目录和可加载范围都由它自己的 `toolFilter` 决定；没有获准工具、或显式禁止加载器时，不显示该加载器及目录。
- 服务器在同一连接中刷新工具列表时，已选的同名工具只要仍存在且获准，就继续可用。手动重建服务器实例时，该服务器已选的工具要重新加载。
- 按需模式保留 `load_tools` 给加载器。如果服务器自己提供同名工具，会告警且不在按需目录里提供它。要调用服务器自己的 `load_tools`，改用 `eager`。
- 比较首轮开销请开两个新会话，使用同一个预设、模型和相同输入。`reload` 能改变当前工具表，但不会删除已经写入会话历史的内容；旧会话不是冷启动对照。

**凭据怎么传（重要）**

**不要把 token 明文写进 `settings.yml`**，它会被提交到 git。两种方式任选：

1. **明文写在 `settings.local.yml`**（推荐个人使用）：在 `settings.local.yml` 里写一条同名的完整条目，覆盖 `settings.yml` 里的那条（见 §8）。别忘了把它加进 `.gitignore`

   ```yaml
   # .dsh/settings.yml（提交）
   mcp:
     - serverName: docs
       transport: streamable-http
       url: https://docs.example.com/mcp
       toolLoading: on-demand
   ```

   ```yaml
   # .dsh/settings.local.yml（不提交）
   mcp:
     - serverName: docs
       transport: streamable-http
       url: https://docs.example.com/mcp
       toolLoading: on-demand             # local 整条覆盖；这里不写就会回到 eager
       headers: { Authorization: 'Bearer <你的 token>' }
   ```

2. **`${VAR}` 从环境变量取值**（适合 CI 或共享机器）：`env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' }`
   - `${VAR}` 在 `command`、`args`、`env`、`url`、`headers` 里都可用（两个文件里都行）；变量不存在时，这个服务器跳过，`/project-config` 写明缺哪个变量
   - 改了系统环境变量要重启 DSH 才能读到

另外：

- DSH 启动子进程时会去掉名字含 `KEY`、`TOKEN`、`SECRET`、`PASSWORD` 的环境变量。所以即使你本机设了 `GITHUB_TOKEN`，stdio 的 MCP 服务器默认也拿不到，要在 `env` 里显式写出来
- 项目配置继续使用 `${VAR}` 和明文 HTTP 请求头，不提供全局管理器的 OAuth 或 `${credential:…}` 配置入口。写 `/project-config`、告警和插件诊断日志前，插件会对 MCP 错误中识别出的 `url`、`headers`、`env` 值脱敏；业务工具成功返回的内容不属于诊断日志。

**状态、重载与释放**

- `/project-config` 只读最近的连接状态，查看时不额外发送 `ping`。正常连接的按需服务器会标出加载模式，默认 `eager` 保持原来的状态文字。数量是服务器发现的工具数，不是当前代理已加载的数量。
- **HTTP** 显示官方客户端报告的状态，没有插件定时探测，也不显示旧的「无响应」预警。服务器静默卡住时，可能要等实际调用超时或传输层报告断开才能发现；「已连接」不保证服务器此刻能响应。
- **stdio** 保留后台 `ping`：连续三次无回应会标记「无响应」，不因此断开连接或移除工具。忙于长任务和卡死都可能不回应，应先确认任务状态，再决定是否重载。
- `/project-config reload mcp <名字>` 重读配置并重建指定服务器。其他已挂载的服务器不重连，它们的已加载清单也不重置。删掉服务器后用 `/project-config reload mcp`，让**全部项目 MCP** 按当前配置重新挂载。
- 替换前先释放旧实例；如果无法确认旧连接关闭或清理失败，不在同一主会话启动替代连接。等进行中的长任务结束再重载：断开会中断调用，不代表服务端已撤销操作。
- 主会话及其 MCP 挂载释放、插件卸载或 DSH 退出时，对应连接随之清理。关掉会话标签或归档不等于释放主会话；按需模式也不会减少不同主会话各自持有的连接。

## 6. `hooks`

键是事件名，值是一组 hook；主会话和子代理里都生效。

```yaml
hooks:
  tools/pre-execute:
    - matcher: pwsh|bash                  # 可选，见下
      command: node .dsh/hooks/guard.mjs  # 必填，在工作区根执行
      timeout: 30                         # 可选，秒，默认 600
  tools/post-execute:
    - matcher: read
      command: node .dsh/hooks/note.mjs
```

### 事件

| 事件 | 时机 | matcher 匹配 | 能做什么 |
|---|---|---|---|
| `tools/pre-execute` | 工具执行前 | 工具名 | 拦截（原因给模型）；`ask` 转交 DSH 审批 |
| `tools/post-execute` | 工具执行后 | 工具名 | 拦下结果（原因作为反馈给模型）；附加上下文到结果后 |
| `agent/pre-step` | 用户发消息后、调用模型前 | — | 拒绝这条消息；附加上下文 |
| `agent/turn-stopping` | 模型准备结束本轮时 | — | 拦截 = 不结束，把原因作为新消息让模型继续 |
| `agent/created` | 会话创建 | `startup` / `resume` | 附加上下文到会话 |
| `agent/disposed` | 会话关闭 | — | 只通知 |
| `subagent/start`、`subagent/end` | 子代理开始 / 结束 | — | 只通知，后台运行 |

- 标「—」的事件**不要写 `matcher`**，写了就永远匹配不上
- `agent/turn-stopping` 拦截会让模型继续工作，hook 里要有结束条件，否则会一直循环
- `agent/created` 在会话创建时运行，此时 MCP 服务器可能还没连上
- 从 Claude Code 迁移：`PreToolUse` → `tools/pre-execute`，`PostToolUse` → `tools/post-execute`，`UserPromptSubmit` → `agent/pre-step`，`Stop` → `agent/turn-stopping`，`SessionStart` → `agent/created`，`SessionEnd` → `agent/disposed`，`SubagentStart` / `SubagentStop` → `subagent/start` / `subagent/end`

### matcher

- 省略、空串或 `*`：匹配全部
- 只含字母、数字、`_`、`|`：按字面量匹配，`|` 分隔多个，必须完全相等（`read` 不匹配 `read_image`）
- 其他写法按正则匹配（不加锚点，`^read$` 才是精确匹配）；正则写错这条 hook 跳过
- 匹配的是 DSH 工具名：Windows 上执行命令的工具是 `pwsh`，不是 `Bash`；MCP 工具是 `mcp__<服务器>__<工具>`

### 输入

stdin 收到一行 JSON：

| 字段 | 出现于 |
|---|---|
| `event`、`session_id`、`cwd`、`workspace_root` | 全部 |
| `tool_name`、`tool_input`、`tool_use_id` | `tools/*` |
| `tool_response`（结果的文字部分） | `tools/post-execute` |
| `prompt` | `agent/pre-step` |
| `source` | `agent/created` |
| `agent_id`、`provider`（`subagent/end` 另有 `stop_reason`） | `subagent/*` |

环境变量额外有 `DSH_PROJECT_DIR`（工作区根）。和 MCP 一样，名字含 `KEY`/`TOKEN`/`SECRET`/`PASSWORD` 的环境变量不会传给 hook。

### 输出

- **退出码 0**：放行。stdout 若是 JSON，可以带：
  - `{"hookSpecificOutput": {"permissionDecision": "deny" | "ask" | "allow", "permissionDecisionReason": "原因"}}`
  - `{"hookSpecificOutput": {"additionalContext": "附加给模型的文字"}}`
  - `{"decision": "block", "reason": "原因"}`（等同 deny）
- **退出码 2**：拦截，stderr 作为原因给模型
- **其他退出码**：hook 失败，不拦截，操作照常；记在日志里，`/project-config` 显示失败次数
- 同一事件匹配多个 hook 时按顺序全部执行，取最严的结果（deny > ask > allow），附加上下文全部保留
- `continue: false`、`updatedInput`（改写工具参数）不生效

示例（拦截含 `rm -rf` 的命令）：

```js
// .dsh/hooks/guard.mjs
let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  const input = JSON.parse(s);
  if (JSON.stringify(input.tool_input ?? {}).includes('rm -rf')) {
    process.stderr.write('禁止 rm -rf');
    process.exit(2);
  }
});
```

### 执行环境

- 命令由 DSH 的 shell 执行：Windows 上是 PowerShell，macOS / Linux 上是 bash。工作目录是工作区根
- Windows 上带引号的程序路径前要加 `&`：`& "C:/Program Files/nodejs/node.exe" .dsh/hooks/guard.mjs`
- hook 受当前会话的沙箱限制：会话是只读模式时，hook 也写不了文件

## 7. `/project-config reload`：当前会话立刻生效

改了配置不用新开会话。`reload` 会**重读** `settings.yml` 和 `settings.local.yml`，把读到的内容重新挂到当前会话上：

| 命令 | 重挂什么 | 说明 |
|---|---|---|
| `/project-config reload` | 全部四类 | 读配置 → 释放整个会话挂载 → 重挂。MCP 全部重连 |
| `/project-config reload subagents` | 子代理工具 | 加/删/改 `subagents` 条目、改 `agentOptions`、改 persona 文件内容 |
| `/project-config reload commands` | 斜杠命令 | 命令的 `handlerFile` 本来每次执行都会重新 import，这条主要管增删命令 |
| `/project-config reload mcp` | 全部 MCP 服务器 | 断开重连，重读 url/token/env 等 |
| `/project-config reload mcp <名字>` | 一个 MCP 服务器 | 其余服务器不受影响，也从新配置读 |
| `/project-config reload hooks` | hooks | 事件、matcher、command 都重挂 |

**只挂一类时，别的类改了配置不会跟着生效**。命令返回里会提示 `另有改动没有重挂: commands` 这类信息，要哪类生效就 reload 哪类，或者不带参数全量。

返回示例：

```
reload 完成：
subagents 9
commands 0
mcp 3
hooks 1
```

单项（列出这一类现在挂着什么，一行一条）：

```
subagents 已重挂（9 项）：
code-reviewer
doc-writer
…
MCP life：✓ 已连接 — 1 个工具
```

失败会逐条列出来，不会静默：

```
reload 部分失败：
mcp: 连接超时
```

**为什么要一行一条**：DSH 的对话界面（`dsh-client-ui-chat` 的 `GenericCommandCard`）只在文本**含换行**时才给「展开」；单行结果会被强行压成一行加省略号，永远展不开。所以本命令的所有输出都保持多行。


### 限制与风险

1. **无参数 reload 会重建全部项目 MCP，正在进行中的调用会被中断**。长任务期间别执行；只改了一台服务器时，可带名字只重建那一台
2. **hooks 计数归零**：`/project-config` 里「已运行 N 次 / 失败 N 次」统计的是当前挂着的 hooks，重挂后从头算
3. **正在跑的子代理会被迁移**：它们的 MCP 工具和 hooks 换到新挂载；重建的服务器如果是按需模式，需要重新加载所选工具。已经能派生的嵌套子代理清单（`toolFilter` + `maxDepth` 决定的那些）保持 reload 前的样子，新派生的才用新配置
4. **删掉服务器后用 `/project-config reload mcp`**：带名字的命令用于重建配置中仍存在的那一台，不用于删除已移出的条目
5. **子代理工具重挂后旧引用失效**：若某次调用正持有 reload 前的工具句柄，拿到的是过期定义
6. **`reload subagents` 不重读子代理会话**：已经在跑的嵌套子代理会话继续用它自己的挂载

## 8. `settings.local.yml`：个人配置
和 `settings.yml` 放在同一个目录（`.dsh/`），放只属于你自己的配置：MCP 凭据、个人的 hooks、自己才用的子代理。**要把它加进 `.gitignore`**（插件不检查它有没有被 git 跟踪）：

```gitignore
.dsh/settings.local.yml
```

- **只有 `settings.yml` 存在时才读取**（`settings.yml` 可以是空文件）。只有 `settings.local.yml` 时什么都不加载
- 写法和 `settings.yml` 完全一样：同样的四个顶层字段、字段规则、路径规则（相对工作区根）、`${VAR}`、1MB 上限
- 字段规则、路径规则、1MB 上限都和 `settings.yml` 一样
- `.dsh` 是链接时，从链接目标里读

### 合并规则

两个文件各自校验，再合并：

| 字段 | 按什么匹配 | 规则 |
|---|---|---|
| `subagents` | `toolName` | 同名：local 的整条替换 shared 的，位置不变；新名字：加在末尾 |
| `commands` | `name` | 同上 |
| `mcp` | `serverName` | 同上 |
| `hooks` | 事件名 | 同一事件：shared 的 hook 在前，local 的接在后面（不覆盖） |

- **整条替换，不合并字段**：local 里写了 `- serverName: docs`，就要写全 `transport`、`url`、`headers`，shared 那条的字段一个都不会留下
- local 里某条写错，只跳过这一条，shared 里的同名条目照常生效
- local 文件 YAML 写坏了（或顶层不是映射、超过 1MB）：整份 local 忽略，shared 照常生效，`/project-config` 给一条 `⚠`

### `enabled: false`：去掉 shared 里的条目

不想用 shared 里的某个子代理、命令或 MCP 服务器时，在 local 里写同名条目加 `enabled: false`，其他字段不用写：

```yaml
# .dsh/settings.local.yml
mcp:
  - serverName: github
    enabled: false
```

- 只在 `settings.local.yml` 里有效。写在 `settings.yml` 里会给 `⚠` 并被忽略，条目照常加载
- shared 里没有同名条目时给 `⚠`
- hooks 没有 `enabled`

### 在 `/project-config` 里

- 「配置文件」一行列出两个文件
- 来自 local 的条目名字后面标 `(local)`，覆盖了 shared 的标 `(local 覆盖)`；hooks 标出其中几个来自 local，如 `tools/pre-execute ×3（local 1）`
- 被 `enabled: false` 去掉的列在「已移除」一行
- 告警前面写明来自哪个文件：`settings.local.yml：mcp[0] (docs)：……`

## 9. 从 Claude Code 迁移

本插件只读 `.dsh/settings.yml`，不读 `.claude/` 下的任何配置，需要手动搬：

| Claude Code | 这里 |
|---|---|
| `.claude/agents/<名字>.md` | `subagents` 条目，`personaFile` 指向原文件即可（frontmatter 会被去掉）；frontmatter 的 `tools` 写成 `toolFilter.allow`、`disallowedTools` 写成 `toolFilter.deny`，并换成 DSH 工具名。`tools` 省略（=继承全部）时这里也省略 `toolFilter` |
| `.claude/commands/*.md`（提示词模板） | 不支持。这里的命令运行 JS，结果不发给模型；提示词模板可以改成 skill |
| `.claude/settings.json` 的 `hooks` | `hooks`，事件名按 §6 换；matcher 里的 `Bash` 换成 `pwsh` / `bash`，`Read` 换成 `read` 等 |
| `.mcp.json` 的 `mcpServers` | `mcp` 列表：键名变成 `serverName`，`type` 变成 `transport`（`http` → `streamable-http`）。不含凭据、要提交的放 `settings.yml` |
| 被 gitignore、含 token 的 `.mcp.json` | `settings.local.yml` 的 `mcp`（凭据可以明文写，见 §8） |
| `.claude/settings.local.json` | `settings.local.yml`（同样的合并思路，规则见 §8） |
| `CLAUDE.md` | 原样可用（DSH 读 `AGENTS.md` 和 `CLAUDE.md`） |

### 工具名对照（`tools` / `disallowedTools` → `toolFilter`）

Claude Code 用大写开头的工具名，这里一律用小写 DSH 名：

| Claude Code | 这里 | 备注 |
|---|---|---|
| `Read` | `read` | |
| `Write` | `write` | |
| `Edit` / `MultiEdit` | `edit` | |
| `Glob` | `glob` | |
| `Grep` | `grep` | |
| `Bash` | `pwsh`（Windows）/ `bash`（macOS、Linux） | 平台不同名字不同 |
| `WebFetch` | `web_fetch` | |
| `WebSearch` | `web_search` | |
| `TodoWrite` | `todo_write` | |
| `Task` / `Agent` | 不写 | 子代理派发由本插件的「再派」规则管（§3） |
| `mcp__<server>__<tool>` | 同名 | 服务器名按 §5 的 `serverName` |

三个换算示例：

```yaml
# CC: tools: Read, Grep, Glob          （只读）
subagents:
  - toolName: explorer
    personaFile: .dsh/agents/explorer.md
    toolFilter: { allow: [read, grep, glob] }

# CC: disallowedTools: Write, Edit     （其余全部继承）
subagents:
  - toolName: reviewer
    personaFile: .dsh/agents/reviewer.md
    toolFilter: { deny: [write, edit] }

# CC: 不写 tools                        （继承全部，什么都不用写）
subagents:
  - toolName: helper
    personaFile: .dsh/agents/helper.md
```

**推荐用 `deny`**：`allow` 是白名单，DSH 以后新增的工具它拿不到；`deny` 只去掉不想要的，其余自动跟上。
另外写成 `allow` 时若漏掉 `read`，子代理就读不了文件——这类问题只会在运行时报「没有工具」，不会在加载时报错。

### frontmatter 里不生效的字段

persona 文件的 frontmatter 只用来提供 `description`（省略配置里的 `description` 时用它）。
其余字段**都不读**，要自己换算：

| frontmatter | 在这里怎么办 |
|---|---|
| `tools` / `disallowedTools` | 换成 `toolFilter`，见上 |
| `model` | 不生效。子代理默认跟随主会话的模型；要指定用 `agentOptions.model`（与 `agentOptions.provider` 一起写） |
| `permissionMode` | 不生效。权限由会话的权限预设决定 |
| `skills` | 不生效。skill 放 `.dsh/skills/<名字>/SKILL.md`，DSH 自己读 |
| `mcpServers` | 不生效。服务器写在 `settings.yml` 的 `mcp` 里，对该工作区所有子代理生效 |
| `hooks` | 不生效。hooks 写在 `settings.yml` 的 `hooks` 里，是工作区级的 |

## 10. 排查

| 现象 | 看哪里 |
|---|---|
| 子代理、命令、MCP 都没出现 | `/project-config`：是否读到了 `settings.yml`、工作区根是不是你以为的那个目录 |
| `settings.local.yml` 没生效 | 有没有 `settings.yml`（可以是空的）；`/project-config` 的「配置文件」一行有没有列出它；有没有「整份文件已忽略」的 `⚠` |
| local 覆盖后 MCP 又全量加载 | local 同名服务器整条替换，不合并字段。把 `toolLoading: on-demand` 和要保留的其他字段写在 local 那条，再 `/project-config reload mcp <名字>`，检查状态中的按需标记 |
| 子代理启动失败 | 看会话里的报错；`toolFilter` 写了不存在的名字不会单独导致启动失败，区别见 §3「`toolFilter`」 |
| 子代理没有某个工具，或没有 persona | 工具：`deny` 去掉了 / `allow` 没列；persona：`personaFile` 读到了没有（`/project-config`） |
| 子代理里没有某个 MCP 工具 | 先看该代理的按需目录：有名字但尚无参数定义是正常的，加载后下一步可用。目录也没有则检查该代理 `allow` / `deny` 的完整公开名，以及是否禁了加载器 |
| 子代理派不出下层子代理 | §3「子代理再派项目子代理」两个条件 |
| `agentOptions` 那条被跳过 | 未知键、空对象 `{}`、`provider`/`model` 只写一个、`maxTokens` 不是正整数——`/project-config` 的 `⚠` 会写明是哪一条 |
| 子代理启动时报 `does not support reasoning effort "x"` | `agentOptions.reasoningEffort` 写了该模型没声明的档位。改模型支持的值，或去掉这一项 |
| 子代理启动时报 `has no configured model` | `agentOptions` 里的 `provider`/`model` 组合不存在。确认那个 provider 下确实有这个模型 |
| 配了 `agentOptions` 但看起来没生效 | `/project-config` 只能证明配置读进去了。要确认得跑一次子代理，解压它的会话日志看 `request/header` 里的 `data.header.config.reasoningEffort`（§3「agentOptions」） |
| 警告里出现「未知字段 backgroundMode」 | v0.4.0 起该字段已删除（DSH 不再支持前台/后台切换）。从配置里删掉这一行即可，条目本来就在正常加载 |
| MCP「跳过」或条目有 `⚠` | 看告警给出的字段，检查所需环境变量、`cwd`、重连策略和加载模式等。改对配置后 `/project-config reload mcp`；改了系统环境变量需重启 DSH |
| MCP「连接失败」「重试中」 | 看后面的原因；stdio 先在终端里用同样的 `command` / `args` 跑一下。修好后 `/project-config reload mcp <名字>` |
| MCP 工具重名或看不到服务端自己的 `load_tools` | 同一项目配置不要重复 `serverName`。若服务端有业务工具叫 `load_tools`，使用 `eager` 才能直接调用它 |
| HTTP 显示已连接但调用超时，或 stdio 提示「无响应」 | HTTP 没有插件定时探测；stdio 的提示只表示连续三次后台检查没有回应。确认服务器是否卡住或正执行长任务；必要时 `/project-config reload mcp <名字>`，会中断正在跑的调用 |
| stdio 子进程很多 | 不同主会话分别建立连接；切换 `on-demand` 不会延迟启动或合并进程（§5「状态、重载与释放」） |
| hook 不触发 | 事件名、matcher 写法；标「—」的事件不能写 matcher |
| hook 应拦截却没拦 | 退出码必须正好是 2；或 JSON 写在 stdout 且退出码为 0 |

诊断日志：`%TEMP%\dsh-project-config.log`（macOS / Linux 为系统临时目录下同名文件），超过 1MB 轮转。
