'use strict';

// What every Home Connect appliance has in common: what it reports, and
// starting and stopping its programs. oven.js and dishwasher.js build on it.
//
// Emits 'change' whenever anything about it may have changed, and passes on
// 'ready' and 'down' from the connection.

const { EventEmitter } = require('events');
const { Connection, Refused } = require('./connection');
const { traits, convert } = require('./profile');

// What the plugin uses, by role. Models differ in where they report a few
// things; the first one present is used.
const NAMES = {
  state: ['BSH.Common.Status.OperationState'],
  door: ['BSH.Common.Status.DoorState'],
  power: ['BSH.Common.Setting.PowerState'],
  childLock: ['BSH.Common.Setting.ChildLock'],
  abort: ['BSH.Common.Command.AbortProgram'],
  remoteStart: ['BSH.Common.Status.RemoteControlStartAllowed'],
  cloudAllowed: ['BSH.Common.Setting.AllowBackendConnection'],
  cloudConnected: ['BSH.Common.Status.BackendConnected'],
};

const RUNNING = new Set(['DelayedStart', 'Run', 'Pause', 'ActionRequired']);
const WRITABLE = new Set(['readwrite', 'writeonly']);

// Answers that mean "not with those options", as opposed to "not now".
const BAD_OPTIONS = new Set([400, 518, 519, 521, 522, 524, 525, 526, 527, 528, 529, 531, 532, 533, 534]);
const REMOTE_START_OFF = new Set([537, 538]);
const IN_USE = new Set([515, 516, 517, 539]);

const DELAY = 'BSH.Common.Option.StartInRelative';
const FINISH = 'BSH.Common.Option.FinishInRelative';

class Appliance extends EventEmitter {
  /**
   * `noun` is what messages call it. `names` adds to NAMES.
   * `offStopsIt` says whether switching it off is a proper way to stop it.
   * `cloud` is whether it may connect to Bosch: true, false, or undefined to
   * leave that as it is.
   */
  constructor({ id, profile, key, iv, host, port, log, cloud, timing = {} }, { noun, names, offStopsIt }) {
    super();
    Object.assign(this, { log, profile, cloud, noun, offStopsIt });
    this.timing = { powerOn: 3000, start: 15000, settle: 5000, stop: 10000, cloud: 60000, poll: 30000, idlePoll: 300000, ...timing };
    this.features = {};
    for (const [role, list] of Object.entries({ ...NAMES, ...names })) {
      this.features[role] = list.map((name) => profile.byName.get(name)).filter(Boolean);
    }
    const root = (kind) => [...profile.features.values()].find((feature) => feature.kind === kind);
    this.activeRoot = root('activeProgram');
    this.selectedRoot = root('selectedProgram');
    this.programs = [];
    this.pending = null;
    this.orders = 0;
    this.queue = Promise.resolve();
    this.forget();

    this.connection = new Connection({ id, host, port, key, iv, log });
    this.connection.on('data', (items) => this.absorb(items));
    this.connection.on('program', (which, item) => this.absorbProgram(which, item));
    this.connection.on('ready', () => {
      this.lastPoll = Date.now();
      this.emit('ready');
      this.emit('change');
      this.applyCloud().catch((error) => this.cloudProblem(error.message));
    });
    this.connection.on('down', (reason) => {
      this.pending = null;
      this.forget();
      this.emit('down', reason);
    });
  }

  connect() {
    this.connection.start();
    // Some values are never announced, only given when asked for. It also
    // shows whether the appliance is still answering.
    this.poller = setInterval(() => {
      const due = this.running ? 0 : this.timing.idlePoll;
      if (!this.connected || Date.now() - this.lastPoll < due) return;
      this.lastPoll = Date.now();
      this.connection.check();
    }, this.timing.poll);
  }

  disconnect() {
    clearInterval(this.poller);
    this.connection.stop();
  }

  get connected() {
    return this.connection.ready;
  }

  // ---- What it reports

  forget() {
    this.values = new Map();
    this.changes = new Map();
    this.programChanges = new Map();
  }

  absorb(items) {
    for (const item of items) {
      const feature = this.profile.features.get(Number(item.uid));
      if (!feature) continue;
      const parent = this.profile.features.get(Number(item.parentUID));
      const scope = feature.kind === 'option' && parent && parent.kind === 'program' ? parent.uid : null;
      const changed = traits(item);
      if (Object.keys(changed).length > 0) {
        // What an option allows can change for one program only. Taking that as
        // a change for all of them would lose an oven's temperature on every start.
        if (scope !== null && !this.programChanges.has(scope)) this.programChanges.set(scope, new Map());
        const target = scope === null ? this.changes : this.programChanges.get(scope);
        target.set(feature.uid, { ...target.get(feature.uid), ...changed });
      }
      if ('value' in item && (scope === null || scope === this.activeProgram)) {
        this.values.set(feature.uid, convert(feature, item.value));
      }
    }
    this.emit('change');
  }

  absorbProgram(which, item) {
    const root = which === 'activeProgram' ? this.activeRoot : this.selectedRoot;
    if (root && 'program' in item) this.values.set(root.uid, Number(item.program) || 0);
    this.absorb(which === 'activeProgram' && Array.isArray(item.options) ? item.options : []);
  }

  /** The current value for a role, by name where it has one; null if unknown. */
  read(role) {
    for (const feature of this.features[role]) {
      const value = this.values.get(feature.uid);
      if (value !== undefined && value !== null) return feature.values ? feature.values.get(value) ?? value : value;
    }
    return null;
  }

  has(role) {
    return this.features[role].length > 0;
  }

  /** The uid of the program that is on, 0 for none, null if it hasn't said. */
  get activeProgram() {
    return (this.activeRoot && this.values.get(this.activeRoot.uid)) ?? null;
  }

  /** The program chosen at the appliance, if it is one of `programs`. */
  get selectedProgram() {
    const uid = this.selectedRoot && this.values.get(this.selectedRoot.uid);
    return this.programs.find((program) => program.uid === uid) || null;
  }

  get running() {
    const state = this.read('state');
    return state === null ? Boolean(this.activeProgram) : RUNNING.has(state);
  }

  /** Running now, as opposed to paused or waiting for a delayed start. */
  get working() {
    const state = this.read('state');
    return state === null ? this.running : state === 'Run';
  }

  /** On, or asked to start and expected to be on in a moment. */
  get active() {
    return this.running || this.pending !== null;
  }

  isOn(program) {
    if (this.pending) return this.pending === program;
    return this.running && this.activeProgram === program.uid;
  }

  get doorOpen() {
    return ['Open', 'Ajar'].includes(this.read('door'));
  }

  get powered() {
    return this.read('power') === 'On';
  }

  /** What an option currently allows, for one program. */
  rules(uid, program) {
    return {
      ...this.profile.features.get(uid),
      ...program.options.get(uid),
      ...this.changes.get(uid),
      ...(this.programChanges.get(program.uid) || new Map()).get(uid),
    };
  }

  // ---- What it can be told

  explain(error) {
    if (!(error instanceof Refused)) return error;
    if (REMOTE_START_OFF.has(error.code)) return new Error(this.remoteStartHint);
    if (IN_USE.has(error.code)) return new Error('someone is using its controls; try again in about 10 seconds');
    return error;
  }

  get remoteStartHint() {
    return `remote start is off; turn it on at the ${this.noun} first`;
  }

  /** Runs orders one after another, so a new one sees the effect of the last. */
  inTurn(order) {
    const result = this.queue.then(order).catch((error) => { throw this.explain(error); });
    this.queue = result.catch(() => {});
    return result;
  }

  async write(feature, value) {
    await this.connection.request('POST', '/ro/values', [{ uid: feature.uid, value }]);
    // It announces the new value as well, but not always at once.
    if (feature.kind !== 'command') this.absorb([{ uid: feature.uid, value }]);
  }

  until(condition, timeout) {
    if (condition()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (result) => {
        clearTimeout(timer);
        this.off('change', look);
        this.off('down', gone);
        resolve(result);
      };
      const look = () => condition() && finish(true);
      const gone = () => finish(false);
      const timer = setTimeout(() => finish(false), timeout);
      this.on('change', look);
      this.on('down', gone);
    });
  }

  setChildLock(on) {
    return this.inTurn(() => this.write(this.features.childLock[0], on));
  }

  /** Sets its own connection to Bosch as asked, whenever it has just connected. */
  async applyCloud() {
    const { cloud } = this;
    if (cloud === undefined) return;
    const [setting] = this.features.cloudAllowed;
    if (!setting) throw new Error(`it has no setting for that${cloud ? '' : '. Block its internet access in your router instead'}`);
    if (this.read('cloudAllowed') === cloud) return;
    await this.inTurn(() => this.write(setting, cloud));
    this.log.info(`its own connection to Bosch is now ${cloud ? 'allowed' : 'off'}`);
    if (cloud || this.read('cloudConnected') === null) return;
    const gone = await this.until(() => this.read('cloudConnected') === false, this.timing.cloud);
    if (!gone && this.connected) throw new Error('it accepted that, but says it is still connected');
  }

  /** Said once, not on every reconnection. */
  cloudProblem(message) {
    if (this.lastCloudProblem === message || !this.connected) return;
    this.lastCloudProblem = message;
    this.log.warn(`couldn't turn its connection to Bosch ${this.cloud ? 'on' : 'off'}: ${message}`);
  }

  /** The power setting to use for on or off, or undefined if it can't be set. */
  powerValue(on) {
    const [power] = this.features.power;
    if (!power || !power.values) return undefined;
    const { min = -Infinity, max = Infinity } = { ...power, ...this.changes.get(power.uid) };
    // Never "MainsOff": only a person at the appliance could undo it.
    for (const name of on ? ['On'] : ['Standby', 'Off']) {
      for (const [value, label] of power.values) {
        if (label === name && value >= min && value <= max) return value;
      }
    }
    return undefined;
  }

  setPower(on) {
    if (!on && this.offStopsIt && this.active) return this.stop().then(() => this.inTurn(() => this.switchPower(false)));
    return this.inTurn(() => {
      if (!on && !this.offStopsIt && (this.active || this.read('state') === 'Aborting')) {
        throw new Error('it is still running; turn the program off first');
      }
      return this.switchPower(on);
    });
  }

  async switchPower(on) {
    const value = this.powerValue(on);
    if (value === undefined) throw new Error(`it can't be switched ${on ? 'on' : 'off'} remotely`);
    await this.write(this.features.power[0], value);
  }

  // For the kinds of appliance to fill in:

  /** What must be sent to start a program: a Map of option uid to value. */
  // eslint-disable-next-line no-unused-vars
  required(program, settings) {
    return new Map();
  }

  /** Extras worth asking for, but not worth failing over. */
  // eslint-disable-next-line no-unused-vars
  wished(program) {
    return new Map();
  }

  /** Called once a started program is running. */
  async verify() {}

  /**
   * Starts a program. Resolves once the appliance has accepted it;
   * confirm() then watches it happen.
   */
  start(program, settings = {}) {
    this.orders += 1;
    const order = this.orders;
    const current = () => {
      if (order !== this.orders) throw new Error('it was turned off again before it started');
    };
    return this.inTurn(async () => {
      current();
      if (this.isOn(program)) return;
      if (this.active) {
        if (!this.offStopsIt) throw new Error('another program is on; turn that off first');
        await this.halt();
        if (!await this.until(() => !this.running, this.timing.stop)) throw new Error("the program before it didn't stop");
      }
      if (this.powered && this.read('remoteStart') === false) throw new Error(this.remoteStartHint);
      if (['Standby', 'Off'].includes(this.read('power')) && this.powerValue(true) !== undefined) {
        // Some ignore this and wake up when a program starts instead, so carry
        // on either way.
        await this.write(this.features.power[0], this.powerValue(true)).catch((error) => this.log.debug(`Couldn't wake the ${this.noun}: ${error.message}`));
        await this.until(() => this.running || this.read('state') === 'Ready', this.timing.powerOn);
      }
      const required = this.required(program, settings);
      await this.launch(program, this.optionSets(program, required), current);
      this.pending = program;
      this.emit('change');
      this.confirm(program, order).catch((error) => this.log.error(error.message));
    });
  }

  /**
   * The options to try starting with, in order. Models disagree on this: some
   * take just what you want to set, others insist on every option the program
   * has. What is required is in all of them.
   */
  optionSets(program, required) {
    const allows = (uid) => {
      const { access, available } = this.rules(uid, program);
      return WRITABLE.has(access) && available !== false;
    };
    const every = new Map();
    for (const [uid, option] of program.options) {
      const { name, min = -Infinity, max = Infinity } = this.rules(uid, program);
      // Start now, whatever delay the profile suggests.
      const value = name === DELAY ? 0 : option.default;
      const inRange = typeof value !== 'number' || (value >= min && value <= max);
      if (value !== null && name !== FINISH && inRange && allows(uid)) every.set(uid, value);
    }
    const wished = this.wished(program);
    const sets = [required, new Map([...every, ...required])];
    if (wished.size > 0) {
      sets.unshift(new Map([...required, ...wished]));
      if ([...wished.keys()].every(allows)) sets.splice(2, 0, new Map([...every, ...required, ...wished]));
    }
    return sets.map((set) => [...set].map(([uid, value]) => ({ uid, value })));
  }

  async launch(program, sets, current) {
    for (const [index, options] of sets.entries()) {
      current();
      try {
        await this.connection.request('POST', '/ro/activeProgram', [{ program: program.uid, options }]);
        return;
      } catch (error) {
        const again = error instanceof Refused && BAD_OPTIONS.has(error.code) && index < sets.length - 1;
        if (!again) throw error;
        this.log.debug(`The ${this.noun} refused those options (code ${error.code}); trying others.`);
      }
    }
  }

  /** Watches an accepted start through. */
  async confirm(program, order) {
    const replaced = () => order !== this.orders;
    const started = await this.until(() => this.running || replaced(), this.timing.start);
    if (replaced()) return;
    this.pending = null;
    this.emit('change');
    if (started) {
      await this.verify(replaced);
      return;
    }
    if (!this.connected) return;
    let why = 'it may be waiting for someone to confirm on its display';
    if (this.doorOpen) why = 'its door is open';
    else if (this.read('remoteStart') === false) why = this.remoteStartHint;
    this.log.warn(`The ${this.noun} accepted the program but hasn't started: ${why}.`);
  }

  /** Turns the program off, and makes sure of it. */
  stop() {
    this.orders += 1;
    const order = this.orders;
    const wasStarting = this.pending !== null;
    this.pending = null;
    return this.inTurn(async () => {
      await this.halt().catch((error) => {
        // Nothing to stop yet; ensureOff() catches it if it comes on.
        if (!wasStarting || this.running || !this.connected) throw error;
      });
      this.ensureOff(order, wasStarting).catch((error) => this.log.error(`THE ${this.noun.toUpperCase()} MAY STILL BE ON: ${error.message}`));
    });
  }

  async ensureOff(order, wasStarting) {
    const replaced = () => order !== this.orders;
    if (wasStarting && !this.running) {
      // It had accepted the start but not begun, so it can still come on.
      await this.until(() => this.running || replaced(), this.timing.start);
      if (!this.running || replaced()) return;
      await this.inTurn(() => this.halt());
    }
    const stopped = await this.until(() => !this.running || replaced(), this.timing.stop);
    if (stopped || !this.connected) return;
    if (!this.offStopsIt) throw new Error("it accepted being stopped but hasn't stopped");
    this.log.warn(`The ${this.noun} said it would stop but hasn't; switching it off instead.`);
    await this.inTurn(() => this.switchPower(false));
  }

  async halt() {
    try {
      if (!this.has('abort')) throw new Error('it has no stop command');
      await this.write(this.features.abort[0], true);
    } catch (error) {
      if (!this.offStopsIt || !this.connected || this.powerValue(false) === undefined) throw error;
      this.log.debug(`Couldn't stop the program (${error.message}); switching the ${this.noun} off instead.`);
      await this.switchPower(false);
    }
  }
}

module.exports = { Appliance };
