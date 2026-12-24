// User-facing strings, one language at a time (see locale.js).
// Messages are L(zh, en) values rendered when shown, so /project-config
// follows a language change. Anything interpolated may itself be an L value,
// so composed messages use the lazy `T` template.
//
// The other DSH languages live in text.locales.ts and are passed as L's third
// argument; a key with no entry there falls back to English.
import { L, T, type Text } from './locale.js';
import { X } from './text.locales.js';

export { L };

export const TEXT = {
  // /project-config
  commandDescription: L('查看本会话加载的项目配置；reload 重挂已加载的内容', 'Show the project settings loaded for this session; reload re-mounts them', X.commandDescription),
  // One command per line: the transcript's GenericCommandCard only offers the
  // expander when the text contains a newline, and forces a one-line result into
  // a single `nowrap` row with an ellipsis (dsh-client-ui-chat GenericCommandCard).
  commandUsage: L(
    [
      '用法：',
      '/project-config 查看状态',
      '/project-config reload 全部重挂',
      '/project-config reload subagents|commands|hooks 只重挂一类',
      '/project-config reload mcp 重连全部 MCP 服务器',
      '/project-config reload mcp <名字> 只重连指定的服务器',
    ].join('\n'),
    [
      'Usage:',
      '/project-config shows the status',
      '/project-config reload re-mounts everything',
      '/project-config reload subagents|commands|hooks re-mounts one section',
      '/project-config reload mcp reconnects every MCP server',
      '/project-config reload mcp <name> reconnects that one server',
    ].join('\n'),
    X.commandUsage,
  ),
  // The four words `/project-config reload` accepts. They are the section names
  // the status report already shows, so they stay untranslated in every message.
  // Also used for an argument that is not `reload` at all (`… reconnect`).
  unknownArg: (arg: string) => L(
    T`不认识的参数 ${arg}`,
    T`Unknown argument ${arg}`,
    X.unknownArg(arg),
  ),
  reloadUnknownPart: (arg: string) => L(
    T`不认识的重挂范围 ${arg}\n只能写 subagents、commands、mcp（可再跟一个服务器名）或 hooks`,
    T`Unknown reload scope ${arg}\nUse subagents, commands, mcp (optionally with one server name) or hooks`,
    X.reloadUnknownPart(arg),
  ),
  // One section per line, for the same reason as `commandUsage`: a one-line
  // result cannot be expanded in the transcript.
  reloadDone: (c: { subagents: number; commands: number; mcp: number; hooks: number }) => L(
    ['reload 完成：', `subagents ${c.subagents}`, `commands ${c.commands}`, `mcp ${c.mcp}`, `hooks ${c.hooks}`].join('\n'),
    ['reload done:', `subagents ${c.subagents}`, `commands ${c.commands}`, `mcp ${c.mcp}`, `hooks ${c.hooks}`].join('\n'),
    X.reloadDone(c),
  ),
  // The failures follow on their own lines; the heading stands alone.
  // Every one of these ends with a newline so the assembled result stays
  // multi-line: the transcript offers the expander only for text containing one.
  reloadPartial: (detail: unknown) => L(T`reload 部分失败：${detail}\n`, T`reload partly failed: ${detail}\n`, X.reloadPartial(detail)),
  // `count` is how many entries follow on the next lines.
  reloadPartDone: (part: unknown, count: unknown) =>
    L(T`${part} 已重挂（${count} 项）：\n`, T`${part} re-mounted (${count}):\n`, X.reloadPartDone(part, count)),
  reloadPartFailed: (part: unknown) =>
    L(T`${part} 重挂失败：\n`, T`${part} failed to re-mount:\n`, X.reloadPartFailed(part)),
  reloadStale: (list: string) => L(
    T`另有改动没有重挂：${list}\n要用 /project-config reload 全量重挂才会生效`,
    T`Also changed but not re-mounted: ${list}\nrun /project-config reload to pick them up`,
    X.reloadStale(list),
  ),
  reloadSettingsGone: L(
    '工作区已经没有 .dsh/settings.yml，本会话不再加载项目配置',
    'The workspace no longer has .dsh/settings.yml; this session no longer loads project settings',
    X.reloadSettingsGone,
  ),
  reloadMcpUnknown: (name: string, list: string) =>
    L(
      T`配置里没有名为 ${name} 的 MCP 服务器（现在有：${list || '—'}）`,
      T`No MCP server named ${name} in the settings (now: ${list || '—'})`,
      X.reloadMcpUnknown(name, list),
    ),
  noSettings: L('此会话没有加载项目配置（工作区没有 .dsh/settings.yml）', 'No project settings loaded for this session (no .dsh/settings.yml in the workspace)', X.noSettings),
  subagentSession: (name: string) => L(name ? T`子代理会话（沿用主会话的配置）：${name}` : '子代理会话（沿用主会话的配置）', name ? T`Subagent session (uses its root session's settings): ${name}` : "Subagent session (uses its root session's settings)", X.subagentSession(name)),
  workspace: (r: string) => L(T`工作区：${r}`, T`Workspace: ${r}`, X.workspace(r)),
  settingsFile: (f: string) => L(T`配置文件：${f}`, T`Settings: ${f}`, X.settingsFile(f)),
  // marks after an entry name: added by / replaced by settings.local.yml
  fromLocal: L('(local)', '(local)', X.fromLocal),
  overriddenByLocal: L('(local 覆盖)', '(local override)', X.overriddenByLocal),
  hooksLocal: (n: number) => L(`（local ${n}）`, ` (local ${n})`, X.hooksLocal(n)),
  kind: {
    subagents: L('子代理', 'subagent', X.kindSubagents),
    commands: L('命令', 'command', X.kindCommands),
    mcp: L('MCP', 'MCP', X.kindMcp),
  },
  removed: (list: string) => L(T`已移除（local enabled: false）：${list}`, T`Removed (local enabled: false): ${list}`, X.removed(list)),
  subagents: (list: string) => L(T`子代理：${list}`, T`Subagents: ${list}`, X.subagents(list)),
  commands: (list: string, rootOnly: unknown) => L(T`命令：${list}${rootOnly ? '（只在主会话）' : ''}`, T`Commands: ${list}${rootOnly ? ' (root session only)' : ''}`, X.commands(list, rootOnly)),
  mcp: (list: string) => L(T`MCP：${list}`, T`MCP: ${list}`, X.mcp(list)),
  mcpServer: (name: Text | string, state: Text | string, detail: unknown) => L(
    detail ? T`MCP ${name}：${state} — ${detail}` : T`MCP ${name}：${state}`,
    detail ? T`MCP ${name}: ${state} — ${detail}` : T`MCP ${name}: ${state}`,
    X.mcpServer(name, state, detail),
  ),
  hooks: (list: Text | string, stats: { runs: number; failures: number }) => L(
    T`Hooks：${list}（已运行 ${stats.runs} 次，失败 ${stats.failures} 次）`,
    T`Hooks: ${list} (runs ${stats.runs}, failures ${stats.failures})`,
    X.hooks(list, stats),
  ),
  log: (f: string) => L(T`日志：${f}`, T`Log: ${f}`, X.log(f)),
  mcpState: {
    connecting: L('连接中', 'connecting', X.mcpConnecting),
    connected: L('✓ 已连接', '✓ connected', X.mcpConnected),
    unresponsive: L('⚠ 无响应', '⚠ unresponsive', X.mcpUnresponsiveState),
    failed: L('✗ 连接失败', '✗ failed', X.mcpFailed),
    retrying: L('✗ 连接失败，重试中', '✗ failed, retrying', X.mcpRetrying),
    stopped: L('— 已停止', '— stopped', X.mcpStopped),
    reconnecting: L('⟳ 连接断开，重连中', '⟳ disconnected, reconnecting', X.mcpReconnecting),
    skipped: L('— 跳过', '— skipped', X.mcpSkipped),
  },
  // A connected server that stopped answering: the tools are still listed.
  mcpUnresponsive: L(
    '连续 3 次检测没有回应，工具仍在（可以用 /project-config reload mcp 重连）',
    'no reply to 3 health checks; tools kept (use /project-config reload mcp to restart it)',
    X.mcpUnresponsive,
  ),
  tools: (n: number) => L(`${n} 个工具`, `${n} ${n === 1 ? 'tool' : 'tools'}`, X.tools(n)),
  onDemandTools: (n: number) => L(`按需加载；发现 ${n} 个工具`, `on-demand; ${n} ${n === 1 ? 'tool' : 'tools'} discovered`, X.onDemandTools(n)),
  mcpCloseUnconfirmed: L('旧连接未确认清理完毕，未启动替代连接；请重启宿主', 'Previous connection cleanup is unconfirmed; no replacement was started. Restart the Host.', X.mcpCloseUnconfirmed),
  // cause comes from the MCP client (English, already redacted)
  mcpRetry: (cause: string | undefined, a: { n: number; max: number }) => L(
    cause ? `${cause}（第 ${a.n}/${a.max} 次重试）` : `第 ${a.n}/${a.max} 次重试`,
    cause ? `${cause} (retry ${a.n}/${a.max})` : `retry ${a.n}/${a.max}`,
    X.mcpRetry(cause, a),
  ),

  // path checks
  notFound: (rel: string) => L(`路径不存在：${rel}`, `Path not found: ${rel}`, X.notFound(rel)),
  wrongType: (rel: string) => L(`路径类型不符：${rel}`, `Wrong path type: ${rel}`, X.wrongType(rel)),
  tooLarge: (rel: string) => L(`文件过大：${rel}`, `File too large: ${rel}`, X.tooLarge(rel)),

  // settings.yml
  // Prefix for messages about one file: `settings.local.yml：…`.
  inFile: (name: string, m: unknown) => L(T`${name}：${m}`, T`${name}: ${m}`, X.inFile(name, m)),
  // YAML errors give only the position: the offending line may hold a token.
  yamlError: (at: { line: number; col: number } | undefined) => L(
    at ? `YAML 解析失败（第 ${at.line} 行第 ${at.col} 列）` : 'YAML 解析失败',
    at ? `YAML parse error at line ${at.line}, column ${at.col}` : 'YAML parse error',
    X.yamlError(at),
  ),
  notMapping: L('顶层必须是映射', 'must be a mapping at the top level', X.notMapping),
  tooBig: L('超过 1MB', 'exceeds 1MB', X.tooBig),
  readFailed: L('读取失败', 'could not be read', X.readFailed),
  localIgnored: (m: unknown) => L(T`${m}，整份文件已忽略`, T`${m}; the whole file is ignored`, X.localIgnored(m)),
  enabledShared: (where: string) => L(`${where}：enabled 只能写在 settings.local.yml 里，已忽略`, `${where}: enabled only works in settings.local.yml; ignored`, X.enabledShared(where)),
  nothingToRemove: (where: string) => L(`${where}：settings.yml 里没有同名条目，enabled: false 无效`, `${where}: no entry of that name in settings.yml; enabled: false has no effect`, X.nothingToRemove(where)),
  skillsRemoved: L('skills：已不再支持，请把 skill 放到 .dsh/skills/<名字>/SKILL.md', 'skills: no longer supported; put skills in .dsh/skills/<name>/SKILL.md', X.skillsRemoved),
  unknownTop: (k: string) => L(`未知的顶层字段 "${k}"，已忽略`, `unknown top-level field "${k}" ignored`, X.unknownTop(k)),
  unknownField: (where: string, k: string) => L(`${where}：未知字段 "${k}"，已忽略`, `${where}: unknown field "${k}" ignored`, X.unknownField(where, k)),
  notList: (f: string) => L(`${f}：必须是列表，已忽略`, `${f}: must be a list; ignored`, X.notList(f)),
  notMappingEntry: (where: string) => L(`${where}：必须是映射，已跳过`, `${where}: must be a mapping; skipped`, X.notMappingEntry(where)),
  skipped: (where: string, zh: string, en: string) => L(`${where}：${zh}，已跳过`, `${where}: ${en}; skipped`, X.skipped(where, zh, en)),
  hooksNotMapping: L('hooks：必须是以事件名为键的映射，已忽略', 'hooks: must be a mapping of event names; ignored', X.hooksNotMapping),
  unknownEvent: (e: string, list: string) => L(`hooks：未知事件 "${e}"，已忽略（支持：${list}）`, `hooks: unknown event "${e}" ignored (supported: ${list})`, X.unknownEvent(e, list)),
  invalidMatcher: (where: string, m: string) => L(`${where}：matcher 不是合法的正则（${m}），已跳过`, `${where}: ${m}; skipped`, X.invalidMatcher(where, m)),

  // composed with messages raised while resolving MCP servers and subagents
  envMissing: (names: string) => L(`环境变量未设置：${names}`, `environment variable not set: ${names}`, X.envMissing(names)),
  cwdProblem: (m: unknown) => L(T`cwd：${m}`, T`cwd: ${m}`, X.cwdProblem(m)),
  subagentProblem: (name: string, m: unknown) => L(T`子代理 ${name}：${m}`, T`subagent ${name}: ${m}`, X.subagentProblem(name, m)),
  commandProblem: (name: string, m: unknown) => L(T`命令 /${name}：${m}`, T`command /${name}: ${m}`, X.commandProblem(name, m)),
};
