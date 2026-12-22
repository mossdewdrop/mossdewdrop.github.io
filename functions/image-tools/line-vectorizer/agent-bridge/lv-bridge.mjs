#!/usr/bin/env node
// lv-bridge.mjs — line-vectorizer local AI bridge daemon.
//
// Listens on 127.0.0.1 only. The web page long-polls /poll with the pairing code; AI clients call /rpc
// (or use lv-mcp.mjs). Zero npm dependencies (Node >= 18).
//
// Usage:
//   node lv-bridge.mjs [--port 17373] [--workdir <dir>] [--serve <built-line-vectorizer-dir>] [--daemon]
//
// Security model:
//   - binds 127.0.0.1, rejects non-loopback Host headers (DNS rebinding protection)
//   - page endpoints (/poll, /result, /status) require the pairing code printed at startup (X-LV-Token)
//   - AI endpoints (/rpc, /guide, /status) require the control token (X-LV-Control) stored in
//     ~/.lv-bridge/control.json, which lv-mcp.mjs reads; web pages never see it
//   - file.* operations are confined to --workdir

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

function argValue(flag, def) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def;
}

const PORT = Number(argValue('--port', process.env.LV_BRIDGE_PORT || 17373));
const WORKDIR = path.resolve(argValue('--workdir', process.env.LV_BRIDGE_WORKDIR || process.cwd()));
const SERVE_DIR = argValue('--serve', null);
const QUIET = argv.includes('--daemon');

const CONTROL_DIR = path.join(os.homedir(), '.lv-bridge');
const CONTROL_FILE = path.join(CONTROL_DIR, 'control.json');

const TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function randomCode(len) {
  const buf = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += TOKEN_ALPHABET[buf[i] % TOKEN_ALPHABET.length];
  return out;
}
const pairToken = `${randomCode(4)}-${randomCode(4)}`;
const controlToken = crypto.randomBytes(24).toString('hex');

// ------------------------------------------------------------ state

/** Commands waiting to be delivered to the page */
const queue = [];
/** id -> { resolve, reject, timer } */
const pending = new Map();
let cmdSeq = 0;
/** Active long-poll request from the page: { req, res, timer } | null */
let pendingPoll = null;
let lastPollAt = 0;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.bat': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

// ------------------------------------------------------------ helpers

function corsHeaders(req) {
  const origin = req.headers.origin || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-LV-Token, X-LV-Control',
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Max-Age': '600',
  };
}

function sendJson(req, res, status, obj) {
  const body = JSON.stringify(obj);
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(req),
    });
    res.end(body);
  } catch {
    // response already closed
  }
}

function sendEmpty(req, res, status) {
  try {
    res.writeHead(status, corsHeaders(req));
    res.end();
  } catch {
    // response already closed
  }
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pageAlive() {
  return pendingPoll !== null || Date.now() - lastPollAt < 4000;
}

function flushPoll() {
  if (!pendingPoll || queue.length === 0) return;
  const poll = pendingPoll;
  pendingPoll = null;
  clearTimeout(poll.timer);
  const commands = queue.splice(0, queue.length).map((c) => ({
    id: c.id,
    method: c.method,
    params: c.params,
  }));
  sendJson(poll.req, poll.res, 200, { commands });
}

function queueCommand(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++cmdSeq;
    const timer = setTimeout(() => {
      pending.delete(id);
      const i = queue.findIndex((c) => c.id === id);
      if (i >= 0) queue.splice(i, 1);
      reject(new Error(`timeout waiting for the page result (${method})`));
    }, 180000);
    pending.set(id, { resolve, reject, timer });
    queue.push({ id, method, params: params || {} });
    flushPoll();
  });
}

async function dispatchPage(method, params) {
  if (!pageAlive()) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !pageAlive()) await sleep(100);
    if (!pageAlive()) {
      throw new Error(
        'no page connected: open line-vectorizer, click "AI 协作" and paste the pairing code first'
      );
    }
  }
  return await queueCommand(method, params || {});
}

function resolveAllowed(p) {
  if (typeof p !== 'string' || p.trim() === '') throw new Error('path required');
  const abs = path.resolve(WORKDIR, p);
  const rel = path.relative(WORKDIR, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`path outside work directory (${WORKDIR}): ${p}`);
  }
  return abs;
}

async function handleFile(action, params) {
  if (action === 'file.save') {
    const target = resolveAllowed(params.path);
    const kind = params.kind === 'lvc' ? 'lvc' : 'svg';
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (kind === 'svg') {
      const r = await dispatchPage('export.svg', {});
      fs.writeFileSync(target, r.svg, 'utf8');
      return { path: target, kind, bytes: Buffer.byteLength(r.svg, 'utf8'), edges: r.edges };
    }
    const r = await dispatchPage('project.exportLvc', {});
    const buf = Buffer.from(r.bytesBase64, 'base64');
    fs.writeFileSync(target, buf);
    return { path: target, kind, bytes: buf.length };
  }
  if (action === 'file.open') {
    const target = resolveAllowed(params.path);
    const data = fs.readFileSync(target);
    const ext = path.extname(target).toLowerCase();
    const name = path.basename(target);
    if (ext === '.lvc') {
      return await dispatchPage('project.importLvc', {
        bytesBase64: data.toString('base64'),
        name,
      });
    }
    if (ext === '.svg') {
      return await dispatchPage('svg.import', { text: data.toString('utf8'), name });
    }
    const mime = MIME[ext] || 'application/octet-stream';
    if (!mime.startsWith('image/')) throw new Error(`unsupported file type: ${ext}`);
    return await dispatchPage('image.import', {
      bytesBase64: data.toString('base64'),
      name,
      mime,
    });
  }
  throw new Error(`unknown file action: ${action}`);
}

async function dispatchRpc(method, params) {
  if (method.startsWith('file.')) return await handleFile(method, params);
  if (method === 'bridge.info') {
    return {
      port: PORT,
      workdir: WORKDIR,
      pageConnected: pageAlive(),
      pendingCommands: queue.length,
    };
  }
  return await dispatchPage(method, params);
}

function readGuide() {
  return fs.readFileSync(path.join(__dirname, 'guide.md'), 'utf8');
}

// ------------------------------------------------------------ static serving (optional --serve)

function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    rel = pathname;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  const root = path.resolve(SERVE_DIR);
  const file = path.resolve(root, '.' + rel);
  const r = path.relative(root, file);
  if (r.startsWith('..') || path.isAbsolute(r)) {
    res.writeHead(403);
    res.end('forbidden');
    return true;
  }
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }
  const finalFile = stat.isDirectory() ? path.join(file, 'index.html') : file;
  let data;
  try {
    data = fs.readFileSync(finalFile);
  } catch {
    return false;
  }
  const ext = path.extname(finalFile).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  res.end(data);
  return true;
}

// ------------------------------------------------------------ server

const server = http.createServer(async (req, res) => {
  try {
    const host = String(req.headers.host || '');
    if (
      !(
        host.startsWith('127.0.0.1') ||
        host.startsWith('localhost') ||
        host.startsWith('[::1]')
      )
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('forbidden host');
      return;
    }
    const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      sendEmpty(req, res, 204);
      return;
    }

    // ---- page endpoints (pairing token)

    if (pathname === '/poll' && req.method === 'GET') {
      if (req.headers['x-lv-token'] !== pairToken) {
        sendJson(req, res, 401, { ok: false, error: 'invalid pairing token' });
        return;
      }
      lastPollAt = Date.now();
      if (pendingPoll) {
        clearTimeout(pendingPoll.timer);
        sendEmpty(pendingPoll.req, pendingPoll.res, 204);
        pendingPoll = null;
      }
      const entry = {
        req,
        res,
        timer: setTimeout(() => {
          if (pendingPoll === entry) {
            pendingPoll = null;
            sendEmpty(req, res, 204);
          }
        }, 25000),
      };
      pendingPoll = entry;
      flushPoll();
      return;
    }

    if (pathname === '/result' && req.method === 'POST') {
      if (req.headers['x-lv-token'] !== pairToken) {
        sendJson(req, res, 401, { ok: false, error: 'invalid pairing token' });
        return;
      }
      let body = {};
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        sendJson(req, res, 400, { ok: false, error: 'invalid json' });
        return;
      }
      const id = Number(body.id);
      const p = pending.get(id);
      if (!p) {
        sendJson(req, res, 404, { ok: false, error: 'unknown command id' });
        return;
      }
      pending.delete(id);
      clearTimeout(p.timer);
      if (body.ok) p.resolve(body.result === undefined ? null : body.result);
      else p.reject(new Error(String(body.error || 'page error')));
      sendJson(req, res, 200, { ok: true });
      return;
    }

    // ---- AI endpoints (control token)

    if (pathname === '/rpc' && req.method === 'POST') {
      if (req.headers['x-lv-control'] !== controlToken) {
        sendJson(req, res, 401, { ok: false, error: 'invalid control token' });
        return;
      }
      let body = {};
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        sendJson(req, res, 400, { ok: false, error: 'invalid json' });
        return;
      }
      const method = String(body.method || '');
      const params = body.params && typeof body.params === 'object' ? body.params : {};
      try {
        const result = await dispatchRpc(method, params);
        sendJson(req, res, 200, { ok: true, result: result === undefined ? null : result });
      } catch (err) {
        sendJson(req, res, 200, {
          ok: false,
          error: err && err.message ? err.message : String(err),
        });
      }
      return;
    }

    if (pathname === '/guide' && req.method === 'GET') {
      if (req.headers['x-lv-control'] !== controlToken && req.headers['x-lv-token'] !== pairToken) {
        sendJson(req, res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      try {
        sendJson(req, res, 200, { ok: true, guide: readGuide() });
      } catch (err) {
        sendJson(req, res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
      }
      return;
    }

    if (pathname === '/status' && req.method === 'GET') {
      if (req.headers['x-lv-control'] !== controlToken && req.headers['x-lv-token'] !== pairToken) {
        sendJson(req, res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      sendJson(req, res, 200, {
        ok: true,
        port: PORT,
        pageConnected: pageAlive(),
        pendingCommands: queue.length,
        workdir: WORKDIR,
      });
      return;
    }

    if (SERVE_DIR && req.method === 'GET') {
      if (serveStatic(req, res, pathname)) return;
    }

    sendJson(req, res, 404, { ok: false, error: 'not found' });
  } catch (err) {
    sendJson(req, res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
  }
});

function writeControlFile() {
  fs.mkdirSync(CONTROL_DIR, { recursive: true });
  fs.writeFileSync(
    CONTROL_FILE,
    JSON.stringify(
      {
        port: PORT,
        controlToken,
        pid: process.pid,
        workdir: WORKDIR,
        startedAt: Date.now(),
      },
      null,
      2
    )
  );
}

function removeControlFile() {
  try {
    const cur = JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf8'));
    if (cur && cur.pid === process.pid) fs.unlinkSync(CONTROL_FILE);
  } catch {
    // ignore
  }
}

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use — is another lv-bridge running?`);
  } else {
    console.error('bridge server error:', err);
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  writeControlFile();
  const actualPort = server.address() && typeof server.address() === 'object' ? server.address().port : PORT;
  if (!QUIET) {
    console.log('');
    console.log('=== line-vectorizer AI bridge (local only) ===');
    console.log(`Local address : http://127.0.0.1:${actualPort}`);
    console.log(`Pairing code  : ${pairToken}`);
    console.log('                ^ paste this into the web page "AI 协作" dialog');
    console.log(`Work directory: ${WORKDIR}  (file.save / file.open are confined to this directory)`);
    if (SERVE_DIR) console.log(`Serving app at: http://127.0.0.1:${actualPort}/  (from ${SERVE_DIR})`);
    console.log('');
    console.log('MCP client (Claude Code etc.) stdio config:');
    console.log('  ' + JSON.stringify({ command: 'node', args: [path.join(__dirname, 'lv-mcp.mjs')] }));
    console.log('');
    console.log('Waiting for the page to connect… (Ctrl+C to stop)');
    console.log('');
  }
});

process.on('SIGINT', () => {
  removeControlFile();
  process.exit(0);
});
process.on('SIGTERM', () => {
  removeControlFile();
  process.exit(0);
});
