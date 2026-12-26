'use strict';

// Checks reading a profile, the connection, and what the plugin tells an oven
// and a dishwasher. Run with `npm test`. Everything stays on this computer: no
// appliance, no cloud.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseXml } = require('../lib/xml');
const { readZip } = require('../lib/zip');
const { loadAppliance } = require('../lib/profile');
const { AesChannel } = require('../lib/aes');
const { Oven } = require('../lib/oven');
const { Dishwasher } = require('../lib/dishwasher');
const {
  SimulatedOven, SimulatedDishwasher, profileFiles, makeZip, UID, DISHES, POWER, SERIAL,
} = require('./sim');

const loadOven = (location, serial) => loadAppliance(location, 'Oven', serial);

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bosch-local-test-'));
const save = (name, content) => {
  fs.writeFileSync(path.join(folder, name), content);
  return path.join(folder, name);
};

let failures = 0;
async function check(name, test) {
  let passed = false;
  let note = '';
  try {
    passed = (await test()) === true;
  } catch (error) {
    note = ` (${error.message})`;
  }
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${note}`);
  if (!passed) failures += 1;
}

const refuses = async (action, pattern) => {
  try {
    await action();
  } catch (error) {
    if (pattern.test(error.message)) return true;
    throw new Error(`the message was "${error.message}"`);
  }
  throw new Error('it was allowed');
};

async function eventually(condition, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > end) throw new Error('it never happened');
    await sleep(10);
  }
  return true;
}

/** Runs a test with a simulated appliance and a connected client. */
async function withAppliance(type, sim, test, { cloud, change = () => {} } = {}) {
  const port = await sim.start();
  const details = loadAppliance(save(`${type}.zip`, makeZip(profileFiles({ aes: sim.aes, type }))), type);
  const logged = [];
  const note = (text) => logged.push(text);
  const timing = { powerOn: 200, start: 300, settle: 150, stop: 200, cloud: 300, poll: 50, idlePoll: 200 };
  const Kind = type === 'Oven' ? Oven : Dishwasher;
  const appliance = new Kind({ ...details, host: '127.0.0.1', port, timing, cloud, log: { debug() {}, info() {}, warn: note, error: note } });
  change(appliance, sim);
  const starts = [];
  sim.on('start', (uid, sent) => starts.push({ uid, sent: new Map(sent.map((option) => [option.uid, option.value])) }));
  const program = (name) => appliance.programs.find((candidate) => candidate.name.endsWith(`.${name}`));
  try {
    appliance.connect();
    await eventually(() => appliance.connected);
    return await test({ appliance, sim, starts, logged, program });
  } finally {
    appliance.disconnect();
    sim.stop();
  }
}

const withOven = (options, test, extra) => withAppliance('Oven', new SimulatedOven(options), ({ appliance: oven, program, ...rest }) => {
  oven.wantedTemperature = 180;
  return test({ oven, hotAir: program('HotAir'), pizza: program('PizzaSetting'), ...rest });
}, extra);

const withDishwasher = (options, test) => withAppliance('Dishwasher', new SimulatedDishwasher(options), ({ appliance: dishwasher, program, ...rest }) => (
  test({ dishwasher, eco: program('Eco50'), auto: program('Auto2'), ...rest })
));

async function main() {
  await check('XML: attributes, nesting, entities and comments', () => {
    const root = parseXml('\uFEFF<?xml version="1.0"?><!-- a > b --><a x="1 &amp; 2" y=\'&#x41;\'><b/><c>t &lt; u</c></a>\n');
    return root.name === 'a' && root.attributes.x === '1 & 2' && root.attributes.y === 'A' && root.children[1].text === 't < u';
  });
  await check('XML: a file cut short is refused', () => refuses(() => parseXml('<a><b></b>'), /never closed/));
  await check('zip: files come back as they went in', () => {
    const files = readZip(makeZip({ 'one.txt': 'first', 'folder/two.txt': 'second'.repeat(500) }));
    return files.get('one.txt').toString() === 'first' && files.get('folder/two.txt').toString() === 'second'.repeat(500);
  });
  await check('zip: anything else is refused', () => refuses(() => readZip(crypto.randomBytes(400).fill(0, 300)), /not a zip/));

  await check('profile: features, limits, values and programs', () => {
    const { profile, key, iv, model } = loadOven(save('a.zip', makeZip(profileFiles())));
    const setpoint = profile.byName.get('Cooking.Oven.Option.SetpointTemperature');
    const power = profile.byName.get('BSH.Common.Setting.PowerState');
    const hotAir = profile.byName.get('Cooking.Oven.Program.HeatingMode.HotAir');
    return key.length === 32 && iv === null && model === 'SIMULATED' && setpoint.max === 275 && setpoint.step === 5
      && [...power.values.values()].join() === 'On,Standby' && hotAir.options.get(setpoint.uid).default === 160;
  });
  await check('profile: an unpacked folder works too', () => {
    const unpacked = path.join(folder, 'unpacked');
    fs.mkdirSync(unpacked);
    for (const [name, content] of Object.entries(profileFiles({ aes: true }))) fs.writeFileSync(path.join(unpacked, name), content);
    return loadOven(unpacked).iv.length === 16;
  });
  await check("profile: a dishwasher isn't taken for an oven", () => refuses(() => loadOven(save('b.zip', makeZip(profileFiles({ type: 'Dishwasher' })))), /no oven in it, only: Dishwasher/));
  await check('profile: one download can cover the whole kitchen', () => {
    const kitchen = save('e.zip', makeZip({ ...profileFiles(), ...profileFiles({ type: 'Dishwasher', serial: '777' }) }));
    return loadAppliance(kitchen, 'Dishwasher').id === '777' && loadAppliance(kitchen, 'Oven').id === SERIAL;
  });
  await check('profile: two ovens need a serial number', async () => {
    const both = save('c.zip', makeZip({ ...profileFiles(), ...profileFiles({ serial: '999' }) }));
    return await refuses(() => loadOven(both), /more than one/) && loadOven(both, '999').id === '999' && loadOven(both, SERIAL).id === SERIAL;
  });

  await check("profile: a zip made on a Mac, with its hidden files", () => {
    const files = Object.entries(profileFiles()).flatMap(([name, content]) => [[`Kitchen/${name}`, content], [`__MACOSX/Kitchen/._${name}`, '\0\x05\x16\x07Mac OS X']]);
    return loadOven(save('f.zip', makeZip(Object.fromEntries(files)))).id === SERIAL;
  });

  await check('AES: messages of every length survive both ways', () => {
    const [key, iv] = [crypto.randomBytes(32), crypto.randomBytes(16)];
    const [here, there] = [new AesChannel(key, iv), new AesChannel(key, iv, 'appliance')];
    for (let length = 0; length < 70; length += 1) {
      const text = 'x'.repeat(length);
      if (there.decrypt(here.encrypt(text)) !== text || here.decrypt(there.encrypt(text)) !== text) return false;
    }
    return true;
  });
  await check('AES: an altered message is refused', () => {
    const [key, iv] = [crypto.randomBytes(32), crypto.randomBytes(16)];
    const message = new AesChannel(key, iv, 'appliance').encrypt('hello');
    message[3] ^= 1;
    return refuses(() => new AesChannel(key, iv).decrypt(message), /authenticity/);
  });

  for (const aes of [false, true]) {
    const kind = aes ? 'AES' : 'TLS';
    await check(`${kind}: connects, starts at the wanted temperature, stops`, () => withOven({ aes }, async ({ oven, sim, starts, hotAir }) => {
      if (oven.active || oven.temperature !== 24) return false;
      await oven.start(hotAir);
      await eventually(() => oven.running && !oven.pending);
      const good = oven.isOn(hotAir) && oven.target === 180 && starts.length === 1 && starts[0].sent.get(UID.setpoint) === 180;
      await oven.stop();
      await eventually(() => !oven.active);
      return good && sim.state === 'Ready';
    }));
    await check(`${kind}: the wrong key is explained`, async () => {
      const sim = new SimulatedOven({ aes, key: Buffer.alloc(32, 'other') });
      const port = await sim.start();
      const oven = new Oven({ ...loadOven(save('d.zip', makeZip(profileFiles({ aes })))), host: '127.0.0.1', port, log: { debug() {} } });
      try {
        const reason = await new Promise((resolve) => { oven.on('down', resolve); oven.connect(); });
        return /accept the key/.test(reason) || reason;
      } finally {
        oven.disconnect();
        sim.stop();
      }
    });
  }

  await check('reconnects after the connection drops', () => withOven({}, async ({ oven, sim }) => {
    oven.connection.retryDelay = 50;
    sim.dropConnections();
    await eventually(() => !oven.connected);
    return eventually(() => oven.connected);
  }));
  await check('an appliance that goes quiet without hanging up is reconnected', () => withOven({}, async ({ oven, sim }) => {
    let lost = '';
    oven.on('down', (reason) => { lost = reason; });
    oven.connection.retryDelay = 50;
    sim.silent = true;
    await eventually(() => !oven.connected, 7000);
    sim.silent = false;
    return await eventually(() => oven.connected, 20000) && lost === 'it stopped answering';
  }));
  await check('lists sent without their last bracket are still read', () => withOven({ quirks: { breaksLists: true } }, async ({ oven, hotAir }) => {
    const known = oven.read('state') === 'Inactive' && oven.programChanges.size === 1;
    await oven.start(hotAir);
    return known && eventually(() => oven.running && oven.target === 180);
  }));
  await check('the cavity temperature is followed, though the oven never announces it', () => withOven({}, async ({ oven, hotAir }) => {
    await oven.start(hotAir);
    await eventually(() => oven.temperature > 100);
    return eventually(() => oven.preheated);
  }));
  await check('changing the temperature while it is on', () => withOven({}, async ({ oven, sim, hotAir }) => {
    await oven.start(hotAir);
    await eventually(() => oven.running && !oven.pending);
    await oven.setTemperature(200);
    return sim.values.get(UID.setpoint) === 200 && oven.target === 200;
  }));
  await check('changing the temperature while it is off starts nothing', () => withOven({}, async ({ oven, sim, starts }) => {
    const writes = [];
    sim.on('write', (uid) => writes.push(uid));
    await oven.setTemperature(200);
    return starts.length === 0 && writes.length === 0 && oven.target === 200 && !oven.active;
  }));
  await check('changing the temperature while it is still starting', () => withOven({}, async ({ oven, sim, hotAir }) => {
    await oven.start(hotAir);
    await oven.setTemperature(210);
    return eventually(() => sim.values.get(UID.setpoint) === 210);
  }));
  await check('a temperature between steps, or out of range, is fitted', () => withOven({}, async ({ oven, starts, hotAir }) => {
    const fitted = [oven.fit(182, hotAir), oven.fit(183, hotAir), oven.fit(12, hotAir), oven.fit(400, hotAir)];
    return fitted.join() === '180,185,30,275' && starts.length === 0;
  }));
  await check('an oven that wants every option gets them, temperature included', () => withOven({ quirks: { needsEveryOption: true } }, async ({ oven, starts, hotAir }) => {
    await oven.start(hotAir);
    await eventually(() => oven.running);
    return starts.length === 2 && starts.every(({ sent }) => sent.get(UID.setpoint) === 180) && starts[1].sent.get(UID.duration) === 3600;
  }));
  await check('fast preheat goes with the start, and is dropped if refused', () => withOven({ quirks: { refusesExtraOptions: true } }, async ({ oven, starts, hotAir }) => {
    await oven.setFastPreheat(true);
    await oven.start(hotAir);
    await eventually(() => oven.running);
    return starts[0].sent.get(UID.fastPreheat) === true && starts.length === 2 && starts[1].sent.size === 1 && starts[1].sent.get(UID.setpoint) === 180;
  }));
  await check('a time limit is never dropped to get it started', () => withOven({ quirks: { refusesExtraOptions: true } }, async ({ oven, sim, starts, hotAir }) => {
    const refused = await refuses(() => oven.start(hotAir, { minutes: 45 }), /code 400/);
    return refused && starts.every(({ sent }) => sent.get(UID.duration) === 2700) && sim.state !== 'Run' && !oven.active;
  }));
  await check('an oven that starts at its own temperature is corrected', () => withOven({ quirks: { ignoresTemperature: true } }, async ({ oven, sim, logged, hotAir }) => {
    oven.wantedTemperature = 50;
    await oven.start(hotAir);
    await eventually(() => sim.values.get(UID.setpoint) === 50);
    return logged.some((text) => /160° instead of 50°/.test(text));
  }));
  await check('an oven that needs confirming goes back to off', () => withOven({ quirks: { needsConfirming: true } }, async ({ oven, logged, hotAir }) => {
    await oven.start(hotAir);
    const pending = oven.active;
    await eventually(() => !oven.active);
    return pending && logged.some((text) => /confirm on its display/.test(text));
  }));
  await check('an oven asleep to being switched on still starts', () => withOven({ quirks: { sleepsThroughPower: true } }, async ({ oven, hotAir }) => {
    await oven.start(hotAir);
    return eventually(() => oven.running);
  }));
  await check('remote start turned off is explained', () => withOven({}, async ({ oven, sim, hotAir }) => {
    sim.set([[UID.remoteStart, false]]);
    await eventually(() => oven.read('remoteStart') === false);
    return await refuses(() => oven.start(hotAir), /remote start is off/) && !oven.active;
  }));
  await check('another heating mode replaces the one that is on', () => withOven({}, async ({ oven, starts, hotAir, pizza }) => {
    await oven.start(hotAir);
    await eventually(() => oven.running && !oven.pending);
    await oven.start(pizza);
    await eventually(() => oven.running && !oven.pending);
    return oven.isOn(pizza) && !oven.isOn(hotAir) && starts.length === 2;
  }));
  await check('off straight after on leaves it off', () => withOven({}, async ({ oven, sim, starts, hotAir }) => {
    const start = oven.start(hotAir).then(() => 'started', () => 'cancelled');
    await oven.stop().catch(() => {});
    await sleep(500);
    return await start === 'cancelled' && starts.length === 0 && sim.state !== 'Run';
  }));
  await check('off while it is still starting leaves it off', () => withOven({}, async ({ oven, sim, hotAir }) => {
    await oven.start(hotAir);
    await oven.stop();
    await sleep(600);
    return sim.state !== 'Run' && !oven.active;
  }));
  await check("an oven that doesn't stop is switched off", () => withOven({ quirks: { ignoresStop: true } }, async ({ oven, sim, logged, hotAir }) => {
    await oven.start(hotAir);
    await eventually(() => oven.running && !oven.pending);
    await oven.stop();
    await eventually(() => sim.values.get(UID.power) === POWER.Standby && sim.state !== 'Run');
    return logged.some((text) => /switching it off instead/.test(text));
  }));
  await check('power, light and child lock', () => withOven({}, async ({ oven, sim }) => {
    await oven.setPower(true);
    await oven.setLight(true);
    await oven.setChildLock(true);
    const on = sim.values.get(UID.power) === POWER.On && sim.values.get(UID.light) && sim.values.get(UID.childLock);
    await oven.setPower(false);
    return on && sim.values.get(UID.power) === POWER.Standby && !oven.powered;
  }));
  await check('changes made at the oven are noticed', () => withOven({}, async ({ oven, sim }) => {
    sim.set([[UID.door, 0]]);
    await eventually(() => oven.doorOpen);
    sim.set([[UID.state, 3], [UID.active, UID.pizza], [UID.setpoint, 230]]);
    return eventually(() => oven.running && oven.target === 230);
  }));
  const cloudWrites = (sim) => {
    const writes = [];
    sim.on('write', (uid, value) => { if (uid === UID.cloudAllowed) writes.push(value); });
    return writes;
  };
  await check('the connection to Bosch is left alone unless asked', () => {
    let writes;
    return withOven({}, async ({ sim }) => {
      await sleep(200);
      return writes.length === 0 && sim.values.get(UID.cloudConnected) === true;
    }, { change: (oven, sim) => { writes = cloudWrites(sim); } });
  });
  await check('the connection to Bosch is turned off, once, and stays off', () => withOven({}, async ({ oven, sim, logged, hotAir }) => {
    await eventually(() => oven.read('cloudConnected') === false);
    const writes = cloudWrites(sim);
    oven.connection.retryDelay = 50;
    sim.dropConnections();
    await eventually(() => !oven.connected);
    await eventually(() => oven.connected);
    await oven.start(hotAir);
    await eventually(() => oven.running);
    return sim.values.get(UID.cloudAllowed) === false && writes.length === 0 && logged.length === 0;
  }, { cloud: false }));
  await check('the connection to Bosch is turned back on', () => withOven({}, async ({ oven, sim }) => {
    sim.set([[UID.cloudAllowed, false], [UID.cloudConnected, false]]);
    await eventually(() => oven.read('cloudAllowed') === false);
    oven.connection.retryDelay = 50;
    sim.dropConnections();
    return eventually(() => sim.values.get(UID.cloudConnected) === true);
  }, { cloud: true }));
  await check('an appliance that stays connected to Bosch anyway is reported', () => withOven({ quirks: { staysOnline: true } }, ({ logged }) => (
    eventually(() => logged.some((text) => /still connected/.test(text)))
  ), { cloud: false }));
  await check('an appliance without that setting is reported once', () => withOven({}, async ({ oven, sim, logged }) => {
    oven.connection.retryDelay = 50;
    sim.dropConnections();
    await eventually(() => !oven.connected);
    await eventually(() => oven.connected);
    await sleep(50);
    return logged.length === 1 && /in your router instead/.test(logged[0]);
  }, { cloud: false, change: (oven) => { oven.features.cloudAllowed = []; } }));
  await check('cleaning and programs without a temperature are left out', () => withOven({}, ({ oven }) => (
    oven.programs.map((program) => program.name.split('.').pop()).join() === 'HotAir,TopBottomHeating,PizzaSetting,KeepWarm'
  )));

  for (const aes of [false, true]) {
    await check(`dishwasher, ${aes ? 'AES' : 'TLS'}: starts with just the program, counts down, finishes`, () => withDishwasher({ aes, minutes: 20 }, async ({ dishwasher, starts, eco }) => {
      const idle = !dishwasher.active && dishwasher.remaining === 0 && !dishwasher.finished;
      await dishwasher.start(eco);
      await eventually(() => dishwasher.running && dishwasher.remaining > 0);
      const washing = dishwasher.isOn(eco) && starts.length === 1 && starts[0].uid === DISHES.eco && starts[0].sent.size === 0;
      const first = dishwasher.remaining;
      await eventually(() => dishwasher.remaining > 0 && dishwasher.remaining < first);
      await eventually(() => dishwasher.finished);
      return idle && washing && !dishwasher.active && dishwasher.remaining === 0;
    }));
  }
  await check('dishwasher: one that wants every option starts now, not later', () => withDishwasher({ quirks: { needsEveryOption: true } }, async ({ dishwasher, sim, starts, eco }) => {
    await dishwasher.start(eco);
    await eventually(() => dishwasher.running);
    return starts.length === 2 && starts[1].sent.get(DISHES.startIn) === 0 && sim.state === 'Run';
  }));
  await check('dishwasher: stopping lets it drain', () => withDishwasher({}, async ({ dishwasher, sim, logged, eco }) => {
    const writes = [];
    await dishwasher.start(eco);
    await eventually(() => dishwasher.running && !dishwasher.pending);
    sim.on('write', (uid) => writes.push(uid));
    await dishwasher.stop();
    await eventually(() => !dishwasher.active);
    await eventually(() => sim.state === 'Ready');
    return writes.join() === String(DISHES.abort) && logged.length === 0;
  }));
  await check("dishwasher: it is never switched off with water in it", () => withDishwasher({ quirks: { ignoresStop: true } }, async ({ dishwasher, sim, logged, eco }) => {
    await dishwasher.start(eco);
    await eventually(() => dishwasher.running && !dishwasher.pending);
    const refused = await refuses(() => dishwasher.setPower(false), /still running/);
    await dishwasher.stop();
    await eventually(() => logged.some((text) => /MAY STILL BE ON/.test(text)));
    return refused && sim.values.get(DISHES.power) === POWER.On && sim.state === 'Run';
  }));
  await check('dishwasher: another program is refused while one is on', () => withDishwasher({}, async ({ dishwasher, starts, eco, auto }) => {
    await dishwasher.start(eco);
    await eventually(() => dishwasher.running && !dishwasher.pending);
    return await refuses(() => dishwasher.start(auto), /another program is on/) && starts.length === 1 && dishwasher.isOn(eco);
  }));
  await check('dishwasher: an open door is given as the reason', () => withDishwasher({}, async ({ dishwasher, sim, logged, eco }) => {
    sim.set([[DISHES.door, 0]]);
    await eventually(() => dishwasher.doorOpen);
    await dishwasher.start(eco);
    await eventually(() => !dishwasher.active);
    return logged.some((text) => /its door is open/.test(text));
  }));
  await check('dishwasher: off while it is still starting leaves it off', () => withDishwasher({}, async ({ dishwasher, sim, eco }) => {
    await dishwasher.start(eco);
    await dishwasher.stop();
    await sleep(500);
    return sim.state === 'Ready' && !dishwasher.active;
  }));
  await check('dishwasher: the program selected on it is known, favourites are left out', () => withDishwasher({}, ({ dishwasher, eco }) => (
    dishwasher.selectedProgram === eco && dishwasher.programs.map((program) => program.name.split('.').pop()).join() === 'Auto2,Eco50,Kurz60,MachineCare'
  )));

  fs.rmSync(folder, { recursive: true });
  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
