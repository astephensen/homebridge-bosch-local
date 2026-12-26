'use strict';

// Stand-ins for an oven and a dishwasher on the LAN, for the self-test and for
// trying the plugin without heating or washing anything. They speak the real
// protocol over both kinds of connection, and `quirks` turns on behaviour
// reported from real appliances:
//
//   needsEveryOption     refuses a start that leaves out any option
//   refusesExtraOptions  refuses a start with options beyond what it needs
//   needsConfirming      accepts a start, then waits for a button to be pressed
//   ignoresStop          accepts the stop command and carries on
//   sleepsThroughPower   ignores being switched on, but wakes for a program
//   breaksLists          leaves the last bracket off long lists
//   staysOnline          says it may not connect to Bosch, but stays connected
//   ignoresTemperature   (oven) starts at its own temperature, whatever it was sent

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');
const { AesChannel } = require('../lib/aes');

const KEY = Buffer.alloc(32, 'simulated-key');
const IV = Buffer.alloc(16, 'simulated-iv');
const SERIAL = '012345678901234567';

const UID = {
  cloudAllowed: 3, cloudConnected: 5,
  active: 256, selected: 257, abort: 512, remoteStart: 517, childLock: 524, door: 527, power: 539,
  remaining: 544, duration: 548, state: 552, temperature: 4096, setpoint: 5120, fastPreheat: 5123,
  light: 6112, preheated: 53260, hotAir: 8208, topBottom: 8209, pizza: 8210, keepWarm: 8229, pyrolysis: 8448,
  favorite: 32828,
};
const STATES = ['Inactive', 'Ready', 'DelayedStart', 'Run', 'Pause', 'ActionRequired', 'Finished', 'Error', 'Aborting'];
const POWER = { Off: 1, On: 2, Standby: 3 };
const id = (uid) => uid.toString(16).toUpperCase().padStart(4, '0');

const FEATURES = {
  cloudAllowed: 'BSH.Common.Setting.AllowBackendConnection',
  cloudConnected: 'BSH.Common.Status.BackendConnected',
  active: 'BSH.Common.Root.ActiveProgram',
  selected: 'BSH.Common.Root.SelectedProgram',
  abort: 'BSH.Common.Command.AbortProgram',
  remoteStart: 'BSH.Common.Status.RemoteControlStartAllowed',
  childLock: 'BSH.Common.Setting.ChildLock',
  door: 'BSH.Common.Status.DoorState',
  power: 'BSH.Common.Setting.PowerState',
  remaining: 'BSH.Common.Option.RemainingProgramTime',
  duration: 'BSH.Common.Option.Duration',
  state: 'BSH.Common.Status.OperationState',
  temperature: 'Cooking.Oven.Status.CurrentCavityTemperature',
  setpoint: 'Cooking.Oven.Option.SetpointTemperature',
  fastPreheat: 'Cooking.Oven.Option.FastPreHeat',
  light: 'Cooking.Oven.Setting.Light.Cavity.001.Power',
  preheated: 'Cooking.Common.Event.PreheatFinished',
  hotAir: 'Cooking.Oven.Program.HeatingMode.HotAir',
  topBottom: 'Cooking.Oven.Program.HeatingMode.TopBottomHeating',
  pizza: 'Cooking.Oven.Program.HeatingMode.PizzaSetting',
  keepWarm: 'Cooking.Oven.Program.HeatingMode.KeepWarm',
  pyrolysis: 'Cooking.Oven.Program.Cleaning.Pyrolysis',
  favorite: 'BSH.Common.Program.Favorite.001',
};

const program = (name, temperature) => `
      <program available="true" execution="selectAndStart" uid="${id(UID[name])}">
        ${temperature ? `<option access="readWrite" available="true" liveUpdate="true" default="${temperature}" refUID="${id(UID.setpoint)}"/>` : ''}
        <option access="readWrite" available="true" liveUpdate="true" default="3600" refUID="${id(UID.duration)}"/>
        ${temperature ? `<option access="readWrite" available="true" liveUpdate="false" default="false" refUID="${id(UID.fastPreheat)}"/>` : ''}
        <option access="read" available="true" liveUpdate="true" refUID="${id(UID.remaining)}"/>
      </program>`;

const DESCRIPTION = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Made up for testing, in the shape of a real profile. -->
<device>
  <description><type>Oven</type><brand>BOSCH</brand><model>SIMULATED</model><version>1</version><revision>0</revision></description>
  <statusList access="read" available="true" uid="0300">
    <status access="read" available="true" enumerationType="0002" refCID="03" refDID="80" uid="${id(UID.state)}"/>
    <status access="read" available="true" refCID="01" refDID="00" uid="${id(UID.remoteStart)}"/>
    <status access="read" available="true" enumerationType="0003" refCID="03" refDID="80" uid="${id(UID.door)}"/>
    <status access="read" available="true" refCID="01" refDID="00" uid="${id(UID.cloudConnected)}"/>
    <statusList access="read" available="true" uid="0301">
      <status access="read" available="true" notifyOnChange="false" refCID="07" refDID="81" uid="${id(UID.temperature)}"/>
    </statusList>
  </statusList>
  <settingList access="readWrite" available="true" uid="0302">
    <setting access="readWrite" available="true" enumerationType="0006" refCID="03" refDID="80" uid="${id(UID.power)}"/>
    <setting access="readWrite" available="true" refCID="01" refDID="00" uid="${id(UID.childLock)}"/>
    <setting access="readWrite" available="true" refCID="01" refDID="00" uid="${id(UID.cloudAllowed)}"/>
    <setting access="readWrite" available="true" refCID="01" refDID="00" uid="${id(UID.light)}"/>
  </settingList>
  <eventList uid="0303"><event enumerationType="0001" handling="acknowledge" level="hint" refCID="03" refDID="80" uid="${id(UID.preheated)}"/></eventList>
  <commandList access="writeOnly" available="true" uid="0304"><command access="writeOnly" available="true" refCID="01" refDID="00" uid="${id(UID.abort)}"/></commandList>
  <optionList access="readWrite" available="true" uid="0305">
    <option access="readWrite" available="true" refCID="07" refDID="A1" uid="${id(UID.setpoint)}" min="30" max="275" stepSize="5"/>
    <option access="readWrite" available="true" refCID="10" refDID="82" uid="${id(UID.duration)}" min="1" max="86340" stepSize="1"/>
    <option access="readWrite" available="true" refCID="01" refDID="00" uid="${id(UID.fastPreheat)}"/>
    <option access="read" available="true" refCID="10" refDID="82" uid="${id(UID.remaining)}"/>
  </optionList>
  <programGroup available="true" uid="0306">${program('hotAir', 160)}${program('topBottom', 170)}
    <programGroup available="true" uid="0307">${program('pizza', 220)}${program('keepWarm', 80)}${program('pyrolysis', 0)}
      <program available="true" execution="selectAndStart" uid="${id(UID.favorite)}"/>
    </programGroup>
  </programGroup>
  <activeProgram access="readWrite" validate="true" uid="${id(UID.active)}"/>
  <selectedProgram access="readWrite" fullOptionSet="false" uid="${id(UID.selected)}"/>
  <enumerationTypeList>
    <enumerationType enid="0006" subsetOf="0004"><enumeration value="2"/><enumeration value="3"/></enumerationType>
  </enumerationTypeList>
</device>`;

const DISHES = {
  cloudAllowed: 3, cloudConnected: 5,
  active: 256, selected: 257, abort: 512, remoteStart: 517, childLock: 524, door: 527, power: 539, finished: 540,
  remaining: 544, state: 552, startIn: 558, extraDry: 5126, auto: 8195, eco: 8196, speed: 8206, care: 8212, favorite: 32828,
};
const DISH_FEATURES = {
  ...Object.fromEntries(['cloudAllowed', 'cloudConnected', 'active', 'selected', 'abort', 'remoteStart', 'childLock', 'door', 'power', 'remaining', 'state', 'favorite'].map((name) => [name, FEATURES[name]])),
  finished: 'BSH.Common.Event.ProgramFinished',
  startIn: 'BSH.Common.Option.StartInRelative',
  extraDry: 'Dishcare.Dishwasher.Option.ExtraDry',
  auto: 'Dishcare.Dishwasher.Program.Auto2',
  eco: 'Dishcare.Dishwasher.Program.Eco50',
  speed: 'Dishcare.Dishwasher.Program.Kurz60',
  care: 'Dishcare.Dishwasher.Program.MachineCare',
};

const wash = (name) => `
    <program available="true" execution="selectAndStart" uid="${id(DISHES[name])}">
      <option access="readWrite" available="true" liveUpdate="true" default="1800" refUID="${id(DISHES.startIn)}"/>
      <option access="readWrite" available="true" liveUpdate="false" default="false" refUID="${id(DISHES.extraDry)}"/>
      <option access="read" available="true" liveUpdate="true" refUID="${id(DISHES.remaining)}"/>
    </program>`;

const DISH_DESCRIPTION = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Made up for testing, in the shape of a real profile. -->
<device>
  <description><type>Dishwasher</type><brand>BOSCH</brand><model>SIMULATED</model><version>1</version><revision>0</revision></description>
  <statusList access="read" available="true" uid="0300">
    <status access="read" available="true" enumerationType="0002" refCID="03" refDID="80" uid="${id(DISHES.state)}"/>
    <status access="read" available="true" refCID="01" refDID="00" uid="${id(DISHES.remoteStart)}"/>
    <status access="read" available="true" enumerationType="0003" refCID="03" refDID="80" uid="${id(DISHES.door)}"/>
    <status access="read" available="true" refCID="01" refDID="00" uid="${id(DISHES.cloudConnected)}"/>
  </statusList>
  <settingList access="readWrite" available="true" uid="0302">
    <setting access="readWrite" available="true" enumerationType="0004" min="1" max="2" refCID="03" refDID="80" uid="${id(DISHES.power)}"/>
    <setting access="readWrite" available="true" refCID="01" refDID="00" uid="${id(DISHES.childLock)}"/>
    <setting access="readWrite" available="true" refCID="01" refDID="00" uid="${id(DISHES.cloudAllowed)}"/>
  </settingList>
  <eventList uid="0303"><event enumerationType="0001" handling="acknowledge" level="hint" refCID="03" refDID="80" uid="${id(DISHES.finished)}"/></eventList>
  <commandList access="writeOnly" available="true" uid="0304"><command access="none" available="true" refCID="01" refDID="00" uid="${id(DISHES.abort)}"/></commandList>
  <optionList access="readWrite" available="true" uid="0305">
    <option access="readWrite" available="true" refCID="10" refDID="82" uid="${id(DISHES.startIn)}" min="0" max="86340" stepSize="60"/>
    <option access="readWrite" available="true" refCID="01" refDID="00" uid="${id(DISHES.extraDry)}"/>
    <option access="read" available="true" refCID="10" refDID="82" uid="${id(DISHES.remaining)}"/>
  </optionList>
  <programGroup available="true" uid="0306">${wash('auto')}${wash('eco')}${wash('speed')}${wash('care')}
    <program available="true" execution="selectAndStart" uid="${id(DISHES.favorite)}"/>
  </programGroup>
  <activeProgram access="readWrite" validate="true" uid="${id(DISHES.active)}"/>
  <selectedProgram access="readWrite" fullOptionSet="false" uid="${id(DISHES.selected)}"/>
</device>`;

const members = (names) => names.map(([value, name]) => `<enumMember refValue="${value}">${name}</enumMember>`).join('');
const mapping = (features, uids) => `<?xml version="1.0" encoding="utf-8"?>
<featureMappingFile>
  <featureDescription>${Object.entries(features).map(([name, feature]) => `<feature refUID="${id(uids[name])}">${feature}</feature>`).join('\n')}</featureDescription>
  <errorDescription><error refEID="0001">BSH.Common.Error.Unknown</error></errorDescription>
  <enumDescriptionList>
    <enumDescription refENID="0001" enumKey="BSH.Common.EnumType.EventPresentState">${members([[0, 'Off'], [1, 'Present'], [2, 'Confirmed']])}</enumDescription>
    <enumDescription refENID="0002" enumKey="BSH.Common.EnumType.OperationState">${members([...STATES.entries()])}</enumDescription>
    <enumDescription refENID="0003" enumKey="BSH.Common.EnumType.DoorState">${members([[0, 'Open'], [1, 'Closed']])}</enumDescription>
    <enumDescription refENID="0004" enumKey="BSH.Common.EnumType.PowerState">${members([[0, 'MainsOff'], [1, 'Off'], [2, 'On'], [3, 'Standby']])}</enumDescription>
  </enumDescriptionList>
</featureMappingFile>`;

const PROFILES = {
  Oven: [DESCRIPTION, mapping(FEATURES, UID)],
  Dishwasher: [DISH_DESCRIPTION, mapping(DISH_FEATURES, DISHES)],
};

/** The files of a downloaded profile, by name. */
function profileFiles({ aes = false, type = 'Oven', serial = SERIAL } = {}) {
  return {
    [`${serial}.json`]: JSON.stringify({
      haId: serial, type, serialNumber: serial, brand: 'BOSCH', vib: 'SIMULATED',
      featureMappingFileName: `${serial}_FeatureMapping.xml`,
      deviceDescriptionFileName: `${serial}_DeviceDescription.xml`,
      connectionType: aes ? 'AES' : 'TLS',
      key: KEY.toString('base64url'),
      ...(aes && { iv: IV.toString('base64url') }),
    }),
    [`${serial}_DeviceDescription.xml`]: PROFILES[type][0],
    [`${serial}_FeatureMapping.xml`]: PROFILES[type][1],
  };
}

function makeZip(files) {
  const bodies = [];
  const directory = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = zlib.deflateRawSync(Buffer.from(content));
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(zlib.crc32 ? zlib.crc32(Buffer.from(content)) : 0, 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(Buffer.byteLength(content), 18);
    common.writeUInt16LE(Buffer.byteLength(name), 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), common, Buffer.from(name), data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), common, tail, Buffer.from(name)]));
    bodies.push(local);
    offset += local.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(directory.length, 4);
  end.writeUInt16LE(directory.length, 6);
  end.writeUInt32LE(list.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...bodies, list, Buffer.from('PK\x05\x06'), end]);
}

/**
 * The part both have in common: the connection and the protocol.
 * Events: 'start' (program, options), 'write' (uid, value), 'stop'.
 */
class SimulatedAppliance extends EventEmitter {
  constructor({ aes = false, key = KEY, quirks = {}, tick = 50 }, values) {
    super();
    Object.assign(this, { aes, key, quirks });
    this.clients = new Set();
    this.values = new Map([[UID.cloudAllowed, true], [UID.cloudConnected, true], ...values]);
    this.silent = false;
    this.clock = setInterval(() => this.tick(), tick);
  }

  get state() {
    return STATES[this.values.get(UID.state)];
  }

  start(port = 0) {
    const tls = {
      minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'ECDHE-PSK-CHACHA20-POLY1305:PSK',
      pskIdentityHint: 'appliance', pskCallback: () => this.key,
    };
    this.server = this.aes ? http.createServer() : https.createServer(tls);
    this.sockets = new WebSocketServer({ server: this.server, path: '/homeconnect' });
    this.sockets.on('connection', (socket) => this.greet(socket));
    return new Promise((resolve) => { this.server.listen(port, '127.0.0.1', () => resolve(this.server.address().port)); });
  }

  stop() {
    clearInterval(this.clock);
    for (const { socket } of this.clients) socket.terminate();
    this.sockets.close();
    this.server.close();
  }

  dropConnections() {
    for (const { socket } of this.clients) socket.terminate();
  }

  greet(socket) {
    const channel = this.aes ? new AesChannel(this.key, IV, 'appliance') : null;
    const client = { socket, nextId: 1, introduced: false, authenticated: false };
    client.send = (message) => {
      let text = JSON.stringify({ sID: 77, ...message });
      if (this.quirks.breaksLists && message.data && message.data.length > 1) text = text.replace(/\]\}$/, '}');
      socket.send(channel ? channel.encrypt(text) : text);
    };
    this.clients.add(client);
    socket.on('error', () => {});
    socket.on('close', () => this.clients.delete(client));
    socket.on('message', (data) => {
      let text;
      try {
        text = channel ? channel.decrypt(data) : data.toString();
      } catch {
        socket.terminate();
        return;
      }
      this.answer(client, JSON.parse(text));
    });
    client.send({ msgID: client.nextId++, resource: '/ei/initialValues', version: 2, action: 'POST', data: [{ edMsgID: 500 }] });
  }

  answer(client, message) {
    if (message.sID !== 77 || this.silent) return;
    const reply = (extra) => client.send({ msgID: message.msgID, resource: message.resource, version: message.version, action: 'RESPONSE', ...extra });
    const { resource, action, data } = message;
    if (action === 'RESPONSE') {
      client.introduced = resource === '/ei/initialValues' && data[0].deviceType === 'Application' && Boolean(data[0].deviceID);
      return;
    }
    if (action === 'NOTIFY') return;
    if (!client.introduced) return;
    if (resource === '/ci/services') {
      reply({ data: [{ service: 'ci', version: 2 }, { service: 'ei', version: 2 }, { service: 'ro', version: 1 }] });
    } else if (resource === '/ci/authentication') {
      client.authenticated = Buffer.from(data[0].nonce, 'base64url').length === 32;
      reply({ data: [{ nonce: KEY.toString('base64url') }] });
    } else if (!client.authenticated) {
      reply({ code: 403 });
    } else if (resource === '/ro/allDescriptionChanges') {
      // An empty favourite takes options away, for itself only.
      reply({ data: this.favoriteLacks.map((uid) => ({ uid, parentUID: UID.favorite, available: false, access: 'READ' })) });
    } else if (resource === '/ro/allMandatoryValues') {
      reply({ data: [...this.values].map(([uid, value]) => ({ uid, value })) });
    } else if (action === 'POST' && resource === '/ro/values') {
      const code = data.map(({ uid, value }) => (uid === UID.cloudAllowed ? this.allowCloud(value) : this.write(uid, value))).find(Boolean);
      reply(code ? { code } : {});
    } else if (action === 'POST' && resource === '/ro/activeProgram') {
      const code = this.begin(data[0]);
      reply(code ? { code } : {});
    } else {
      reply({ code: 404 });
    }
  }

  allowCloud(value) {
    this.emit('write', UID.cloudAllowed, value);
    if (typeof value !== 'boolean') return 536;
    this.set([[UID.cloudAllowed, value]]);
    if (!this.quirks.staysOnline) setTimeout(() => this.set([[UID.cloudConnected, value]]), 50);
    return 0;
  }

  /** Changes values as the appliance would, and tells whoever is connected. */
  set(changes) {
    const news = [];
    for (const [uid, value] of changes) {
      this.values.set(uid, value);
      // Like many real ovens, it never announces the cavity temperature.
      if (uid !== UID.temperature) news.push({ uid, value });
    }
    if (news.length === 0) return;
    setTimeout(() => {
      for (const client of this.clients) client.send({ msgID: client.nextId++, resource: '/ro/values', version: 1, action: 'NOTIFY', data: news });
    }, 10);
  }

}

class SimulatedOven extends SimulatedAppliance {
  constructor({ heatStep = 40, ...options } = {}) {
    super(options, [
      [UID.active, 0], [UID.selected, 0], [UID.state, 0], [UID.power, POWER.Standby], [UID.remoteStart, true],
      [UID.door, 1], [UID.childLock, false], [UID.light, false], [UID.temperature, 24], [UID.preheated, 0],
    ]);
    this.heatStep = heatStep;
    this.favoriteLacks = [UID.setpoint, UID.fastPreheat];
    this.programs = {
      [UID.hotAir]: 160, [UID.topBottom]: 170, [UID.pizza]: 220, [UID.keepWarm]: 80,
    };
  }

  write(uid, value) {
    this.emit('write', uid, value);
    if (uid === UID.abort) {
      if (this.state !== 'Run') return 541;
      this.emit('stop');
      if (!this.quirks.ignoresStop) this.finish(1);
    } else if (uid === UID.power) {
      if (![POWER.On, POWER.Standby].includes(value)) return 531;
      if (value === POWER.Standby) this.finish(0);
      if (value === POWER.On && !this.quirks.sleepsThroughPower) this.set([[UID.power, value], [UID.state, 1]]);
      if (value === POWER.Standby) this.set([[UID.power, value]]);
    } else if (uid === UID.setpoint || uid === UID.fastPreheat) {
      if (this.state !== 'Run') return 527;
      if (uid === UID.setpoint && !(value >= 30 && value <= 275)) return 531;
      this.set([[uid, value]]);
    } else if (uid === UID.light || uid === UID.childLock) {
      if (typeof value !== 'boolean') return 536;
      this.set([[uid, value]]);
    } else {
      return 519;
    }
    return 0;
  }

  begin({ program: uid, options = [] }) {
    this.emit('start', uid, options);
    if (!this.values.get(UID.remoteStart)) return 538;
    if (!(uid in this.programs) || this.state === 'Run') return 400;
    const sent = new Map(options.map((option) => [option.uid, option.value]));
    for (const option of sent.keys()) if (![UID.setpoint, UID.duration, UID.fastPreheat].includes(option)) return 532;
    const temperature = sent.get(UID.setpoint);
    if (temperature !== undefined && !(temperature >= 30 && temperature <= 275)) return 531;
    if (this.quirks.needsEveryOption && sent.size !== 3) return 526;
    if (this.quirks.refusesExtraOptions && sent.size > 1) return 400;
    if (this.quirks.needsConfirming) return 0;
    setTimeout(() => this.set([
      [UID.power, POWER.On], [UID.state, 3], [UID.active, uid], [UID.selected, uid],
      [UID.setpoint, this.quirks.ignoresTemperature ? this.programs[uid] : temperature ?? this.programs[uid]],
      [UID.fastPreheat, sent.get(UID.fastPreheat) ?? false],
      ...(sent.has(UID.duration) ? [[UID.duration, sent.get(UID.duration)]] : []),
    ]), 30);
    return 0;
  }

  finish(state) {
    this.set([[UID.state, state], [UID.active, 0], [UID.preheated, 0]]);
  }

  tick() {
    const now = this.values.get(UID.temperature);
    if (this.state !== 'Run') {
      this.values.set(UID.temperature, Math.max(24, now - this.heatStep / 4));
      return;
    }
    const target = this.values.get(UID.setpoint);
    this.values.set(UID.temperature, Math.min(target, now + this.heatStep));
    if (now >= target && this.values.get(UID.preheated) === 0) this.set([[UID.preheated, 1]]);
  }
}

class SimulatedDishwasher extends SimulatedAppliance {
  /** `minutes` pass on every tick while it washes. */
  constructor({ minutes = 0, drainFor = 60, ...options } = {}) {
    super(options, [
      [DISHES.active, 0], [DISHES.selected, DISHES.eco], [DISHES.state, 0], [DISHES.power, POWER.Off], [DISHES.remoteStart, true],
      [DISHES.door, 1], [DISHES.childLock, false], [DISHES.finished, 0], [DISHES.remaining, 9000],
    ]);
    Object.assign(this, { minutes, drainFor });
    this.favoriteLacks = [DISHES.extraDry];
    this.programs = { [DISHES.auto]: 8400, [DISHES.eco]: 12600, [DISHES.speed]: 3600, [DISHES.care]: 7200 };
  }

  write(uid, value) {
    this.emit('write', uid, value);
    if (uid === DISHES.abort) {
      if (this.state !== 'Run') return 541;
      this.emit('stop');
      if (this.quirks.ignoresStop) return 0;
      // It drains before it is ready again.
      this.set([[DISHES.state, 8], [DISHES.active, 0]]);
      setTimeout(() => this.set([[DISHES.state, 1]]), this.drainFor);
    } else if (uid === DISHES.power) {
      if (![POWER.On, POWER.Off].includes(value)) return 531;
      if (value === POWER.On && this.quirks.sleepsThroughPower) return 0;
      this.set([[DISHES.power, value], [DISHES.state, value === POWER.On ? 1 : 0]]);
    } else if (uid === DISHES.childLock) {
      this.set([[uid, value]]);
    } else {
      return 519;
    }
    return 0;
  }

  begin({ program: uid, options = [] }) {
    this.emit('start', uid, options);
    if (!this.values.get(DISHES.remoteStart)) return 538;
    if (!(uid in this.programs) || this.state === 'Run') return 400;
    const sent = new Map(options.map((option) => [option.uid, option.value]));
    for (const option of sent.keys()) if (![DISHES.startIn, DISHES.extraDry].includes(option)) return 532;
    if (this.quirks.needsEveryOption && sent.size !== 2) return 526;
    if (this.quirks.refusesExtraOptions && sent.size > 0) return 400;
    // With the door open it waits for it to be closed.
    if (this.quirks.needsConfirming || !this.values.get(DISHES.door)) return 0;
    setTimeout(() => this.set([
      [DISHES.power, POWER.On], [DISHES.state, sent.get(DISHES.startIn) ? 2 : 3], [DISHES.active, uid], [DISHES.selected, uid],
      [DISHES.remaining, this.programs[uid]], [DISHES.finished, 0],
    ]), 30);
    return 0;
  }

  tick() {
    if (this.state !== 'Run' || !this.minutes) return;
    const left = this.values.get(DISHES.remaining) - this.minutes * 60;
    // The time left stays at its last figure when the wash is over.
    if (left > 0) this.set([[DISHES.remaining, left]]);
    else this.set([[DISHES.state, 6], [DISHES.active, 0], [DISHES.finished, 1]]);
  }
}

module.exports = { SimulatedOven, SimulatedDishwasher, profileFiles, makeZip, UID, DISHES, POWER, SERIAL };
