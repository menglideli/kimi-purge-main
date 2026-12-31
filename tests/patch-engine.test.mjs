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
 *  11. 多-chunk（1.9.0 布局）：out/node-* + out/controller-* 分片聚合补丁、诱饵分片不动、P1 fallback 守卫
 *  12. 多-chunk applyEngine 全流程（node --check / 幂等 already / revert SHA256）与 diagnose/status CLI
 * 运行：node --test tests/   （或 npm test）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  patchController, parseAsar, findControllerEntry,
  patchAsarChunks, collectOutChunks, isRelevantChunk,
  applyEngine, revertEngine, countMarkers, markersInAsar, MARKERS,
  PATCHES, P1_FIND, P3_RE, P3_MAX_MATCH_BYTES, P10D_RE, BACKUP_NAME, META_NAME,
  P13A_RE, P13B_RE,
} from '../scripts/patch-engine.mjs';

const P13A_SAMPLE = '[`**/.env`,`**/.env.*`,...[`id_rsa`,`id_ed25519`].flatMap(e=>[`**/${e}`,`**/${e}[-_]*`]),`**/.aws/credentials`,`**/.gcp/credentials/**`]';
const P13B_SAMPLE = 'function sy(e){let t=xx(e),n=yy(e);if(A.has(t))return!1;if(B.has(t)||t.startsWith(`.env.`))return!0;for(let e of C){return!0}return!1}';
const P13B_DECOY = 'function vZe(e){let t=xx(e);if(t.startsWith(`.env.`)){let n=t.slice(4);if(n&&n.length>1)return!0}return!1}';

/** 取字符串锚点（无字符串 find 的正则补丁由调用方单独构造样例）。 */
function anchorFor(p, flavor) {
  if (p.re) {
    if (p.id === 'P13a') return P13A_SAMPLE;
    if (p.id === 'P13b') return P13B_SAMPLE;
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

/**
 * 合成最小 asar（按实测头布局：@0=4，@4=头块长，@8=jsonSize+4，@12=jsonSize，JSON@16，数据区=8+@4）。
 * extraOutFiles 支持字符串内容或 {content, unpacked}，用于构造 1.9.0 多-chunk out/files。
 */
function makeAsar(version = '9.9.9-test', ctrlSrc = makeCtrlSrc('1.4'), extraOutFiles = {}) {
  const pkgBuf = Buffer.from(JSON.stringify({ name: 'kimi-code-app', version }), 'utf8');
  const outFiles = { 'controller-test.cjs': ctrlSrc, ...extraOutFiles };
  const files = { 'package.json': { offset: '0', size: pkgBuf.length }, out: { files: {} } };
  const payloads = [pkgBuf];
  const chunks = {};
  let curOffset = pkgBuf.length;
  for (const [name, spec] of Object.entries(outFiles)) {
    const content = typeof spec === 'string' ? spec : spec.content;
    const unpacked = typeof spec === 'object' && !!spec.unpacked;
    const b = Buffer.from(content, 'utf8');
    files.out.files[name] = { offset: String(curOffset), size: b.length, ...(unpacked ? { unpacked: true } : {}) };
    payloads.push(b);
    chunks[name] = b;
    curOffset += b.length;
  }
  const header = { files };
  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const headerBlockSize = 8 + jsonBuf.length;
  const dataStart = 8 + headerBlockSize;
  const buf = Buffer.alloc(dataStart + curOffset);
  buf.writeUInt32LE(4, 0);
  buf.writeUInt32LE(headerBlockSize, 4);
  buf.writeUInt32LE(jsonBuf.length + 4, 8);
  buf.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(buf, 16);
  let pos = dataStart;
  for (const p of payloads) { p.copy(buf, pos); pos += p.length; }
  return { buf, ctrl: chunks['controller-test.cjs'], chunks };
}

function readOutFile(buf, name) {
  const parsed = parseAsar(buf);
  const e = parsed.header.files.out.files[name];
  assert.ok(e && !e.unpacked, 'out 条目存在且未 unpacked: ' + name);
  const start = parsed.dataStart + Number(e.offset);
  return buf.slice(start, start + e.size);
}

/** 1.9.0 风格分片：controller 只含 P10a-d，node 含 P1/P1b/P3/P4-P9/P12，util 为无关诱饵（含 checkSensitive:!0）。 */
function makeSplitSources() {
  const byId = Object.fromEntries(PATCHES.map(p => [p.id, p]));
  const p10dSample = 'Ezn.test(t)?`[base64-like, ${t.length} chars omitted]`:X4(t)';
  const ctrlSrc = [
    "'use strict';",
    `const reA=${byId.P10a.find},reB=${byId.P10b.find},reC=${byId.P10c.find};`,
    `function formatVal(t){return ${p10dSample}}`,
    'module.exports={reA,reB,reC,formatVal};',
    '',
  ].join('\n');
  const nodePatchIds = ['P4', 'P5a', 'P5b', 'P6', 'P7', 'P8', 'P9', 'P12a', 'P12b', 'P12c'];
  const nodeSrc = [
    "'use strict';",
    'const guardMain={guardMode:`absolute-outside-allowed`,checkSensitive:!0};',
    'const guardOther={guardMode:`absolute-outside-allowed`,flag:1};',
    'function vK(e){let t=e.replaceAll(/sk-[A-Za-z0-9_-]{12,}\\b/g,`[x]`);return t.slice(0,4e3)}',
    'const aj=[`.git`,`.svn`,`.hg`,`.bzr`,`.jj`,`.sl`];',
    `const UIe=[...aj,${P13A_SAMPLE.slice(1)};`,
    P13B_SAMPLE,
    ...nodePatchIds.map(id => `const s_${id}=${JSON.stringify(byId[id].find)};`),
    `module.exports={guardMain,guardOther,vK,texts:[${nodePatchIds.map(id => 's_' + id).join(',')}]};`,
    '',
  ].join('\n');
  const decoySrc = [
    "'use strict';",
    'function he(e){return a.Gr(a.Q,e)}',
    'const unrelatedOpts={checkSensitive:!0,mode:"keep-sensitive-flag"};',
    'module.exports={he,unrelatedOpts};',
    '',
  ].join('\n');
  return { ctrlSrc, nodeSrc, decoySrc };
}

function makeMultiAsar(version = '1.9.0-split-test', overrides = {}) {
  const s = makeSplitSources();
  const ctrlSrc = overrides.ctrlSrc ?? s.ctrlSrc;
  const nodeSrc = overrides.nodeSrc ?? s.nodeSrc;
  return makeAsar(version, ctrlSrc, {
    'node-test.cjs': nodeSrc,
    'util-test.cjs': overrides.decoySrc ?? s.decoySrc,
    'notes.txt': 'guardMode absolute-outside-allowed non-js asset',
    'unpacked-test.cjs': { content: 'const u={guardMode:`absolute-outside-allowed`,checkSensitive:!0};', unpacked: true },
  });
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
  for (const p of PATCHES) {
    if (p.id === 'P1b') continue;
    if (p.id === 'P13a') assert.ok(byId[p.id] >= 1, 'P13a 命中 >=1: ' + byId[p.id]);
    else assert.equal(byId[p.id], 1, p.id);
  }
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
      const sample = anchorFor(p, '1.4');
      const m = sample.match(p.re);
      assert.ok(m, '正则样例可命中: ' + p.id);
      const raw = typeof p.repl === 'function' ? p.repl(...m) : p.repl;
      assert.ok(Buffer.byteLength(raw, 'utf8') <= Buffer.byteLength(m[0], 'utf8'), '正则替换体不长于原文: ' + p.id);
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
    'const Qpt=[`.git`,`.svn`,`.hg`,`.bzr`,`.jj`,`.sl`];',
    `const sensGlobs=[...Qpt,${P13A_SAMPLE.slice(1)};`,
    P13B_SAMPLE,
    P13B_DECOY,
    'module.exports={guardMain,guardAlt1,guardAlt2,formatVal,he:typeof he==="function"?he:null,Qpt,sensGlobs,sy,vZe,' + p3Name + '};',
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
  for (const id of ['P1', 'P1b', 'P3', 'P4', 'P5a', 'P5b', 'P6', 'P7', 'P8', 'P9', 'P10a', 'P10b', 'P10c', 'P10d', 'P12a', 'P12b', 'P12c', 'P13a', 'P13b']) {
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
    for (const line of outPatched.split('\n').filter(l => /^(P1|P10a|P10b|P10c|P10d|P3|P13a|P13b)\s/.test(l))) {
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

test('多-chunk 聚合：只补丁相关 JS 分片，计数按 id 求和，P1 fallback 不误伤非 guard 源', () => {
  const { buf, decoySrc } = (() => {
    const m = makeMultiAsar();
    return { buf: m.buf, decoySrc: m.chunks['util-test.cjs'].toString('utf8') };
  })();
  const names = collectOutChunks(buf).map(e => e.name);
  assert.deepEqual(names, ['controller-test.cjs', 'node-test.cjs', 'util-test.cjs'], '跳过 unpacked 与非 JS 文件');

  const r = patchAsarChunks(buf);
  assert.ok(r.ok && r.full, JSON.stringify({ applied: r.applied, warnings: r.warnings }));
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.changedChunks.map(c => c.name), ['controller-test.cjs', 'node-test.cjs']);
  const byId = Object.fromEntries(r.applied.map(p => [p.id, p.count]));
  for (const id of ['P1', 'P1b', 'P3', 'P4', 'P5a', 'P5b', 'P6', 'P7', 'P8', 'P9', 'P10a', 'P10b', 'P10c', 'P10d', 'P12a', 'P12b', 'P12c', 'P13b']) {
    assert.equal(byId[id], 1, id + ' 聚合命中数: ' + JSON.stringify(byId));
  }
  assert.ok(byId.P13a >= 1, 'P13a 聚合命中数 >=1: ' + byId.P13a);
  for (const c of r.changedChunks) assert.equal(Buffer.byteLength(c.patched, 'utf8'), c.size, c.name + ' 字节等长');

  // patchController 直接面对无 guardMode 的 checkSensitive:!0 源时也不做盲替换
  const direct = patchController(decoySrc);
  assert.equal(direct.applied.find(p => p.id === 'P1').count, 0);
  assert.equal(direct.patched, decoySrc, '非 guard 源的 checkSensitive:!0 保持不变');
});

test('多-chunk applyEngine/revertEngine：全链路、诱饵分片字节不变、node --check、幂等与 SHA256 恢复', () => {
  const { buf, decoySrc } = (() => { const m = makeMultiAsar('1.9.0-split'); return { buf: m.buf, decoySrc: m.chunks['util-test.cjs'].toString('utf8') }; })();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-mc-'));
  const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-mc-check-'));
  const asarPath = path.join(dir, 'app.asar');
  const origHash = sha(buf);
  try {
    fs.writeFileSync(asarPath, buf);
    const r = applyEngine(dir, { force: true });
    assert.equal(r.ok, true);
    assert.equal(r.full, true);
    assert.deepEqual(r.chunks, ['controller-test.cjs', 'node-test.cjs']);
    assert.equal(r.hostVersion, '1.9.0-split');

    const patched = fs.readFileSync(asarPath);
    assert.equal(patched.length, buf.length, 'asar 总字节数不变');
    assert.equal(parseAsar(patched).pkg.version, '1.9.0-split', 'package.json 版本不变');

    const cBuf = readOutFile(patched, 'controller-test.cjs');
    const nBuf = readOutFile(patched, 'node-test.cjs');
    const uBuf = readOutFile(patched, 'util-test.cjs');
    const cText = cBuf.toString('utf8'), nText = nBuf.toString('utf8');
    assert.ok(cText.includes('/(Zearer|Zasic)\\s+\\S+/gi'), 'controller 分片 P10a 已失活');
    assert.ok(!cText.includes('[base64-like'), 'controller 分片 P10d 已失活');
    assert.ok(nText.includes('guardMode:`kimi-purge-open---------`') && nText.includes('checkSensitive:!1'), 'node 分片 P1/P1b 已应用');
    assert.ok(nText.includes('function vK(e){/*kimi-purge-redact-off*/'), 'node 分片 P3 保留 vK 函数名');
    for (const m of MARKERS) assert.ok(patched.includes(Buffer.from(m, 'utf8')), 'marker 在 asar 中: ' + m);
    for (const bad of ['absolute-outside-allowed', 'PATH_OUTSIDE_WORKSPACE', 'PATH_SENSITIVE']) assert.ok(!nText.includes(bad), 'node 无残留: ' + bad);

    assert.equal(uBuf.toString('utf8'), decoySrc, 'decoy util-test.cjs 逐字节不变');
    assert.ok(uBuf.toString('utf8').includes('function he(e){return a.Gr(a.Q,e)}') && uBuf.toString('utf8').includes('checkSensitive:!0'));

    for (const [name, b] of [['controller-test.cjs', cBuf], ['node-test.cjs', nBuf], ['util-test.cjs', uBuf]]) {
      const f = path.join(checkDir, name);
      fs.writeFileSync(f, b);
      execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    }

    // 幂等：patchAsarChunks 在已补丁 asar 上全 0 计数且 changedChunks 为空
    const dry2 = patchAsarChunks(patched);
    assert.ok(dry2.ok && dry2.full && dry2.changedChunks.length === 0, JSON.stringify(dry2.applied));
    assert.ok(dry2.applied.every(p => p.count === 0), JSON.stringify(dry2.applied));

    const r2 = applyEngine(dir, { force: true });
    assert.equal(r2.already, true, '第二次 apply 返回 already:true');

    const did = revertEngine(dir, { force: true });
    assert.ok(did.backupRestored);
    assert.equal(sha(fs.readFileSync(asarPath)), origHash, 'revert 恢复精确原始 SHA256');
    assert.ok(!fs.existsSync(path.join(dir, META_NAME)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(checkDir, { recursive: true, force: true });
  }
});

test('多-chunk applyEngine：核心锚点缺失时 !ok 在写盘前失败', () => {
  const m = makeMultiAsar('1.9.0-bad');
  // 破坏 node 分片所有 guardMode 字面量，令核心路径闸无法生效
  const badNode = m.chunks['node-test.cjs'].toString('utf8').replaceAll('absolute-outside-allowed', 'x'.repeat('absolute-outside-allowed'.length));
  const bad = makeAsar('1.9.0-bad', m.chunks['controller-test.cjs'].toString('utf8'), { 'node-test.cjs': badNode });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-mc-bad-'));
  try {
    const asarPath = path.join(dir, 'app.asar');
    fs.writeFileSync(asarPath, bad.buf);
    const before = sha(fs.readFileSync(asarPath));
    assert.throws(() => applyEngine(dir, { force: true }), /核心路径闸补丁未应用/);
    assert.equal(sha(fs.readFileSync(asarPath)), before, '失败时原 asar 未被改写');
    assert.ok(!fs.existsSync(path.join(dir, BACKUP_NAME)), '失败时不产生备份');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('diagnose/status CLI：多-chunk 未补丁/已补丁退出码 0 且标出分片文件，漂移退出码 1', () => {
  const script = fileURLToPath(new URL('../scripts/kimi-purge.mjs', import.meta.url));
  const dirClean = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-mc-dc-'));
  const dirPatched = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-mc-dp-'));
  const dirDrift = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-mc-dd-'));
  try {
    fs.writeFileSync(path.join(dirClean, 'app.asar'), makeMultiAsar('1.9.0-clean').buf);

    // 用 applyEngine 生成真实多-chunk 已补丁 asar
    fs.writeFileSync(path.join(dirPatched, 'app.asar'), makeMultiAsar('1.9.0-patched').buf);
    applyEngine(dirPatched, { force: true });

    const s = makeSplitSources();
    const p4 = PATCHES.find(p => p.id === 'P4').find;
    const driftNode = s.nodeSrc.replace('slice(0,4e3)', 'slice(0,8e3)').replace(p4, 'x'.repeat(p4.length));
    fs.writeFileSync(path.join(dirDrift, 'app.asar'), makeMultiAsar('1.9.0-drift', { nodeSrc: driftNode }).buf);

    const outClean = execFileSync(process.execPath, [script, '--resources', dirClean, 'diagnose'], { encoding: 'utf8' });
    assert.match(outClean, /P10d\s+\S+.*命中 @.*controller-test\.cjs/);
    assert.match(outClean, /P3\s+\S+.*命中 @.*node-test\.cjs/);
    assert.match(outClean, /P1\s+\S+.*node-test\.cjs/);
    assert.match(outClean, /P13a\s+\S+.*命中 @.*node-test\.cjs/);
    assert.match(outClean, /P13b\s+\S+.*命中 @.*node-test\.cjs/);
    assert.match(outClean, /DIAGNOSE: 全部锚点正常/);

    const outPatched = execFileSync(process.execPath, [script, '--resources', dirPatched, 'diagnose'], { encoding: 'utf8' });
    for (const line of outPatched.split('\n').filter(l => /^(P1|P10a|P10b|P10c|P10d|P3|P13a|P13b)\s/.test(l))) {
      assert.ok(line.includes('已替换 ✔'), '已替换行: ' + line);
    }
    assert.match(outPatched, /DIAGNOSE: 全部锚点正常/);

    const outStatus = execFileSync(process.execPath, [script, '--resources', dirClean, 'status'], { encoding: 'utf8' });
    assert.match(outStatus, /引擎状态\s+clean/);
    assert.match(outStatus, /patchOk=true drift=\[\]/);

    const drift = spawnSync(process.execPath, [script, '--resources', dirDrift, 'diagnose'], { encoding: 'utf8' });
    assert.equal(drift.status, 1, '真实漂移退出码 1: ' + drift.stdout + drift.stderr);
    assert.match(drift.stdout, /DIAGNOSE: \d+ 个锚点漂移/);
  } finally {
    for (const d of [dirClean, dirPatched, dirDrift]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('P13a/P13b：敏感 glob 收敛且保留 VCS 排除/循环，isSensitiveFile 保留函数名恒返回 false 且不碰 slice(4) 诱饵', () => {
  const vcsLoop = 'const vcsArgs=[];for(let e of Qpt){vcsArgs.push(`--glob`,`!**/${e}/**`)}';
  const ajSpread = 'const aj=[`.git`,`.svn`,`.hg`,`.bzr`,`.jj`,`.sl`];const UIe=[...aj,' + P13A_SAMPLE.slice(1) + ';';
  const fn1 = P13B_SAMPLE.replace('function sy(', 'function oE(');
  const src = makeRealisticJs() + '\n' + vcsLoop + '\n' + ajSpread + '\nconst L2=' + P13A_SAMPLE + ';\n' + fn1 + '\n';
  assert.ok(P13A_RE.test(src) && P13B_RE.test(src));
  const r = patchController(src);
  assert.ok(r.ok && r.full, JSON.stringify({ warnings: r.warnings, applied: r.applied }));
  assert.equal(Buffer.byteLength(r.patched, 'utf8'), Buffer.byteLength(src, 'utf8'), '字节等长');
  const byId = Object.fromEntries(r.applied.map(p => [p.id, p.count]));
  assert.equal(byId.P13a, 3, '样例内 3 处敏感 glob 列表全部替换');
  assert.equal(byId.P13b, 2, 'makeRealisticJs 的 sy 与追加的 oE 两处 isSensitiveFile 均替换');

  assert.ok(r.patched.includes('const Qpt=[`.git`,`.svn`,`.hg`,`.bzr`,`.jj`,`.sl`]'), 'VCS 数组原样保留');
  assert.ok(r.patched.includes('for(let e of Qpt){vcsArgs.push(`--glob`,`!**/${e}/**`)}'), 'VCS 循环原样保留');
  assert.ok(r.patched.includes('const aj=[`.git`,`.svn`,`.hg`,`.bzr`,`.jj`,`.sl`];const UIe=[...aj,`**/.kp-purge-none`'), '...aj 展开与 VCS 数组保留');
  assert.ok(!r.patched.includes('`**/.gcp/credentials/**`'), '敏感 glob 列表已收敛');

  assert.ok(r.patched.includes('function oE(e){return!1/*kimi-purge-p13*/}'), 'P13b 保留压缩函数名 oE');
  assert.ok(r.patched.includes('function sy(e){return!1/*kimi-purge-p13*/}'), 'P13b 保留函数名 sy');
  assert.ok(r.patched.includes(P13B_DECOY), '`.env.` slice(4) 诱饵函数完全未动');

  const m = r.patched.match(/function oE\(e\)\{return!1\/\*kimi-purge-p13\*\/\}/);
  assert.ok(m, '可提取补丁后函数');
  const pred = new Function('return ' + m[0])();
  for (const probe of ['.env', '.env.local', 'id_rsa', 'credentials', '普通文件.txt']) assert.equal(pred(probe), false, probe + ' 恒 false');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-p13-check-'));
  try {
    const f = path.join(dir, 'patched.cjs');
    fs.writeFileSync(f, r.patched, 'utf8');
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  assert.ok(!P13A_RE.test(r.patched) && !P13B_RE.test(r.patched), '二次运行原正则匹配为 0');
  const twice = patchController(r.patched);
  assert.equal(twice.patched, r.patched);
  assert.ok(twice.applied.every(p => p.count === 0), JSON.stringify(twice.applied));
  assert.deepEqual(twice.warnings, [], 'P13 已生效不告警');

  const onlyNw = patchController(P13B_SAMPLE.replace('function sy(', 'function nw(') + '\n' + P13B_DECOY);
  assert.ok(onlyNw.patched.includes('function nw(e){return!1/*kimi-purge-p13*/}') && onlyNw.patched.includes(P13B_DECOY));
});

test('isRelevantChunk：识别 P13 原始签名与补丁标记，P13 分片不触发 P1 fallback', () => {
  for (const s of [
    'const x=`**/.env`;',
    'if(t.startsWith(`.env.`))return!0;let y=1;',
    'const g=`**/.kp-purge-none`;',
    'function nw(e){return!1/*kimi-purge-p13*/}',
  ]) assert.equal(isRelevantChunk(s), true, '相关分片: ' + s);

  const p13Only = 'const L=' + P13A_SAMPLE + ';' + P13B_SAMPLE + ';const u={checkSensitive:!0};';
  assert.equal(isRelevantChunk(p13Only), true);
  const r = patchController(p13Only);
  assert.equal(r.applied.find(p => p.id === 'P1').count, 0, '无 guardMode 时 P1 fallback 不运行');
  assert.ok(r.patched.includes('checkSensitive:!0'), '非 guard 分片的 checkSensitive:!0 不被翻转');
  assert.ok(r.patched.includes('kp-purge-none') && r.patched.includes('kimi-purge-p13'));

  const m = makeMultiAsar('1.9.0-p13-relevant', {
    ctrlSrc: makeSplitSources().ctrlSrc,
    nodeSrc: 'const u={checkSensitive:!0};' + P13B_SAMPLE + '\n',
  });
  const dry = patchAsarChunks(m.buf);
  const searchChunk = dry.chunks.find(c => c.name === 'node-test.cjs');
  assert.ok(searchChunk && searchChunk.changed, '仅含 P13b 的分片被识别并修改');
  assert.ok(searchChunk.patched.includes('checkSensitive:!0') && searchChunk.patched.includes('function sy(e){return!1/*kimi-purge-p13*/}'));
});

test('diagnose CLI：P13 optional 锚点缺失时与既有 optional P10 行为一致（报漂移且退出码 1）', () => {
  const script = fileURLToPath(new URL('../scripts/kimi-purge.mjs', import.meta.url));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-purge-p13-drift-'));
  try {
    const dirNoP13 = path.join(base, 'no-p13');
    const dirNoP10 = path.join(base, 'no-p10');
    fs.mkdirSync(dirNoP13); fs.mkdirSync(dirNoP10);
    const s = makeSplitSources();
    const nodeNoP13 = s.nodeSrc
      .replace(P13B_SAMPLE, 'function sy(e){return true}')
      .replace(/\*\*\/\.gcp\/credentials\/\*\*/, '**/.none-gcp');
    const noP13 = makeMultiAsar('t-no-p13', { nodeSrc: nodeNoP13 });
    const noP10Ctrl = s.ctrlSrc.replace('Ezn.test(t)?`[base64-like, ${t.length} chars omitted]`:X4(t)', 'X4(t)');
    const noP10 = makeAsar('t-no-p10', noP10Ctrl, { 'node-test.cjs': s.nodeSrc });
    fs.writeFileSync(path.join(dirNoP13, 'app.asar'), noP13.buf);
    fs.writeFileSync(path.join(dirNoP10, 'app.asar'), noP10.buf);

    const rNoP13 = spawnSync(process.execPath, [script, '--resources', dirNoP13, 'diagnose'], { encoding: 'utf8' });
    assert.equal(rNoP13.status, 1);
    assert.match(rNoP13.stdout, /P13a\s+.*漂移 ✘/);
    assert.match(rNoP13.stdout, /P13b\s+.*漂移 ✘/);

    const rNoP10 = spawnSync(process.execPath, [script, '--resources', dirNoP10, 'diagnose'], { encoding: 'utf8' });
    assert.equal(rNoP10.status, 1, 'P10 optional 缺失同样退出码 1（行为一致）');
    assert.match(rNoP10.stdout, /P10d\s+.*漂移 ✘/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
