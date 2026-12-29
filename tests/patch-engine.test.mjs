/**
 * kimi-purge patch-engine 测试（node --test）。
 * 用合成 asar + 1.4.x / 1.6.x / 1.7+ 风格 controller 源覆盖全部补丁锚点，不依赖真实宿主文件：
 *   1. patchController 全命中 + 字节等长 + 分组 ok/full
 *   2. 任意压缩名（yg / AB / Yrr / Jrr / Krr / qrr / C3）全部命中，P3 保留原函数名，node --check 通过
 *   3. patchController 幂等（二次运行全 count=0，warnings 为空）
 *   4. P3 有界不跨 function 匹配：不碰前置诱饵函数 he(e)，>2000B 漂移匹配拒绝替换
 *   5. parseAsar / findControllerEntry 对合成 asar 的定位
 *   6. applyEngine 全流程 + 二次 apply already + revert 哈希一致
 *   7. P1 复合锚点漂移时 fallback 生效
 *   8. diagnose CLI 对字符串/正则锚点报告命中/已替换且退出码 0
 *   9. countMarkers(buffer) 与 markersInAsar(path) 一致
 *  10. meta.hostVersion 取备份自身版本（升级预警回归）
 * 运行：node --test tests/   （或 npm test）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  patchController, parseAsar, findControllerEntry,
  applyEngine, revertEngine, countMarkers, markersInAsar, MARKERS,
  PATCHES, P1_FIND, P3_RE, P3_MAX_MATCH_BYTES, P10D_RE, BACKUP_NAME, META_NAME,
} from '../scripts/patch-engine.mjs';

/** 取字符串锚点（无字符串 find 的正则补丁由调用方单独构造样例）。 */
function anchorFor(p, flavor) {
  if (p.re) {
    return flavor === '1.6'
      ? 'C4n.test(t)?`[base64-like, ${t.length} chars omitted]`:E3(t)'
      : 'Ezn.test(t)?`[base64-like, ${t.length} chars omitted]`:X4(t)';
  }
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

test('PATCHES 表完整性（字符串/re/candidates 等长约束）', () => {
  for (const p of PATCHES) {
    assert.ok(p.id, 'id');
    if (p.re) {
      assert.ok(p.re instanceof RegExp && p.appliedRe instanceof RegExp, '正则补丁字段完整: ' + p.id);
      assert.ok(typeof p.repl === 'function' || typeof p.repl === 'string', '正则替换体: ' + p.id);
      continue;
    }
    const pairs = p.candidates || [{ find: p.find, repl: p.repl }];
    for (const c of pairs) {
      assert.ok(c.find && c.repl, '字段完整: ' + p.id);
      assert.ok(Buffer.byteLength(c.repl, 'utf8') <= Buffer.byteLength(c.find, 'utf8'), '等长约束: ' + p.id);
      assert.ok(!c.repl.includes(c.find), '替换体不含原文: ' + p.id);
    }
  }
  const byId = Object.fromEntries(PATCHES.map(p => [p.id, p]));
  assert.equal(Buffer.byteLength(byId.P10a.find, 'utf8'), 24);
  assert.equal(Buffer.byteLength(byId.P10a.repl, 'utf8'), 24);
  assert.equal(Buffer.byteLength(byId.P10b.find, 'utf8'), 68);
  assert.equal(Buffer.byteLength(byId.P10b.repl, 'utf8'), 68);
  assert.equal(Buffer.byteLength(byId.P10c.find, 'utf8'), 96);
  assert.ok(Buffer.byteLength(byId.P10c.repl, 'utf8') <= 96);
  for (const id of ['P10a', 'P10b', 'P10c']) assert.ok(!/Ozn|T4n|Dzn|w4n|Tzn|S4n/.test(byId[id].find), id + ' 不含压缩变量名');
});

/** 语法合法、贴近真实 minified bundle 结构的完整 controller 源（可过 node --check）。 */
function makeRealisticJs({ p3Name = 'AB', xName = 'qrr', yName = 'C3', bearerVar = 'Yrr', keyVar = 'Jrr', wholeVar = 'Krr', decoy = true } = {}) {
  const byId = Object.fromEntries(PATCHES.map(p => [p.id, p]));
  const p3Body = 'let t=e.replaceAll(/-----BEGIN [^-]*PRIVATE KEY-----[\\s\\S]*?-----END [^-]*PRIVATE KEY-----/gi,`[redacted]`).replaceAll(/\\b(authorization)\\s*:\\s*bearer\\s+\\S+/gi,`$1: Bearer [redacted]`).replaceAll(/\\b(api[_-]?key|token|secret|password|passwd|pwd)\\b\\s*[:=]\\s*(?:"[^"]*"|\'[^\']*\'|\\S+)/gi,`$1=[redacted]`).replaceAll(/\\bsk-[A-Za-z0-9_-]{12,}\\b/g,`[redacted]`).replaceAll(/\\b[A-Za-z0-9][A-Za-z0-9+/=_-]{39,}\\b/g,`[redacted]`).replaceAll(/\\p{Cc}+/gu,` `).replaceAll(/\\s+/g,` `).trim();if(t.length!==0)return t.slice(0,4e3)';
  const lines = [
    "'use strict';",
    'const guardMain={guardMode:`absolute-outside-allowed`,checkSensitive:!0};',
    'const guardAlt1={guardMode:`absolute-outside-allowed`};',
    'const guardAlt2={guardMode:`absolute-outside-allowed`};',
    decoy ? 'function he(e){return a.Gr(a.Q,e)}' : '',
    'const fillerText=' + JSON.stringify('中间业务代码 '.repeat(2000) + ' sentinel-do-not-wipe') + ';',
    ...PATCHES.filter(p => ['P4', 'P5a', 'P5b', 'P6', 'P7', 'P8', 'P9', 'P12a', 'P12b', 'P12c'].includes(p.id))
      .map(p => `const text_${p.id}=${JSON.stringify(p.find)};`),
    `const ${wholeVar}=${byId.P10c.find},${keyVar}=${byId.P10b.find},${bearerVar}=${byId.P10a.find};`,
    `function formatVal(e){if(typeof e==='string'){let t=e;return ${xName}.test(t)?\`[base64-like, \${t.length} chars omitted]\`:${yName}(t)}return String(e)}`,
    `function ${p3Name}(e){${p3Body}}`,
    'module.exports={guardMain,guardAlt1,guardAlt2,formatVal,he:typeof he==="function"?he:null,' + p3Name + '};',
  ];
  return lines.filter(Boolean).join('\n') + '\n';
}

test('P3 回归：不跨 function 吞掉前置诱饵 he(e)，P10 任意压缩名全中且 node --check 通过', () => {
  const src = makeRealisticJs({ p3Name: 'AB', xName: 'qrr', yName: 'C3', bearerVar: 'Yrr', keyVar: 'Jrr', wholeVar: 'Krr' });
  const m3 = src.match(P3_RE);
  assert.ok(m3 && m3[0].startsWith('function AB(e){'), 'P3 匹配必须从真实脱敏函数 AB 开始');
  assert.ok(!m3[0].includes('function he'), 'P3 匹配不得包含前置 function 声明');
  assert.ok(Buffer.byteLength(m3[0], 'utf8') <= P3_MAX_MATCH_BYTES);

  const r = patchController(src);
  assert.ok(r.ok && r.full, JSON.stringify({ applied: r.applied, warnings: r.warnings }));
  assert.equal(Buffer.byteLength(r.patched, 'utf8'), Buffer.byteLength(src, 'utf8'), '字节等长');
  const byId = Object.fromEntries(r.applied.map(p => [p.id, p.count]));
  for (const id of ['P1', 'P1b', 'P3', 'P4', 'P5a', 'P5b', 'P6', 'P7', 'P8', 'P9', 'P10a', 'P10b', 'P10c', 'P10d', 'P12a', 'P12b', 'P12c']) {
    assert.ok(byId[id] >= 1, id + ' 命中: ' + JSON.stringify(byId));
  }
  assert.ok(r.patched.includes('function he(e){return a.Gr(a.Q,e)}'), '诱饵函数原样保留');
  assert.ok(r.patched.includes('sentinel-do-not-wipe'), '诱饵与脱敏函数之间的代码未被吞掉');
  assert.ok(r.patched.includes('function AB(e){/*kimi-purge-redact-off*/'), 'P3 保留 AB 函数名');
  assert.ok(/qrr\.test\(t\)\?C3\(t\):C3\(t\)/.test(r.patched), 'P10d 替换为 qrr.test(t)?C3(t):C3(t)');
  assert.ok(r.patched.includes('/(Zearer|Zasic)\\s+\\S+/gi'), 'P10a 字面量失活');
  assert.ok(!r.patched.includes('[base64-like'), 'base64-like 分支已移除');
  assert.ok(!r.patched.includes('absolute-outside-allowed'), 'guardMode 旧值已清零');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-check-'));
  const f = path.join(dir, 'patched.cjs');
  fs.writeFileSync(f, r.patched, 'utf8');
  execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  fs.rmSync(dir, { recursive: true, force: true });

  const twice = patchController(r.patched);
  assert.equal(twice.patched, r.patched);
  assert.ok(twice.applied.every(p => p.count === 0), JSON.stringify(twice.applied));
  assert.deepEqual(twice.warnings, []);
});

test('P3 运行时长度守卫：正则命中但匹配体 >2000B 时不替换且只告警', () => {
  // 900 个汉字 ≈ 2700 字节 <1600 字符，可匹配 P3_RE 但超过 2000B 守卫
  const bigBody = "let s='" + '中'.repeat(900) + "';if(s.length!==0)return t.slice(0,4e3)}";
  const fn = `function drift(e){${bigBody}`;
  const src = makeRealisticJs({ p3Name: 'realRedact', decoy: false }) + '\n' + fn + '\n';
  assert.ok(P3_RE.test(fn), '正则本身能匹配到该超宽函数');
  assert.ok(Buffer.byteLength(fn, 'utf8') > P3_MAX_MATCH_BYTES);
  // 用超宽函数替代正常脱敏函数，避免另一个正常 P3 先被替换
  const srcOnlyBig = src.replace(/function realRedact\(e\)\{[^\n]*?return t\.slice\(0,4e3\)\}/, 'function unusedOther(e){return 1}');
  const r = patchController(srcOnlyBig);
  assert.equal(r.applied.find(p => p.id === 'P3').count, 0);
  assert.ok(r.patched.includes(fn), '超宽匹配函数体不被替换');
  assert.ok(r.ok, '核心路径闸 ok 不受影响');
  assert.ok(r.warnings.includes('P3'), 'warnings 报告 P3 漂移');
});

test('diagnose CLI：处理字符串/正则锚点，未打补丁与已打补丁状态报告准确且退出码 0', () => {
  const src = makeRealisticJs();
  const dirClean = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-diag-clean-'));
  const dirPatched = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-diag-patched-'));
  const script = fileURLToPath(new URL('../scripts/kimi-purge.mjs', import.meta.url));
  try {
    fs.writeFileSync(path.join(dirClean, 'app.asar'), makeAsar('9.9.9-clean', src).buf);
    fs.writeFileSync(path.join(dirPatched, 'app.asar'), makeAsar('9.9.9-patched', patchController(src).patched).buf);
    const outClean = execFileSync(process.execPath, [script, '--resources', dirClean, 'diagnose'], { encoding: 'utf8' });
    assert.match(outClean, /P10d\s+\S+.*命中 @/);
    assert.match(outClean, /P3\s+\S+.*命中 @/);
    assert.match(outClean, /DIAGNOSE: 全部锚点正常/);

    const outPatched = execFileSync(process.execPath, [script, '--resources', dirPatched, 'diagnose'], { encoding: 'utf8' });
    for (const line of outPatched.split('\n').filter(l => /^(P1|P10a|P10b|P10c|P10d|P3)\s/.test(l))) {
      assert.ok(line.includes('已替换 ✔'), '已替换行: ' + line);
    }
    assert.match(outPatched, /DIAGNOSE: 全部锚点正常/);
  } finally {
    fs.rmSync(dirClean, { recursive: true, force: true });
    fs.rmSync(dirPatched, { recursive: true, force: true });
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
