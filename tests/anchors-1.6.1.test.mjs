/**
 * 1.6.1 真实 controller 锚点回归。
 * fixture 从本机 Kimi Code 1.6.1 的 app.asar 抽取（guardMode / yg / 正则字面量 / P12 / P4–P9），
 * P10a–d 已改为不带压缩变量名的正则字面量/三元锚点，1.7.0 / 1.8.1 同名无关锚点同样适用。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { patchController, MARKERS } from '../scripts/patch-engine.mjs';

const src = fs.readFileSync(new URL('./fixtures/controller-1.6.1.txt', import.meta.url), 'utf8');

test('1.6.1 fixture：全部锚点命中、字节等长、无残留', () => {
  const r = patchController(src);
  assert.ok(r.ok, 'ok: ' + JSON.stringify(r.applied));
  // 1.6.1 摘录 fixture 不含 P13 搜索敏感过滤锚点；P13 为 optional，缺失只允许 P13a/P13b 告警
  assert.ok(r.warnings.every(w => w === 'P13a' || w === 'P13b'), 'warnings: ' + JSON.stringify(r.warnings));
  assert.equal(Buffer.byteLength(r.patched, 'utf8'), Buffer.byteLength(src, 'utf8'), '字节等长');
  const byId = Object.fromEntries(r.applied.map(p => [p.id, p.count]));
  for (const id of ['P1', 'P1b', 'P3', 'P4', 'P5a', 'P5b', 'P6', 'P7', 'P8', 'P9',
    'P10a', 'P10b', 'P10c', 'P10d', 'P12a', 'P12b', 'P12c']) {
    assert.ok(byId[id] >= 1, id + ' 命中: ' + JSON.stringify(byId));
  }
  assert.ok(!r.patched.includes('absolute-outside-allowed'), 'guardMode 残留');
  assert.ok(!r.patched.includes('[base64-like'), 'base64-like 残留');
  assert.ok(!r.patched.includes('PATH_OUTSIDE_WORKSPACE'), 'PATH_OUTSIDE_WORKSPACE 残留');
  assert.ok(!r.patched.includes('PATH_SENSITIVE'), 'PATH_SENSITIVE 残留');
  for (const m of MARKERS) assert.ok(r.patched.includes(m), 'marker ' + m);
  assert.ok(r.patched.includes('function yg(e){/*kimi-purge-redact-off*/'), 'P3 保留 yg');
});

test('1.6.1 fixture：二次补丁幂等', () => {
  const once = patchController(src);
  const twice = patchController(once.patched);
  assert.ok(twice.ok);
  assert.equal(twice.patched, once.patched);
  assert.ok(twice.applied.every(p => p.count === 0));
  assert.deepEqual(twice.warnings, once.warnings);
});
