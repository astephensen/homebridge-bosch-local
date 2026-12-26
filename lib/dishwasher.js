'use strict';

const { Appliance } = require('./appliance');

const NAMES = {
  finished: ['BSH.Common.Event.ProgramFinished'],
  remaining: ['BSH.Common.Option.RemainingProgramTime'],
};

class Dishwasher extends Appliance {
  constructor(details) {
    // Switching it off part-way would leave the water in, so it is only ever
    // stopped with its own command, which drains it.
    super(
      { ...details, timing: { start: 30000, stop: 30000, ...details.timing } },
      { noun: 'dishwasher', names: NAMES, offStopsIt: false },
    );
    this.programs = this.profile.programs.filter((program) => program.name.startsWith('Dishcare.Dishwasher.Program.'));
  }

  /** Seconds left. It keeps the last figure after a wash, so only while on. */
  get remaining() {
    return this.running && !this.pending ? Math.max(0, Number(this.read('remaining')) || 0) : 0;
  }

  get finished() {
    return !this.active && (this.read('state') === 'Finished' || this.read('finished') === 'Present');
  }

  get remoteStartHint() {
    return 'remote start is off; turn it on at the dishwasher and close the door';
  }
}

module.exports = { Dishwasher };
