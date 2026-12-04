// Stored settings outlive the code that wrote them, so loading them is a
// trust boundary: anything that does not fit the schema must fall back to a
// default rather than reach the app.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SCHEMA, defaults, sanitize } from '../static/badminton/js/settings.js';

test('defaults cover every schema key', () => {
  const d = defaults();
  for (const key of Object.keys(SCHEMA)) {
    assert.ok(key in d, `missing default for ${key}`);
    assert.notEqual(d[key], undefined);
  }
});

test('a good stored object round-trips', () => {
  const s = sanitize({ model: 'lite', people: 3, mirror: true });
  assert.equal(s.model, 'lite');
  assert.equal(s.people, 3);
  assert.equal(s.mirror, true);
});

test('a number stored as a string is coerced, not passed through', () => {
  const s = sanitize({ racketLen: '2.4', people: '3' });
  assert.equal(s.racketLen, 2.4);
  assert.equal(typeof s.racketLen, 'number');
  assert.equal(s.people, 3);
  // this is the failure that took the app down at start-up
  assert.doesNotThrow(() => s.racketLen.toFixed(1));
});

test('junk falls back to the default instead of reaching the app', () => {
  const d = defaults();
  const s = sanitize({
    racketLen: 'not a number',
    people: NaN,
    sensitivity: Infinity,
    mirror: 'yes',          // a string is not a boolean
    model: 42,              // a number is not a value
    smooth: null,
  });
  assert.equal(s.racketLen, d.racketLen);
  assert.equal(s.people, d.people);
  assert.equal(s.sensitivity, d.sensitivity);
  assert.equal(s.mirror, d.mirror);
  assert.equal(s.model, d.model);
  assert.equal(s.smooth, d.smooth);
});

test('an empty number field does not become zero', () => {
  // Number('') is 0, which would silently mean "no smoothing", "zero height"
  assert.equal(sanitize({ playerHeight: '' }).playerHeight, defaults().playerHeight);
});

test('unknown and missing keys are ignored', () => {
  const s = sanitize({ somethingRemovedInAnOlderVersion: 123 });
  assert.deepEqual(s, defaults());
  assert.ok(!('somethingRemovedInAnOlderVersion' in s));
});

test('values outside the legal set fall back, not through', () => {
  const d = defaults();
  // a model name that does not exist would fail at model-download time with a
  // confusing network error instead of here
  assert.equal(sanitize({ model: 'enormous' }).model, d.model);
  assert.equal(sanitize({ facing: 'sideways' }).facing, d.facing);
  assert.equal(sanitize({ rotate: 45 }).rotate, d.rotate);
  assert.equal(sanitize({ resolution: 99999 }).resolution, d.resolution);
});

test('out-of-range numbers are clamped to the schema', () => {
  assert.equal(sanitize({ people: 99 }).people, 4);
  assert.equal(sanitize({ people: -5 }).people, 1);
  assert.equal(sanitize({ playerHeight: 10 }).playerHeight, 90);
  assert.equal(sanitize({ sensitivity: 1000 }).sensitivity, 40);
});

test('non-objects are survivable', () => {
  for (const bad of [null, undefined, 'string', 42, []]) {
    assert.deepEqual(sanitize(bad), defaults(), `failed for ${JSON.stringify(bad)}`);
  }
});
