import { defineTool } from '@deepseek-ai/dsh-tools';
import { L } from '../locale.js';
import { admits } from './subagents.js';
/** First description line, with the configured UTF-16 budget including the ellipsis. */
function summary(text, max) {
    const line = (text.trim().split(/[\r\n]/, 1)[0] ?? '').replace(/\s+/g, ' ');
    return line.length <= max ? line : line.slice(0, max - 3).replace(/[\uD800-\uDBFF]$/, '') + '...';
}
/** The loader, selected names and exact registration disposers for one namespace. */
class ServerView {
    ctx;
    filter;
    warn;
    owner;
    prefix;
    loaderName;
    live = new Map();
    selected = new Set();
    offered = new Map(); // catalog id -> authorized definition
    loader;
    rows = '';
    warnedCollision = false;
    warnedRegistrations = new Set();
    constructor(ctx, server, filter, warn, owner) {
        this.ctx = ctx;
        this.filter = filter;
        this.warn = warn;
        this.owner = owner;
        this.prefix = `mcp__${server}__`;
        this.loaderName = this.prefix + 'load_tools';
    }
    sync(server) {
        const desired = new Map();
        const offered = new Map();
        const lazy = server.toolLoading === 'on-demand';
        const collision = lazy && server.tools.has(this.loaderName);
        if (collision && !this.warnedCollision) {
            this.warn(String(L(`按需模式保留了 ${this.loaderName}，已跳过同名服务器工具`, `${this.loaderName} is reserved in on-demand mode; the server's same-name tool was skipped`)));
        }
        this.warnedCollision = collision;
        const loaderDenied = this.filter?.deny?.includes(this.loaderName);
        for (const [name, tool] of server.tools) {
            if (name !== tool.name || !name.startsWith(this.prefix) || !admits(this.filter, name))
                continue;
            if (!lazy)
                desired.set(name, tool);
            else if (!loaderDenied && name !== this.loaderName)
                offered.set(name.slice(this.prefix.length), tool);
        }
        this.offered = offered;
        for (const id of this.selected) {
            const tool = offered.get(id);
            if (tool === undefined)
                this.selected.delete(id);
            else
                desired.set(tool.name, tool);
        }
        if (offered.size) {
            this.rows = [...offered.keys()].sort().map(id => {
                const line = summary(offered.get(id).description, server.catalogDescriptionMaxLength);
                return line ? `- ${id}: ${line}` : `- ${id}`;
            }).join('\n');
            this.loader ??= this.makeLoader();
            desired.set(this.loaderName, this.loader);
        }
        else {
            this.rows = '';
            this.loader = undefined;
        }
        // Remove obsolete identities first. Only dispose our registrations; a
        // conflict is never resolved by looking up or removing a same-name tool.
        for (const [name, record] of this.live) {
            if (desired.get(name) !== record.tool)
                this.unpublish(name);
        }
        for (const name of this.warnedRegistrations)
            if (!desired.has(name))
                this.warnedRegistrations.delete(name);
        for (const tool of desired.values()) {
            if (!this.live.has(tool.name))
                this.publish(tool);
        }
    }
    makeLoader() {
        const name = this.loaderName;
        const heading = String(L(`用 ${name} 按需加载以下工具：`, `Use ${name} to load these tools on demand:`));
        const loader = defineTool({
            name,
            description: String(L('将目录中选定的 MCP 工具加入下一步的工具列表。', 'Add selected MCP tools from the catalog to your next step.')),
            parameters: { tools: { type: 'array', required: true, items: { type: 'string' }, description: String(L('目录中列出的工具名。', 'Tool names exactly as listed in the catalog.')) } },
            guidance: { section: `project-config:${name}`, order: 'MCP_SERVERS', text: () => this.loader === loader && this.rows ? `${heading}\n${this.rows}` : '' },
            output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
            execute: async ({ tools }, exec) => {
                // A retained or inherited loader must not register tools for another agent.
                if (exec.agent !== this.owner || this.live.get(name)?.tool !== loader) {
                    throw new Error(String(L(`${name} 在当前会话不可用`, `${name} is unavailable for this agent`)));
                }
                return this.load(tools);
            },
        });
        return loader;
    }
    load(ids) {
        if (!ids.length)
            throw new Error(String(L('请提供至少一个目录中的工具名', 'Request at least one tool from the catalog')));
        // Validate the whole request before changing this agent's tool set.
        const entries = [...new Set(ids)].map(id => {
            const tool = this.offered.get(id);
            if (!tool)
                throw new Error(String(L(`当前目录不提供 ${id}`, `The current catalog does not offer ${id}`)));
            return { id, tool };
        });
        const added = [];
        for (const { tool } of entries) {
            if (this.live.get(tool.name)?.tool === tool)
                continue;
            if (!this.publish(tool)) {
                for (const name of added)
                    this.unpublish(name);
                throw new Error(String(L(`无法注册 ${tool.name}，未加载新工具`, `Could not register ${tool.name}; no new tools were loaded`)));
            }
            added.push(tool.name);
        }
        for (const { id } of entries)
            this.selected.add(id);
        const names = entries.map(({ tool }) => tool.name).join(', ');
        return String(L(`下一步可用：${names}`, `Available next step: ${names}`));
    }
    publish(tool) {
        try {
            this.live.set(tool.name, { tool, remove: this.ctx.tools.register(tool) });
            this.warnedRegistrations.delete(tool.name);
            return true;
        }
        catch {
            if (!this.warnedRegistrations.has(tool.name)) {
                this.warnedRegistrations.add(tool.name);
                this.warn(String(L(`此会话无法注册 MCP 工具 ${tool.name}`, `Could not register MCP tool ${tool.name} in this agent`)));
            }
            return false;
        }
    }
    unpublish(name) {
        const record = this.live.get(name);
        this.live.delete(name);
        record.remove();
    }
    ownsCall(name, definition) {
        const own = this.live.get(name)?.tool;
        if (!own)
            return false;
        // The execution-host registry can wrap a published definition.
        for (let d = definition; d; d = d.origin)
            if (d === own)
                return true;
        return false;
    }
    dispose() {
        this.loader = undefined;
        this.rows = '';
        this.offered.clear();
        this.selected.clear();
        for (const name of this.live.keys())
            this.unpublish(name);
    }
}
/** Construct under the agent's tools injection; its owner is the exact Agent object. */
export class McpView {
    ctx;
    filter;
    warn;
    owner;
    servers = new Map();
    masked = new Set();
    liftMask;
    removeGuard;
    disposed = false;
    constructor(ctx, filter, warn, owner) {
        this.ctx = ctx;
        this.filter = filter;
        this.warn = warn;
        this.owner = owner;
        // restrict masks inherited definitions only. If a different plugin owns
        // the name in THIS scope, its declaration may remain, but never run it as ours.
        this.removeGuard = ctx.tools.guard(exec => {
            if (exec.agent !== owner || !exec.definition || !this.masked.has(exec.name))
                return;
            for (const view of this.servers.values())
                if (view.ownsCall(exec.name, exec.definition))
                    return;
            return String(L(`此会话的 ${exec.name} 不是已发布的项目工具，拒绝执行同名工具`, `${exec.name} is not the published project tool in this agent; refusing the conflicting tool`));
        });
    }
    sync(servers) {
        if (this.disposed)
            return;
        const masked = new Set();
        for (const server of servers) {
            const prefix = `mcp__${server.name}__`;
            masked.add(prefix + 'load_tools'); // An inherited loader would offer its own server's catalog.
            for (const [name, tool] of server.tools)
                if (tool.name === name && name.startsWith(prefix))
                    masked.add(name);
            for (const name of server.reservedNames ?? [])
                if (name.startsWith(prefix))
                    masked.add(name);
        }
        if (masked.size !== this.masked.size || [...masked].some(name => !this.masked.has(name))) {
            // Install the replacement before releasing the old mask: no inherited
            // tool can become callable between an unregister and its replacement.
            const old = this.liftMask;
            this.liftMask = masked.size ? this.ctx.tools.restrict({ deny: [...masked] }) : undefined;
            this.masked = masked;
            old?.();
        }
        const names = new Set(servers.map(server => server.name));
        for (const [name, view] of this.servers) {
            if (!names.has(name)) {
                this.servers.delete(name);
                view.dispose();
            }
        }
        for (const server of servers) {
            let view = this.servers.get(server.name);
            if (!view) {
                view = new ServerView(this.ctx, server.name, this.filter, this.warn, this.owner);
                this.servers.set(server.name, view);
            }
            view.sync(server);
        }
    }
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        for (const view of this.servers.values())
            view.dispose();
        this.servers.clear();
        this.liftMask?.();
        this.masked.clear();
        this.removeGuard();
    }
}
