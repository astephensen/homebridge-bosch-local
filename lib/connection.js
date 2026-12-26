'use strict';

// The local connection to one Home Connect appliance: opens it, introduces
// itself, keeps it alive and reopens it when it drops.
//
// Events:
//   'ready'                 connected, and the first values are in
//   'data' (items)          values, or changes to what a feature allows
//   'program' (which, item) the active or selected program, when sent by itself
//   'down' (reason)         lost, or couldn't connect; it keeps trying

const crypto = require('crypto');
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { AesChannel } = require('./aes');

const REQUEST_TIMEOUT = 5000;
const CONNECT_TIMEOUT = 15000;
const HEARTBEAT = 20000;
const FIRST_RETRY = 5000;
const SLOWEST_RETRY = 60000;

/** The appliance answered a request with an error code. */
class Refused extends Error {
  constructor(code, resource) {
    super(`refused with code ${code} (${resource})`);
    this.code = code;
  }
}

function explain(error) {
  if (error.code === 'BAD_KEY' || /^ERR_SSL_/.test(error.code) || /SSL alert/.test(error.message)) {
    return "it didn't accept the key. If it has been set up in the Home Connect app again since, download a new profile";
  }
  if (/response: 503/.test(error.message)) return 'it is turning connections away, which switching it off and on at the wall usually cures';
  if (error.code === 'ECONNREFUSED') return 'nothing is answering for Home Connect at that address';
  if (['EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ETIMEDOUT'].includes(error.code)) return 'there is no answer from that address';
  return error.message;
}

/**
 * Reads a message. Some appliances leave out the bracket that ends a long
 * list, always at the very end; without this they would never connect.
 */
function parse(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (/\}\}\s*$/.test(text)) {
      try {
        return JSON.parse(text.replace(/\}\s*$/, ']}'));
      } catch { /* broken in some other way */ }
    }
    throw error;
  }
}

class Connection extends EventEmitter {
  constructor({ id, host, port, key, iv, log }) {
    super();
    Object.assign(this, { host, port, key, iv, log });
    // Tells this client apart from the app and from Home Assistant.
    this.clientId = crypto.createHash('sha256').update(`homebridge-bosch-local:${id}`).digest('hex').slice(0, 14);
    this.waiting = new Map();
    this.ready = false;
    this.stopped = true;
    this.retryDelay = FIRST_RETRY;
  }

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.close('stopped');
  }

  open() {
    const secure = !this.iv;
    const url = `${secure ? 'wss' : 'ws'}://${this.host}:${this.port || (secure ? 443 : 80)}/homeconnect`;
    const channel = secure ? null : new AesChannel(this.key, this.iv);
    const socket = new WebSocket(url, {
      handshakeTimeout: CONNECT_TIMEOUT,
      perMessageDeflate: false,
      ...(secure && {
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        ciphers: 'ECDHE-PSK-CHACHA20-POLY1305:PSK',
        pskCallback: () => ({ identity: 'Client_identity', psk: this.key }),
        // There is no certificate to check: both sides prove they hold the
        // appliance's key, or the connection fails.
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
      }),
    });
    this.socket = socket;
    this.channel = channel;
    let problem = null;
    let alive = true;
    // Covers an appliance that accepts the connection and then says nothing.
    const introduction = setTimeout(() => {
      problem = new Error("it connected but didn't finish introducing itself");
      socket.terminate();
    }, CONNECT_TIMEOUT);
    const heartbeat = setInterval(() => {
      if (!alive) {
        problem = new Error('it stopped answering');
        socket.terminate();
      } else if (socket.readyState === WebSocket.OPEN) {
        alive = false;
        socket.ping();
      }
    }, HEARTBEAT);
    socket.on('pong', () => { alive = true; });
    socket.on('message', (data) => {
      alive = true;
      let message;
      try {
        message = channel ? channel.decrypt(data) : data.toString('utf8');
      } catch (error) {
        problem = error;
        socket.terminate();
        return;
      }
      this.receive(message, () => clearTimeout(introduction), (error) => {
        problem = error;
        socket.terminate();
      });
    });
    socket.on('error', (error) => { problem = problem || error; });
    socket.on('close', () => {
      clearTimeout(introduction);
      clearInterval(heartbeat);
      if (this.socket === socket) this.close(problem ? explain(problem) : 'it closed the connection');
    });
  }

  close(reason) {
    const { socket } = this;
    this.socket = null;
    this.ready = false;
    if (socket) socket.terminate();
    for (const { reject } of this.waiting.values()) reject(new Error('the connection was lost'));
    this.waiting.clear();
    if (this.stopped) return;
    this.log.debug(`${this.host}: ${reason}; trying again in ${this.retryDelay / 1000} s`);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.open(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, SLOWEST_RETRY);
    this.emit('down', reason);
  }

  receive(text, introduced, failed) {
    this.log.debug(`${this.host} > ${text}`);
    let message;
    try {
      message = parse(text);
    } catch {
      this.log.debug(`${this.host}: skipped a message that isn't valid JSON`);
      // If it was an answer, whoever asked needn't wait for it any longer.
      const [, id] = /"msgID":(\d+)/.exec(text) || [];
      const request = /"action":"RESPONSE"/.test(text) && this.waiting.get(Number(id));
      if (request) {
        this.waiting.delete(Number(id));
        request.reject(new Error('the answer was unreadable'));
      }
      return;
    }
    if (message.action === 'RESPONSE') {
      const request = this.waiting.get(message.msgID);
      if (!request) return;
      this.waiting.delete(message.msgID);
      if (message.code) request.reject(new Refused(message.code, message.resource));
      else request.resolve(message.data || []);
    } else if (message.resource === '/ei/initialValues') {
      this.introduce(message).then(introduced, failed);
    } else {
      this.deliver(message.resource, message.data);
    }
  }

  deliver(resource, data) {
    if (!Array.isArray(data)) return;
    if (resource === '/ro/activeProgram' || resource === '/ro/selectedProgram') {
      for (const item of data) this.emit('program', resource.slice(4), item);
    } else if (resource.startsWith('/ro/')) {
      this.emit('data', data);
    }
  }

  async introduce(greeting) {
    this.session = greeting.sID;
    this.nextId = greeting.data[0].edMsgID;
    this.versions = new Map();
    this.send({
      msgID: greeting.msgID,
      resource: greeting.resource,
      version: greeting.version,
      action: 'RESPONSE',
      data: [{ deviceType: greeting.version === 1 ? 2 : 'Application', deviceName: 'Homebridge', deviceID: this.clientId }],
    });
    for (const { service, version } of await this.request('GET', '/ci/services')) this.versions.set(service, version);
    if ((this.versions.get('ci') || 1) < 3) {
      await this.request('GET', '/ci/authentication', [{ nonce: crypto.randomBytes(32).toString('base64url') }]);
    }
    if (this.versions.get('ei') === 2) this.send({ msgID: this.nextId++, resource: '/ei/deviceReady', version: 2, action: 'NOTIFY' });
    // Worth having, but it can do without.
    await this.refresh('/ro/allDescriptionChanges').catch((error) => this.log.debug(`${this.host}: no description changes: ${error.message}`));
    await this.refresh('/ro/allMandatoryValues');
    this.ready = true;
    this.retryDelay = FIRST_RETRY;
    this.emit('ready');
  }

  /** Asks for a whole list again, and delivers it like any other news. */
  async refresh(resource) {
    this.emit('data', await this.request('GET', resource));
  }

  /**
   * Asks for all values again. A connection can look alive while the appliance
   * has stopped answering on it; then this starts a new one.
   */
  async check() {
    const { socket } = this;
    try {
      await this.refresh('/ro/allMandatoryValues');
    } catch (error) {
      if (error.unanswered && this.socket === socket) this.close('it stopped answering');
    }
  }

  /** Sends a request; resolves with the answer's data, or rejects with Refused. */
  request(action, resource, data) {
    return new Promise((resolve, reject) => {
      const msgID = this.nextId++;
      const done = (settle) => (result) => {
        clearTimeout(timer);
        settle(result);
      };
      const timer = setTimeout(() => {
        this.waiting.delete(msgID);
        reject(Object.assign(new Error("it didn't answer in time"), { unanswered: true }));
      }, REQUEST_TIMEOUT);
      this.waiting.set(msgID, { resolve: done(resolve), reject: done(reject) });
      const version = (this.versions && this.versions.get(resource.split('/')[1])) || 1;
      if (!this.send({ msgID, resource, version, action, ...(data && { data }) })) {
        this.waiting.delete(msgID);
        done(reject)(new Error('it is not connected'));
      }
    });
  }

  send(message) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    const text = JSON.stringify({ sID: this.session, ...message });
    this.log.debug(`${this.host} < ${text}`);
    this.socket.send(this.channel ? this.channel.encrypt(text) : text);
    return true;
  }
}

module.exports = { Connection, Refused };
