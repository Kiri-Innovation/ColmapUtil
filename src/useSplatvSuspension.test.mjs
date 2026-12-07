import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Deterministic hook harness: execute the production playback body, with a
// controllable RAF clock and React hook lifecycle (no real-time sleeps).
function harness(enabled = true, storageKey) {
  const slots = [], effects = [], rafs = new Map(), writes = [];
  const redraws = [];
  let index = 0, now = 0, nextId = 0, api, receive;
  const context = {
    useTimelineSync(_enabled, applySeek) { receive = applySeek; return () => {}; },
    useRef(value) { const i = index++; return slots[i] ??= { current: value }; },
    useState(value) { const i = index++; if (!(i in slots)) slots[i] = typeof value === 'function' ? value() : value;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }]; },
    useEffect(fn, deps) { const i = index++, old = slots[i];
      if (!old || deps.some((v, j) => !Object.is(v, old.deps[j]))) {
        effects.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
      }
    },
    localStorage: { getItem: () => null, setItem: (key, value) => writes.push({ key, value: JSON.parse(value) }) },
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {} },
    performance: { now: () => now },
    requestAnimationFrame: fn => { const id = ++nextId; rafs.set(id, fn); return id; },
    cancelAnimationFrame: id => rafs.delete(id),
    setTimeout: () => ++nextId, clearTimeout() {},
  };
  const source = readFileSync(new URL('./useSplatvPlayback.js', import.meta.url), 'utf8')
    .replaceAll(/^import[^\n]*\n/gm, '').replaceAll('export ', '');
  vm.createContext(context);
  vm.runInContext(source + '\nthis.makePlayback = useSplatvPlayback;', context);
  const render = () => { index = 0; api = context.makePlayback(8, enabled, true, storageKey, () => redraws.push(api.timeRef.current)); while (effects.length) effects.shift()(); return api; };
  render();
  return { get api() { return api; }, rafs, writes, redraws, seek(value) { receive(value); },
    suspend(value) { api.setSuspended(value); render(); },
    step(ms) { now += ms; const callbacks = [...rafs.values()]; rafs.clear(); callbacks.forEach(fn => fn(now)); },
  };
}

test('inactive starts with no RAF or storage write; resume preserves phase across a long suspension', () => {
  const h = harness();
  assert.equal(h.rafs.size, 0); assert.equal(h.writes.length, 0);
  h.step(10000); assert.equal(h.api.timeRef.current, .5);
  h.suspend(false); h.step(1000); assert.equal(h.api.timeRef.current, .75);
  h.suspend(true); assert.equal(h.rafs.size, 0);
  assert.equal(h.writes.at(-1).value.mode, 'auto');
  assert.equal(h.writes.at(-1).value.time, .75);
  h.step(60000); assert.equal(h.api.timeRef.current, .75);
  h.suspend(false); h.step(100); assert.equal(h.api.timeRef.current, .775);
});

test('manual remains manual across pause/resume; explicit resume restores auto', () => {
  const h = harness(); h.suspend(false); h.api.adjust(-.2);
  assert.equal(h.api.timeRef.current, .3);
  h.suspend(true); h.step(10000); h.suspend(false); h.step(1000);
  assert.equal(h.api.timeRef.current, .3);
  h.api.resume({ preventDefault() {} }); h.step(1000);
  assert.equal(h.api.timeRef.current, .55);
});

test('static PLY never runs playback or writes its preference', () => {
  const h = harness(false); h.suspend(false); h.step(10000); h.suspend(true);
  assert.equal(h.rafs.size, 0); assert.equal(h.writes.length, 0);
});


test('FTGS playback persists independently of the SplaTV preference', () => {
  const ftgs = harness(true, 'colmaputil.ftgsply.playback');
  ftgs.api.adjust(.1);
  assert.equal(ftgs.writes.at(-1).key, 'colmaputil.ftgsply.playback');
  const splatv = harness();
  splatv.api.adjust(.1);
  assert.equal(splatv.writes.at(-1).key, 'colmaputil.splatv.playback');
});


test('a remote seek updates time before requesting a draw without starting suspended playback', () => {
  const h = harness();
  h.seek(.76);
  h.seek(.21);
  assert.deepEqual(h.redraws, [.76, .21]);
  h.step(1000);
  assert.equal(h.api.timeRef.current, .21);
  assert.equal(h.rafs.size, 0);
  assert.deepEqual(h.writes, []);
  h.suspend(false);
  h.step(1000);
  assert.ok(Math.abs(h.api.timeRef.current - .46) < 1e-9);
});
