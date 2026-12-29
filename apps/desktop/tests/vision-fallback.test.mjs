/**
 * Vision-fallback boundaries that decide whether a failed browser action may
 * be retried with a vision suggestion.
 *
 * Pure functions on purpose — the guarded VLM call lives behind
 * `withVisionFallback`, but the gates that matter (sensitive pages, reply
 * parsing, strictness of the suggestion) are assertable without Electron.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isSensitiveVisionUrl,
  parseVisionSuggestion,
} from '../src/main/plugins/browser-vision-fallback.ts';

test('sensitive URLs are never sent for visual analysis', () => {
  const sensitive = [
    'https://github.com/login',
    'https://accounts.google.com/signin/v2/identifier',
    'https://example.com/signup?plan=pro',
    'https://s.taobao.com/search?q=x#/checkout',
    'https://pay.example.com/confirm',
    'https://www.icbc.com.cn/transfer',
    'https://example.com/auth?next=/home',
    'https://example.com/captcha/image.png',
  ];
  for (const url of sensitive) {
    assert.ok(isSensitiveVisionUrl(url), url);
  }
  const normal = [
    'https://github.com/anthropics/claude-code',
    'https://example.com/docs/getting-started',
    'https://www.bilibili.com/video/BV1xx411c7mD',
    'https://search.example.com/results?q=hello',
    '',
  ];
  for (const url of normal) {
    assert.ok(!isSensitiveVisionUrl(url), url);
  }
});

test('a host that is itself a payment provider is sensitive regardless of path', () => {
  assert.ok(isSensitiveVisionUrl('https://stripe.com/docs'));
  assert.ok(isSensitiveVisionUrl('https://www.alipay.com/'));
});

test('parseVisionSuggestion reads strict JSON replies', () => {
  const s = parseVisionSuggestion('{"kind":"text","value":"登录","reason":"登录按钮"}');
  assert.equal(s?.selector, 'text="登录"');
  assert.equal(s?.description, '登录按钮');
});

test('parseVisionSuggestion accepts role+name suggestions', () => {
  const s = parseVisionSuggestion('{"kind":"role","role":"button","name":"提交订单"}');
  assert.equal(s?.selector, 'role=button[name="提交订单"]');
});

test('parseVisionSuggestion recovers JSON wrapped in prose or markdown', () => {
  const s = parseVisionSuggestion('好的，我认为是：```json\n{"kind":"text","value":"搜索"}\n```');
  assert.equal(s?.selector, 'text="搜索"');
});

test('parseVisionSuggestion falls back to selectors mentioned in prose', () => {
  const prose = parseVisionSuggestion('The button matching text="确定" looks right.');
  assert.equal(prose?.selector, 'text="确定"');
  const role = parseVisionSuggestion('Try role=button[name="Search"] first.');
  assert.equal(role?.selector, 'role=button[name="Search"]');
});

test('parseVisionSuggestion never invents a selector from empty input', () => {
  assert.equal(parseVisionSuggestion(''), null);
  assert.equal(parseVisionSuggestion('   '), null);
  assert.ok(parseVisionSuggestion('I am not sure what to click')?.selector === undefined);
});

test('parseVisionSuggestion keeps a description even without a usable selector', () => {
  const s = parseVisionSuggestion('{"kind":"css","value":"","reason":"红色按钮在右上角"}');
  assert.equal(s?.selector, undefined);
  assert.equal(s?.description, '红色按钮在右上角');
});
