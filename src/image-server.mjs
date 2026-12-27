// The MCP server with the tool that draws, inside this process. It has the interface of an Upstream of the gateway.
import { MAX_REFERENCES } from './images.mjs';

const string = description => ({type: 'string', description});
const TOOL = {
  name: 'imagegen',
  description: 'Generate an image, or a new version of existing ones, and save it as PNG. Describe everything that matters in `prompt`: subject, style, composition, colors, any text in the image, and what to take from each reference and what to leave unchanged. To edit an image, pass it in `references`. An image takes up to a few minutes. Returns the path and the size, not the picture.',
  inputSchema: {type: 'object', additionalProperties: false, required: ['prompt', 'out'], properties: {
    prompt: string('What to draw.'),
    out: string('Absolute path of the PNG to create or replace. Its folder must exist.'),
    references: {type: 'array', items: {type: 'string'}, maxItems: MAX_REFERENCES, description: `Absolute paths of up to ${MAX_REFERENCES} PNG, JPEG or WebP images, 20 MB each. The prompt may call them image 1, image 2 and so on.`},
    transparentBackground: {type: 'boolean', description: 'Leave the background transparent.'},
  }},
};
const isPath = v => typeof v === 'string' && v.startsWith('/');

function wrong({prompt, out, references, transparentBackground}) {
  if (typeof prompt !== 'string' || !prompt.trim()) return '`prompt` must be a non-empty string';
  if (!isPath(out)) return '`out` must be an absolute path';
  if (references !== undefined && !(Array.isArray(references) && references.every(isPath))) return '`references` must be a list of absolute paths';
  if (transparentBackground !== undefined && typeof transparentBackground !== 'boolean') return '`transparentBackground` must be true or false';
  return null;
}
const answer = (value, isError = false) => ({result: {content: [{type: 'text', text: JSON.stringify(value)}], ...(isError ? {isError} : {})}});

export class ImageServer {
  #draw;
  /** draw(args, signal) returns {path, width, height, bytes} or throws. */
  constructor(draw) { this.#draw = draw; }
  async request(method, params, signal) {
    switch (method) {
      case 'initialize': return {result: {protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: {tools: {}}, serverInfo: {name: 'images', version: '1'}}};
      case 'ping': return {result: {}};
      case 'tools/list': return {result: {tools: [TOOL]}};
      case 'tools/call': {
        if (params?.name !== TOOL.name) return {error: {code: -32602, message: 'No such tool'}};
        const {prompt, out, references, transparentBackground} = params.arguments ?? {};
        const args = {prompt, out, ...(references != null ? {references} : {}), ...(transparentBackground != null ? {transparentBackground} : {})};
        const problem = wrong(args);
        if (problem) return answer({code: 'invalid_input', message: problem}, true);
        try { return answer(await this.#draw(args, signal)); } catch (e) { return answer({code: e.code ?? 'internal', message: e.message, ...e.data}, true); }
      }
      default: return {error: {code: -32601, message: 'Not supported'}};
    }
  }
  close() {}
}
