#!/usr/bin/env node
// lv-mcp.mjs — MCP stdio adapter for the line-vectorizer local AI bridge.
// Forwards tool calls to the lv-bridge.mjs daemon on 127.0.0.1 (starting it automatically if needed).
// Add to an MCP client (Claude Code etc.):
//   {"command":"node","args":["<path>/lv-mcp.mjs"]}
// No npm dependencies (Node >= 18); MCP messages are newline-delimited JSON-RPC on stdio.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON = path.join(__dirname, 'lv-bridge.mjs');
const CONTROL_FILE = path.join(os.homedir(), '.lv-bridge', 'control.json');
const DEFAULT_PORT = 17373;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readControl() {
  try {
    return JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function statusOk(port, token) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/status`, {
      headers: { 'X-LV-Control': token },
    });
    return res.ok;
  } catch {
    return false;
  }
}

let daemonInfo = null;

async function ensureDaemon() {
  if (daemonInfo) return daemonInfo;
  let ctl = readControl();
  if (ctl && ctl.port && ctl.controlToken && (await statusOk(ctl.port, ctl.controlToken))) {
    daemonInfo = ctl;
    return ctl;
  }
  const port = (ctl && ctl.port) || Number(process.env.LV_BRIDGE_PORT || DEFAULT_PORT);
  const child = spawn(process.execPath, [DAEMON, '--port', String(port), '--daemon'], {
    detached: true,
    stdio: 'ignore',
    cwd: process.env.LV_BRIDGE_WORKDIR || process.cwd(),
  });
  child.unref();
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    await sleep(150);
    ctl = readControl();
    if (ctl && ctl.controlToken && (await statusOk(ctl.port, ctl.controlToken))) {
      daemonInfo = ctl;
      return ctl;
    }
  }
  throw new Error(
    'could not reach or start lv-bridge daemon: run "node lv-bridge.mjs" manually in a terminal and check its output'
  );
}

async function rpc(method, params) {
  const ctl = await ensureDaemon();
  const res = await fetch(`http://127.0.0.1:${ctl.port}/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-LV-Control': ctl.controlToken },
    body: JSON.stringify({ method, params: params || {} }),
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!data.ok) throw new Error(data.error || 'bridge error');
  return data.result;
}

async function getGuide() {
  const ctl = await ensureDaemon();
  const res = await fetch(`http://127.0.0.1:${ctl.port}/guide`, {
    headers: { 'X-LV-Control': ctl.controlToken },
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!data.ok) throw new Error(data.error || 'bridge error');
  return data.guide;
}

// ------------------------------------------------------------ tool table

const TOOLS = [
  {
    name: 'lv_guide',
    description:
      'Read the line-vectorizer AI playbook: coordinate system, recommended workflow, tool list and examples. Call this first.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'lv_get_state',
    description:
      'Get the current canvas state: image size/DPI, whether the worker field is prepared, graph counts, selection, history timeline, view, settings.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'lv_get_graph',
    description:
      'Get graph nodes/edges. detail="summary" (default) returns ids, endpoints, bbox, length, bezier flag; "full" also returns rawPoints/beziers/widthHandles. Filter by bbox [x0,y0,x1,y1] (world px) or ids.',
    inputSchema: {
      type: 'object',
      properties: {
        detail: { type: 'string', enum: ['summary', 'full'] },
        bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
        ids: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'lv_render',
    description:
      'Render the canvas (base image + vector overlay) for a world bbox at a chosen scale and return it as an image. Default: whole image, long edge <= 1024px, layers base+edges+nodes+labels on. Use layers.grid=true and/or edgeLabels=true for coordinate/id labels; highlight=[edgeIds] to mark edges; pass a small bbox with scale=1 for 1:1 detail. Returns calibration: worldX = bbox[0] + pxX/scaleX, worldY = bbox[1] + pxY/scaleY.',
    inputSchema: {
      type: 'object',
      properties: {
        bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
        scale: { type: 'number' },
        maxSide: { type: 'number' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
        quality: { type: 'number' },
        layers: {
          type: 'object',
          properties: {
            base: { type: 'boolean' },
            edges: { type: 'boolean' },
            nodes: { type: 'boolean' },
            labels: { type: 'boolean' },
            grid: { type: 'boolean' },
          },
        },
        highlight: { type: 'array', items: { type: 'string' } },
        highlightNodes: { type: 'array', items: { type: 'string' } },
        gridStep: { type: 'number' },
        edgeLabels: { type: 'boolean' },
      },
    },
  },
  {
    name: 'lv_image',
    description:
      'Render only the base line-art image (no vector overlay) for a world bbox — for clean ink inspection. Same calibration fields as lv_render.',
    inputSchema: {
      type: 'object',
      properties: {
        bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
        scale: { type: 'number' },
        maxSide: { type: 'number' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
        quality: { type: 'number' },
        grid: { type: 'boolean' },
        labels: { type: 'boolean' },
      },
    },
  },
  {
    name: 'lv_probe',
    description:
      'Snap a world point to the nearest ink centerline (within radius px) and report distance moved, ink width there, and whether it is on ink. Use to refine endpoints before lv_add_line.',
    inputSchema: {
      type: 'object',
      properties: {
        point: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          required: ['x', 'y'],
        },
        radius: { type: 'number' },
      },
      required: ['point'],
    },
  },
  {
    name: 'lv_add_line',
    description:
      'Trace along the ink from start to end with the app pathfinder and commit the line (undoable). Give start/end as {x,y} (snapped to the centerline) or reference existing nodes with startNodeId/endNodeId. Returns edgeId, node ids, length. Chain segments by passing the returned endNodeId as the next startNodeId.',
    inputSchema: {
      type: 'object',
      properties: {
        start: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
        end: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
        startNodeId: { type: 'string' },
        endNodeId: { type: 'string' },
        stiffness: { type: 'number' },
        step: { type: 'number' },
        snapRadius: { type: 'number' },
      },
    },
  },
  {
    name: 'lv_batch',
    description:
      'Execute a list of {method, params} raw bridge methods sequentially in one round trip. Useful for committing many lines or edits at once.',
    inputSchema: {
      type: 'object',
      properties: {
        ops: {
          type: 'array',
          items: {
            type: 'object',
            properties: { method: { type: 'string' }, params: { type: 'object' } },
            required: ['method'],
          },
        },
        stopOnError: { type: 'boolean' },
      },
      required: ['ops'],
    },
  },
  {
    name: 'lv_edit',
    description:
      'Topology edits. action: split {edgeId, at:{x,y}}, delete_edges {ids}, delete_nodes {ids}, clear_all, merge_lines {edgeIds}, merge_endpoints {a,b}, dissolve {id}, smart_crosses. All undoable.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'split',
            'delete_edges',
            'delete_nodes',
            'clear_all',
            'merge_lines',
            'merge_endpoints',
            'dissolve',
            'smart_crosses',
          ],
        },
        edgeId: { type: 'string' },
        at: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
        ids: { type: 'array', items: { type: 'string' } },
        edgeIds: { type: 'array', items: { type: 'string' } },
        a: { type: 'string' },
        b: { type: 'string' },
        id: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'lv_bezier',
    description:
      'Bezier operations. action: convert {edgeIds?}, refit {edgeIds?}, get_anchors {edgeId}, add_anchor {edgeId, segIndex?, t?}, remove_anchor {edgeId, anchorIndex, breakLine?}, move_anchor {edgeId, anchorIndex, to:{x,y}, snap?}, move_handle {edgeId, segIndex, which:"c1"|"c2", to:{x,y}}, set_handle_align {edgeId, anchorIndex, aligned}. Undoable.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'convert',
            'refit',
            'get_anchors',
            'add_anchor',
            'remove_anchor',
            'move_anchor',
            'move_handle',
            'set_handle_align',
          ],
        },
        edgeId: { type: 'string' },
        edgeIds: { type: 'array', items: { type: 'string' } },
        segIndex: { type: 'number' },
        t: { type: 'number' },
        anchorIndex: { type: 'number' },
        breakLine: { type: 'boolean' },
        to: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
        snap: { type: 'boolean' },
        which: { type: 'string', enum: ['c1', 'c2'] },
        aligned: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'lv_width',
    description:
      'Line width operations. action: get {edgeId}, uniform {edgeId, px|mm}, set_handles {edgeId, updates:[{index, px|mm}]}, scale {factor}, auto {edgeIds?} (measure from ink). Undoable.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'uniform', 'set_handles', 'scale', 'auto'] },
        edgeId: { type: 'string' },
        edgeIds: { type: 'array', items: { type: 'string' } },
        px: { type: 'number' },
        mm: { type: 'number' },
        factor: { type: 'number' },
        updates: { type: 'array', items: { type: 'object' } },
      },
      required: ['action'],
    },
  },
  {
    name: 'lv_history',
    description: 'History operations. action: get, undo {steps?}, redo {steps?}, jump {index}, clear.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'undo', 'redo', 'jump', 'clear'] },
        steps: { type: 'number' },
        index: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'lv_tx',
    description:
      'Undo transaction. action="begin" {label} groups every following edit into one undo command; action="commit" {label?} pushes it. Use around an AI task so the user can revert it in one step.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['begin', 'commit'] },
        label: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'lv_view',
    description: 'Move the user-visible viewport: center {x,y} (or bbox) and/or scale.',
    inputSchema: {
      type: 'object',
      properties: {
        center: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
        bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
        scale: { type: 'number' },
      },
    },
  },
  {
    name: 'lv_file',
    description:
      'Disk access inside the bridge work directory. action: save {kind:"svg"|"lvc", path}, open {path} (.lvc project, .svg topology, or image), export_svg (returns SVG text).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['save', 'open', 'export_svg'] },
        kind: { type: 'string', enum: ['svg', 'lvc'] },
        path: { type: 'string' },
      },
      required: ['action'],
    },
  },
];

// ------------------------------------------------------------ tool dispatch

function omitUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

async function executeTool(name, args) {
  switch (name) {
    case 'lv_guide':
      return await getGuide();
    case 'lv_get_state':
      return await rpc('state.get', {});
    case 'lv_get_graph':
      return await rpc('graph.get', omitUndefined({ detail: args.detail, bbox: args.bbox, ids: args.ids }));
    case 'lv_render':
      return await rpc('view.render', omitUndefined(args));
    case 'lv_image':
      return await rpc('image.get', omitUndefined(args));
    case 'lv_probe':
      return await rpc('probe', omitUndefined({ point: args.point, radius: args.radius }));
    case 'lv_add_line':
      return await rpc('line.add', omitUndefined(args));
    case 'lv_batch':
      return await rpc('batch', omitUndefined({ ops: args.ops, stopOnError: args.stopOnError }));
    case 'lv_edit':
      return await editTool(args);
    case 'lv_bezier':
      return await bezierTool(args);
    case 'lv_width':
      return await widthTool(args);
    case 'lv_history':
      return await historyTool(args);
    case 'lv_tx':
      return await rpc(args.action === 'commit' ? 'tx.commit' : 'tx.begin', omitUndefined({ label: args.label }));
    case 'lv_view':
      return await rpc('view.focus', omitUndefined({ center: args.center, bbox: args.bbox, scale: args.scale }));
    case 'lv_file':
      return await fileTool(args);
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

async function editTool(a) {
  switch (a.action) {
    case 'split':
      return await rpc('edge.split', { edgeId: a.edgeId, at: a.at });
    case 'delete_edges':
      return await rpc('edges.delete', { ids: a.ids });
    case 'delete_nodes':
      return await rpc('nodes.delete', { ids: a.ids });
    case 'clear_all':
      return await rpc('lines.clear', {});
    case 'merge_lines':
      return await rpc('lines.merge', { edgeIds: a.edgeIds });
    case 'merge_endpoints':
      return await rpc('nodes.mergeEndpoints', { a: a.a, b: a.b });
    case 'dissolve':
      return await rpc('nodes.dissolve', { id: a.id });
    case 'smart_crosses':
      return await rpc('crosses.smart', {});
    default:
      throw new Error(`unknown lv_edit action: ${a.action}`);
  }
}

async function bezierTool(a) {
  switch (a.action) {
    case 'convert':
      return await rpc('bezier.convert', omitUndefined({ edgeIds: a.edgeIds }));
    case 'refit':
      return await rpc('bezier.refit', omitUndefined({ edgeIds: a.edgeIds }));
    case 'get_anchors':
      return await rpc('bezier.getAnchors', { edgeId: a.edgeId });
    case 'add_anchor':
      return await rpc(
        'bezier.addAnchor',
        omitUndefined({ edgeId: a.edgeId, segIndex: a.segIndex, t: a.t })
      );
    case 'remove_anchor':
      return await rpc(
        'bezier.removeAnchor',
        omitUndefined({ edgeId: a.edgeId, anchorIndex: a.anchorIndex, breakLine: a.breakLine })
      );
    case 'move_anchor':
      return await rpc(
        'bezier.moveAnchor',
        omitUndefined({ edgeId: a.edgeId, anchorIndex: a.anchorIndex, to: a.to, snap: a.snap })
      );
    case 'move_handle':
      return await rpc(
        'bezier.moveHandle',
        omitUndefined({ edgeId: a.edgeId, segIndex: a.segIndex, which: a.which, to: a.to })
      );
    case 'set_handle_align':
      return await rpc('bezier.setHandleAlign', {
        edgeId: a.edgeId,
        anchorIndex: a.anchorIndex,
        aligned: a.aligned,
      });
    default:
      throw new Error(`unknown lv_bezier action: ${a.action}`);
  }
}

async function widthTool(a) {
  switch (a.action) {
    case 'get':
      return await rpc('width.get', { edgeId: a.edgeId });
    case 'uniform':
      return await rpc(
        'width.uniform',
        omitUndefined({ edgeId: a.edgeId, px: a.px, mm: a.mm })
      );
    case 'set_handles':
      return await rpc(
        'width.setHandles',
        omitUndefined({ edgeId: a.edgeId, updates: a.updates })
      );
    case 'scale':
      return await rpc('width.scale', { factor: a.factor });
    case 'auto':
      return await rpc('width.auto', omitUndefined({ edgeIds: a.edgeIds }));
    default:
      throw new Error(`unknown lv_width action: ${a.action}`);
  }
}

async function historyTool(a) {
  switch (a.action) {
    case 'get':
      return await rpc('history.get', {});
    case 'undo':
      return await rpc('history.undo', omitUndefined({ steps: a.steps }));
    case 'redo':
      return await rpc('history.redo', omitUndefined({ steps: a.steps }));
    case 'jump':
      return await rpc('history.jump', { index: a.index });
    case 'clear':
      return await rpc('history.clear', {});
    default:
      throw new Error(`unknown lv_history action: ${a.action}`);
  }
}

async function fileTool(a) {
  switch (a.action) {
    case 'export_svg':
      return await rpc('export.svg', {});
    case 'save':
      return await rpc('file.save', omitUndefined({ kind: a.kind, path: a.path }));
    case 'open':
      return await rpc('file.open', { path: a.path });
    default:
      throw new Error(`unknown lv_file action: ${a.action}`);
  }
}

// ------------------------------------------------------------ MCP stdio

function formatToolResult(result) {
  if (
    result &&
    typeof result === 'object' &&
    typeof result.image === 'string' &&
    result.image.startsWith('data:')
  ) {
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(result.image);
    if (m) {
      const meta = { ...result };
      delete meta.image;
      return [
        { type: 'image', data: m[2], mimeType: m[1] },
        { type: 'text', text: JSON.stringify(meta) },
      ];
    }
  }
  return [{ type: 'text', text: JSON.stringify(result === undefined ? null : result) }];
}

async function handleRequest(method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'line-vectorizer-bridge', version: '0.1.0' },
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call': {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      try {
        const result = await executeTool(name, args);
        return { content: formatToolResult(result) };
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Error: ${err && err.message ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
    case 'resources/list':
      return {
        resources: [
          {
            uri: 'lv://guide',
            name: 'line-vectorizer AI guide',
            description: 'Coordinate system, workflow and tool usage for editing the line-vectorizer canvas',
            mimeType: 'text/markdown',
          },
          {
            uri: 'lv://skill',
            name: 'line-vectorizer agent skill',
            description: 'Claude Code Skill (SKILL.md) that routes and guides an LLM through the lv_* tools',
            mimeType: 'text/markdown',
          },
        ],
      };
    case 'resources/read': {
      const uri = params && params.uri;
      if (uri === 'lv://guide') {
        const guide = await getGuide();
        return { contents: [{ uri, mimeType: 'text/markdown', text: guide }] };
      }
      if (uri === 'lv://skill') {
        const skill = fs.readFileSync(path.join(__dirname, 'SKILL.md'), 'utf8');
        return { contents: [{ uri, mimeType: 'text/markdown', text: skill }] };
      }
      throw new Error(`unknown resource: ${uri}`);
    }
    default:
      throw new Error(`method not supported: ${method}`);
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined) return; // notification (e.g. notifications/initialized)
  try {
    const result = await handleRequest(msg.method, msg.params || {});
    send({ jsonrpc: '2.0', id: msg.id, result });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32000, message: err && err.message ? err.message : String(err) },
    });
  }
});
rl.on('close', () => {
  process.exit(0);
});
