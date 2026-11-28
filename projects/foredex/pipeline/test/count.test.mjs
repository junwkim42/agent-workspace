import test from 'node:test';
import assert from 'node:assert/strict';
import { countChars, countXWeighted } from '../src/count.mjs';

test('x-weighted: 라틴 문자와 공백은 1', () => {
  assert.equal(countXWeighted('a'.repeat(280)), 280);
  assert.equal(countXWeighted('Hello, world!'), 13);
});

test('x-weighted: 한글은 2, 이모지 1개는 2', () => {
  assert.equal(countXWeighted('한글'), 4);
  assert.equal(countXWeighted('😀'), 2);
  assert.equal(countXWeighted('👍🏽'), 2); // 피부색 조합도 이모지 하나
  assert.equal(countXWeighted('👨‍👩‍👧'), 2); // ZWJ 가족 이모지
  assert.equal(countXWeighted('🇰🇷'), 2); // 국기
});

test('x-weighted: 둥근 따옴표·대시는 1, 말줄임표(…)는 2', () => {
  // U+2026은 twitter-text v3의 가중치 1 범위(U+2010–201F) 밖이다.
  assert.equal(countXWeighted('“quote” — …'), 12);
});

test('x-weighted: URL은 길이와 관계없이 23, 뒤 마침표는 따로 1', () => {
  assert.equal(countXWeighted('https://x.com/a/status/1234567890123456789'), 23);
  assert.equal(countXWeighted('see https://foredex.io.'), 4 + 23 + 1);
});

test('x-weighted: 조합형 문자는 NFC로 합쳐 센다', () => {
  assert.equal(countXWeighted('é'), 1);
});

test('utf16과 codepoints', () => {
  assert.equal(countChars('abc', 'utf16'), 3);
  assert.equal(countChars('😀', 'utf16'), 2);
  assert.equal(countChars('😀', 'codepoints'), 1);
  assert.throws(() => countChars('a', 'nope'));
});
