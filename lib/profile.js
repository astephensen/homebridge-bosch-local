'use strict';

// Reads an appliance's Home Connect profile: its local key, and the two XML
// files that say what this exact model can do and which number (uid) each
// feature has on the wire.

const fs = require('fs');
const path = require('path');
const { parseXml } = require('./xml');
const { readZip } = require('./zip');

const hex = (text) => parseInt(text, 16);
const truthy = (value) => value === true || value === 1 || /^(true|1)$/i.test(String(value));

// The content types (refCID) that matter here; the rest are passed through.
const BOOLEAN = 1;
const TEXT_TYPES = new Set([5, 6, 10, 22, 23, 30, 48, 50, 61]);

const KINDS = new Set(['status', 'setting', 'event', 'command', 'option', 'program', 'activeProgram', 'selectedProgram']);

/** The parts of a feature that can also change while connected, in one shape. */
function traits(source) {
  const out = {};
  if (source.access !== undefined) out.access = String(source.access).toLowerCase();
  if (source.available !== undefined) out.available = truthy(source.available);
  for (const [from, to] of [['min', 'min'], ['max', 'max'], ['stepSize', 'step']]) {
    if (source[from] !== undefined && Number.isFinite(Number(source[from]))) out[to] = Number(source[from]);
  }
  return out;
}

/** A value from the profile or the appliance as the right JavaScript type. */
function convert(feature, value) {
  if (value === null || value === undefined) return null;
  if (feature.type === BOOLEAN) return truthy(value);
  if (TEXT_TYPES.has(feature.type) || typeof value === 'object') return value;
  const number = Number(value);
  return value === '' || Number.isNaN(number) ? value : number;
}

function readMapping(xml) {
  const root = parseXml(xml);
  const names = new Map();
  const enums = new Map();
  for (const section of root.children) {
    if (section.name === 'featureDescription') {
      for (const { attributes, text } of section.children) names.set(hex(attributes.refUID), text.trim());
    } else if (section.name === 'enumDescriptionList') {
      for (const { attributes, children } of section.children) {
        enums.set(hex(attributes.refENID), new Map(children.map((member) => [Number(member.attributes.refValue), member.text.trim()])));
      }
    }
  }
  if (names.size === 0) throw new Error('the feature mapping has no features in it');
  return { names, enums };
}

function parseProfile(descriptionXml, mappingXml) {
  const { names, enums } = readMapping(mappingXml);
  const device = parseXml(descriptionXml);

  // Some models narrow a shared list of values down to what they support.
  for (const list of device.children.filter((child) => child.name === 'enumerationTypeList')) {
    for (const { attributes, children } of list.children) {
      const full = attributes.subsetOf && enums.get(hex(attributes.subsetOf));
      if (!full || enums.has(hex(attributes.enid))) continue;
      const allowed = children.map((child) => Number(child.attributes.value));
      enums.set(hex(attributes.enid), new Map(allowed.map((value) => [value, full.get(value)])));
    }
  }

  const profile = { info: {}, features: new Map(), byName: new Map(), programs: [] };
  const visit = (element) => {
    if (element.name === 'description') {
      for (const { name, text } of element.children) profile.info[name] = text.trim();
      return;
    }
    if (!KINDS.has(element.name)) {
      element.children.forEach(visit);
      return;
    }
    const { attributes } = element;
    const uid = hex(attributes.uid);
    const feature = {
      uid,
      kind: element.name,
      name: names.get(uid) || `Unknown.${attributes.uid}`,
      type: attributes.refCID ? hex(attributes.refCID) : null,
      values: attributes.enumerationType ? enums.get(hex(attributes.enumerationType)) || null : null,
      ...traits(attributes),
    };
    feature.initial = convert(feature, attributes.default ?? attributes.initValue);
    profile.features.set(uid, feature);
    profile.byName.set(feature.name, feature);
    if (feature.kind === 'program') {
      feature.options = new Map(element.children.map((option) => {
        const target = hex(option.attributes.refUID);
        return [target, { ...traits(option.attributes), default: option.attributes.default }];
      }));
      profile.programs.push(feature);
    }
  };
  device.children.forEach(visit);
  if (profile.features.size === 0) throw new Error('the device description has no features in it');
  // An option can be described after the programs that use it.
  for (const program of profile.programs) {
    for (const [uid, option] of program.options) {
      const feature = profile.features.get(uid);
      option.default = feature && option.default !== undefined ? convert(feature, option.default) : null;
    }
  }
  return profile;
}

function readFiles(location) {
  if (fs.statSync(location).isDirectory()) {
    const names = fs.readdirSync(location).filter((name) => /^[^.].*\.(json|xml)$/i.test(name));
    return new Map(names.map((name) => [name, fs.readFileSync(path.join(location, name))]));
  }
  const files = [...readZip(fs.readFileSync(location))].map(([name, data]) => [path.posix.basename(name), data]);
  // A zip made on a Mac has a hidden "._" companion for each file.
  return new Map(files.filter(([name]) => !name.startsWith('._')));
}

function decodeKey(text, what, length) {
  const bytes = Buffer.from(String(text ?? ''), 'base64url');
  if (bytes.length !== length) throw new Error(`the ${what} in the profile is ${bytes.length} bytes long, not ${length}`);
  return bytes;
}

const isType = (info, type) => String(info.type).toLowerCase().includes(type.toLowerCase());

/**
 * One appliance from a downloaded profile: a zip, or the folder it was unpacked
 * to. A download can cover a whole kitchen, so `type` ("Oven", "Dishwasher")
 * picks one, and `serial` too if there are several of a kind.
 */
function loadAppliance(location, type, serial) {
  let files;
  try {
    files = readFiles(location);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`there is no profile at ${location}`);
    throw error;
  }
  const appliances = [];
  for (const [name, data] of files) {
    if (!/\.json$/i.test(name)) continue;
    const info = JSON.parse(data.toString('utf8'));
    if (info && info.haId && info.key) appliances.push(info);
  }
  if (appliances.length === 0) throw new Error(`${location} is not a Home Connect profile: it has no appliance in it`);
  const list = (infos) => infos.map((info) => `${info.type} ${info.vib || ''} ${info.haId}`).join(', ');
  const suitable = appliances.filter((info) => isType(info, type));
  if (suitable.length === 0) throw new Error(`the profile has no ${type.toLowerCase()} in it, only: ${list(appliances)}`);
  const matches = serial ? suitable.filter((info) => [info.haId, info.serialNumber].includes(serial)) : suitable;
  if (matches.length !== 1) {
    throw new Error(serial ? `the profile has no "${serial}" in it, only: ${list(suitable)}` : `the profile has more than one, so set the serial number: ${list(suitable)}`);
  }
  const [info] = matches;
  const xml = (given, part) => {
    const file = files.get(given) || files.get(`${info.haId}_${part}.xml`);
    if (!file) throw new Error(`the profile has no ${part} file`);
    return file.toString('utf8');
  };
  const aes = String(info.connectionType).toUpperCase() === 'AES';
  return {
    id: info.haId,
    brand: info.brand || 'Bosch',
    model: info.vib || info.type,
    key: decodeKey(info.key, 'key', 32),
    iv: aes ? decodeKey(info.iv, 'IV', 16) : null,
    profile: parseProfile(
      xml(info.deviceDescriptionFileName, 'DeviceDescription'),
      xml(info.featureMappingFileName, 'FeatureMapping'),
    ),
  };
}

module.exports = { loadAppliance, parseProfile, traits, convert };
