'use strict';

// Homebridge platform that exposes Bosch ovens and dishwashers with Home
// Connect to HomeKit, talking to each directly over the LAN. It never contacts
// the internet.

const path = require('path');
const { isIP } = require('net');
const { loadAppliance } = require('./lib/profile');
const { OvenAccessory, DishwasherAccessory } = require('./lib/homekit');

const PLUGIN_NAME = 'homebridge-bosch-local';
const PLATFORM_NAME = 'BoschLocal';

const KINDS = { Oven: OvenAccessory, Dishwasher: DishwasherAccessory };

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, BoschPlatform);
};

class BoschPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cached = new Map();
    this.running = [];
    api.on('didFinishLaunching', () => this.setup());
    api.on('shutdown', () => {
      for (const { appliance } of this.running) appliance.disconnect();
    });
  }

  // Homebridge hands back accessories it remembered from the last run.
  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  setup() {
    const wanted = new Set();
    let broken = false;
    for (const settings of Array.isArray(this.config.appliances) ? this.config.appliances : []) {
      const name = settings.name || settings.type || 'Appliance';
      try {
        const Kind = KINDS[settings.type];
        if (!Kind) throw new Error(`its type should be ${Object.keys(KINDS).join(' or ')}`);
        if (!isIP(settings.ip || '')) throw new Error(settings.ip ? `"${settings.ip}" is not an IP address` : 'it has no IP address');
        if (!settings.profile) throw new Error('it has no profile');
        const details = loadAppliance(path.resolve(this.api.user.storagePath(), settings.profile), settings.type, settings.serial);
        const uuid = this.api.hap.uuid.generate(`bosch-local:${details.id}`);
        if (wanted.has(uuid)) throw new Error('the same appliance is listed twice');
        let accessory = this.cached.get(uuid);
        const isNew = !accessory;
        if (isNew) accessory = new this.api.platformAccessory(name, uuid, Kind.category(this.api.hap));
        this.running.push(new Kind(this, accessory, { ...settings, name }, details));
        wanted.add(uuid);
        if (isNew) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        else this.api.updatePlatformAccessories([accessory]);
      } catch (error) {
        broken = true;
        this.log.error(`Skipping "${name}": ${error.message}.`);
      }
    }
    // Removing an accessory loses its room and automations, so a mistake in
    // the settings must not do it: only a clean start clears out old ones.
    if (broken) return;
    for (const [uuid, accessory] of this.cached) {
      if (wanted.has(uuid)) continue;
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cached.delete(uuid);
    }
    if (this.running.length === 0) this.log.info("Nothing set up yet. Add an oven or a dishwasher in this plugin's settings.");
  }
}

module.exports.PLUGIN_NAME = PLUGIN_NAME;
module.exports.PLATFORM_NAME = PLATFORM_NAME;
