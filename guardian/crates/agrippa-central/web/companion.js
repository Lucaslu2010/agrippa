'use strict';

const companionDomain = 'agrippa-companion-v3';
const companionCurve = {name: 'ECDH', namedCurve: 'P-256'};

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function readBase64url(text) {
  if (typeof text !== 'string' || text.length > 61440 || !/^[\w-]+$/.test(text)) throw new Error('unavailable');
  const bytes = Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  if (base64url(bytes) !== text) throw new Error('unavailable');
  return bytes;
}
function concatBytes(...parts) {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

class AgrippaCompanion {
  constructor(device, hostKey, hostBytes, api) {
    this.device = device;
    this.hostKey = hostKey;
    this.hostBytes = hostBytes;
    this.api = api;
  }
  static available(device) {
    return device.online === true && device.chat_available === true && typeof device.chat_public_key === 'string' &&
      /^[A-Za-z0-9_-]{87}$/.test(device.chat_public_key);
  }
  static async connect(device, api) {
    if (!crypto.subtle || !crypto.randomUUID) throw new Error('browser');
    try {
      if (!AgrippaCompanion.available(device)) throw new Error();
      const raw = readBase64url(device.chat_public_key);
      if (raw.length !== 65 || raw[0] !== 4) throw new Error();
      const hostKey = await crypto.subtle.importKey('raw', raw, companionCurve, false, []);
      return new AgrippaCompanion(device, hostKey, raw, api);
    } catch { throw new Error('unavailable'); }
  }
  async call(message, signal) {
    const encoder = new TextEncoder();
    const bytes = encoder.encode(JSON.stringify({...message, issued: Date.now()}));
    if (bytes.length > 45980) throw new Error('invalid_text');
    const id = crypto.randomUUID();
    const aad = direction => encoder.encode([companionDomain, direction, this.device.id, id].join('\n'));
    const keys = await crypto.subtle.generateKey(companionCurve, false, ['deriveBits']);
    const publicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
    const shared = new Uint8Array(await crypto.subtle.deriveBits({name: 'ECDH', public: this.hostKey}, keys.privateKey, 256));
    const secret = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    shared.fill(0);
    const key = await crypto.subtle.deriveKey({
      name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(companionDomain), info: concatBytes(this.hostBytes, publicBytes)
    }, secret, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({name: 'AES-GCM', iv: nonce, additionalData: aad('request')}, key, bytes);
    const payload = base64url(concatBytes(publicBytes, nonce, new Uint8Array(cipher)));
    const response = await this.api('/v1/companion', 'POST', {device_id: this.device.id, request_id: id, payload}, signal);
    let reply;
    try {
      const input = readBase64url(response.payload);
      if (input.length < 28 || input.length > 46000 + 28) throw new Error();
      const data = await crypto.subtle.decrypt(
        {name: 'AES-GCM', iv: input.subarray(0, 12), additionalData: aad('reply')}, key, input.subarray(12));
      reply = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(data));
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) throw new Error();
    } catch { throw new Error('unavailable'); }
    if (reply.error) throw new Error(reply.error);
    return reply;
  }
}
