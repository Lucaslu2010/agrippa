'use strict';

// Wire-compatible with CompanionProtocol.swift. A pairing lives only in
// this page's memory. Never put keys in links, storage or API parameters.
class AgrippaCompanion {
  constructor(device, key, api) {
    this.device = device;
    this.key = key;
    this.api = api;
  }
  static async pair(device, code, api) {
    const hex = typeof code === 'string' ? code.replace(/[-\s]/g, '') : '';
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('pairing_code_format');
    if (!crypto.subtle || !crypto.randomUUID) throw new Error('browser');
    const bytes = Uint8Array.from(hex.match(/../g), part => parseInt(part, 16));
    const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
    bytes.fill(0);
    return new AgrippaCompanion(device, key, api);
  }
  async call(message, signal) {
    const encoder = new TextEncoder();
    const id = crypto.randomUUID();
    const aad = direction => encoder.encode(['agrippa-companion-v2', direction, this.device.id, id].join('\n'));
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const bytes = encoder.encode(JSON.stringify({...message, issued: Date.now()}));
    if (bytes.length > 46000) throw new Error('invalid_text');
    const cipher = new Uint8Array(await crypto.subtle.encrypt(
      {name: 'AES-GCM', tagLength: 128, iv: nonce, additionalData: aad('request')}, this.key, bytes));
    const buffer = new Uint8Array(nonce.length + cipher.length);
    buffer.set(nonce);
    buffer.set(cipher, nonce.length);
    const payload = btoa(String.fromCharCode(...buffer)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    const response = await this.api('/v1/companion', 'POST', {device_id: this.device.id, request_id: id, payload}, signal);
    let reply;
    try {
      if (typeof response.payload !== 'string' || response.payload.length > 61440) throw new Error();
      const input = Uint8Array.from(atob(response.payload.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
      const data = await crypto.subtle.decrypt(
        {name: 'AES-GCM', tagLength: 128, iv: input.subarray(0, 12), additionalData: aad('reply')}, this.key, input.subarray(12));
      reply = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(data));
    } catch { throw new Error('pairing_required'); }
    if (reply.error) throw new Error(reply.error);
    return reply;
  }
}
