import assert from 'node:assert/strict';
import test from 'node:test';

let importCount = 0;

/** Loads a fresh copy of the module against a fake document and navigator. */
async function setup({ supported = true } = {}) {
  const env = { locks: [], refuse: false, events: [] };
  const doc = new EventTarget();
  doc.visibilityState = 'visible';

  const wakeLock = {
    async request() {
      if (env.refuse) throw new Error('refused');
      const sentinel = new EventTarget();
      sentinel.held = true;
      sentinel.release = async () => {
        if (!sentinel.held) return;
        sentinel.held = false;
        sentinel.dispatchEvent(new Event('release'));
      };
      env.locks.push(sentinel);
      return sentinel;
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: supported ? { wakeLock } : {},
    configurable: true,
  });
  globalThis.document = doc;

  env.flush = () => new Promise((resolve) => setImmediate(resolve));
  env.held = () => env.locks.filter((l) => l.held).length;
  env.onChange = (isOn) => env.events.push(isOn);
  env.click = async () => {
    doc.dispatchEvent(new Event('click'));
    await env.flush();
  };
  env.setVisibility = async (value) => {
    doc.visibilityState = value;
    if (value === 'hidden') for (const l of env.locks) await l.release();
    doc.dispatchEvent(new Event('visibilitychange'));
    await env.flush();
  };
  env.mod = await import(`../js/cook-mode.js?test=${importCount++}`);
  return env;
}

test('lock is taken again after leaving the app and coming back', async () => {
  const env = await setup();
  assert.equal(await env.mod.setWakeLockEnabled(true, env.onChange), true);
  await env.setVisibility('hidden');
  assert.equal(env.mod.isWakeLockActive(), false);
  await env.setVisibility('visible');
  assert.equal(env.mod.isWakeLockActive(), true);
  assert.equal(env.held(), 1);
  assert.deepEqual(env.events, [true, false, true]);
});

test('a refused lock is retried on the next tap', async () => {
  const env = await setup();
  env.refuse = true;
  assert.equal(await env.mod.setWakeLockEnabled(true, env.onChange), false);
  env.refuse = false;
  await env.click();
  assert.equal(env.mod.isWakeLockActive(), true);
});

test('turning it off sticks across taps and app switches', async () => {
  const env = await setup();
  await env.mod.setWakeLockEnabled(true, env.onChange);
  await env.mod.setWakeLockEnabled(false, env.onChange);
  await env.click();
  await env.setVisibility('hidden');
  await env.setVisibility('visible');
  assert.equal(env.held(), 0);
  assert.equal(env.events.at(-1), false);
});

test('overlapping requests and a mid-request turn-off leak no locks', async () => {
  const env = await setup();
  const first = env.mod.setWakeLockEnabled(true, env.onChange);
  const second = env.mod.setWakeLockEnabled(true, env.onChange);
  await Promise.all([first, second]);
  assert.equal(env.locks.length, 1);

  await env.mod.setWakeLockEnabled(false, env.onChange);
  const pending = env.mod.setWakeLockEnabled(true, env.onChange);
  await Promise.all([env.mod.setWakeLockEnabled(false, env.onChange), pending]);
  assert.equal(env.held(), 0);
  assert.equal(env.mod.isWakeLockActive(), false);
});

test('unsupported browsers report off without throwing', async () => {
  const env = await setup({ supported: false });
  assert.equal(await env.mod.setWakeLockEnabled(true, env.onChange), false);
  assert.deepEqual(env.events, [false]);
});
