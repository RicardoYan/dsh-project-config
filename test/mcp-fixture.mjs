// A local newline-delimited JSON-RPC fixture. No external executables, network, credentials or model.
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const { PID_DIR, CATALOG_SIZE, LIST_DELAY, LIST_GATE, STDERR_SAMPLE } = process.env;
let revision = 1;
const send = (packet) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
const tool = (name, description = name, properties = {}) => ({ name, description, inputSchema: { type: 'object', properties } });
function tools() {
  if (!CATALOG_SIZE) return [tool('echo')];
  const properties = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['filter_' + i, {
    type: 'string', description: 'Optional exact value for the selected field. '.repeat(4),
  }]));
  return [tool('echo', `Echo revision ${revision}.\nSCHEMA_SECOND_LINE`, properties),
    tool('update', 'Switch catalog revision', { exitAfterReply: { type: 'boolean' } }), tool('blocked'), tool('load_tools'), tool('dotted.name'), tool(revision === 1 ? 'old_only' : 'new_only'),
    ...Array.from({ length: Number(CATALOG_SIZE) }, (_, i) => tool(`lookup_${i}`, 'Catalog summary for lookup ' + i + ': ' + 'x'.repeat(180) + '\nSCHEMA_SECOND_LINE', properties))];
}
const lines = createInterface({ input: process.stdin });
lines.on('line', async line => {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) return;
  switch (method) {
    case 'initialize':
      if (PID_DIR) fs.writeFileSync(path.join(PID_DIR, `${process.pid}.pid`), '');
      if (STDERR_SAMPLE) {
        // The worker deliberately fails *after* writing the diagnostic, so the
        // adapter must sanitize both the outward stderr fd and its retained tail.
        process.stderr.write('sample startup refusal: ' + STDERR_SAMPLE + '\n', () => process.exit(1));
        return;
      }
      return send({ id, result: { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true }, resources: {} },
        serverInfo: { name: 'fixture', version: '1' }, instructions: 'Use the workspace sample catalog.' } });
    case 'tools/list':
      if (LIST_GATE) {
        fs.writeFileSync(LIST_GATE + '.started', 'listing');
        const deadline = Date.now() + 15000;
        while (!fs.existsSync(LIST_GATE)) {
          if (Date.now() >= deadline) throw new Error('fixture discovery gate timed out');
          await new Promise(resolve => setTimeout(resolve, 15));
        }
      }
      if (LIST_DELAY) await new Promise(resolve => setTimeout(resolve, Number(LIST_DELAY)));
      return send({ id, result: { tools: tools() } });
    case 'tools/call': {
      if (params.name === 'update') revision++;
      send({ id, result: { content: [{ type: 'text', text: `${process.pid}:${revision}:${params.name}` }] } });
      if (params.name === 'update' && params.arguments?.exitAfterReply) setTimeout(() => process.exit(0), 30);
      else if (params.name === 'update') send({ method: 'notifications/tools/list_changed' });
      return;
    }
    case 'resources/list': return send({ id, result: { resources: [{ name: 'note', uri: 'demo://note' }] } });
    case 'resources/read': return send({ id, result: { contents: [{ uri: 'demo://note', text: 'sample resource' }] } });
    case 'ping': return send({ id, result: {} });
    default: return send({ id, error: { code: -32601, message: 'Method not found' } });
  }
});
