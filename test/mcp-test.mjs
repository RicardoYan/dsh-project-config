// MCP integration: actual rc.5 services, native tool steps and loopback transports, no Desktop profile or LLM.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Context, Logger } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import Prompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt';
import Tools, { defineTool } from '@deepseek-ai/dsh-tools';
import * as Native from '@deepseek-ai/dsh-tool-registry-native';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import Resources from '@deepseek-ai/dsh-mcp-resources';
import { McpClientHost } from '@deepseek-ai/dsh-mcp-client';
import { McpHub, resolveServerConfig } from '../lib/features/mcp.js';
import { parseSettings } from '../lib/settings.js';
import { mergeSettings } from '../lib/project-settings.js';
import { createLog } from '../lib/log.js';
import { mcpStateText } from '../lib/status.js';

export const fixturePath = fileURLToPath(new URL('./mcp-fixture.mjs', import.meta.url));
export async function testRuntime() {
  const ctx = new Context();
  ctx.provide('sessionProjections', { register: () => ({}) }); // No durable Session needed for step assembly.
  for (const p of [Prompt, Tools, Native, Resources]) await ctx.plugin(p, p === Prompt ? { includeHarnessIdentity: false } : {}).await();
  new McpClientHost(ctx); // The profile's existing global host must remain usable beside project instances.
  return ctx;
}
export function scopedAgent(root, agent) {
  agent.ctx = createScope(root, agent).ctx;
  Object.defineProperty(agent, 'tools', { get: () => new Map(root.tools.getAll(agent).map(d => [d.name, d])) });
  return agent;
}
export async function waitFor(predicate, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  return Boolean(await predicate());
}

// Capturing only a Cordis logger would miss a transport accidentally inheriting fd 2.
export async function stderrWorker(tmp) {
  const root = await testRuntime(), owner = scopedAgent(root, { id: 'stdio-failure' });
  const logFile = path.join(tmp, 'failure.log'), hub = new McpHub(createLog(logFile), 'sample');
  const entry = { serverName: 'sample', transport: 'stdio', command: process.execPath, args: [fixturePath],
    failOnStartupError: true, env: { STDERR_SAMPLE: 'sample-stderr-credential' } };
  const fiber = hub.start(owner.ctx, [entry], e => resolveServerConfig(e, tmp, () => {}), owner);
  try {
    await fiber.await(); await hub.ready;
    const [state] = hub.summary();
    console.log('STDERR_CASE', state.status, String(state.detail), fs.readFileSync(logFile, 'utf8'));
    if (state.status !== 'failed') throw new Error('expected startup failure');
  } finally { await fiber.dispose(); await owner.ctx.fiber.dispose(); }
}

export async function runMcpTests({ tmp, check, truthy, inLang }) {
  const worker = spawnSync(process.execPath, [fileURLToPath(new URL('./selftest.mjs', import.meta.url)), '--stdio-stderr'], { encoding: 'utf8', timeout: 20000 });
  check('stdio: failing fixture terminates', worker.error?.message ?? worker.status, 0);
  truthy('stdio: upstream non-secret diagnostic retained', worker.stdout?.includes('STDERR_CASE failed') && worker.stdout.includes('sample startup refusal'));
  check('stdio: no raw credential in logs, status or inherited stderr', (worker.stdout + worker.stderr).includes('sample-stderr-credential'), false);
  for (const transport of [{ transport: 'stdio', command: 'node' }, { transport: 'streamable-http', url: 'http://localhost' }]) {
    for (const mode of ['eager', 'on-demand']) {
      const entry = { serverName: 'catalog', ...transport, toolLoading: mode, catalogDescriptionMaxLength: 4 };
      const parsed = parseSettings(JSON.stringify({ mcp: [entry] }));
      check(`mcp settings: ${transport.transport}/${mode}`, [parsed.warnings, parsed.settings.mcp[0]?.toolLoading, parsed.settings.mcp[0]?.catalogDescriptionMaxLength], [[], mode, 4]);
    }
  }
  for (const [key, value] of [['toolLoading', 'later'], ['toolLoading', true], ['catalogDescriptionMaxLength', 3], ['catalogDescriptionMaxLength', 4.5], ['catalogDescriptionMaxLength', '160']]) {
    const r = parseSettings(JSON.stringify({ mcp: [{ serverName: 'bad', transport: 'stdio', command: 'node', [key]: value }, { serverName: 'ok', transport: 'stdio', command: 'node' }] }));
    check(`mcp settings: skip invalid ${key}=${JSON.stringify(value)} only`, r.settings.mcp.map(v => v.serverName), ['ok']);
    for (const lang of ['en', 'zh']) truthy(`mcp settings: ${lang} warning names ${key}`, inLang(lang, () => String(r.warnings[0])).includes(key));
  }
  const root = await testRuntime();
  const rootE = scopedAgent(root, { id: 'root-eager' });
  const rootL = scopedAgent(root, { id: 'root-lazy' });
  const child = scopedAgent(root, { id: 'child-allow' });
  const sibling = scopedAgent(root, { id: 'child-deny' });
  const noLoader = scopedAgent(root, { id: 'child-no-loader' });
  const outside = scopedAgent(root, { id: 'other-project' });
  const a = 'mcp__sample__', load = a + 'load_tools', echo = a + 'echo', update = a + 'update';
  const mkEntry = mode => ({ serverName: 'sample', transport: 'stdio', command: process.execPath, args: [fixturePath], env: { CATALOG_SIZE: '64' },
    ...(mode ? { toolLoading: mode, catalogDescriptionMaxLength: 24 } : {}) });
  const logFile = path.join(tmp, 'test-mcp.log');
  const log = createLog(logFile);
  const resolver = entry => resolveServerConfig(entry, tmp, () => { throw new Error('unexpected cwd'); });
  const cleanup = [];
  const capture = owner => ToolStep.capture(root.tools, owner);
  const snap = async owner => {
    const asm = await root.systemPrompt.assemble({ scope: owner, toolStep: capture(owner) });
    const prompt = renderPrompt(asm);
    return { prompt, tools: asm.tools, bytes: Buffer.byteLength(JSON.stringify(asm.tools)) + Buffer.byteLength(prompt) };
  };
  let serial = 0;
  const call = async (owner, name, args = {}, step = capture(owner)) => (await root.tools.execute({ agent: owner, toolStep: step,
    signal: AbortSignal.timeout(8000), calls: [{ type: 'tool-call', id: 'case' + (++serial), name, arguments: JSON.stringify(args) }] })).results[0].result;
  const ok = async (owner, name, args, step) => { const r = await call(owner, name, args, step); if (r.isError) throw new Error(`${owner.id}/${name}: ${r.error.message}`); return r.value; };
  const start = async (owner, entries) => {
    const hub = new McpHub(log, 'fixture');
    const fiber = hub.start(owner.ctx, entries, resolver, owner);
    cleanup.push(() => fiber.dispose());
    await fiber.await(); await hub.ready; return hub;
  };
  const attach = async (hub, owner, filter) => {
    const f = hub.mirror(owner.ctx, filter, owner); cleanup.push(() => f.dispose()); await f.await(); return f;
  };
  try {
    // Same namespace in independent root scopes, with different serving processes.
    const global = name => root.tools.register(defineTool({ name, description: 'Global fixture definition', parameters: {},
      output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] }, execute: async () => 'global fixture' }));
    const blocked = a + 'blocked';
    cleanup.push(global(blocked));
    const parsed = (entry, local) => parseSettings(JSON.stringify({ mcp: [entry] }), { local }).settings;
    const overridden = mergeSettings(parsed(mkEntry('on-demand'), false), parsed(mkEntry(), true));
    check('mcp: local entry replaces shared loading policy', overridden.origin.mcp.get('sample'), 'override');
    const eager = await start(rootE, overridden.settings.mcp);
    const lazy = await start(rootL, [mkEntry('on-demand')]);
    const [all, cold] = await Promise.all([snap(rootE), snap(rootL)]);
    const names = owner => [...owner.tools.keys()].filter(n => n.startsWith(a)).sort();
    check('mcp: eager default / on-demand / unrelated scopes', [names(rootE).length, names(rootL), names(outside)], [70, [load], [blocked]]);
    check('mcp: lazy masks global homonym before load, other project retains it', [(await call(rootL, blocked)).isError, await ok(outside, blocked)], [true, 'global fixture']);
    check('mcp: all non-reserved tool schemas absent initially', cold.tools.filter(d => d.name.startsWith(a)).map(d => d.name), [load]);
    truthy('mcp: cold directory has names, no second description lines or full schemas', cold.prompt.includes('lookup_23') && !cold.prompt.includes('SCHEMA_SECOND_LINE') && !cold.prompt.includes('x'.repeat(25)));
    truthy('mcp: actual schema plus prompt bytes drop by >80% on a >100KB fixture', all.bytes > 100_000 && cold.bytes < all.bytes / 5);
    check('mcp: connected summary does not require loading tools', [eager.summary()[0].status, lazy.summary()[0].status], ['connected', 'connected']);
    for (const [language, marker] of [['en', 'on-demand'], ['zh', '按需']]) {
      truthy('mcp: localized loading mode ' + language, inLang(language, () => mcpStateText({ hub: lazy }, ['sample'])).includes(marker));
      check('mcp: legacy eager status unchanged ' + language, inLang(language, () => String(eager.summary()[0].detail)), language === 'zh' ? '70 个工具' : '70 tools');
    }
    truthy('mcp: root server instructions retained', cold.prompt.includes('Use the workspace sample catalog.'));
    check('mcp: root resource provider retained', (await ok(rootL, 'list_mcp_resources', { server: 'sample' })).resources[0].uri, 'demo://note');
    check('mcp: other project has no resource tools', outside.tools.has('list_mcp_resources'), false);
    const eagerResult = await ok(rootE, echo);
    // The server's own load_tools is still an ordinary tool in eager mode, not the loader.
    truthy('mcp: eager reserved name still calls upstream', (await ok(rootE, load)).content[0].text.endsWith(':load_tools'));
    check('mcp: lazy reserved upstream entry cannot be loaded', (await call(rootL, load, { tools: ['load_tools'] })).isError, true);
    const before = capture(rootL);
    await ok(rootL, load, { tools: ['echo', 'update', 'old_only', 'echo'] });
    await ok(rootL, load, { tools: ['echo'] });
    check('mcp: pinned step rejects even after loading', (await call(rootL, echo, {}, before)).error?.info?.code, 'UNKNOWN_TOOL');
    const rootResult = await ok(rootL, echo);
    truthy('mcp: qualified calls reach the correct session', rootResult.content[0].text.endsWith(':1:echo') && rootResult.content[0].text !== eagerResult.content[0].text);
    const after = await snap(rootL);
    truthy('mcp: only selected schemas added', after.bytes > cold.bytes && after.bytes < all.bytes / 4 && !after.tools.some(d => d.name.endsWith('lookup_63')));
    const dotted = names(rootE).find(n => n.startsWith(a + 'dotted_name_'));
    truthy('mcp: normalized public suffix advertised', !!dotted && cold.prompt.includes(dotted.slice(a.length)));
    if (dotted) { await ok(rootL, load, { tools: [dotted.slice(a.length)] }); truthy('mcp: normalized catalog key calls original wire name', (await ok(rootL, dotted)).content[0].text.endsWith(':dotted.name')); }
    const childMount = await attach(lazy, child, { allow: [echo, a + 'old_only'], deny: [a + 'old_only'] });
    await attach(lazy, sibling, { deny: [a + 'blocked'] });
    await attach(lazy, noLoader, { deny: [load] });
    const childCold = await snap(child), siblingCold = await snap(sibling);
    check('mcp: each agent starts with only its own loader', [names(child), names(sibling), names(noLoader)], [[load], [load], []]);
    truthy('mcp: allow/deny apply before catalog rendering', childCold.prompt.includes('echo') && !childCold.prompt.includes('lookup_23') && !childCold.prompt.includes('old_only') && !siblingCold.prompt.includes('blocked'));
    check('mcp: mixed allowed and forbidden request is atomic', [(await call(child, load, { tools: ['echo', 'blocked'] })).isError, names(child)], [true, [load]]);
    check('mcp: empty load and forged call refused', [(await call(child, load, { tools: [] })).isError, (await call(child, a + 'blocked')).isError], [true, true]);
    const capturedChildLoader = child.tools.get(load);
    let wrongCallerDenied = false;
    try { await capturedChildLoader.execute({ tools: ['echo'] }, { agent: sibling, signal: AbortSignal.timeout(1000) }); } catch { wrongCallerDenied = true; }
    check('mcp: loader verifies caller scope', [wrongCallerDenied, names(child), names(sibling)], [true, [load], [load]]);
    await ok(child, load, { tools: ['echo'] });
    check('mcp: child calls use existing root connection, sibling still cold', [(await ok(child, echo)).content[0].text, names(sibling)], [rootResult.content[0].text, [load]]);
    cleanup.push(global(a + 'lookup_62')); // Registered later than the views: cannot depend on the order of activation.
    check('mcp: dynamic global homonym not visible through lazy or child filter', [rootL.tools.has(a + 'lookup_62'), child.tools.has(a + 'lookup_62'), sibling.tools.has(blocked)], [false, false, false]);
    await ok(rootL, load, { tools: ['blocked', 'lookup_62'] });
    truthy('mcp: loaded original calls project, never homonymous global', (await ok(rootL, blocked)).content[0].text.endsWith(':blocked'));
    check('mcp: deny cannot fall back to same global name', (await call(sibling, blocked)).isError, true);
    await ok(rootL, update);
    truthy('mcp: notification updates cold catalog', await waitFor(async () => { const text = (await snap(sibling)).prompt; return text.includes('new_only') && !text.includes('old_only'); }));
    check('mcp: removed selection retired for root', rootL.tools.has(a + 'old_only'), false);
    truthy('mcp: retained selection uses current generation', (await ok(child, echo)).content[0].text.endsWith(':2:echo'));
    await ok(rootL, update, { exitAfterReply: true });
    truthy('mcp: same selections recover on a fresh stdio connection', await waitFor(async () => {
      const result = await call(child, echo);
      if (result.isError) return false;
      const identity = result.value.content[0].text;
      return identity.endsWith(':1:echo') && identity !== rootResult.content[0].text;
    }));
    truthy('mcp: disappearing selection does not auto-load if it returns', !rootL.tools.has(a + 'old_only') && (await snap(rootL)).prompt.includes('old_only'));
    await childMount.dispose();
    check('mcp: child disposal leaves only inherited globals, not parent/sibling selections', [names(child), rootL.tools.has(echo), sibling.tools.has(load)], [[blocked, a + 'lookup_62'].sort(), true, true]);
    const replacement = mkEntry('on-demand');
    const gate = path.join(tmp, 'reloading.flag');
    replacement.env = { ...replacement.env, LIST_GATE: gate };
    const restarting = lazy.restart(replacement, resolver);
    try {
      truthy('mcp: replacement reached deliberately delayed discovery', await waitFor(() => fs.existsSync(gate + '.started')));
      const interim = await snap(rootL);
      check('mcp: named reload never offers previously discovered global homonyms during rediscovery',
        [interim.tools.some(d => d.name === blocked || d.name === a + 'lookup_62'), sibling.tools.has(blocked), (await call(rootL, blocked)).isError, await ok(outside, blocked)],
        [false, false, true, 'global fixture']);
    } finally { fs.writeFileSync(gate, 'resume'); await restarting; }
    check('mcp: named reload resets selection, not global/child isolation', [rootL.tools.has(blocked), rootL.tools.has(a + 'lookup_62'), sibling.tools.has(blocked), await ok(outside, blocked)], [false, false, false, 'global fixture']);
    await lazy.disposeAll();
    check('mcp: releasing project view restores original inherited registrations', [await ok(rootL, blocked), await ok(sibling, blocked)], ['global fixture', 'global fixture']);
    console.log(`MCP fixture (tools JSON + rendered prompt, bytes): eager=${all.bytes}, lazy=${cold.bytes}, loaded=${after.bytes}`);

    await testHttp({ root, start, resolver, logFile, check, truthy, ok, call, inLang, snap });
  } finally {
    for (const dispose of cleanup.reverse()) await dispose();
    for (const agent of [rootE, rootL, child, sibling, noLoader, outside]) await agent.ctx.fiber.dispose();
  }
}

async function testHttp({ root, start, resolver, logFile, check, truthy, ok, call, inLang, snap }) {
  const owner = scopedAgent(root, { id: 'http' });
  const key = 'fixture-diagnostic-secret', secretUrl = 'fixture-query-secret';
  let refused = false, expireOnce = false, sessions = 0, calls = 0, seenAuth = '', seenPath = '';
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let text = ''; for await (const chunk of req) text += chunk;
    const q = JSON.parse(text); seenPath = req.url; seenAuth = req.headers.authorization;
    if (q.id === undefined) { res.writeHead(202).end(); return; }
    if (expireOnce && q.method === 'tools/call') { expireOnce = false; res.writeHead(404).end('unknown session'); return; }
    if (refused && q.method !== 'server/discover') {
      res.writeHead(500, { 'content-type': 'text/plain' }).end(`fixture refused ${req.headers.authorization} ${req.url}`); return;
    }
    const result = q.method === 'initialize' ? (sessions++, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'http-fixture', version: '1' }, instructions: 'HTTP sample instructions' })
      : q.method === 'tools/list' ? { tools: [{ name: 'identity', inputSchema: { type: 'object' } }] }
      : q.method === 'tools/call' ? { content: [{ type: 'text', text: 'session ' + sessions + ' call ' + (++calls) }] }
      : undefined;
    res.writeHead(200, { 'content-type': 'application/json', ...(q.method === 'initialize' ? { 'mcp-session-id': 'session-' + sessions } : {}) }).end(JSON.stringify({ jsonrpc: '2.0', id: q.id, ...(result ? { result } : { error: { code: -32601, message: 'unsupported' } }) }));
  });
  const hostLog = [];
  const off = root.logger.exporter({ levels: { default: 3 }, export: m => hostLog.push(Logger.format({}, m)) });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}/mcp?key=${secretUrl}`;
  const entry = { serverName: 'remote', transport: 'streamable-http', url, headers: { Authorization: `Bearer ${key}` }, toolLoading: 'on-demand', reconnect: { enabled: true, initialDelayMs: 100, maxDelayMs: 200, maxAttempts: 10 } };
  const stable = { serverName: 'neighbor', transport: 'stdio', command: process.execPath, args: [fixturePath] };
  try {
    const hub = await start(owner, [entry, stable]);
    check('http: actual connection received resolved credentials', [seenAuth, seenPath], [`Bearer ${key}`, `/mcp?key=${secretUrl}`]);
    const loader = 'mcp__remote__load_tools', identity = 'mcp__remote__identity';
    truthy('http: eager sibling; lazy HTTP exposes catalog only', owner.tools.has(loader) && !owner.tools.has(identity) && (await snap(owner)).prompt.includes('HTTP sample instructions'));
    await ok(owner, loader, { tools: ['identity'] });
    check('http: loaded tool uses official HTTP client', (await ok(owner, identity)).content[0].text, 'session 1 call 1');
    expireOnce = true;
    check('http: refused session call recovers once via official supervisor', (await ok(owner, identity)).content[0].text, 'session 2 call 2');
    check('http: loaded selection retained after automatic reconnect', (await ok(owner, identity)).content[0].text, 'session 2 call 3');
    const other = owner.tools.get('mcp__neighbor__echo');
    const neighborPid = (await ok(owner, 'mcp__neighbor__echo')).content[0].text;
    refused = true;
    // Use a strict initial failure whose response deliberately echoes both credentials. Test both reporting paths.
    await hub.restart({ ...entry, failOnStartupError: true }, resolver);
    const status = hub.summary().find(v => v.name === 'remote');
    check('http: startup failure reported not connected', status?.status, 'failed');
    const views = ['en', 'zh'].map(lang => inLang(lang, () => mcpStateText({ hub }, ['remote'])));
    for (const [label, diagnostic] of [['Host log', hostLog.join('\n')], ['project log', fs.readFileSync(logFile, 'utf8')], ...views.map((v,i) => ['status ' + i,v])]) {
      check(`http: ${label} omits secrets`, [diagnostic.includes(key), diagnostic.includes(secretUrl), diagnostic.includes(url)], [false, false, false]);
    }
    // Retry the initial handshake once the HTTP provider recovers; no second named reload should be necessary.
    await hub.restart(entry, resolver);
    truthy('http: failed initial handshake is visibly retrying', ['reconnecting', 'retrying'].includes(hub.summary().find(v => v.name === 'remote')?.status));
    refused = false;
    truthy('http: automatic reconnect publishes loader', await waitFor(() => owner.tools.has(loader) && hub.summary().find(v => v.name === 'remote')?.status === 'connected'));
    await ok(owner, loader, { tools: ['identity'] });
    truthy('http: recovered native call succeeds', !(await call(owner, identity)).isError);
    check('http: named reload leaves sibling definition and PID alone', [owner.tools.get('mcp__neighbor__echo') === other, (await ok(owner, 'mcp__neighbor__echo')).content[0].text], [true, neighborPid]);
  } finally {
    await owner.ctx.fiber.dispose();
    off(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
}
