'use strict';

// Just enough XML to read a Home Connect profile: elements, attributes and text.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const unescape = (text) => text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name) => {
  if (name[0] !== '#') return ENTITIES[name] ?? whole;
  const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});

const TOKEN = new RegExp([
  '<!--[\\s\\S]*?-->',
  '<\\?[\\s\\S]*?\\?>',
  '<!DOCTYPE[^>]*>',
  '<!\\[CDATA\\[(?<cdata>[\\s\\S]*?)\\]\\]>',
  '</(?<close>[^\\s>]+)\\s*>',
  '<(?<open>[^\\s/>!?]+)(?<attributes>(?:\\s+[^\\s=/>]+\\s*=\\s*(?:"[^"]*"|\'[^\']*\'))*)\\s*(?<empty>/?)>',
  '(?<text>[^<]+)',
].join('|'), 'y');

/** The root element as { name, attributes, children, text }. */
function parseXml(source) {
  const input = source.replace(/^\uFEFF/, '');
  const top = { name: '', attributes: {}, children: [], text: '' };
  const stack = [top];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < input.length) {
    const at = TOKEN.lastIndex;
    const match = TOKEN.exec(input);
    if (!match) throw new Error(`not valid XML at character ${at}`);
    const { cdata, close, open, attributes, empty, text } = match.groups;
    const parent = stack[stack.length - 1];
    if (open) {
      const element = { name: open, attributes: {}, children: [], text: '' };
      for (const [, name, double, single] of attributes.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        element.attributes[name] = unescape(double ?? single);
      }
      parent.children.push(element);
      if (!empty) stack.push(element);
    } else if (close) {
      if (stack.length === 1 || parent.name !== close) throw new Error(`unexpected </${close}> in the XML`);
      stack.pop();
    } else if (cdata !== undefined) {
      parent.text += cdata;
    } else if (text) {
      parent.text += unescape(text);
    }
  }
  if (stack.length !== 1) throw new Error(`<${stack[stack.length - 1].name}> is never closed; the file looks cut short`);
  if (top.children.length !== 1) throw new Error('there is no XML in the file');
  return top.children[0];
}

module.exports = { parseXml };
