import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalOrigin, OBSIDIAN_ORIGIN } from '../../packages/daemon/src/http.ts';

test('origin canonicalization: non-HTTP schemes keep protocol + host instead of URL.origin "null"', () => {
  assert.equal(OBSIDIAN_ORIGIN, 'app://obsidian.md');
  assert.equal(canonicalOrigin('app://obsidian.md'), 'app://obsidian.md');
  assert.equal(canonicalOrigin('APP://Obsidian.md/'), 'app://obsidian.md');
  assert.equal(canonicalOrigin('app://obsidian.md:443'), 'app://obsidian.md:443');
  assert.equal(canonicalOrigin('https://App.Example/path'), 'https://app.example');
  assert.equal(canonicalOrigin('http://127.0.0.1:7823'), 'http://127.0.0.1:7823');
  assert.equal(canonicalOrigin('null'), 'null');
  assert.equal(canonicalOrigin('not a url'), null);
  assert.equal(canonicalOrigin(''), null);
  assert.equal(canonicalOrigin(undefined), null);
  assert.equal(canonicalOrigin(null), null);
});
