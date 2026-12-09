import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFeishuCookies } from '../src/feishu-cookie.js';

test('Cookie 配置只保留飞书和 Lark 域及安全字段', () => {
  const cookies = parseFeishuCookies(JSON.stringify([
    { name: 'session', value: 'secret', domain: '.feishu.cn', path: '/', httpOnly: true, sameSite: 'Lax' },
    { name: 'lark', value: 'secret2', domain: 'example.larksuite.com', secure: true },
    { name: 'other', value: 'must-not-pass', domain: '.example.com' },
  ]));
  assert.equal(cookies.length, 2);
  assert.equal(cookies[0].sameSite, 'Lax');
  assert.equal(cookies[0].httpOnly, true);
  assert.equal(cookies[0].hostOnly, undefined);
  assert.throws(() => parseFeishuCookies('not-json'), /有效 JSON/);
});
