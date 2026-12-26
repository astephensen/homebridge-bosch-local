'use strict';

// Newer appliances speak plain WebSocket on port 80 and encrypt each message
// themselves: AES-256-CBC as one running stream per direction, with an HMAC
// that also covers the one before it. A lost or altered message therefore
// breaks everything after it, and only a new connection starts afresh.

const crypto = require('crypto');

const hmac = (key, ...parts) => {
  const mac = crypto.createHmac('sha256', key);
  for (const part of parts) mac.update(part);
  return mac.digest();
};

class AesChannel {
  /** `role` is 'client', or 'appliance' for the simulated oven in the tests. */
  constructor(key, iv, role = 'client') {
    const encryptionKey = hmac(key, 'ENC');
    this.iv = iv;
    this.macKey = hmac(key, 'MAC');
    this.cipher = crypto.createCipheriv('aes-256-cbc', encryptionKey, iv).setAutoPadding(false);
    this.decipher = crypto.createDecipheriv('aes-256-cbc', encryptionKey, iv).setAutoPadding(false);
    [this.sendMark, this.receiveMark] = role === 'client' ? ['E', 'C'] : ['C', 'E'];
    this.lastSent = Buffer.alloc(16);
    this.lastReceived = Buffer.alloc(16);
  }

  encrypt(text) {
    const plain = Buffer.from(text, 'utf8');
    // Padding is a zero, random bytes, then its own length: two bytes at least.
    let padding = 16 - (plain.length % 16);
    if (padding === 1) padding += 16;
    const data = this.cipher.update(Buffer.concat([
      plain, Buffer.from([0]), crypto.randomBytes(padding - 2), Buffer.from([padding]),
    ]));
    this.lastSent = hmac(this.macKey, this.iv, this.sendMark, this.lastSent, data).subarray(0, 16);
    return Buffer.concat([data, this.lastSent]);
  }

  decrypt(message) {
    if (message.length < 32 || message.length % 16 !== 0) throw new Error('received a message of the wrong size');
    const data = message.subarray(0, -16);
    const mac = message.subarray(-16);
    const expected = hmac(this.macKey, this.iv, this.receiveMark, this.lastReceived, data).subarray(0, 16);
    if (!crypto.timingSafeEqual(mac, expected)) {
      throw Object.assign(new Error('a message failed its authenticity check'), { code: 'BAD_KEY' });
    }
    this.lastReceived = Buffer.from(mac);
    const plain = this.decipher.update(data);
    const padding = plain[plain.length - 1];
    if (padding < 2 || padding > plain.length) throw new Error('received a message with bad padding');
    return plain.toString('utf8', 0, plain.length - padding);
  }
}

module.exports = { AesChannel };
