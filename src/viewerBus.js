import { BUS, MAX_JSON_BYTES, MAX_TOPICS, busMessage, decodePayload, encodePayload, newSession, validTopic } from './viewerBusProtocol.js';

/**
 * Same-origin viewer SDK. Subscriptions can be installed before handshake.
 * Publish returns whether a valid message was posted, without a delivery receipt.
 */
export function connectViewerBus() {
  const topics = new Map();
  let session;
  let closed = false;
  const receiving = new Set();
  const send = (op, fields) => parent.postMessage(busMessage(op, { ...fields, session }), location.origin);
  function receive(event) {
    const data = event.data;
    if (closed || event.source !== parent || event.origin !== location.origin ||
        data?.type !== BUS || data.version !== 1) return;
    if (data.op === 'init' && typeof data.session === 'string' && data.session !== session) {
      session = data.session;
      for (const topic of topics.keys()) send('subscribe', { topic });
    } else if (data.op === 'event' && session && data.session === session) {
      const listeners = topics.get(data.topic);
      if (!listeners?.size || !decodePayload(data.json)) return;
      receiving.add(data.topic);
      try {
        for (const registration of [...listeners]) {
          if (!listeners.has(registration)) continue;
          try { registration.callback(JSON.parse(data.json)); }
          catch (error) { console.error('HoloLab viewer bus subscriber failed', error); }
        }
      } finally { receiving.delete(data.topic); }
    }
  }
  if (parent !== window) {
    window.addEventListener('message', receive);
    send('probe');
  }
  return {
    get connected() { return !!session && !closed; },
    subscribe(topic, callback) {
      if (closed || !validTopic(topic) || typeof callback !== 'function') throw new TypeError('Invalid viewer bus subscription');
      let listeners = topics.get(topic);
      if (!listeners) {
        if (topics.size >= MAX_TOPICS) throw new RangeError('Viewer bus topic limit reached');
        topics.set(topic, listeners = new Set());
        if (session) send('subscribe', { topic });
      }
      const registration = { callback };
      listeners.add(registration);
      return () => {
        if (!listeners.delete(registration) || listeners.size) return;
        topics.delete(topic);
        if (session && !closed) send('unsubscribe', { topic });
      };
    },
    publish(topic, value) {
      if (!session || closed || receiving.has(topic) || !validTopic(topic)) return false;
      const json = encodePayload(value);
      if (json === undefined) return false;
      send('publish', { topic, json });
      return true;
    },
    disconnect() {
      if (closed) return;
      if (session) for (const topic of topics.keys()) send('unsubscribe', { topic });
      closed = true;
      topics.clear();
      window.removeEventListener('message', receive);
    },
  };
}

/** Relay one explicitly selected, same-origin inner iframe as this outer viewer. */
export function relayViewerBus(iframe) {
  const subscriptions = new Set();
  let outer;
  let inner;
  let target;
  let targetDocument;
  function post(recipient, op, session, fields) {
    recipient?.postMessage(busMessage(op, { ...fields, session }), location.origin);
  }
  function revoke() {
    if (outer) for (const topic of subscriptions) post(parent, 'unsubscribe', outer, { topic });
    subscriptions.clear();
  }
  function load() {
    revoke();
    target = iframe.contentWindow;
    targetDocument = iframe.contentDocument;
    inner = newSession();
    if (outer && targetDocument) post(target, 'init', inner);
  }
  function current() {
    if (targetDocument && iframe.contentDocument === targetDocument) return true;
    revoke();
    targetDocument = null;
    return false;
  }
  function receive(event) {
    const data = event.data;
    if (event.origin !== location.origin || data?.type !== BUS || data.version !== 1) return;
    const { topic, json } = data;
    if (event.source === parent) {
      if (data.op === 'init' && typeof data.session === 'string' && data.session !== outer) {
        outer = data.session;
        subscriptions.clear();
        inner = newSession();
        if (current()) post(target, 'init', inner);
      } else if (outer && data.session === outer && data.op === 'event' && subscriptions.has(topic) && current()) {
        post(target, 'event', inner, { topic, json });
      }
      return;
    }
    if (!outer || !target || event.source !== target || !current()) return;
    if (data.op === 'probe') {
      post(target, 'init', inner);
      return;
    }
    if (data.session !== inner || !validTopic(topic)) return;
    if (data.op === 'subscribe' && subscriptions.size < MAX_TOPICS && !subscriptions.has(topic)) {
      subscriptions.add(topic);
      post(parent, 'subscribe', outer, { topic });
    } else if (data.op === 'unsubscribe' && subscriptions.delete(topic)) {
      post(parent, 'unsubscribe', outer, { topic });
    } else if (data.op === 'publish' && typeof json === 'string' && json.length <= MAX_JSON_BYTES) {
      post(parent, 'publish', outer, { topic, json });
    }
  }
  if (parent !== window) {
    iframe.addEventListener('load', load);
    window.addEventListener('message', receive);
    load();
    post(parent, 'probe');
  }
  return () => {
    revoke();
    iframe.removeEventListener('load', load);
    window.removeEventListener('message', receive);
  };
}
