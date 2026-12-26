# homebridge-bosch-local

Local HomeKit control for Bosch ovens and dishwashers with Home Connect. The
plugin talks to each appliance directly over your LAN; the cloud is needed
once, to get the appliance's key. Its only dependency is the `ws` WebSocket
library.

> **Not tried on a real appliance yet**, only on simulated ones. See
> [Testing](#testing), and stand next to an oven for its first start.

Each appliance is one accessory. Only what yours has is shown, and most of it
can be left out in the settings.

**Oven**

| In HomeKit | What it does |
|---|---|
| Thermostat | Shows the oven's temperature and sets its target. **Heat** starts the main program, **Off** turns the oven off. |
| A switch per heating mode | Starts that mode at the thermostat's temperature, in place of any other. |
| Fast Preheat | Used for the next start, or changed straight away if the oven is on. |
| Power, Light, Child Lock | As on the oven. |
| Door | Contact sensor. |
| Preheated | Occupancy sensor, on once the oven is up to temperature. |

**Dishwasher**

| In HomeKit | What it does |
|---|---|
| Valve | On starts whatever is selected on the dishwasher (or the main program, if you set one), off stops it. It has the time remaining, which HomeKit only offers on a valve. |
| A switch per program | Starts that program. Refused while another is on. |
| Power, Child Lock | As on the dishwasher. It won't switch off part-way through a wash. |
| Door | Contact sensor. |
| Finished | Occupancy sensor, on when a wash is done. |

Turn on notifications for Preheated and Finished in the Home app to be told.

## Before you start things from your phone

- The appliance decides whether it may be started remotely. On most models
  someone has to turn on **Remote Start** at it first, and a dishwasher's door
  has to be closed.
- Setting the oven's temperature never starts it. Only Heat or a heating mode
  switch does.
- HomeKit thinks the oven is a thermostat, so "turn on the heating" or a scene
  that sets every thermostat to Heat may include it. Leave the oven out of
  those, or untick **Allow starting it from HomeKit** to only watch it, adjust
  it and turn it off.
- In the same way, "turn everything off" may stop a wash.
- **Turn off after** gives the oven a time limit with every start. There is
  none unless you set one.
- Self-cleaning, microwave and other oven programs without a temperature are
  never offered.

## Install

On the Homebridge Raspberry Pi image, Docker image or apt package, open the
Homebridge UI's terminal (or `sudo hb-shell`) and run this, **without `-g`**:

```bash
npm install github:astephensen/homebridge-bosch-local
```

On any other setup, install it globally:

```bash
npm install -g github:astephensen/homebridge-bosch-local
```

Then restart Homebridge.

Needs Homebridge 1.6 or newer and Node 18 or newer.

## Set up

1. Add the appliances to the Home Connect app, and give each a fixed address
   in your router.
2. On your computer, run the
   [Home Connect Profile Downloader](https://github.com/bruestel/homeconnect-profile-downloader)
   and sign in. It saves a zip with each appliance's key and a description of
   what it can do. The keys are secrets: anyone on your network with one can
   control that appliance.
3. Copy the zip to the Homebridge storage folder (`/var/lib/homebridge` on the
   Raspberry Pi image).
4. In the plugin's settings add each appliance: its name, type, address and the
   name of the zip. One zip can serve them all. Restart Homebridge.

The log lists any other programs an appliance has, by the names the settings
take. If it is ever set up in the Home Connect app again its key may change;
download the profile again if the log says the key isn't accepted.

Don't reset an appliance's network settings, or remove it from the Home Connect
app, without a reason: its key stops working, and some owners
[couldn't pair theirs again](https://github.com/hcpy2-0/hcpy/issues/278).

## Keeping it offline

The plugin never uses the internet, but the appliance keeps its own connection
to Bosch. Set **Its own connection to Bosch** to Off in the settings to stop
that. It is checked each time the plugin connects, and left alone unless you
choose Off or On.

With it off:

- HomeKit keeps working. The Home Connect app works at home only.
- There are no software updates. Set it to On now and then to get them.
- It can only be turned back on over your own network, from here or the app.

This is the appliance's own setting (`AllowBackendConnection`), and
[others describe it the same way](https://github.com/vemboy200/home-disconnect#disconnecting-from-the-cloud),
but turning it off from here hasn't been tried on a real appliance. Blocking
its internet access in your router is another way, and the one to use if the
log says it has no such setting. At least one real appliance is known to keep
answering locally without reaching Bosch.

## Limits

- At least one oven takes a single local connection at a time, so don't connect
  another local integration, such as Home Assistant's, to the same appliance.
- Ovens: one cavity, so only the main one of a double oven. Temperatures in °C
  only. Some don't report the temperature inside, which shows as 0° then.
- Dishwashers: a program starts with its own default options. Extra Dry, Half
  Load and the like can't be chosen from HomeKit.

## Testing

`npm test` checks everything against a simulated oven and dishwasher.
`npm run rig` starts both to point a Homebridge at; add a quirk to make them
awkward, for example `npm run rig -- ignoresTemperature`
([the list](test/sim.js)).

The simulated appliances have been checked against the library behind the Home
Assistant integration, which works with real ones: that library connects to
them, reads them and starts a program, over both kinds of encryption. The
plugin has run under Homebridge 2.6 with both. No real appliance has been
involved.

## Credits

The local protocol was worked out by others. This is a new implementation,
written from what these projects document and report:
[Home Connect Local](https://github.com/chris-mc1/homeconnect_local_hass) and
[homeconnect_websocket](https://github.com/chris-mc1/homeconnect_websocket) by
chris-mc1, [homeconnect-local](https://github.com/handijk/homeconnect-local) by
handijk, and [hcpy](https://github.com/hcpy2-0/hcpy).

## Licence

[MIT](LICENSE). Not affiliated with Bosch, BSH or Home Connect.
