// Local MCP processes need a piped stderr: the official stdio transport inherits
// the Host's stderr, before project credential redaction can run. Keep the
// periodic liveness check here as well. The hub owns all model-facing views.
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { Client, ProtocolError } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type { ServerConfig } from './mcp-connection.js'

/**
 * Version this plugin reports to MCP servers in `clientInfo`.
 *
 * Read from the package manifest instead of a literal: the literal drifted
 * (still said 0.1.1 while the package was 0.2.1) and nobody notices, because
 * nothing depends on the value. `./package.json` is exported for this reason.
 */
const PLUGIN_VERSION: string = (() => {
  try {
    const manifest = createRequire(import.meta.url)('../../package.json') as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

export const RECONNECT_DEFAULTS = Object.freeze({
  enabled: true,
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  maxAttempts: 10,
})
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000
export const DEFAULT_MAX_INSTRUCTION_BYTES = 32_768
/**
 * Interval of the periodic health check. Off unless a caller asks for it: the
 * hub does, the connection self-tests drive the clock themselves.
 */
export const DEFAULT_HEALTH_CHECK_MS = 30_000
/** Unanswered health checks in a row before a server is called unresponsive. */
export const UNRESPONSIVE_AFTER = 3
const MAX_TIMER_DELAY_MS = 2_147_483_647
const CLOSE_TIMEOUT_MS = 5_000
const STDERR_TAIL_BYTES = 2_048
const CHECK_TIMEOUT_MS = 5_000

// ------------------------------------------------------------- tool names
const MAX_PUBLIC_NAME_LENGTH = 64
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g
const HASH_LENGTH = 12

/** Same rule as the official client's `publicToolName` (not exported there). */
export function publicToolName(serverName: string, rawName: string): string {
  const joined = `mcp__${serverName}__${rawName}`
  const normalized = joined.replace(INVALID_NAME_CHARS, '_')
  if (normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) return normalized
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, HASH_LENGTH)
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`
}

/** Validated reconnect policy. */
export interface ReconnectPolicy {
  enabled: boolean
  initialDelayMs: number
  maxDelayMs: number
  maxAttempts: number
}

/** Validated reconnect policy; throws a plain message (shown as the skip reason). */
export function resolveReconnectPolicy(config: Record<string, unknown> | undefined): ReconnectPolicy {
  if (config !== undefined) {
    for (const key of Object.keys(config)) {
      if (!Object.hasOwn(RECONNECT_DEFAULTS, key)) throw new Error(`reconnect.${key} is not a reconnect option`)
    }
  }
  const p = { ...RECONNECT_DEFAULTS, ...(config ?? {}) } as ReconnectPolicy & Record<string, unknown>
  if (typeof p.enabled !== 'boolean') throw new Error('reconnect.enabled must be true or false')
  if (!Number.isFinite(p.initialDelayMs) || p.initialDelayMs <= 0 || p.initialDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error('reconnect.initialDelayMs must be a positive number')
  }
  if (!Number.isFinite(p.maxDelayMs) || p.maxDelayMs <= 0 || p.maxDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error('reconnect.maxDelayMs must be a positive number')
  }
  if (p.initialDelayMs > p.maxDelayMs) {
    throw new Error('reconnect.initialDelayMs must not exceed maxDelayMs')
  }
  if (!Number.isInteger(p.maxAttempts) || p.maxAttempts < 1) {
    throw new Error('reconnect.maxAttempts must be a positive integer')
  }
  return Object.freeze({
    enabled: p.enabled,
    initialDelayMs: p.initialDelayMs,
    maxDelayMs: p.maxDelayMs,
    maxAttempts: p.maxAttempts,
  })
}

/** The transport shape this module drives; the SDK's own class satisfies it. */
interface TransportLike {
  stderr?: { on?: (event: string, cb: (chunk: unknown) => void) => unknown } | undefined
  start?(): Promise<void>
  onclose?: () => void
  close(): Promise<void>
}

/** The client shape this module drives; the SDK's own class satisfies it. */
interface ClientLike {
  transport?: unknown
  onclose: (() => void) | undefined
  onerror: ((error: unknown) => void) | undefined
  connect(transport: unknown, options: { signal: AbortSignal }): Promise<void>
  close(): Promise<void>
  getInstructions?(): string | undefined
  getServerCapabilities(): { tools?: unknown; resources?: unknown } | undefined
  listTools(
    params: unknown,
    options: { cacheMode: string; signal: AbortSignal },
  ): Promise<{ tools: ReadonlyArray<RawTool> }>
  callTool(params: unknown, options: unknown): Promise<unknown>
  ping(options: { timeout: number; signal: AbortSignal }): Promise<unknown>
  listResources(cursor: unknown, options: unknown): Promise<unknown>
  listResourceTemplates(cursor: unknown, options: unknown): Promise<unknown>
  readResource(params: { uri: string }, options: unknown): Promise<unknown>
}

/** One tool as the server lists it. */
interface RawTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  outputSchema?: unknown
  execution?: { taskSupport?: string }
}

/** Default transport factory (tests inject their own). */
export function createTransport(config: ServerConfig): TransportLike {
  if (config.transport !== 'stdio' || !config.command) throw new Error('Expected a stdio MCP command')
  return new StdioClientTransport({
    command: config.command,
    args: config.args ?? [],
    env: { ...scrubbedParentEnv(), ...(config.env ?? {}) },
    ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
    stderr: 'pipe',
  }) as unknown as TransportLike
}

/** The log surface the connection writes through (already redacted by the caller). */
export interface ConnectionLog {
  info(message: string): void
  warn(message: string): void
}

/** Constructor options for {@link StdioConnection}. */
export interface StdioConnectionOptions {
  /** Scope used to build tool definitions. */
  ctx: Context
  /** Register one tool definition; returns its disposer. */
  register(definition: ToolDefinition): () => void
  log: ConnectionLog
  clean?(text: string): string
  now?(): number
  setTimer?(fn: () => void, ms: number): unknown
  clearTimer?(timer: unknown): void
  transportFactory?(config: ServerConfig): TransportLike
  clientFactory?(onListChanged: () => void): ClientLike
  /** Health-check interval in ms; 0 (the default) disables the periodic check. */
  healthCheckMs?: number
  /** Internal cleanup deadline; injectable so timeout tests do not take five seconds. */
  closeTimeoutMs?: number
}

/** The state machine's names, as `/project-config` prints them. */
export type ConnectionState = 'connecting' | 'connected' | 'retrying' | 'reconnecting' | 'failed' | 'stopped'

/** What `status()` reports. */
export interface ConnectionStatus {
  name: string
  state: ConnectionState
  tools: number
  error: string | undefined
  errorAt: number | undefined
  attempt: { n: number; max: number } | undefined
  /**
   * True while a connected server has stopped answering health checks but the
   * connection is still up. Never a reason to drop the connection: a busy
   * single-threaded server looks exactly the same.
   */
  unresponsive: boolean
}

/** One connection attempt. */
interface Generation {
  client: ClientLike | undefined
  transport: TransportLike | undefined
  closed: boolean
  started: boolean
  stderr: string
  readonly closure: PromiseWithResolvers<void>
  readonly lifetime: AbortController
  readonly pending: Set<Promise<unknown>>
  closing?: Promise<void>
  settled?: boolean
}

/** Count actual SDK tasks until settlement (including negotiation before the serving child starts). */
function run<T>(gen: Generation, action: () => Promise<T>): Promise<T> {
  gen.lifetime.signal.throwIfAborted()
  const task = action()
  gen.pending.add(task)
  void task.then(() => gen.pending.delete(task), () => gen.pending.delete(task))
  return task
}

/** A resource request, as `ctx.mcpResources` forwards one. */
export interface ResourceRequest {
  method: string
  cursor?: string
  uri: string
}

/** Resource execution context. */
export interface ResourceExec {
  signal: AbortSignal
}

export class StdioConnection {
  readonly config: ServerConfig
  readonly name: string
  readonly policy: ReconnectPolicy
  readonly timeoutMs: number
  readonly maxInstructionBytes: number
  readonly ctx: Context
  readonly register: (definition: ToolDefinition) => () => void
  readonly log: ConnectionLog
  readonly clean: (text: string) => string
  readonly now: () => number
  readonly setTimer: (fn: () => void, ms: number) => unknown
  readonly clearTimer: (timer: unknown) => void
  readonly transportFactory: (config: ServerConfig) => TransportLike
  readonly clientFactory: (onListChanged: () => void) => ClientLike
  readonly healthCheckMs: number
  private readonly closeTimeoutMs: number

  state: ConnectionState = 'connecting'
  /** `{ message, at }` of the last failure. */
  lastError: { message: string; at: number } | undefined = undefined
  /** Consecutive failed attempts in this outage. */
  attempt = 0
  connectedAt: number | undefined = undefined
  checkedAt: number | undefined = undefined
  nextAttemptAt: number | undefined = undefined
  /** Health checks in a row that got no reply (timeouts and other non-answers). */
  unansweredStreak = 0
  /** True once the streak reached `UNRESPONSIVE_AFTER`; cleared by one reply. */
  unresponsive = false
  healthTimer: unknown = undefined
  instructions = ''
  disposers = new Map<string, () => void>()
  gen: Generation | undefined = undefined
  timer: unknown = undefined
  disposed = false
  syncChain: Promise<void> = Promise.resolve()
  settling: Promise<void> = Promise.resolve()
  private cleanup: Promise<void> = Promise.resolve()
  private restarting: Promise<ConnectionStatus> | undefined
  private disposal: Promise<void> | undefined
  private started = false
  readonly listeners = new Set<() => void>()

  /**
   * @param config - resolved server config ({ serverName, transport, ... }).
   * @param opts - scope, registration hook, redacting log, and injectable clocks
   *   and factories (tests supply their own).
   */
  constructor(config: ServerConfig, opts: StdioConnectionOptions) {
    if (config.transport !== 'stdio') throw new Error('Expected a stdio MCP server')
    this.config = config
    this.name = config.serverName
    this.policy = resolveReconnectPolicy(config.reconnect)
    this.timeoutMs = config.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS
    this.maxInstructionBytes = config.maxInstructionBytes ?? DEFAULT_MAX_INSTRUCTION_BYTES
    this.ctx = opts.ctx
    this.register = opts.register
    this.log = opts.log
    this.clean = opts.clean ?? ((t) => t)
    this.now = opts.now ?? Date.now
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms)
        t.unref?.()
        return t
      })
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
    this.transportFactory = opts.transportFactory ?? createTransport
    this.healthCheckMs = opts.healthCheckMs ?? 0
    this.closeTimeoutMs = opts.closeTimeoutMs ?? CLOSE_TIMEOUT_MS
    this.clientFactory =
      opts.clientFactory ??
      ((onListChanged) =>
        new Client(
          { name: 'dsh-project-config', version: PLUGIN_VERSION },
          {
            capabilities: {},
            versionNegotiation: { mode: 'auto' },
            listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged: onListChanged } },
          },
        ) as unknown as ClientLike)
  }

  /** Start the first attempt; resolves when it settled (connected or failed). */
  start(): Promise<void> {
    if (!this.started && !this.disposed) {
      this.started = true
      this.settling = this.connect()
    }
    return this.settling
  }

  onChange(fn: () => void): () => boolean {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  changed(): void {
    for (const fn of this.listeners) {
      try {
        fn()
      } catch {
        /* listener */
      }
    }
  }

  get toolCount(): number {
    return this.disposers.size
  }

  status(): ConnectionStatus {
    return {
      name: this.name,
      state: this.state,
      tools: this.toolCount,
      error: this.lastError?.message,
      errorAt: this.lastError?.at,
      attempt:
        this.state === 'retrying' || this.state === 'reconnecting'
          ? { n: this.attempt, max: this.policy.maxAttempts }
          : undefined,
      unresponsive: this.unresponsive,
    }
  }

  /** Whether a connected server has stopped answering health checks. */
  isUnresponsive(): boolean {
    return this.state === 'connected' && this.unresponsive
  }

  /** A health check got an answer: clear the streak and any reported silence. */
  markResponsive(): void {
    this.checkedAt = this.now()
    this.unansweredStreak = 0
    if (this.unresponsive) {
      this.unresponsive = false
      this.log.info(`mcp ${this.name}: responding again`)
      this.changed()
    }
  }

  /**
   * A health check got no answer. A timeout is the usual cause; this never
   * drops the connection, it only reports the silence once it lasts.
   */
  markUnanswered(): void {
    this.unansweredStreak += 1
    if (this.unansweredStreak >= UNRESPONSIVE_AFTER && !this.unresponsive) {
      this.unresponsive = true
      this.log.warn(`mcp ${this.name}: no reply to ${this.unansweredStreak} health checks; tools kept`)
      this.changed()
    }
  }

  /** Forget the unanswered streak (new generation, manual reconnect, dispose). */
  resetUnresponsive(): void {
    this.unansweredStreak = 0
    this.unresponsive = false
  }

  /** Arm the next health check; a no-op unless `healthCheckMs` is set. */
  startHealthTimer(): void {
    this.stopHealthTimer()
    if (this.healthCheckMs <= 0 || this.disposed) return
    const tick = (): void => {
      this.healthTimer = undefined
      if (this.disposed || this.state !== 'connected') return
      void this.check().then(
        () => {
          if (!this.disposed && this.state === 'connected') this.startHealthTimer()
        },
        () => {
          if (!this.disposed && this.state === 'connected') this.startHealthTimer()
        },
      )
    }
    this.healthTimer = this.setTimer(tick, this.healthCheckMs)
  }

  stopHealthTimer(): void {
    if (this.healthTimer !== undefined) {
      this.clearTimer(this.healthTimer)
      this.healthTimer = undefined
    }
  }

  setError(error: unknown): void {
    this.lastError = { message: this.clean(errorText(error)), at: this.now() }
  }

  isCurrent(gen: Generation): boolean {
    return !this.disposed && this.gen === gen && !gen.lifetime.signal.aborted
  }

  /** One attempt: fresh transport + client, connect, list tools, swap them in. Never rejects. */
  async connect(): Promise<void> {
    if (this.disposed) return
    this.stopHealthTimer()
    const gen: Generation = {
      client: undefined, transport: undefined, closed: false, started: false, stderr: '',
      closure: Promise.withResolvers<void>(), lifetime: new AbortController(), pending: new Set(),
    }
    this.gen = gen
    const closed = (): void => {
      gen.closed = true
      gen.closure.resolve()
      if (gen.settled === true) this.lost(gen, undefined)
    }
    try {
      const transport = gen.transport = this.transportFactory(this.config)
      // Negotiation may still be using a disposable sibling when teardown starts.
      // Do not let the SDK start the serving child after this generation ended.
      if (transport.start !== undefined) {
        const start = transport.start.bind(transport)
        transport.start = () => {
          gen.lifetime.signal.throwIfAborted()
          gen.started = true
          return start()
        }
      }
      transport.onclose = closed
      transport.stderr?.on?.('data', (chunk: unknown) => {
        gen.stderr = (gen.stderr + String(chunk)).slice(-STDERR_TAIL_BYTES)
      })
      const client = gen.client = this.clientFactory(() => {
        void this.refreshTools(gen)
      })
      client.onclose = closed
      client.onerror = (error: unknown) => {
        if (this.isCurrent(gen) && this.state === 'connected') this.setError(error)
      }
      await run(gen, () => client.connect(transport, { signal: gen.lifetime.signal }))
      if (gen.closed) throw new Error('connection closed during startup')
      if (!this.isCurrent(gen)) return
      const text = gen.client.getInstructions?.()?.trimEnd() ?? ''
      const instructions = text !== '' ? `### MCP server: ${this.name}\n\n${text}` : ''
      if (Buffer.byteLength(instructions) > this.maxInstructionBytes) {
        throw new Error(`server instructions exceed maxInstructionBytes (${this.maxInstructionBytes})`)
      }
      await this.enqueueSync(gen)
      if (!this.isCurrent(gen)) return
      if (gen.closed) throw new Error('connection closed during startup')
      gen.settled = true
      const recovered = this.attempt > 0
      this.instructions = instructions
      this.connectedAt = this.now()
      this.state = 'connected'
      this.lastError = undefined
      this.resetUnresponsive()
      this.log.info(
        `mcp ${this.name}: connected (${this.toolCount} ${this.toolCount === 1 ? 'tool' : 'tools'})${recovered ? ` after ${this.attempt} failed attempts` : ''}`,
      )
      this.changed()
      this.startHealthTimer()
    } catch (error) {
      gen.settled = true
      if (!this.isCurrent(gen)) return
      const tail = gen.stderr.trim()
      this.setError(tail !== '' ? `${errorText(error)} | stderr: ${tail.split(/\r?\n/).slice(-3).join(' / ')}` : error)
      this.log.warn(`mcp ${this.name}: connection attempt failed: ${this.lastError?.message ?? ''}`)
      try { await this.closeGen(gen) } catch { return } // closeGen latched a cleanup failure.
      if (this.disposed || this.gen !== gen) return
      this.gen = undefined
      if ((error as { permanent?: boolean } | undefined)?.permanent === true) {
        this.state = 'failed'
        this.connectedAt = undefined
        this.unregisterAll()
        this.log.warn(`mcp ${this.name}: stopped, retrying cannot fix this`)
        this.changed()
        return
      }
      if (
        this.config.failOnStartupError === true &&
        this.connectedAt === undefined &&
        this.attempt === 0 &&
        this.state === 'connecting'
      ) {
        this.state = 'failed'
        this.unregisterAll()
        this.changed()
        return
      }
      this.scheduleRetry(false)
    }
  }

  /** An established generation went away (transport closed or a call proved it dead). */
  lost(gen: Generation, error: unknown): void {
    if (!this.isCurrent(gen) || this.state !== 'connected') return
    this.gen = undefined
    this.stopHealthTimer()
    this.resetUnresponsive()
    if (error !== undefined) this.setError(error)
    else if (this.lastError === undefined) {
      this.setError(
        gen.stderr.trim() !== ''
          ? `connection closed | stderr: ${gen.stderr.trim().split(/\r?\n/).slice(-3).join(' / ')}`
          : 'connection closed',
      )
    }
    this.log.warn(`mcp ${this.name}: connection lost: ${this.lastError?.message ?? ''}`)
    void this.closeGen(gen).catch(() => {}) // owned by cleanup; no replacement before it fulfills.
    this.scheduleRetry(true)
  }

  scheduleRetry(wasConnected: boolean): void {
    if (this.disposed) return
    if (!this.policy.enabled) {
      this.state = 'failed'
      if (!wasConnected) this.unregisterAll()
      this.log.warn(`mcp ${this.name}: reconnect disabled; stopped`)
      this.changed()
      return
    }
    if (
      wasConnected &&
      this.connectedAt !== undefined &&
      this.now() - this.connectedAt >= this.policy.maxDelayMs
    ) {
      this.attempt = 0
    }
    if (wasConnected) this.connectedAt = undefined
    this.attempt += 1
    if (this.attempt > this.policy.maxAttempts) {
      this.attempt = this.policy.maxAttempts
      this.state = 'failed'
      this.unregisterAll()
      this.log.warn(`mcp ${this.name}: giving up after ${this.policy.maxAttempts} failed attempts`)
      this.changed()
      return
    }
    this.state = wasConnected || this.state === 'reconnecting' ? 'reconnecting' : 'retrying'
    const delay = Math.min(this.policy.maxDelayMs, this.policy.initialDelayMs * 2 ** (this.attempt - 1))
    this.nextAttemptAt = this.now() + delay
    this.timer = this.setTimer(() => {
      this.timer = undefined
      this.settling = this.cleanup.then(() => {
        if (!this.disposed && !this.restarting) return this.connect()
      }, () => {})
    }, delay)
    this.changed()
  }

  /** Close the current connection and connect again now, with a fresh attempt budget. */
  reconnect(): Promise<ConnectionStatus> {
    if (this.disposed) return (this.disposal ?? this.cleanup).then(() => this.status())
    this.started = true
    return this.restarting ??= this.restart().finally(() => { this.restarting = undefined })
  }

  private async restart(): Promise<ConnectionStatus> {
    if (this.timer !== undefined) {
      this.clearTimer(this.timer)
      this.timer = undefined
    }
    this.stopHealthTimer()
    this.resetUnresponsive()
    const gen = this.gen
    this.gen = undefined
    await (gen === undefined ? this.cleanup : this.closeGen(gen))
    await this.settling
    if (this.disposed) return this.status()
    this.attempt = 0
    this.connectedAt = undefined
    this.state = 'connecting'
    this.changed()
    this.settling = this.connect()
    await this.settling
    return this.status()
  }

  private closeGen(gen: Generation): Promise<void> {
    if (gen.closing !== undefined) return gen.closing
    gen.lifetime.abort(new Error('MCP connection closed'))
    const { client, transport } = gen
    const attached = client?.transport !== undefined
    const work = async (): Promise<void> => {
      if (attached) await client.close()
      else await transport?.close()
      await Promise.allSettled([...gen.pending])
      // The SDK may clear .transport before the serving process has actually exited.
      if (gen.started || attached) await gen.closure.promise
    }
    let timer: ReturnType<typeof setTimeout>
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('stdio cleanup did not settle')), this.closeTimeoutMs)
    })
    this.cleanup = gen.closing = Promise.race([work(), timeout]).finally(() => clearTimeout(timer)).catch((cause: unknown) => {
      const error = new Error(this.clean(`MCP server ${this.name}: incomplete cleanup: ${errorText(cause)}`))
      this.setError(error)
      this.state = 'failed'
      this.instructions = ''
      if (this.timer !== undefined) { this.clearTimer(this.timer); this.timer = undefined }
      this.unregisterAll()
      this.log.warn(error.message)
      this.changed()
      throw error
    })
    return this.cleanup
  }

  enqueueSync(gen: Generation): Promise<void> {
    const run = this.syncChain.then(async () => {
      if (!this.isCurrent(gen)) return
      await this.syncTools(gen)
    })
    this.syncChain = run.catch(() => {})
    return run
  }

  async refreshTools(gen: Generation): Promise<void> {
    if (!this.isCurrent(gen) || this.state !== 'connected') return
    try {
      await this.enqueueSync(gen)
      if (this.isCurrent(gen)) this.changed()
    } catch (error) {
      if (this.isCurrent(gen)) {
        this.setError(error)
        this.log.warn(`mcp ${this.name}: tool re-sync failed: ${this.lastError?.message ?? ''}`)
      }
    }
  }

  /** List the server's tools and swap them in as one generation (official two-phase rule). */
  async syncTools(gen: Generation): Promise<void> {
    const client = gen.client as ClientLike
    // Called directly, then `?.tools`: the SDK client always has it, and the
    // original form keeps a missing method a loud failure rather than a silent
    // "no tools" (which would unregister every tool of the server).
    const response =
      client.getServerCapabilities()?.tools === undefined
        ? { tools: [] as RawTool[] }
        : await run(gen, () => client.listTools(undefined, { cacheMode: 'refresh', signal: gen.lifetime.signal }))
    // A close/reload can win while tools/list is outstanding. Do not register
    // its late result, or withdraw tools a replacement has already published.
    if (!this.isCurrent(gen) || gen.closed) return
    const definitions = new Map<string, ToolDefinition>()
    for (const tool of response.tools) {
      const name = publicToolName(this.name, tool.name)
      if (definitions.has(name)) throw new Error(`server listed tool "${tool.name}" more than once`)
      definitions.set(
        name,
        createMcpToolDefinition(this.ctx, {
          name,
          rawName: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
          taskRequired: tool.execution?.taskSupport === 'required',
          call: (args, execution) => this.callTool(gen, tool, args, execution),
        }),
      )
    }
    this.unregisterAll()
    const next = new Map<string, () => void>()
    try {
      for (const [name, definition] of definitions) next.set(name, this.register(definition))
    } catch (error) {
      for (const dispose of next.values()) {
        try {
          dispose()
        } catch {
          /* gone */
        }
      }
      // The scope already holds that name (another server, plugin or a leftover
      // registration): trying again cannot help, so this attempt is final.
      throw Object.assign(new Error(`tool registration failed: ${errorText(error)}`), { permanent: true })
    }
    this.disposers = next
  }

  /** Only send a definition to the generation that advertised it. */
  private async callTool(gen: Generation, tool: RawTool, args: unknown, execution: { signal: AbortSignal }): Promise<unknown> {
    if (!this.isCurrent(gen) || this.state !== 'connected') {
      throw new Error(
        `MCP server "${this.name}" is not connected (${this.state}${this.lastError !== undefined ? `: ${this.lastError.message}` : ''})`,
      )
    }
    try {
      return await run(gen, () => (gen.client as ClientLike).callTool(
        { name: tool.name, arguments: args },
        { signal: AbortSignal.any([execution.signal, gen.lifetime.signal]), timeout: this.timeoutMs, toolDefinition: tool },
      ))
    } catch (error) {
      if (!execution.signal?.aborted && !(error instanceof ProtocolError) && isConnectionError(error)) {
        this.lost(gen, error)
      }
      throw error
    }
  }

  /**
   * Confirm a connected server still answers (`ping`, 5s). Only a transport
   * failure marks it lost: a JSON-RPC error answer proves the connection, and
   * anything else (a timeout, most often) counts as one unanswered check and
   * leaves the connection alone — a busy server looks exactly the same.
   */
  async check(): Promise<void> {
    const gen = this.gen
    if (gen === undefined || this.state !== 'connected') return
    try {
      await run(gen, () => (gen.client as ClientLike).ping({ timeout: CHECK_TIMEOUT_MS, signal: gen.lifetime.signal }))
      if (this.isCurrent(gen) && this.state === 'connected') this.markResponsive()
    } catch (error) {
      if (!this.isCurrent(gen) || this.state !== 'connected') return
      if (error instanceof ProtocolError) {
        // The server answered, just not with success.
        this.markResponsive()
        return
      }
      if (isConnectionError(error)) this.lost(gen, error)
      else this.markUnanswered()
    }
  }

  unregisterAll(): void {
    for (const dispose of this.disposers.values()) {
      try {
        dispose()
      } catch {
        /* gone */
      }
    }
    this.disposers = new Map()
  }

  /** MCP resources for `ctx.mcpResources` (same contract as the official provider). */
  get resources(): { request(request: ResourceRequest, exec: ResourceExec): Promise<unknown> } {
    return {
      request: async (request: ResourceRequest, exec: ResourceExec) => {
        const gen = this.gen
        if (gen === undefined || this.state !== 'connected') {
          throw new Error(`MCP server "${this.name}" is not connected`)
        }
        const client = gen.client as ClientLike
        const options = { signal: AbortSignal.any([exec.signal, gen.lifetime.signal]), timeout: this.timeoutMs }
        // Same rule as the official provider since DSH 0.2.1-rc.5: a server that
        // never declared resources answers the two list methods with an empty
        // page instead of the SDK's capability error.
        const listable = client.getServerCapabilities()?.resources !== undefined
        switch (request.method) {
          case 'resources/list':
            if (!listable) return { resources: [] }
            return run(gen, () => client.listResources(
              request.cursor === undefined ? undefined : { cursor: request.cursor },
              options,
            ))
          case 'resources/templates/list':
            if (!listable) return { resourceTemplates: [] }
            return run(gen, () => client.listResourceTemplates(
              request.cursor === undefined ? undefined : { cursor: request.cursor },
              options,
            ))
          case 'resources/read':
            return run(gen, () => client.readResource({ uri: request.uri }, options))
          default:
            throw new Error(`unsupported resource request ${request.method}`)
        }
      },
    }
  }

  dispose(): Promise<void> {
    return this.disposal ??= this.teardown()
  }

  private async teardown(): Promise<void> {
    this.disposed = true
    this.state = 'stopped'
    this.instructions = ''
    this.stopHealthTimer()
    this.resetUnresponsive()
    if (this.timer !== undefined) {
      this.clearTimer(this.timer)
      this.timer = undefined
    }
    const gen = this.gen
    this.gen = undefined
    this.unregisterAll()
    this.listeners.clear()
    await (gen === undefined ? this.cleanup : this.closeGen(gen))
    await this.settling
    await this.syncChain
  }
}

/**
 * The message of a thrown value, with the first errno-style code found up to
 * three `cause` links deep appended (`fetch failed (ECONNREFUSED)`). The code
 * is what tells a dead connection apart from a refused request.
 */
function errorText(error: unknown): string {
  const text = String((error as { message?: unknown } | undefined)?.message ?? error)
  let cause = (error as { cause?: { code?: unknown; cause?: unknown } } | undefined)?.cause
  for (let i = 0; cause !== undefined && i < 3; i++, cause = cause.cause as typeof cause) {
    if (typeof cause.code === 'string' && !text.includes(cause.code)) return `${text} (${cause.code})`
  }
  return text
}

/**
 * Whether a failed request means the connection itself is gone (as opposed to a
 * JSON-RPC error answer or a timeout). Decided from the SDK's typed error codes
 * and Node's network error codes, never from message text.
 */
const LOST_CODES: ReadonlySet<string> = new Set([
  'CONNECTION_CLOSED',
  'NOT_CONNECTED',
  'SEND_FAILED',
])
const NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
])

/** Reads a numeric or nested `code` off a thrown value. */
interface CodedError {
  code?: unknown
  cause?: CodedError
}

export function isConnectionError(error: unknown): boolean {
  const e = error as CodedError | undefined
  const code = e?.code
  if (typeof code === 'string' && LOST_CODES.has(code)) return true
  if (typeof code === 'string' && NETWORK_CODES.has(code)) return true
  const cause = e?.cause?.code
  if (typeof cause === 'string' && NETWORK_CODES.has(cause)) return true
  const nested = e?.cause?.cause?.code
  return typeof nested === 'string' && NETWORK_CODES.has(nested)
}
