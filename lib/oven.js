'use strict';

const { Appliance } = require('./appliance');

const NAMES = {
  state: ['BSH.Common.Status.OperationState', 'Cooking.Oven.Status.Cavity.001.OperationState'],
  door: ['BSH.Common.Status.DoorState', 'Cooking.Oven.Status.Cavity.001.DoorState'],
  temperature: ['Cooking.Oven.Status.Cavity.001.CurrentTemperature', 'Cooking.Oven.Status.CurrentCavityTemperature'],
  preheated: [
    'Cooking.Common.Event.PreheatFinished',
    'Cooking.Oven.Event.PreheatFinished',
    'Cooking.Oven.Event.Cavity.001.RegularPreheatFinished',
    'Cooking.Oven.Event.Cavity.001.FastPreheatFinished',
  ],
  setpoint: ['Cooking.Oven.Option.SetpointTemperature'],
  fastPreheat: ['Cooking.Oven.Option.FastPreHeat'],
  duration: ['BSH.Common.Option.Duration'],
  light: ['Cooking.Oven.Setting.Light.Cavity.001.Power'],
};

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

class Oven extends Appliance {
  constructor(details) {
    super(details, { noun: 'oven', names: NAMES, offStopsIt: true });
    // Only programs with a temperature: no self-cleaning, no microwave.
    this.programs = this.profile.programs.filter((program) => this.setpoint && program.options.has(this.setpoint.uid));
    this.wantedTemperature = null;
    this.wantsFastPreheat = false;
  }

  get setpoint() {
    return this.features.setpoint[0];
  }

  get temperature() {
    return this.read('temperature');
  }

  /** The temperature it is heating to, or would when started from here. */
  get target() {
    const reported = this.running && !this.pending ? this.read('setpoint') : null;
    return reported ?? this.wantedTemperature;
  }

  get fastPreheat() {
    const reported = this.running && !this.pending ? this.read('fastPreheat') : null;
    return reported ?? this.wantsFastPreheat;
  }

  get preheated() {
    return this.running && this.features.preheated.some((event) => {
      const value = this.values.get(event.uid);
      return ['Present', 'Confirmed'].includes(event.values ? event.values.get(value) : value);
    });
  }

  /** The nearest temperature a program takes. */
  fit(temperature, program) {
    const { min = 30, max = 300, step = 5 } = this.rules(this.setpoint.uid, program);
    return clamp(min + Math.round((temperature - min) / step) * step, min, max);
  }

  /** Remembers the temperature for the next start; changes it now if it is on. */
  setTemperature(temperature) {
    this.wantedTemperature = temperature;
    return this.inTurn(async () => {
      // While it is still starting, verify() sees to any difference.
      if (!this.running || this.pending || this.wantedTemperature !== temperature) return;
      await this.write(this.setpoint, temperature);
    });
  }

  setFastPreheat(on) {
    this.wantsFastPreheat = on;
    return this.inTurn(async () => {
      if (this.running && !this.pending) await this.write(this.features.fastPreheat[0], on);
    });
  }

  setLight(on) {
    return this.inTurn(() => this.write(this.features.light[0], on));
  }

  // The temperature goes with every start, so the oven is never left to pick.
  required(program, { minutes }) {
    this.wantedTemperature = this.fit(this.wantedTemperature, program);
    const options = new Map([[this.setpoint.uid, this.wantedTemperature]]);
    if (minutes) {
      const [duration] = this.features.duration;
      if (!duration || !program.options.has(duration.uid)) throw new Error("this program can't be given a time limit, and one is set in the plugin's settings");
      options.set(duration.uid, minutes * 60);
    }
    return options;
  }

  wished(program) {
    const [fastPreheat] = this.features.fastPreheat;
    const wanted = this.wantsFastPreheat && fastPreheat && program.options.has(fastPreheat.uid);
    return new Map(wanted ? [[fastPreheat.uid, true]] : []);
  }

  /** Checks the oven took the temperature it was given. */
  async verify(replaced) {
    const settled = () => this.read('setpoint') === this.wantedTemperature || replaced() || !this.running;
    if (await this.until(settled, this.timing.settle)) return;
    const reported = this.read('setpoint');
    const wanted = this.wantedTemperature;
    if (reported === null) return;
    this.log.warn(`The oven is heating to ${reported}° instead of ${wanted}°; correcting it.`);
    await this.setTemperature(wanted).catch((error) => {
      throw new Error(`IT IS HEATING TO ${reported}°, NOT ${wanted}°, and won't change: ${error.message}`);
    });
  }
}

module.exports = { Oven };
