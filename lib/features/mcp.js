import { expandVars } from '../settings.js';
import { TEXT } from '../text.js';
import { McpConnection } from './mcp-connection.js';
import { DEFAULT_HEALTH_CHECK_MS, StdioConnection } from './mcp-stdio.js';
import { McpView } from './mcp-view.js';
// Scope-local, not workspace-global: two open sessions can use the same name.
// A replacement hub (including a full configuration reload) cannot forget an
// unconfirmed close, or race a previous hub still closing that session's server.
const reservations = new WeakMap();
/** Header/env values and their components, including URL credentials and query values. */
export function secretsOf(config) {
    const out = new Set();
    const add = (value) => { if (value.length >= 4)
        out.add(value); };
    const schemes = new Set(['bearer', 'basic', 'token', 'digest']);
    for (const value of [...Object.values(config.headers ?? {}), ...Object.values(config.env ?? {})]) {
        add(value);
        for (const part of value.split(/\s+/))
            if (!schemes.has(part.toLowerCase()))
                add(part);
    }
    if (config.url !== undefined) {
        add(config.url);
        try {
            const url = new URL(config.url);
            for (const value of [url.href, url.origin + url.pathname, url.host, url.hostname,
                decodeURIComponent(url.username), decodeURIComponent(url.password), ...url.searchParams.values()])
                add(value);
        }
        catch { /* malformed URL: the whole string is still masked */ }
    }
    return [...out].sort((a, b) => b.length - a.length);
}
export function redact(text, secrets) {
    let result = String(text);
    for (const secret of secrets)
        result = result.split(secret).join('***');
    return result;
}
/** Resolve the existing project syntax before constructing either transport. */
export async function resolveServerConfig(entry, root, checkTarget, env = process.env) {
    const missing = new Set();
    const exp = (s) => {
        const r = expandVars(s, env);
        if ('missing' in r) {
            r.missing.forEach((m) => missing.add(m));
            return '';
        }
        return r.value;
    };
    const cfg = { serverName: entry.serverName, transport: entry.transport };
    for (const key of ['toolCallTimeoutMs', 'failOnStartupError', 'maxInstructionBytes', 'reconnect']) {
        if (entry[key] !== undefined)
            cfg[key] = entry[key];
    }
    if (entry.transport === 'stdio') {
        cfg.command = exp(entry.command);
        cfg.args = (entry.args ?? []).map(exp);
        cfg.env = Object.fromEntries(Object.entries(entry.env ?? {}).map(([k, v]) => [k, exp(v)]));
        if (entry.cwd !== undefined) {
            const checked = await checkTarget(root, entry.cwd, { type: 'directory' });
            if (!checked.ok)
                return { error: TEXT.cwdProblem(checked.message) };
            cfg.cwd = checked.realPath;
        }
        else
            cfg.cwd = root;
    }
    else {
        cfg.url = exp(entry.url);
        cfg.headers = Object.fromEntries(Object.entries(entry.headers ?? {}).map(([k, v]) => [k, exp(v)]));
    }
    if (missing.size > 0)
        return { error: TEXT.envMissing([...missing].join(', ')) };
    return { config: cfg };
}
export class McpHub {
    log;
    label;
    servers = new Map();
    views = new Set();
    names;
    scope;
    disposed = false;
    scheduled = false;
    stopping;
    ready = Promise.resolve();
    constructor(log, label) {
        this.log = log;
        this.label = label;
    }
    start(agentCtx, entries, resolve, owner) {
        this.names = reservations.get(owner) ?? new Set();
        reservations.set(owner, this.names);
        const ready = Promise.withResolvers();
        this.ready = ready.promise;
        return agentCtx.inject(['tools'], c => {
            this.scope = c;
            this.attachView(c, undefined, owner);
            c.effect(() => () => this.disposeAll(), 'project-config: mcp connections');
            void Promise.allSettled(entries.map(entry => this.startServer(entry, resolve))).then(() => ready.resolve());
        });
    }
    mirror(childCtx, filter, owner) {
        return childCtx.inject(['tools'], c => this.attachView(c, filter, owner));
    }
    attachView(c, filter, owner) {
        if (this.disposed)
            return;
        const view = new McpView(c, filter, msg => this.log.warn(`${this.label}: ${msg}`), owner);
        this.views.add(view);
        c.effect(() => () => { this.views.delete(view); view.dispose(); }, 'project-config: mcp tool view');
        view.sync([...this.servers.values()]);
    }
    sync() {
        const servers = [...this.servers.values()];
        for (const view of this.views) {
            try {
                view.sync(servers);
            }
            catch (error) {
                // A view belongs to a separate agent fiber and may already be unwinding.
                // Do not turn one failed projection into an unhandled microtask exception.
                this.log.warn(`${this.label}: MCP tool view update failed: ${error instanceof Error ? error.name : 'error'}`);
            }
        }
    }
    // Both backends swap a tool generation synchronously. Never expose an interim
    // empty catalog or discard an agent's selections during a successful refresh.
    changed() {
        if (this.scheduled || this.disposed)
            return;
        this.scheduled = true;
        queueMicrotask(() => { this.scheduled = false; this.sync(); });
    }
    async startServer(entry, resolve, reservedNames) {
        const c = this.scope;
        if (this.disposed || !c)
            return;
        const name = entry.serverName;
        const record = { name, toolLoading: entry.toolLoading ?? 'eager',
            catalogDescriptionMaxLength: entry.catalogDescriptionMaxLength ?? 160, tools: new Map(), context: [],
            ...(reservedNames && { reservedNames }) };
        this.servers.set(name, record);
        this.changed();
        let clean = (s) => s;
        try {
            const resolved = await resolve(entry);
            if (this.disposed || record.retired || this.servers.get(name) !== record)
                return;
            if ('error' in resolved) {
                record.skipped = resolved.error;
                return;
            }
            if (this.names.has(name)) {
                record.skipped = TEXT.mcpCloseUnconfirmed;
                return;
            }
            const config = resolved.config;
            const secrets = secretsOf(config);
            clean = s => redact(s, secrets);
            const opts = {
                ctx: c, clean, secrets,
                log: {
                    info: (s) => this.log.info(`${this.label}: ${clean(s)}`),
                    warn: (s) => this.log.warn(`${this.label}: ${clean(s)}`),
                },
                register: (tool) => {
                    if (this.disposed || record.retired || this.servers.get(name) !== record)
                        throw new Error('MCP server was retired');
                    record.tools.set(tool.name, tool);
                    // Also handles the first successful discovery after a failed startup.
                    delete record.reservedNames;
                    this.changed();
                    return () => {
                        if (record.tools.get(tool.name) !== tool)
                            return;
                        record.tools.delete(tool.name);
                        this.changed();
                    };
                },
            };
            const connection = config.transport === 'stdio'
                ? new StdioConnection(config, { ...opts, healthCheckMs: DEFAULT_HEALTH_CHECK_MS })
                : new McpConnection(config, opts);
            this.names.add(name);
            record.connection = connection;
            if (connection instanceof StdioConnection) {
                record.context.push(c.inject(['systemPrompt'], inner => {
                    inner.systemPrompt.section({ name: `mcp:${name}`, order: inner.systemPrompt.getSectionOrder('MCP_SERVERS'),
                        interpolate: false, text: () => connection.instructions });
                }), c.inject(['mcpResources'], inner => {
                    const resources = inner.get('mcpResources');
                    resources.register(name, connection.resources);
                }));
            }
            await connection.start();
            if (connection.status().state === 'connected' && record.reservedNames) {
                delete record.reservedNames;
                this.changed();
            }
        }
        catch (error) {
            record.skipped = clean(error instanceof Error ? error.message : String(error));
        }
        finally {
            if (record.skipped !== undefined)
                this.log.warn(`${this.label}: mcp ${name}: ${record.skipped}`);
        }
    }
    stop(record) {
        return record.closing ??= (async () => {
            const cleanup = await Promise.allSettled([record.connection?.dispose(), ...record.context.map(f => f.dispose())]);
            if (cleanup.some(r => r.status === 'rejected')) {
                record.skipped = TEXT.mcpCloseUnconfirmed;
                this.log.warn(`${this.label}: mcp ${record.name}: ${record.skipped}`);
                throw new Error(String(record.skipped));
            }
            if (record.connection)
                this.names.delete(record.name);
        })();
    }
    async restart(entry, resolve) {
        const old = this.servers.get(entry.serverName);
        let reservedNames;
        if (old) {
            // Stop projecting this instance before retiring its transport. Keep the
            // previously discovered names masked during the new handshake. Otherwise
            // an unrelated global tool can run under a project tool's name in the gap.
            reservedNames = old.reservedNames = new Set([...(old.reservedNames ?? []), ...old.tools.keys()]);
            old.retired = true;
            old.tools.clear();
            this.sync();
            await this.stop(old);
            if (this.servers.get(entry.serverName) !== old)
                return;
            this.servers.delete(entry.serverName);
        }
        await this.startServer(entry, resolve, reservedNames);
    }
    disposeAll() {
        if (this.stopping)
            return this.stopping;
        this.disposed = true;
        const records = [...this.servers.values()];
        this.servers.clear();
        this.sync();
        return this.stopping = Promise.allSettled(records.map(record => this.stop(record))).then(() => { });
    }
    summary() {
        return [...this.servers.values()].map(r => {
            const { name } = r;
            if (r.skipped !== undefined)
                return { name, status: 'skipped', detail: r.skipped };
            const st = r.connection?.status();
            if (!st)
                return { name, status: 'connecting', detail: undefined };
            if (st.state === 'connected' && 'unresponsive' in st && st.unresponsive) {
                return { name, status: 'unresponsive', detail: TEXT.mcpUnresponsive };
            }
            const detail = st.state === 'connected' ? (r.toolLoading === 'on-demand' ? TEXT.onDemandTools(st.tools) : TEXT.tools(st.tools))
                : st.attempt ? TEXT.mcpRetry(st.error, st.attempt) : st.error;
            return { name, status: st.state, detail };
        });
    }
}
