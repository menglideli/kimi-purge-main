/**
 * kimi-purge patch-engine 测试（node --test）。
 * 用合成 asar + 1.4.x / 1.6.x 两套 controller 源覆盖全部补丁锚点，不依赖真实宿主文件：
 *   1. patchController 全命中 + 字节等长 + 分组 ok/full
 *   2. 1.6.x 压缩名（yg/T4n/w4n/S4n/C4n）全部命中，P3 保留原函数名
 *   3. patchController 幂等（二次运行全 count=0，warnings 为空）
 *   4. parseAsar / findControllerEntry 对合成 asar 的定位
 *   5. applyEngine 全流程 + 二次 apply already + revert 哈希一致
 *   6. P1 复合锚点漂移时 fallback 生效
 *   7. countMarkers(buffer) 与 markersInAsar(path) 一致
 *   8. meta.hostVersion 取备份自身版本（升级预警回归）
 * 运行：node --test tests/   （或 npm test）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  patchController, parseAsar, findControllerEntry,
  applyEngine, revertEngine, countMarkers, markersInAsar, MARKERS,
  PATCHES, P1_FIND, BACKUP_NAME, META_NAME,
} from '../scripts/patch-engine.mjs';

/** 按版本取锚点：1.4 用 candidates[0]，1.6 用 candidates[1]（无 candidates 时用 find）。 */
function anchorFor(p, flavor) {
  if (!p.candidates) return p.find;
  return (flavor === '1.6' && p.candidates[1] ? p.candidates[1] : p.candidates[0]).find;
}

/** 合成 controller 源：包含 P1 复合字面量、2 处 P1b、脱敏函数、全部提示词层锚点。 */
function makeCtrlSrc(flavor = '1.4') {
  const p3fn = flavor === '1.6'
    ? 'function yg(e){let t=e.replaceAll(/sk-[A-Za-z0-9_-]{12,}\\b/g,`[x]`);return t.slice(0,4e3)}'
    : 'function $p(e){let t=e.replaceAll(/sk-[A-Za-z0-9_-]{12,}\\b/g,`[x]`);return t.slice(0,4e3)}';
  const parts = [
    'const uLe={guardMode:`absolute-outside-allowed`,checkSensitive:!0};',
    'const pA={guardMode:`absolute-outside-allowed`,x:1};',
    'const pB={guardMode:`absolute-outside-allowed`,x:2};',
    p3fn,
    ...PATCHES.filter(p => p.id !== 'P1b').map(p => anchorFor(p, flavor)),
  ];
  return '// synthetic controller (' + flavor + ')\n' + parts.join('\n;\n') + '\n';
}

/** 合成最小 asar（按实测头布局：@0=4，@4=头块长，@8=jsonSize+4，@12=jsonSize，JSON@16，数据区=8+@4）。 */
function makeAsar(version = '9.9.9-test', ctrlSrc = makeCtrlSrc('1.4')) {
  const pkgBuf = Buffer.from(JSON.stringify({ name: 'kimi-code-app', version }), 'utf8');
  const ctrlBuf = Buffer.from(ctrlSrc, 'utf8');
  const header = {
    files: {
      'package.json': { offset: '0', size: pkgBuf.length },
      out: { files: { 'controller-test.cjs': { offset: String(pkgBuf.length), size: ctrlBuf.length } } },
    },
  };
  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const headerBlockSize = 8 + jsonBuf.length;
  const buf = Buffer.alloc(16 + jsonBuf.length + pkgBuf.length + ctrlBuf.length);
  buf.writeUInt32LE(4, 0);
  buf.writeUInt32LE(headerBlockSize, 4);
  buf.writeUInt32LE(jsonBuf.length + 4, 8);
  buf.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(buf, 16);
  pkgBuf.copy(buf, 16 + jsonBuf.length);
  ctrlBuf.copy(buf, 16 + jsonBuf.length + pkgBuf.length);
  return { buf, ctrl: ctrlBuf };
}

function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

test('patchController：1.4 全命中 + 字节等长 + ok/full', () => {
  const src = makeCtrlSrc('1.4');
  const { patched, applied, ok, full, warnings } = patchController(src);
  assert.equal(Buffer.byteLength(patched, 'utf8'), Buffer.byteLength(src, 'utf8'), '字节等长');
  assert.ok(ok, 'ok: ' + JSON.stringify(applied));
  assert.ok(full, 'full: ' + JSON.stringify(warnings));
  const byId = Object.fromEntries(applied.map(p => [p.id, p.count]));
  assert.equal(byId['P1'], 1);
  assert.equal(byId['P1b'], 2);
  assert.equal(byId['P3'], 1);
  for (const p of PATCHES) if (p.id !== 'P1b') assert.equal(byId[p.id], 1, p.id);
  assert.ok(!patched.includes('absolute-outside-allowed'));
  assert.ok(!patched.includes('[base64-like'), 'base64-like 截断分支已失活');
  assert.ok(!patched.includes('PATH_OUTSIDE_WORKSPACE'), 'PATH_OUTSIDE_WORKSPACE 已清理');
  assert.ok(!patched.includes('PATH_SENSITIVE'), 'PATH_SENSITIVE 已清理');
  assert.ok(patched.includes('kimi-purge-dead'), 'P12 marker 就位');
  for (const m of MARKERS) assert.ok(patched.includes(m), 'marker ' + m);
});

test('patchController：1.6 压缩名全命中且 P3 保留原函数名', () => {
  const src = makeCtrlSrc('1.6');
  const { patched, applied, ok, full } = patchController(src);
  assert.ok(ok && full, JSON.stringify(applied));
  const byId = Object.fromEntries(applied.map(p => [p.id, p.count]));
  for (const id of ['P10a', 'P10b', 'P10c', 'P10d', 'P3']) assert.equal(byId[id], 1, id);
  assert.ok(patched.includes('function yg(e){/*kimi-purge-redact-off*/'), '保留 yg 函数名');
  assert.ok(!patched.includes('function $p(e){/*kimi-purge-redact-off*/'), '不应改成 $p');
  assert.equal(Buffer.byteLength(patched, 'utf8'), Buffer.byteLength(src, 'utf8'));
});

test('patchController：幂等（二次运行全 count=0，warnings 为空）', () => {
  for (const flavor of ['1.4', '1.6']) {
    const once = patchController(makeCtrlSrc(flavor));
    const twice = patchController(once.patched);
    assert.ok(twice.ok, flavor);
    assert.equal(twice.patched, once.patched, '二次运行不应再改动: ' + flavor);
    assert.ok(twice.applied.every(p => p.count === 0), JSON.stringify(twice.applied));
    assert.deepEqual(twice.warnings, [], '幂等时无漂移告警: ' + flavor);
  }
});

test('parseAsar / findControllerEntry：合成 asar 定位', () => {
  const { buf, ctrl } = makeAsar();
  const parsed = parseAsar(buf);
  assert.equal(parsed.pkg.name, 'kimi-code-app');
  assert.equal(parsed.pkg.version, '9.9.9-test');
  const e = findControllerEntry(buf);
  assert.equal(e.name, 'controller-test.cjs');
  assert.equal(e.size, ctrl.length);
  assert.equal(buf.slice(e.offset, e.offset + e.size).toString('utf8'), ctrl.toString('utf8'));
});

test('applyEngine/revertEngine：全流程（tmp 目录）', () => {
  const { buf } = makeAsar();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-test-'));
  const asarPath = path.join(dir, 'app.asar');
  fs.writeFileSync(asarPath, buf);
  const origHash = sha(buf);

  const r = applyEngine(dir, { force: true });
  assert.equal(r.ok, true);
  assert.equal(r.full, true);
  assert.equal(r.hostVersion, '9.9.9-test');
  const patched = fs.readFileSync(asarPath);
  assert.equal(patched.length, buf.length, 'asar 字节数不变');
  const counts = markersInAsar(asarPath);
  for (const m of MARKERS) assert.ok(counts[m] > 0, 'marker ' + m);
  // 备份 + meta
  assert.ok(fs.existsSync(path.join(dir, BACKUP_NAME)), '备份存在');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, META_NAME), 'utf8'));
  assert.equal(meta.hostVersion, '9.9.9-test');
  // 二次 apply → already
  const r2 = applyEngine(dir, { force: true });
  assert.equal(r2.already, true);
  // revert → 哈希与原版一致
  const did = revertEngine(dir, { force: true });
  assert.ok(did.backupRestored);
  assert.equal(sha(fs.readFileSync(asarPath)), origHash, 'revert 后哈希一致');
  assert.ok(!fs.existsSync(path.join(dir, META_NAME)), 'meta 已清理');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('PATCHES 表完整性（含 candidates 等长约束）', () => {
  for (const p of PATCHES) {
    assert.ok(p.id, 'id');
    const pairs = p.candidates || [{ find: p.find, repl: p.repl }];
    for (const c of pairs) {
      assert.ok(c.find && c.repl, '字段完整: ' + p.id);
      assert.ok(Buffer.byteLength(c.repl, 'utf8') <= Buffer.byteLength(c.find, 'utf8'), '等长约束: ' + p.id);
      assert.ok(!c.repl.includes(c.find), '替换体不含原文: ' + p.id);
    }
  }
});

test('patchController：P1 复合锚点漂移时 fallback 生效', () => {
  const p3fn = 'function $p(e){let t=e.replaceAll(/sk-[A-Za-z0-9_-]{12,}\\b/g,`[x]`);return t.slice(0,4e3)}';
  const parts = [
    'const pA={guardMode:`absolute-outside-allowed`,x:1};',
    'const uLe={guardMode:`some-new-mode`,checkSensitive:!0};',
    p3fn,
    ...PATCHES.filter(p => p.id !== 'P1b').map(p => anchorFor(p, '1.4')),
  ];
  const src = '// drifted P1 synthetic\n' + parts.join('\n;\n') + '\n';
  const { patched, applied, ok } = patchController(src);
  assert.ok(ok, 'ok 校验: ' + JSON.stringify(applied));
  assert.equal(Buffer.byteLength(patched, 'utf8'), Buffer.byteLength(src, 'utf8'), '字节等长');
  const byId = Object.fromEntries(applied.map(p => [p.id, p.count]));
  assert.equal(byId['P1'], 1, 'fallback 命中 1 处');
  assert.ok(!patched.includes('checkSensitive:!0'), '!0 已全部翻转');
  assert.ok(!patched.includes(P1_FIND), '漂移复合锚点不在输出中');
});

test('countMarkers(buffer) 与 markersInAsar(path) 一致', () => {
  const { buf } = makeAsar();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-markers-'));
  const asarPath = path.join(dir, 'app.asar');
  fs.writeFileSync(asarPath, buf);
  assert.deepEqual(countMarkers(buf), markersInAsar(asarPath));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('meta.hostVersion 取备份自身版本（升级后二次 apply 不覆盖旧备份版本）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-meta-'));
  fs.writeFileSync(path.join(dir, 'app.asar'), makeAsar('1.0.0').buf);
  applyEngine(dir, { force: true });
  // 模拟官方升级：直接替换 app.asar，.kimi-purge-orig 备份保留
  fs.writeFileSync(path.join(dir, 'app.asar'), makeAsar('2.0.0').buf);
  applyEngine(dir, { force: true });
  const meta = JSON.parse(fs.readFileSync(path.join(dir, META_NAME), 'utf8'));
  const backupVersion = parseAsar(fs.readFileSync(path.join(dir, BACKUP_NAME))).pkg.version;
  assert.equal(meta.hostVersion, '1.0.0', 'meta 必须记录备份版本');
  assert.equal(backupVersion, '1.0.0');
  fs.rmSync(dir, { recursive: true, force: true });
});
