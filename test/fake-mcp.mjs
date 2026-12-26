// An MCP server on stdio for the gateway: `whoami` tells its arguments, `crash` ends it, `slow` never answers.
import readline from 'node:readline';
const [, , name, failure] = process.argv;
if (failure) { console.error(JSON.stringify({code: failure, message: 'refused'})); process.exit(1); }
let calls = 0;
readline.createInterface({input: process.stdin}).on('line', l => {
  const m = JSON.parse(l);
  if (m.method === 'notifications/cancelled') console.error('cancelled');
  if (m.id === undefined) return;
  const reply = result => console.log(JSON.stringify({jsonrpc: '2.0', id: m.id, result}));
  if (m.method === 'initialize') reply({protocolVersion: m.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name, version: '1'}});
  else if (m.method === 'tools/list') reply({tools: ['whoami', 'crash', 'slow'].map(n => ({name: n, description: n, inputSchema: {type: 'object', properties: {}}}))});
  else if (m.params?.name === 'crash') process.exit(0);
  else if (m.params?.name === 'slow') { /* never */ } else reply({content: [{type: 'text', text: `${name} ${++calls}`}]});
});
