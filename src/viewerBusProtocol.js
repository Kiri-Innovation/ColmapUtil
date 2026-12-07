export const BUS = 'hololab-viewer-bus';
export const TIMELINE_TOPIC = 'hololab:timeline/scrub';
export const MAX_JSON_BYTES = 16 * 1024;
export const MAX_TOPICS = 64;
const encoder = new TextEncoder();
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);

export function validTopic(topic) {
  return typeof topic === 'string' && topic.length > 0 && topic.length <= 160 &&
    topic.trim() === topic && !/[\p{Cc}\p{Cs}]/u.test(topic) && encoder.encode(topic).length <= 160;
}

export function validProgress(progress) {
  return typeof progress === 'number' && Number.isFinite(progress) && progress >= 0 && progress <= 1;
}

// Reject values that stringify would silently coerce, omit, or invoke.
function validate(root) {
  const ancestors = new Set();
  let budget = MAX_JSON_BYTES;
  function visit(value, depth) {
    if (--budget < 0 || depth > 64) return false;
    if (value === null || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value === 'string') return (budget -= value.length) >= 0;
    if (typeof value !== 'object' || ancestors.has(value)) return false;
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
    if (array && value.length > budget) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length > budget + 1 || (array && keys.length !== value.length + 1)) return false;
    ancestors.add(value);
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string' || forbiddenKeys.has(key)) return false;
      if (array ? !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length : (budget -= key.length) < 0) return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value') || !visit(descriptor.value, depth + 1)) return false;
    }
    ancestors.delete(value);
    return true;
  }
  return visit(root, 0);
}

export function decodePayload(json) {
  if (typeof json !== 'string' || json.length > MAX_JSON_BYTES || encoder.encode(json).length > MAX_JSON_BYTES) return;
  try {
    const value = JSON.parse(json);
    if (validate(value)) return { value };
  } catch { /* Invalid JSON. */ }
}

export function encodePayload(value) {
  try {
    if (!validate(value)) return;
    const json = JSON.stringify(value);
    if (decodePayload(json)) return json;
  } catch { /* Cycles and unsupported values are rejected. */ }
}

export function busMessage(op, fields = {}) {
  return { type: BUS, version: 1, op, ...fields };
}

export function newSession() {
  return Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
}
