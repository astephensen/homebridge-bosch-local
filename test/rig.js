'use strict';

// A pretend kitchen for trying the plugin without heating or washing anything.
// Run with `npm run rig`, add the settings it prints to a Homebridge of your
// own, and start that. Type a command and Enter to do things at the appliance.

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { SimulatedOven, SimulatedDishwasher, profileFiles, makeZip, UID, DISHES } = require('./sim');

const OVEN_PORT = 14430;
const DISHWASHER_PORT = 14431;

function narrate(label, appliance, uids) {
  const names = Object.fromEntries(Object.entries(uids).map(([name, uid]) => [uid, name]));
  const list = (options) => options.map((option) => `${names[option.uid]}=${option.value}`).join(', ') || 'no options';
  appliance.on('start', (uid, options) => console.log(`[${label}] start ${names[uid]} with ${list(options)}`));
  appliance.on('write', (uid, value) => console.log(`[${label}] ${names[uid]} = ${value}`));
}

async function main() {
  const quirks = Object.fromEntries(process.argv.slice(2).map((name) => [name, true]));
  const oven = new SimulatedOven({ quirks, heatStep: 5, tick: 1000 });
  const dishwasher = new SimulatedDishwasher({ quirks, minutes: 5, tick: 1000, drainFor: 3000 });
  await oven.start(OVEN_PORT);
  await dishwasher.start(DISHWASHER_PORT);
  narrate('oven', oven, UID);
  narrate('dishwasher', dishwasher, DISHES);

  const profile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pretend-kitchen-')), 'kitchen.zip');
  fs.writeFileSync(profile, makeZip({ ...profileFiles(), ...profileFiles({ type: 'Dishwasher', serial: '777777777777777777' }) }));

  // Both use the same numbers for what they have in common.
  const actions = {
    d: (appliance) => appliance.set([[UID.door, appliance.values.get(UID.door) ? 0 : 1]]),
    r: (appliance) => appliance.set([[UID.remoteStart, !appliance.values.get(UID.remoteStart)]]),
    x: (appliance) => appliance.dropConnections(),
  };
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const [which, action] = line.trim().split(/\s+/);
    const appliance = { o: oven, w: dishwasher }[which];
    if (appliance && actions[action]) actions[action](appliance);
    console.log(`[oven] ${oven.state}, ${oven.values.get(UID.temperature)}°, door ${oven.values.get(UID.door) ? 'closed' : 'open'}, remote start ${oven.values.get(UID.remoteStart) ? 'on' : 'off'}`);
    console.log(`[dishwasher] ${dishwasher.state}, ${dishwasher.values.get(DISHES.remaining) / 60} minutes, door ${dishwasher.values.get(UID.door) ? 'closed' : 'open'}, remote start ${dishwasher.values.get(UID.remoteStart) ? 'on' : 'off'}`);
  });

  console.log(`The pretend kitchen is up. For config.json:

  { "platform": "BoschLocal", "name": "Bosch Appliances", "appliances": [
    ${JSON.stringify({ name: 'Oven', type: 'Oven', ip: '127.0.0.1', port: OVEN_PORT, profile })},
    ${JSON.stringify({ name: 'Dishwasher', type: 'Dishwasher', ip: '127.0.0.1', port: DISHWASHER_PORT, profile })}
  ] }

At the appliances: o (oven) or w (dishwasher), then d (door), r (remote start)
or x (lose the connection). For example "w d". Press Ctrl-C to stop.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
