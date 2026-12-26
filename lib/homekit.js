'use strict';

// How each appliance looks in HomeKit. Each is one accessory with a main
// control, a switch for each program, and switches and sensors for whatever
// else it has.

const { Oven } = require('./oven');
const { Dishwasher } = require('./dishwasher');

// Homebridge gives up on a request after about 9 seconds.
const PATIENCE = 8000;

// Programs whose own names are German or say little.
const NAMES = {
  Glas40: 'Glass 40', IntensivPower: 'Intensive Power', Intensiv70: 'Intensive 70', Kurz60: 'Speed 60', LearningDishwasher: 'Intelligent',
};

const shortName = (program) => program.name.split('.').pop();

/** "TopBottomHeating" as "Top Bottom Heating", which HomeKit accepts as a name. */
const readable = (program) => NAMES[shortName(program)] || shortName(program)
  .replace(/([a-z])([A-Z0-9])/g, '$1 $2')
  .replace(/([A-Z0-9])([A-Z][a-z])/g, '$1 $2');

class ApplianceAccessory {
  constructor(platform, accessory, settings, details, appliance) {
    this.hap = platform.api.hap;
    this.api = platform.api;
    this.log = platform.log;
    this.accessory = accessory;
    this.settings = settings;
    this.name = settings.name;
    this.canStart = settings.allowStart !== false;
    this.appliance = appliance;
    this.shown = [];
    this.reachable = null;

    const { Characteristic, Service } = this.hap;
    const information = accessory.getService(Service.AccessoryInformation);
    information
      .setCharacteristic(Characteristic.Manufacturer, details.brand)
      .setCharacteristic(Characteristic.Model, details.model)
      .setCharacteristic(Characteristic.SerialNumber, details.id);
    this.used = new Set([information]);
  }

  /** The options for an appliance: where it is, and a log that names it. */
  static options(platform, settings, details) {
    const { log } = platform;
    return {
      ...details,
      host: settings.ip,
      port: settings.port,
      cloud: { on: true, off: false }[settings.cloud],
      log: {
        debug: (text) => log.debug(text),
        info: (text) => log.info(`"${settings.name}": ${text}`),
        warn: (text) => log.warn(`"${settings.name}": ${text}`),
        error: (text) => log.error(`"${settings.name}": ${text}`),
      },
    };
  }

  /** Called last by each kind, once its services are in place. */
  begin() {
    const { appliance, settings } = this;
    // Services left over from settings that have since changed.
    for (const service of [...this.accessory.services]) {
      if (!this.used.has(service)) this.accessory.removeService(service);
    }
    appliance.on('change', () => this.push());
    appliance.on('ready', () => {
      if (this.reachable !== true) this.log.info(`"${this.name}" connected at ${settings.ip}.`);
      this.reachable = true;
    });
    appliance.on('down', (reason) => {
      // Said once, not on every retry.
      if (this.reachable !== false) {
        this.log.warn(`"${this.name}" is not reachable at ${settings.ip}: ${reason}. Still trying; nothing more will be logged until it is back.`);
      }
      this.reachable = false;
      for (const { target } of this.shown) target.updateValue(this.failure());
    });
    appliance.connect();
  }

  // ---- Programs

  findProgram(wanted) {
    const { programs } = this.appliance;
    const same = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
    const program = programs.find((candidate) => [candidate.name, shortName(candidate), readable(candidate)].some((name) => same(name) === same(wanted)));
    if (!program) throw new Error(`it has no program "${wanted}". It has: ${programs.map(shortName).join(', ')}`);
    return program;
  }

  /** The programs to give a switch: those in the settings, or the `usual` ones. */
  chooseSwitches(usual, candidates = this.appliance.programs) {
    const chosen = (Array.isArray(this.settings.programs) ? this.settings.programs : []).filter((entry) => entry && entry.program);
    if (chosen.length > 0) {
      return chosen.map((entry) => {
        const program = this.findProgram(entry.program);
        return { program, name: entry.name || readable(program) };
      });
    }
    const found = usual.map((name) => candidates.find((program) => shortName(program) === name)).filter(Boolean);
    const picked = found.length > 0 ? found : candidates.slice(0, 5);
    const others = candidates.filter((program) => !picked.includes(program)).map(shortName);
    if (others.length > 0) this.log.info(`"${this.name}" also has these programs, which you can add in the plugin's settings: ${others.join(', ')}`);
    return picked.map((program) => ({ program, name: readable(program) }));
  }

  addProgramSwitches(switches) {
    if (!this.canStart) return;
    for (const { program, name } of switches) {
      this.addSwitch(`program:${shortName(program)}`, name, {
        read: () => this.appliance.isOn(program),
        write: (on) => {
          if (on) return this.startProgram(program);
          return this.appliance.isOn(program) ? this.stopProgram() : undefined;
        },
      });
    }
  }

  async startProgram(program, settings) {
    if (!this.canStart) throw new Error("starting it from HomeKit is turned off in the plugin's settings");
    await this.appliance.start(program, settings);
    this.log.info(`"${this.name}": ${this.describe(program)}`);
  }

  describe(program) {
    return `started ${readable(program)}`;
  }

  async stopProgram() {
    await this.appliance.stop();
    this.log.info(`"${this.name}": stopped`);
  }

  // ---- Services

  /** Whether the appliance has something, and the settings don't leave it out. */
  includes(role) {
    return this.appliance.has(role) && !(this.settings.hide && this.settings.hide[role]);
  }

  service(type, subtype, name) {
    const { Characteristic } = this.hap;
    let service = this.accessory.getServiceById(type, subtype);
    if (!service) service = this.accessory.addService(type, name, subtype);
    // The Home app shows ConfiguredName for a service inside a grouped
    // accessory, and can change it: only a new name in the settings replaces it.
    const names = this.accessory.context.names || (this.accessory.context.names = {});
    if (!service.testCharacteristic(Characteristic.ConfiguredName) || names[subtype] !== name) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
      service.setCharacteristic(Characteristic.Name, name);
      service.setCharacteristic(Characteristic.ConfiguredName, name);
      names[subtype] = name;
    }
    this.used.add(service);
    return service;
  }

  /** Ties a characteristic to something the appliance reports. */
  show(service, characteristic, read) {
    const target = service.getCharacteristic(characteristic);
    target.onGet(() => {
      if (!this.appliance.connected) throw this.failure();
      return read();
    });
    this.shown.push({ target, read, last: undefined });
    return target;
  }

  addSwitch(subtype, name, { type = this.hap.Service.Switch, read, write }) {
    const service = this.service(type, subtype, name);
    this.control(this.show(service, this.hap.Characteristic.On, read), (value) => write(Boolean(value)));
  }

  addSensor(type, characteristic, subtype, name, read) {
    this.show(this.service(type, subtype, name), characteristic, () => (read() ? 1 : 0));
  }

  addPower() {
    const { appliance } = this;
    if (!this.includes('power') || appliance.powerValue(true) === undefined || appliance.powerValue(false) === undefined) return;
    this.addSwitch('power', 'Power', { read: () => appliance.powered, write: (on) => this.tell(appliance.setPower(on), `power ${on ? 'on' : 'off'}`) });
  }

  addChildLock() {
    const { appliance } = this;
    if (!this.includes('childLock')) return;
    this.addSwitch('childLock', 'Child Lock', {
      read: () => appliance.read('childLock') === true,
      write: (on) => this.tell(appliance.setChildLock(on), `child lock ${on ? 'on' : 'off'}`),
    });
  }

  addDoor() {
    const { Characteristic, Service } = this.hap;
    if (this.includes('door')) this.addSensor(Service.ContactSensor, Characteristic.ContactSensorState, 'door', 'Door', () => this.appliance.doorOpen);
  }

  // ---- Carrying out what HomeKit asks

  control(target, write) {
    target.onSet(async (value) => {
      if (!this.appliance.connected) throw this.failure();
      const work = Promise.resolve().then(() => write(value));
      try {
        // A slow appliance gets to finish; HomeKit is then told by push() instead.
        await Promise.race([work, new Promise((resolve) => { setTimeout(resolve, PATIENCE).unref(); })]);
      } catch (error) {
        this.log.warn(`"${this.name}": couldn't do that: ${error.message}.`);
        // Put the control back to how things really are.
        setImmediate(() => this.push(true));
        throw this.failure(this.appliance.connected ? this.hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE : undefined);
      }
      setImmediate(() => this.push(true));
    });
  }

  async tell(order, description) {
    await order;
    this.log.info(`"${this.name}": ${description}`);
  }

  remember(changes) {
    Object.assign(this.accessory.context, changes);
    this.api.updatePlatformAccessories([this.accessory]);
  }

  /** Reflects the appliance in HomeKit, including changes made at it. */
  push(force = false) {
    if (!this.appliance.connected) return;
    for (const item of this.shown) {
      const value = item.read();
      if (!force && item.last === value) continue;
      item.last = value;
      item.target.updateValue(value);
    }
  }

  failure(status = this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE) {
    return new this.hap.HapStatusError(status);
  }
}

const USUAL_MODES = ['HotAir', '3DHotAir', 'TopBottomHeating', 'HotAirGrilling', 'GrillLargeArea', 'PizzaSetting'];
const DEFAULT_TEMPERATURE = 180;

/** A thermostat for the temperature, and a switch for each heating mode. */
class OvenAccessory extends ApplianceAccessory {
  static category(hap) {
    return hap.Categories.THERMOSTAT;
  }

  constructor(platform, accessory, settings, details) {
    const oven = new Oven(ApplianceAccessory.options(platform, settings, details));
    super(platform, accessory, settings, details, oven);
    if (oven.programs.length === 0) throw new Error('its profile has no programs with a temperature in °C');
    this.minutes = Number(settings.stopAfterMinutes) || 0;
    const heating = oven.programs.filter((program) => program.name.includes('.HeatingMode.'));
    const switches = this.chooseSwitches(USUAL_MODES, heating.length > 0 ? heating : oven.programs);
    this.mainProgram = settings.mainProgram ? this.findProgram(settings.mainProgram) : switches[0].program;

    const saved = accessory.context.temperature ?? this.mainProgram.options.get(oven.setpoint.uid).default ?? DEFAULT_TEMPERATURE;
    oven.wantedTemperature = oven.fit(saved, this.mainProgram);
    oven.wantsFastPreheat = accessory.context.fastPreheat === true;

    const { Characteristic, Service } = this.hap;
    this.addThermostat();
    this.addProgramSwitches(switches);
    if (this.includes('fastPreheat') && this.canStart) {
      this.addSwitch('fastPreheat', 'Fast Preheat', {
        read: () => oven.fastPreheat,
        write: async (on) => {
          await this.tell(oven.setFastPreheat(on), `fast preheat ${on ? 'on' : 'off'}`);
          this.remember({ fastPreheat: on });
        },
      });
    }
    this.addPower();
    if (this.includes('light')) {
      this.addSwitch('light', 'Light', {
        type: Service.Lightbulb,
        read: () => oven.read('light') === true,
        write: (on) => this.tell(oven.setLight(on), `light ${on ? 'on' : 'off'}`),
      });
    }
    this.addChildLock();
    this.addDoor();
    if (this.includes('preheated')) {
      this.addSensor(Service.OccupancySensor, Characteristic.OccupancyDetected, 'preheated', 'Preheated', () => oven.preheated);
    }
    this.begin();
  }

  addThermostat() {
    const { Characteristic, Service } = this.hap;
    const oven = this.appliance;
    const thermostat = this.service(Service.Thermostat, 'thermostat', this.name);
    thermostat.setPrimaryService(true);
    const { OFF, HEAT } = Characteristic.TargetHeatingCoolingState;

    thermostat.getCharacteristic(Characteristic.CurrentHeatingCoolingState).setProps({ validValues: [0, 1] });
    this.show(thermostat, Characteristic.CurrentHeatingCoolingState, () => (oven.working ? 1 : 0));

    const mode = this.show(thermostat, Characteristic.TargetHeatingCoolingState, () => (oven.active ? HEAT : OFF))
      .setProps({ validValues: [OFF, HEAT] });
    this.control(mode, (value) => {
      if (value === OFF) return oven.active ? this.stopProgram() : undefined;
      return oven.active ? undefined : this.startProgram(this.mainProgram);
    });

    // The default ranges are for a room. Zero means the oven isn't saying.
    thermostat.getCharacteristic(Characteristic.CurrentTemperature).setProps({ minValue: 0, maxValue: 500, minStep: 1 });
    this.show(thermostat, Characteristic.CurrentTemperature, () => Math.min(500, Math.max(0, oven.temperature ?? 0)));

    const { min = 30, max = 300, step = 5 } = oven.rules(oven.setpoint.uid, this.mainProgram);
    const clamp = (value) => Math.min(max, Math.max(min, value));
    const target = thermostat.getCharacteristic(Characteristic.TargetTemperature);
    // A value from before the range was known can be outside it.
    target.value = clamp(oven.target);
    target.setProps({ minValue: min, maxValue: max, minStep: step });
    this.show(thermostat, Characteristic.TargetTemperature, () => clamp(oven.target));
    this.control(target, async (value) => {
      const temperature = oven.fit(value, this.mainProgram);
      await this.tell(oven.setTemperature(temperature), `temperature ${temperature}°${oven.active ? '' : ' for the next start'}`);
      this.remember({ temperature });
    });
  }

  async startProgram(program) {
    // A scene sets the temperature and the mode together, in either order.
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    await super.startProgram(program, { minutes: this.minutes });
  }

  describe(program) {
    return `${readable(program)} at ${this.appliance.wantedTemperature}°${this.minutes ? ` for ${this.minutes} minutes` : ''}`;
  }
}

const USUAL_WASHES = ['Auto2', 'Eco50', 'LearningDishwasher', 'Kurz60', 'Quick65', 'Quick45', 'Intensiv70'];

/** A valve, the only thing in HomeKit with time remaining, and a switch for each wash. */
class DishwasherAccessory extends ApplianceAccessory {
  static category(hap) {
    return hap.Categories.OTHER;
  }

  constructor(platform, accessory, settings, details) {
    const dishwasher = new Dishwasher(ApplianceAccessory.options(platform, settings, details));
    super(platform, accessory, settings, details, dishwasher);
    if (dishwasher.programs.length === 0) throw new Error('its profile has no programs');
    const switches = this.chooseSwitches(USUAL_WASHES);
    this.mainProgram = settings.mainProgram ? this.findProgram(settings.mainProgram) : null;

    const { Characteristic, Service } = this.hap;
    const valve = this.service(Service.Valve, 'valve', this.name);
    valve.setPrimaryService(true);
    valve.setCharacteristic(Characteristic.ValveType, Characteristic.ValveType.GENERIC_VALVE);
    this.show(valve, Characteristic.InUse, () => (dishwasher.working ? 1 : 0));
    this.control(this.show(valve, Characteristic.Active, () => (dishwasher.active ? 1 : 0)), (value) => {
      if (!value) return dishwasher.active ? this.stopProgram() : undefined;
      if (dishwasher.active) return undefined;
      // As its own start button: whatever is selected on it.
      return this.startProgram(this.mainProgram || dishwasher.selectedProgram || switches[0].program);
    });
    if (dishwasher.has('remaining')) {
      const day = 24 * 60 * 60;
      valve.getCharacteristic(Characteristic.RemainingDuration).setProps({ minValue: 0, maxValue: day, minStep: 1 });
      this.show(valve, Characteristic.RemainingDuration, () => Math.min(day, dishwasher.remaining));
    }
    this.addProgramSwitches(switches);
    this.addPower();
    this.addChildLock();
    this.addDoor();
    if (this.includes('finished')) {
      this.addSensor(Service.OccupancySensor, Characteristic.OccupancyDetected, 'finished', 'Finished', () => dishwasher.finished);
    }
    this.begin();
  }
}

module.exports = { OvenAccessory, DishwasherAccessory };
