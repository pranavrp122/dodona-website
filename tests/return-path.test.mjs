// Sign-in's return path: only this site's booking page for one quote is followed; anything else falls back to the role home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { returnPath } from '../return-path.js';

const q = next => `?next=${encodeURIComponent(next)}`;

test('a booking page for one quote on this site is followed', () => {
  assert.equal(returnPath(q('/book?quote=q_abc123')), '/book?quote=q_abc123');
  assert.equal(returnPath('?next=%2Fbook%3Fquote%3Dq_A-b_9'), '/book?quote=q_A-b_9');
});

test('an off-site or protocol-relative next is ignored', () => {
  for (const next of ['https://evil.example/book?quote=q_1', '//evil.example/book?quote=q_1', '/\\evil.example/book?quote=q_1', 'javascript:alert(1)']) {
    assert.equal(returnPath(q(next)), null, next);
  }
});

test('any other path, an extra part or a missing next is ignored', () => {
  for (const next of ['/admin', '/book', '/book?quote=', '/book?quote=q_1&next=//evil.example', '/book?quote=q_1#x', `/book?quote=${'a'.repeat(65)}`, '/book?quote=q 1']) {
    assert.equal(returnPath(q(next)), null, next);
  }
  assert.equal(returnPath(''), null);
  assert.equal(returnPath('?other=1'), null);
});
