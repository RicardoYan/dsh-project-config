// HTTP project servers use DSH's connection supervisor. Its eager registrations
// feed the hub's private catalog, not the model's tool registry. MCP resources
// and instructions still register with the real services on the root Agent.
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { McpClientHost, type McpConnectionStatusHandle, type McpServerInstance } from '@deepseek-ai/dsh-mcp-client'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { McpSpec } from '../settings.js'

/** Project settings with transport strings already expanded and cwd resolved. */
export type ServerConfig = McpSpec

interface ConnectionOptions {
  ctx: Context
  register(definition: ToolDefinition): () => void
  log: { info(text: string): void; warn(text: string): void }
  clean(text: string): string
  secrets?: readonly string[]
}

export interface ConnectionStatus {
  name: string
  state: 'connecting' | 'connected' | 'reconnecting' | 'failed' | 'stopped'
  tools: number
  error?: string
  attempt?: { n: number; max: number }
}

// The official binding remembers the values it actually resolves for error
// redaction. Keep whole transport strings out of Fiber config; separate nested
// credentials (e.g. a bearer token) so an upstream echo of just that value is
// also masked. Reassembly is concatenation, never URL normalization or a second
// expansion of literals supplied by the project. No profile credentials are read.
function privateTemplates(secrets: readonly string[]) {
  const values = new Map<string, string>()
  // URLs may contain a configured component in encoded form. Separate that
  // representation too, so it is redacted when an HTTP diagnostic quotes it.
  const parts = new Set(secrets)
  for (const s of secrets) parts.add(encodeURIComponent(s.toWellFormed()))
  const ref = (value: string): string => {
    const key = `PROJECT_MCP_${values.size}`
    values.set(key, value)
    return '${credential:' + key + '}'
  }
  const encode = (value: string): string => {
    if (!value) return ''
    const cuts = new Set([0, value.length])
    for (const part of parts) {
      if (!part || part.length >= value.length) continue
      for (let i = value.indexOf(part); i >= 0; i = value.indexOf(part, i + part.length)) {
        cuts.add(i)
        cuts.add(i + part.length)
      }
    }
    const offsets = [...cuts].sort((a, b) => a - b)
    let template = ''
    for (let i = 1; i < offsets.length; i++) {
      const piece = value.slice(offsets[i - 1], offsets[i])
      // Don't teach the redactor to replace every space, colon or slash in an error.
      template += offsets.length > 2 && /^[\s:/?&=.-]+$/.test(piece) && !secrets.includes(piece) ? piece : ref(piece)
    }
    return template
  }
  return { encode, async resolve(key: string) { const value = values.get(key); return value === undefined ? undefined : { value } } }
}

/** Errors may retain a raw cause even if their outer message is harmless. */
function diagnostic(error: unknown, clean: (text: string) => string): string {
  const parts: string[] = []
  const seen = new Set<unknown>()
  for (let next = error; next != null && !seen.has(next); next = next instanceof Error ? next.cause : undefined) {
    seen.add(next)
    parts.push(clean(next instanceof Error ? next.message : String(next)))
  }
  return parts.join(': ')
}

function ownerPlugin(): void {}

export class McpConnection {
  readonly name: string
  private readonly config: ServerConfig
  private readonly opts: ConnectionOptions
  private owner?: Fiber
  private instance?: McpServerInstance
  private cell?: McpConnectionStatusHandle
  private starting?: Promise<void>
  private closing?: Promise<void>
  private stopped = false
  private failure?: string
  private count = 0

  constructor(config: ServerConfig, opts: ConnectionOptions) {
    if (config.transport !== 'streamable-http') throw new Error('HTTP MCP connection requires streamable-http')
    this.config = config
    this.opts = opts
    this.name = config.serverName
  }

  start(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    return this.starting ??= this.open().catch((error: unknown) => {
      if (this.stopped) return
      this.failure = diagnostic(error, this.opts.clean)
      this.opts.log.warn(`mcp ${this.name}: ${this.failure}`)
    })
  }

  private async open(): Promise<void> {
    const { ctx, clean, log, register } = this.opts
    // Cordis also reports activation/teardown failures through the child's
    // logger. Do not pass an original Error (or its raw cause) to either sink.
    const warn = (...args: unknown[]): void => log.warn(args.map(x => diagnostic(x, clean)).join(' '))
    const info = (...args: unknown[]): void => log.info(args.map(x => diagnostic(x, clean)).join(' '))
    const local = ctx.extend({ logger: { info, debug: info, warn, error: warn } })
      .isolate('mcpClientHost').isolate('tools').isolate('credentials')
    const owner = this.owner = local.plugin(ownerPlugin)
    await owner.await()
    if (this.stopped) return
    const c = owner.ctx
    const secrets = privateTemplates(this.opts.secrets ?? [])
    c.provide('credentials', { resolve: secrets.resolve } as never)
    c.provide('tools', { register: (d: ToolDefinition) => {
      if (this.stopped) throw new Error('MCP server has stopped')
      const dispose = register(d)
      this.count++
      return () => { this.count--; dispose() }
    } } as never)
    const host = new McpClientHost(c)
    const cfg = this.config
    const input = {
      transport: 'streamable-http' as const, serverName: this.name,
      url: secrets.encode(cfg.url ?? ''), headers: Object.fromEntries(Object.entries(cfg.headers ?? {}).map(([k, v]) => [k, secrets.encode(v)])),
      toolLoading: 'eager' as const, expandTemplates: true,
      ...(cfg.toolCallTimeoutMs !== undefined && { toolCallTimeoutMs: cfg.toolCallTimeoutMs }),
      ...(cfg.maxInstructionBytes !== undefined && { maxInstructionBytes: cfg.maxInstructionBytes }),
      ...(cfg.reconnect !== undefined && { reconnect: cfg.reconnect }),
      ...(cfg.failOnStartupError !== undefined && { failOnStartupError: cfg.failOnStartupError }),
    }
    const instance = this.instance = host.mount(host.validate(input, ['mcp', this.name]))
    this.cell = await instance.ready
  }

  status(): ConnectionStatus {
    const base = { name: this.name, tools: this.count }
    if (this.failure !== undefined) return { ...base, state: 'failed', error: this.failure }
    if (this.stopped) return { ...base, state: 'stopped' }
    const st = this.cell?.current()
    if (st === undefined || st.state === 'connecting') return { ...base, state: 'connecting' }
    if (st.state === 'closed') return { ...base, state: 'stopped' }
    if (st.state === 'connected') return { ...base, state: 'connected' }
    if (st.state === 'reconnecting') return {
      ...base, state: 'reconnecting', error: this.opts.clean(st.lastError), attempt: { n: st.attempt, max: st.maxAttempts },
    }
    return { ...base, state: 'failed', error: this.opts.clean(st.lastError ?? st.state) }
  }

  /** Reject on incomplete cleanup: the hub must not mount a replacement. */
  dispose(): Promise<void> {
    this.stopped = true
    return this.closing ??= this.close()
  }

  private async close(): Promise<void> {
    try {
      const result = await this.instance?.dispose()
      if (result !== undefined && (!result.closeConfirmed || result.cleanupError !== undefined)) {
        throw new Error(result.cleanupError ?? 'MCP transport closure not confirmed')
      }
    } catch (error) {
      this.failure = diagnostic(error, this.opts.clean)
      throw new Error(this.failure)
    } finally {
      await this.owner?.dispose()
      await this.starting
    }
  }
}
