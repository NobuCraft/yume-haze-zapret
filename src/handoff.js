'use strict';
/* Named-pipe handoff between the original window and its elevated copy.
   The wire format is ASCII; localized error text is UTF-8 Base64. */
const net = require('net');
const { EventEmitter } = require('events');
const { decodeBase64Utf8, cleanMessage } = require('./elevation');

const TOKEN_RE = /^[a-f0-9]{32}$/;

function handoffPipePath(token) {
  if (!TOKEN_RE.test(String(token || ''))) throw new Error('Недопустимый токен handoff');
  return `\\\\.\\pipe\\YumeHazeZapret-${token}`;
}

function encodeMessage(type, token, message = '') {
  if (!TOKEN_RE.test(String(token || ''))) throw new Error('Недопустимый токен handoff');
  if (!['READY', 'ERROR', 'ABORT'].includes(type)) throw new Error('Неизвестный тип handoff');
  const payload = type === 'ERROR'
    ? `:${Buffer.from(cleanMessage(message || 'Неизвестная ошибка'), 'utf8').toString('base64')}`
    : '';
  return `${type}:${token}${payload}\n`;
}

function decodeMessage(line, expectedToken) {
  const text = String(line || '').replace(/[\r\n]+$/, '');
  const parts = text.split(':');
  if (parts.length < 2 || parts[1] !== expectedToken || !TOKEN_RE.test(parts[1])) throw new Error('Неверный токен handoff');
  const type = parts[0];
  if (!['READY', 'ERROR', 'ABORT'].includes(type)) throw new Error('Неизвестный тип handoff');
  if (type === 'ERROR') {
    if (parts.length !== 3) throw new Error('Неверный Error handoff');
    const message = decodeBase64Utf8(parts[2]);
    if (message == null) throw new Error('Неверный Base64 handoff');
    return { type, token: expectedToken, message };
  }
  if (parts.length !== 2) throw new Error('Лишние данные handoff');
  return { type, token: expectedToken };
}

class HandoffServer extends EventEmitter {
  constructor(token, options = {}) {
    super();
    this.token = token;
    this.pipePath = options.pipePath || handoffPipePath(token);
    this.net = options.net || net;
    this.server = null;
    this.sockets = new Set();
    this.result = null;
    this.lastError = null;
  }

  async listen() {
    if (this.server) return;
    const server = this.net.createServer(socket => this._accept(socket));
    this.server = server;
    server.on('error', e => { this.lastError = e; });
    await new Promise((resolve, reject) => {
      const onError = e => { cleanup(); reject(e); };
      const onListening = () => { cleanup(); resolve(); };
      const cleanup = () => {
        server.off('error', onError);
        server.off('listening', onListening);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.pipePath);
    });
  }

  _accept(socket) {
    this.sockets.add(socket);
    socket.setEncoding('utf8');
    let data = '';
    socket.on('data', chunk => {
      data += chunk;
      let newline;
      while ((newline = data.indexOf('\n')) >= 0) {
        const line = data.slice(0, newline);
        data = data.slice(newline + 1);
        try {
          const message = decodeMessage(line, this.token);
          if (message.type === 'READY' || message.type === 'ERROR') {
            if (this.result) continue;
            this.result = message.type === 'READY'
              ? { ok: true }
              : { ok: false, error: message.message };
            this.emit('result', this.result);
          }
        } catch (_) {
          // A malformed or unauthenticated local message is ignored.  The
          // random pipe token remains the authentication boundary.
        }
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => this.sockets.delete(socket));
  }

  wait(timeout = 45000) {
    if (this.result) return Promise.resolve(this.result);
    return new Promise(resolve => {
      const onResult = result => { clearTimeout(timer); resolve(result); };
      const timer = setTimeout(() => {
        this.off('result', onResult);
        resolve({ ok: false, timedOut: true, error: 'Повышенный экземпляр не подтвердил инициализацию интерфейса.' });
      }, timeout);
      this.once('result', onResult);
    });
  }

  async sendAbort() {
    const data = encodeMessage('ABORT', this.token);
    const writes = [...this.sockets].map(socket => new Promise(resolve => {
      if (socket.destroyed || !socket.writable) return resolve();
      try { socket.write(data, () => resolve()); } catch (_) { resolve(); }
    }));
    await Promise.all(writes);
  }

  close() {
    for (const socket of this.sockets) {
      try { socket.end(); } catch (_) {}
      const timer = setTimeout(() => { try { socket.destroy(); } catch (_) {} }, 100);
      if (timer.unref) timer.unref();
    }
    this.sockets.clear();
    if (this.server) {
      try { this.server.close(); } catch (_) {}
      this.server = null;
    }
  }
}

class HandoffClient {
  constructor(token, options = {}) {
    this.token = token;
    this.pipePath = options.pipePath || handoffPipePath(token);
    this.net = options.net || net;
    this.socket = null;
    this.connected = false;
    this.readySent = false;
    this.errorSent = false;
    this.closed = false;
    this.abortRequested = false;
    this._abortHandler = null;
    this._disconnectHandler = null;
    this._disconnectNotified = false;
  }

  async connect(timeout = 5000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = this.net.connect(this.pipePath);
      this.socket = socket;
      socket.setEncoding('utf8');
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { socket.destroy(); } catch (_) {}
        reject(new Error('Не удалось подключиться к каналу handoff'));
      }, timeout);
      const fail = e => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      };
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connected = true;
        this._disconnectNotified = false;
        resolve();
      });
      socket.on('data', chunk => this._data(chunk));
      socket.on('error', e => {
        if (!settled) return fail(e);
        this._disconnect(e);
      });
      socket.on('close', () => {
        this.connected = false;
        if (!settled) return fail(new Error('Канал handoff закрылся до подключения'));
        this._disconnect();
      });
    });
  }

  _data(chunk) {
    let data = chunk;
    // The client only receives short line-oriented control messages.  Keep a
    // per-socket buffer for fragmented TCP/named-pipe writes.
    if (!this._buffer) this._buffer = '';
    this._buffer += data;
    let newline;
    while ((newline = this._buffer.indexOf('\n')) >= 0) {
      const line = this._buffer.slice(0, newline);
      this._buffer = this._buffer.slice(newline + 1);
      try {
        const message = decodeMessage(line, this.token);
        if (message.type === 'ABORT') {
          this.abortRequested = true;
          if (this._abortHandler) Promise.resolve(this._abortHandler()).catch(() => {});
        }
      } catch (_) {}
    }
  }

  onAbort(fn) { this._abortHandler = fn; }
  onDisconnect(fn) { this._disconnectHandler = fn; }

  _disconnect(error) {
    if (this._disconnectNotified || this.closed) return;
    this._disconnectNotified = true;
    if (!this.readySent && !this.errorSent && this._disconnectHandler) {
      try { this._disconnectHandler(error); } catch (_) {}
    }
  }

  _write(data) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed || !this.socket.writable) return reject(new Error('Канал handoff закрыт'));
      try { this.socket.write(data, e => e ? reject(e) : resolve()); } catch (e) { reject(e); }
    });
  }

  async sendReady() {
    this.readySent = true;
    try { await this._write(encodeMessage('READY', this.token)); }
    catch (e) { this.readySent = false; throw e; }
  }

  async sendError(message) {
    this.errorSent = true;
    try { await this._write(encodeMessage('ERROR', this.token, message)); }
    finally { try { this.socket.end(); } catch (_) {} }
  }

  close() {
    this.closed = true;
    if (this.socket) {
      try { this.socket.end(); } catch (_) {}
      try { this.socket.destroy(); } catch (_) {}
    }
  }
}

/* Coordinate the original process.  It never quits on a launch error, an
   explicit ERROR, or a timeout.  It tries to restore the single-instance lock
   before returning the error to renderer/tray. */
async function runOutgoingHandoff({
  token,
  createServer,
  launch,
  releaseLock,
  restoreLock,
  quit,
  cleanup,
  timeout = 45000,
  timeoutMessage = 'Новая копия не подтвердила инициализацию интерфейса. Текущее окно сохранено.'
}) {
  let channel;
  let released = false;
  let cleaned = false;
  const doCleanup = async () => {
    if (cleaned || !cleanup) return;
    cleaned = true;
    try { await cleanup(); } catch (_) {}
  };
  const fail = async (error, extra = {}) => {
    try { await channel.sendAbort(); } catch (_) {}
    try { channel.close(); } catch (_) {}
    let lockRestored = false;
    if (released) {
      try { lockRestored = Boolean(await restoreLock()); } catch (_) { lockRestored = false; }
    }
    return { ok: false, error: cleanMessage(error || 'Не удалось завершить повышенный запуск.'), lockRestored, ...extra };
  };

  try {
    channel = await createServer(token);
    await releaseLock();
    released = true;
    let launched;
    try { launched = await launch(); }
    catch (e) { launched = { ok: false, error: e.message }; }
    if (!launched || !launched.ok) return fail(launched && launched.error ? launched.error : 'PowerShell не запустил повышенную копию.');

    const result = await channel.wait(timeout);
    if (!result.ok) {
      return fail(result.error || timeoutMessage, { timedOut: Boolean(result.timedOut) });
    }
    channel.close();
    await quit();
    return { ok: true, restarted: true };
  } catch (e) {
    if (channel) return fail(e.message || String(e));
    await doCleanup();
    return { ok: false, error: `Не удалось подготовить handoff: ${e.message}` };
  } finally {
    await doCleanup();
  }
}

module.exports = {
  TOKEN_RE,
  handoffPipePath,
  encodeMessage,
  decodeMessage,
  HandoffServer,
  HandoffClient,
  runOutgoingHandoff
};
