// One server instance per root session. Keep discovered definitions private;
// the root and each child publish their own filtered, independently loaded view.
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Text } from '../locale.js'
import { expandVars, type McpSpec, type ToolFilter } from '../settings.js'
import { TEXT } from '../text.js'
import { McpConnection, type ServerConfig } from './mcp-connection.js'
import { DEFAULT_HEALTH_CHECK_MS, StdioConnection } from './mcp-stdio.js'
import { McpView, type ServerTools } from './mcp-view.js'

export interface HubLog {
  info(message: string): void
  warn(message: string): void
}

export type CheckTarget = (
  root: string,
  rel: string,
  opts?: { type?: 'file' | 'directory'; maxBytes?: number },
) => Promise<{ ok: true; realPath: string } | { ok: false; code: string; message: Text }>

export type ResolvedServer = { config: ServerConfig } | { error: Text }
export interface McpServerSummary {
  name: string
  status: string
  detail: string | Text | undefined
}

type Disposable = { dispose(): unknown }
type ResolveEntry = (entry: McpSpec) => Promise<ResolvedServer>
interface ServerRecord extends ServerTools {
  tools: Map<string, ToolDefinition>
  reservedNames?: Set<string>
  context: Disposable[]
  connection?: McpConnection | StdioConnection
  skipped?: string | Text
  retired?: boolean
  closing?: Promise<void>
}

// Scope-local, not workspace-global: two open sessions can use the same name.
// A replacement hub (including a full configuration reload) cannot forget an
// unconfirmed close, or race a previous hub still closing that session's server.
const reservations = new WeakMap<object, Set<string>>()

/** Header/env values and their components, including URL credentials and query values. */
export function secretsOf(config: ServerConfig): string[] {
  const out = new Set<string>()
  const add = (value: string): void => { if (value.length >= 4) out.add(value) }
  const schemes = new Set(['bearer', 'basic', 'token', 'digest'])
  for (const value of [...Object.values(config.headers ?? {}), ...Object.values(config.env ?? {})]) {
    add(value)
    for (const part of value.split(/\s+/)) if (!schemes.has(part.toLowerCase())) add(part)
  }
  if (config.url !== undefined) {
    add(config.url)
    try {
      const url = new URL(config.url)
      for (const value of [url.href, url.origin + url.pathname, url.host, url.hostname,
        decodeURIComponent(url.username), decodeURIComponent(url.password), ...url.searchParams.values()]) add(value)
    } catch { /* malformed URL: the whole string is still masked */ }
  }
  return [...out].sort((a, b) => b.length - a.length)
}

export function redact(text: unknown, secrets: readonly string[]): string {
  let result = String(text)
  for (const secret of secrets) result = result.split(secret).join('***')
  return result
}

/** Resolve the existing project syntax before constructing either transport. */
export async function resolveServerConfig(
  entry: McpSpec, root: string, checkTarget: CheckTarget,
  env: Record<string, string | undefined> = process.env,
): Promise<ResolvedServer> {
  const missing = new Set<string>()
  const exp = (s: unknown): string => {
    const r = expandVars(s as string, env)
    if ('missing' in r) {
      r.missing.forEach((m) => missing.add(m))
      return ''
    }
    return r.value
  }
  const cfg: ServerConfig = { serverName: entry.serverName, transport: entry.transport }
  for (const key of ['toolCallTimeoutMs', 'failOnStartupError', 'maxInstructionBytes', 'reconnect'] as const) {
    if (entry[key] !== undefined) (cfg as unknown as Record<string, unknown>)[key] = entry[key]
  }
  if (entry.transport === 'stdio') {
    cfg.command = exp(entry.command)
    cfg.args = (entry.args ?? []).map(exp)
    cfg.env = Object.fromEntries(Object.entries(entry.env ?? {}).map(([k, v]) => [k, exp(v)]))
    if (entry.cwd !== undefined) {
      const checked = await checkTarget(root, entry.cwd, { type: 'directory' })
      if (!checked.ok) return { error: TEXT.cwdProblem(checked.message) }
      cfg.cwd = checked.realPath
    } else cfg.cwd = root
  } else {
    cfg.url = exp(entry.url)
    cfg.headers = Object.fromEntries(Object.entries(entry.headers ?? {}).map(([k, v]) => [k, exp(v)]))
  }
  if (missing.size > 0) return { error: TEXT.envMissing([...missing].join(', ')) }
  return { config: cfg }
}

export class McpHub {
  readonly servers = new Map<string, ServerRecord>()
  private readonly views = new Set<McpView>()
  private names!: Set<string>
  private scope?: Context
  private disposed = false
  private scheduled = false
  private stopping?: Promise<void>
  ready: Promise<void> = Promise.resolve()

  constructor(private readonly log: HubLog, private readonly label: string) {}

  start(agentCtx: Context, entries: readonly McpSpec[], resolve: ResolveEntry, owner: object) {
    this.names = reservations.get(owner) ?? new Set()
    reservations.set(owner, this.names)
    const ready = Promise.withResolvers<void>()
    this.ready = ready.promise
    return agentCtx.inject(['tools'], c => {
      this.scope = c
      this.attachView(c, undefined, owner)
      c.effect(() => () => this.disposeAll(), 'project-config: mcp connections')
      void Promise.allSettled(entries.map(entry => this.startServer(entry, resolve))).then(() => ready.resolve())
    })
  }

  mirror(childCtx: Context, filter: ToolFilter | undefined, owner: object) {
    return childCtx.inject(['tools'], c => this.attachView(c, filter, owner))
  }

  private attachView(c: Context, filter: ToolFilter | undefined, owner: object): void {
    if (this.disposed) return
    const view = new McpView(c, filter, msg => this.log.warn(`${this.label}: ${msg}`), owner)
    this.views.add(view)
    c.effect(() => () => { this.views.delete(view); view.dispose() }, 'project-config: mcp tool view')
    view.sync([...this.servers.values()])
  }

  private sync(): void {
    const servers = [...this.servers.values()]
    for (const view of this.views) {
      try { view.sync(servers) } catch (error) {
        // A view belongs to a separate agent fiber and may already be unwinding.
        // Do not turn one failed projection into an unhandled microtask exception.
        this.log.warn(`${this.label}: MCP tool view update failed: ${error instanceof Error ? error.name : 'error'}`)
      }
    }
  }

  // Both backends swap a tool generation synchronously. Never expose an interim
  // empty catalog or discard an agent's selections during a successful refresh.
  private changed(): void {
    if (this.scheduled || this.disposed) return
    this.scheduled = true
    queueMicrotask(() => { this.scheduled = false; this.sync() })
  }

  private async startServer(entry: McpSpec, resolve: ResolveEntry, reservedNames?: Set<string>): Promise<void> {
    const c = this.scope
    if (this.disposed || !c) return
    const name = entry.serverName
    const record: ServerRecord = { name, toolLoading: entry.toolLoading ?? 'eager',
      catalogDescriptionMaxLength: entry.catalogDescriptionMaxLength ?? 160, tools: new Map(), context: [],
      ...(reservedNames && { reservedNames }) }
    this.servers.set(name, record)
    this.changed()
    let clean = (s: string): string => s
    try {
      const resolved = await resolve(entry)
      if (this.disposed || record.retired || this.servers.get(name) !== record) return
      if ('error' in resolved) { record.skipped = resolved.error; return }
      if (this.names.has(name)) { record.skipped = TEXT.mcpCloseUnconfirmed; return }
      const config = resolved.config
      const secrets = secretsOf(config)
      clean = s => redact(s, secrets)
      const opts = {
        ctx: c, clean, secrets,
        log: {
          info: (s: string) => this.log.info(`${this.label}: ${clean(s)}`),
          warn: (s: string) => this.log.warn(`${this.label}: ${clean(s)}`),
        },
        register: (tool: ToolDefinition) => {
          if (this.disposed || record.retired || this.servers.get(name) !== record) throw new Error('MCP server was retired')
          record.tools.set(tool.name, tool)
          // Also handles the first successful discovery after a failed startup.
          delete record.reservedNames
          this.changed()
          return () => {
            if (record.tools.get(tool.name) !== tool) return
            record.tools.delete(tool.name)
            this.changed()
          }
        },
      }
      const connection = config.transport === 'stdio'
        ? new StdioConnection(config, { ...opts, healthCheckMs: DEFAULT_HEALTH_CHECK_MS })
        : new McpConnection(config, opts)
      this.names.add(name)
      record.connection = connection
      if (connection instanceof StdioConnection) {
        record.context.push(c.inject(['systemPrompt'], inner => {
          inner.systemPrompt.section({ name: `mcp:${name}`, order: inner.systemPrompt.getSectionOrder('MCP_SERVERS'),
            interpolate: false, text: () => connection.instructions })
        }), c.inject(['mcpResources'], inner => {
          const resources = inner.get('mcpResources') as { register(name: string, provider: unknown): void }
          resources.register(name, connection.resources)
        }))
      }
      await connection.start()
      if (connection.status().state === 'connected' && record.reservedNames) {
        delete record.reservedNames
        this.changed()
      }
    } catch (error) {
      record.skipped = clean(error instanceof Error ? error.message : String(error))
    } finally {
      if (record.skipped !== undefined) this.log.warn(`${this.label}: mcp ${name}: ${record.skipped}`)
    }
  }

  private stop(record: ServerRecord): Promise<void> {
    return record.closing ??= (async () => {
      const cleanup = await Promise.allSettled([record.connection?.dispose(), ...record.context.map(f => f.dispose())])
      if (cleanup.some(r => r.status === 'rejected')) {
        record.skipped = TEXT.mcpCloseUnconfirmed
        this.log.warn(`${this.label}: mcp ${record.name}: ${record.skipped}`)
        throw new Error(String(record.skipped))
      }
      if (record.connection) this.names.delete(record.name)
    })()
  }

  async restart(entry: McpSpec, resolve: ResolveEntry): Promise<void> {
    const old = this.servers.get(entry.serverName)
    let reservedNames: Set<string> | undefined
    if (old) {
      // Stop projecting this instance before retiring its transport. Keep the
      // previously discovered names masked during the new handshake. Otherwise
      // an unrelated global tool can run under a project tool's name in the gap.
      reservedNames = old.reservedNames = new Set([...(old.reservedNames ?? []), ...old.tools.keys()])
      old.retired = true
      old.tools.clear()
      this.sync()
      await this.stop(old)
      if (this.servers.get(entry.serverName) !== old) return
      this.servers.delete(entry.serverName)
    }
    await this.startServer(entry, resolve, reservedNames)
  }

  disposeAll(): Promise<void> {
    if (this.stopping) return this.stopping
    this.disposed = true
    const records = [...this.servers.values()]
    this.servers.clear()
    this.sync()
    return this.stopping = Promise.allSettled(records.map(record => this.stop(record))).then(() => {})
  }

  summary(): McpServerSummary[] {
    return [...this.servers.values()].map(r => {
      const { name } = r
      if (r.skipped !== undefined) return { name, status: 'skipped', detail: r.skipped }
      const st = r.connection?.status()
      if (!st) return { name, status: 'connecting', detail: undefined }
      if (st.state === 'connected' && 'unresponsive' in st && st.unresponsive) {
        return { name, status: 'unresponsive', detail: TEXT.mcpUnresponsive }
      }
      const detail = st.state === 'connected' ? (r.toolLoading === 'on-demand' ? TEXT.onDemandTools(st.tools) : TEXT.tools(st.tools))
        : st.attempt ? TEXT.mcpRetry(st.error, st.attempt) : st.error
      return { name, status: st.state, detail }
    })
  }
}
