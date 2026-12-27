// Loaded into the APP of a test with NODE_OPTIONS: the generator of images belongs to OpenAI, and a stand-in for the model
// does not get it. Here it is one more tool of the client; it answers with a PNG that repeats the prompt and the references.
// Like the real one it reads no files for a session without an environment, and takes the last images of the session.

if (process.argv[1]?.endsWith('/pappai-app-codex/src/main.mjs')) {
  const { AppServer } = await import('/workspace/pkgs/node_modules/@flinbein/pappai-app-codex/src/server.mjs');
  const rpc = AppServer.prototype.rpc, wrapped = new WeakSet(), seen = new Map();
  AppServer.prototype.rpc = function (method, params, ...rest) {
    if (method === 'turn/start') seen.set(params.threadId, params.input.filter(i => i.type === 'image').map(i => Buffer.from(i.url.split(',')[1], 'base64')));
    if (method === 'thread/start' && params.experimentalRawEvents) {
      if (!wrapped.has(this)) {
        wrapped.add(this);
        const own = this.handlers.get('item/tool/call');
        this.handlers.set('item/tool/call', async p => {
          if (p.tool !== 'image_gen__imagegen') return own(p);
          const {num_last_images_to_include: n, referenced_image_paths: paths} = p.arguments;
          if (paths?.length) return {success: false, contentItems: [{type: 'inputText', text: 'referenced image paths are unavailable. Select a ready environment.'}]};
          const head = Buffer.alloc(24);
          Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(head); head.writeUInt32BE(640, 16); head.writeUInt32BE(480, 20);
          const data = Buffer.concat([head, Buffer.from(p.arguments.prompt), ...(n ? seen.get(p.threadId).slice(-n) : []), Buffer.alloc(1_500_000, 5)]);
          return {success: true, structuredContent: {image_url: `data:image/png;base64,${data.toString('base64')}`}};
        });
      }
      params = {...params, dynamicTools: [...params.dynamicTools, {type: 'function', name: 'image_gen__imagegen', description: 'x', inputSchema: {type: 'object', properties: {}}, outputSchema: {type: 'object', properties: {}}}]};
    }
    return rpc.call(this, method, params, ...rest);
  };
}
