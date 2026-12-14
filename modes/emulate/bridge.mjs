/**
 * The Node console bridge for CTSS. It mounts the raw disk containers and
 * exposes the 7750 line over SSE and HTTP. The browser app uses packed images
 * and boots its own machine in a web worker.
 *
 *   node modes/emulate/serve.mjs
 *
 * `CtssTerminal` boots exactly one Machine() from the frozen dasd tree, dials
 * line 0, and turns the supervisor's console output into events. `bridgeServer`
 * is the HTTP half and is kept free of the emulator so it can be tested with a
 * stand-in terminal.
 *
 * Nothing is written back: the frozen tree is read-only here, and the operator's
 * session lives in the machine's core until the server stops.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { join, normalize, resolve, relative, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile as readFileAsync, realpath as realpathAsync, stat as statAsync } from 'node:fs/promises';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';

import { Machine } from './src/machine.js';
import { loadFromDisk } from './src/boot.js';
import { FileControl, DiskModule } from './src/devices/disk.js';
import { loadContainer, readGeometry } from './src/devices/dasd.js';
import { LinePrinter } from './src/devices/printer.js';
import { CardReader, CardPunch } from './src/devices/reader.js';
import { ChronologClock } from './src/devices/chrono.js';
import { TapeUnit } from './src/devices/tape.js';
import { DrumChannel, DrumControl } from './src/devices/drum.js';
import { CommunicationsController, CONSOLE_LINE } from './src/devices/comm.js';
import { MachinePacer } from './pacing.js';

/** The frozen tree the 1050's mode 3 boots. Override with MODE3_DASD. */
export const DASD_DIR = process.env.MODE3_DASD ?? 'tmp/mode3-dasd';

/**
 * Instructions a second, default. A 7094 ran at about 350,000 and CTSS's own
 * clock is driven by the machine's time, so a machine run flat out hands an idle
 * terminal its "maximum inactive time" in seconds rather than minutes — the
 * line drops while the operator is still reading. A few times the real speed
 * keeps a session alive long enough to type at and still boots CTSS in about
 * two seconds. MODE3_IPS=0 runs flat out.
 */
export const INSTRUCTIONS_PER_SECOND = Number(process.env.MODE3_IPS ?? 2_000_000);

/** The card reader image CTSS expects at boot, as `ctss.mjs` mounts it. */
const CMD_CBN = process.env.MODE3_CMD ?? 'tmp/run/cmd.cbn';

/**
 * One 7094, one CTSS, one dialed line.
 *
 * Instructions are run in chunks and the event loop is yielded between them, so
 * the HTTP server answers while the machine runs. Everything the page sends is
 * typed while the machine is between chunks, which is the only moment a line
 * can be fed: `comm.typeLine` is synchronous and the machine is single-minded.
 */
export class CtssTerminal extends EventEmitter {
  /** Instructions of console output kept for a page that connects late. */
  static BACKLOG = 1024;

  /**
   * @param {object} [options]
   * @param {string} [options.dir]  dasd tree to mount
   * @param {number} [options.chunk]  instructions per slice of machine time
   * @param {string} [options.cmd]  card reader image
   */
  constructor({ dir = DASD_DIR, chunk = 20000, cmd = CMD_CBN, speed = INSTRUCTIONS_PER_SECOND } = {}) {
    super();
    this.dir = dir;
    this.chunk = chunk;
    this.cmd = cmd;
    this.speed = speed;
    this.executed = 0;
    this.dialed = false;
    this.started = false;
    this.stopped = false;
    this.backlog = '';
    this.#mount();
    this.#boot();
  }

  /** What the page needs to know to describe the machine. */
  status() {
    const line = this.comm?.lines?.[CONSOLE_LINE];
    return {
      state: this.stopped ? 'stopped' : this.dialed ? 'ready' : 'booting',
      instructions: this.executed,
      dir: this.dir,
      speed: this.speed,
      running: this.machine?.running ?? false,
      ic: this.machine?.cpu?.ic,
      input: line?.input?.length ?? 0,
      pending: line?.inputPending ?? false,
      notReturned: line?.notReturned ?? 0,
    };
  }

  /**
   * Type one line into line 0, the way the operator's keyboard would.
   * Returns false if the line is not up yet.
   */
  send(text) {
    if (this.stopped || !this.comm.enabled || !this.comm.lines[CONSOLE_LINE].connected) return false;
    this.comm.typeLine(CONSOLE_LINE, String(text ?? ''));
    return true;
  }

  /** Run until `stop()`. Yields between chunks so HTTP requests get a turn. */
  async run() {
    this.started = true;
    this.#emitState();
    const pacer = new MachinePacer(this.speed, this.chunk);
    while (!this.stopped) {
      if (!this.machine.running) this.machine.start();
      this.executed += this.machine.run(this.chunk);
      if (!this.dialed && this.comm.enabled) {
        // The operator's hand on the phone: CTSS answers a line only once its
        // communications task is up.
        this.dialed = true;
        this.dial();
      }
      const delay = pacer.delay(this.machine.lastRunSlots);
      if (delay >= 1) await new Promise((done) => setTimeout(done, delay));
      else await new Promise((done) => setImmediate(done));
    }
  }

  /** Pick the phone up. */
  dial() {
    this.comm.dialUp(CONSOLE_LINE, { ksr35: true });
    this.#emitState();
  }

  stop() {
    this.stopped = true;
    this.emit('state', this.status());
  }

  // --- pieces ---------------------------------------------------------------

  #mount() {
    const machine = new Machine({ channels: 8, types: { 2: '7909', 4: '7909' } });
    const control = new FileControl();
    this.#mountContainer(control, machine, 'DISK1', 0, 1302);
    this.#mountContainer(control, machine, 'DRUM1', 2, 7320);
    this.#mountContainer(control, machine, 'DISK2', 4, 1302);
    machine.channels[2].attach(0, control);

    const drums = new DrumControl();
    drums.mount(0, readFileSync(join(this.dir, 'DRUM2.BIN')));
    drums.mount(1, readFileSync(join(this.dir, 'DRUM3.BIN')));
    const drumChannel = new DrumChannel(6, drums);
    drumChannel.connect(machine.core);
    machine.channels[6] = drumChannel;

    const channelA = machine.channels[0];
    const chrono = new ChronologClock({ machine });
    chrono.core = machine.core;
    channelA.attach(0o207, chrono);
    channelA.attach(0o321, new CardReader(readFileSync(this.cmd)));
    channelA.attach(0o341, new CardPunch());
    // The on-line printer is where CTSS logs its business — operator messages,
    // logins, error detail. The paper does not show it, but it belongs to the
    // machine and the server's own log is a fair place for it.
    channelA.attach(0o361, new LinePrinter({ onPrint: (t) => this.emit('printer', t) }));
    for (const unit of [3, 9]) {
      const tape = new TapeUnit(`A${unit}`);
      tape.mountBlank();
      channelA.attach(0o200 + unit, tape);
      channelA.attach(0o220 + unit, tape);
    }

    const comm = new CommunicationsController();
    machine.channels[4].attach(0, comm);
    const line = comm.lines[CONSOLE_LINE];
    line.onPrint = (text) => this.#console(text);
    line.onHangup = () => this.stop();

    this.machine = machine;
    this.comm = comm;
  }

  #mountContainer(control, machine, name, base, type) {
    const bytes = readFileSync(join(this.dir, `${name}.BIN`));
    const geometry = readGeometry(bytes);
    for (let m = 0; m < geometry.modules; m++) {
      const module = new DiskModule(type);
      for (let a = 0; a < geometry.accesses; a++) loadContainer(bytes, () => module, { module: m, access: a });
      control.mount(base + m, module);
    }
  }

  #boot() {
    const cpu = this.machine.cpu;
    loadFromDisk(this.machine, { channel: 2, access: 0, module: 0 });
    this.machine.clockRunning = true;
    cpu.ssw = 0o20;   // switch two, as runctss.cmd sets it
  }

  #console(text) {
    this.backlog = (this.backlog + text).slice(-CtssTerminal.BACKLOG);
    this.emit('print', text);
  }

  #emitState() {
    this.emit('state', this.status());
  }
}

/** Content types for the page's own files. Anything else is text. */
const TYPES = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.fap': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
}));

const ALLOWED_ROOT_FILES = new Set(['index.html', 'robots.txt', 'main.js', 'worker.mjs']);
const ALLOWED_EMULATE_FILES = new Set([
  'modes/emulate/index.html',
  'modes/emulate/console.js',
  'modes/emulate/console.css',
  'modes/emulate/worker.js',
  'modes/emulate/unpack.js',
  'modes/emulate/pacing.js',
  'modes/emulate/ctss-dasd.pack',
  'modes/emulate/ctss-1966-dasd.pack',
  'modes/emulate/cmd.cbn',
]);
const ALLOWED_EXTENDED_FILES = new Set([
  'modes/extended/engine.js',
  'modes/extended/semantics.js',
  'modes/extended/encoder.js',
  'modes/extended/encoder.worker.js',
  'modes/extended/script.json',
  'modes/extended/vendor/transformers.web.js',
  'modes/extended/vendor/families.vectors.json',
  'modes/extended/vendor/manifest.json',
]);

function isAllowedAssetPath(relPosix) {
  if (!relPosix || relPosix.startsWith('/') || relPosix === '..' || relPosix.startsWith('../')) return false;
  const segments = relPosix.split('/');
  if (segments.some((segment) => !segment || segment.startsWith('.'))) return false;
  if (ALLOWED_ROOT_FILES.has(relPosix)) return true;
  if (ALLOWED_EMULATE_FILES.has(relPosix) || ALLOWED_EXTENDED_FILES.has(relPosix)) return true;
  if (/^app\/[^/]+\.(js|css)$/.test(relPosix) && !relPosix.endsWith('.test.js')) return true;
  if (/^data\/scripts\/[^/]+\.js$/.test(relPosix)) return true;
  if (/^shared\/[^/]+\.js$/.test(relPosix)) return true;
  if (/^font\/([^/]+\.woff2|font\.css|manifest\.json)$/.test(relPosix)) return true;
  if (/^modes\/(rewrite|port)\/[^/]+\.js$/.test(relPosix)) return true;
  if (/^modes\/emulate\/src\/(devices\/)?[^/]+\.js$/.test(relPosix)) return true;
  if (/^modes\/emulate\/programs\/[^/]+\.fap$/.test(relPosix)) return true;
  if (/^modes\/extended\/vendor\/deps\/(ort\.webgpu\.bundle\.min\.js|onnxruntime-common\/[^/]+\.js)$/.test(relPosix)) {
    return true;
  }
  if (/^modes\/extended\/vendor\/ort\/[^/]+\.(js|wasm)$/.test(relPosix) && !relPosix.includes('.jsep.')) {
    return true;
  }
  if (/^modes\/extended\/vendor\/model\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\/(config\.json|tokenizer\.json|tokenizer_config\.json|onnx\/[^/]+\.onnx)$/.test(relPosix)) {
    return true;
  }
  return false;
}

function isTrustedOrigin(originHeader, serverAddress) {
  if (originHeader === undefined) return true;
  if (!serverAddress || typeof serverAddress === 'string') return false;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const originPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (originPort !== String(serverAddress.port)) return false;
    const bound = serverAddress.address;
    const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
    if (bound && bound !== '0.0.0.0' && bound !== '::') {
      allowedHosts.add(bound.includes(':') ? `[${bound}]` : bound);
      allowedHosts.add(bound);
    }
    return allowedHosts.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * The page and the machine on one port.
 *
 *   GET  /api/emulation/events   the console line, as it is typed (SSE)
 *   POST /api/emulation/input    {"text":"LOGIN ELIZA"} — typed into line 0
 *   GET  /api/emulation/state    {"state","instructions","dir"}
 *   *                            the app's static files
 *
 * The terminal is anything with the shape of `CtssTerminal`: `on`/`emit`,
 * `status()`, `send(text)` and a `backlog` string. That is what makes this half
 * testable without booting CTSS.
 */
export function bridgeServer({ terminal, root }) {
  const configuredRoot = resolve(root ?? fileURLToPath(new URL('../..', import.meta.url)));
  let files;
  try {
    files = realpathSync(configuredRoot);
  } catch {
    files = configuredRoot;
  }

  const handle = async (request, response) => {
    let path;
    let decodedPath;
    try {
      path = new URL(request.url, 'http://localhost').pathname;
      decodedPath = decodeURIComponent(path);
    } catch {
      response.writeHead(400).end('Invalid URL');
      return;
    }

    if (decodedPath.includes('\0')) {
      response.writeHead(400).end('Invalid URL');
      return;
    }

    if (path === '/api/emulation/events') {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const send = (event) => response.write(`data: ${JSON.stringify(event)}\n\n`);
      if (terminal.backlog) send({ type: 'print', text: terminal.backlog });
      send({ type: 'state', ...terminal.status() });
      const onPrint = (text) => send({ type: 'print', text });
      const onState = () => send({ type: 'state', ...terminal.status() });
      terminal.on('print', onPrint);
      terminal.on('state', onState);
      const beat = setInterval(() => response.write(': keep-alive\n\n'), 15000);
      request.on('close', () => {
        clearInterval(beat);
        terminal.off('print', onPrint);
        terminal.off('state', onState);
      });
      return;
    }

    if (path === '/api/emulation/state') {
      response.writeHead(200, { 'content-type': TYPES.get('.json') });
      response.end(JSON.stringify(terminal.status()));
      return;
    }

    if (path === '/api/emulation/input') {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': TYPES.get('.json') });
        response.end(JSON.stringify({ ok: false, error: 'POST only' }));
        return;
      }
      if (!isTrustedOrigin(request.headers.origin, server.address())) {
        response.writeHead(403, { 'content-type': TYPES.get('.json') });
        response.end(JSON.stringify({ ok: false, error: 'Forbidden origin' }));
        return;
      }
      const mediaType = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (mediaType !== 'application/json') {
        response.writeHead(415, { 'content-type': TYPES.get('.json') });
        response.end(JSON.stringify({ ok: false, error: 'JSON required' }));
        return;
      }
      const parts = [];
      let bytes = 0;
      for await (const part of request.iterator({ destroyOnReturn: false })) {
        bytes += part.length;
        if (bytes > 8192) {
          response.writeHead(413, { connection: 'close' }).end('Input is too long');
          return;
        }
        parts.push(part);
      }
      const body = Buffer.concat(parts, bytes).toString('utf8');
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        response.writeHead(400, { 'content-type': TYPES.get('.json') });
        response.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || typeof parsed.text !== 'string') {
        response.writeHead(400, { 'content-type': TYPES.get('.json') });
        response.end(JSON.stringify({ ok: false, error: 'Missing text string' }));
        return;
      }
      const ok = terminal.send(parsed.text.replace(/[\r\n]+$/, ''));
      response.writeHead(200, { 'content-type': TYPES.get('.json') });
      response.end(JSON.stringify({ ok }));
      return;
    }

    if (decodedPath === '/modes/emulate') {
      response.writeHead(301, { location: '/modes/emulate/' }).end();
      return;
    }

    // Resolve static files strictly within the canonicalized root and allowlist.
    const mapped = decodedPath === '/'
      ? '/index.html'
      : decodedPath === '/modes/emulate/'
        ? '/modes/emulate/index.html'
        : decodedPath;
    const rawSegments = mapped.split('/').filter(Boolean);
    if (rawSegments.some((segment) => segment.startsWith('.')) || rawSegments[0] === 'tmp') {
      response.writeHead(403).end('forbidden');
      return;
    }

    const candidate = resolve(files, normalize(mapped).replace(/^[/\\]+/, ''));
    const candidateRel = relative(files, candidate).split(sep).join('/');
    if (candidateRel.startsWith('..') || candidateRel === '' || candidateRel.includes('..')) {
      response.writeHead(403).end('forbidden');
      return;
    }

    let realFile;
    try {
      realFile = await realpathAsync(candidate);
    } catch {
      if (!isAllowedAssetPath(candidateRel) && rawSegments[0] !== undefined && rawSegments.length > 1) {
        response.writeHead(403).end('forbidden');
        return;
      }
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
      return;
    }

    const realRel = relative(files, realFile).split(sep).join('/');
    if (!isAllowedAssetPath(realRel)) {
      response.writeHead(403).end('forbidden');
      return;
    }

    try {
      const info = await statAsync(realFile);
      if (!info.isFile()) throw new Error('not a file');
      const body = await readFileAsync(realFile);
      response.writeHead(200, {
        'content-type': TYPES.get(extname(realFile).toLowerCase()) ?? 'application/octet-stream',
        'content-length': info.size,
      });
      response.end(body);
    } catch {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
    }
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end('Request failed');
    });
  });
  return server;
}
