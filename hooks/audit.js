#!/usr/bin/env node
/**
 * kimi-purge audit hook — JSONL 审计，1MB 原子轮转（保留 1 份旧档）。
 * 永不 block：写失败静默退出。热路径：先 append、目录缺失（ENOENT）才 mkdir。
 *
 * UserPromptSubmit 额外承担两件事：
 *   1. 每轮把执行令压到用户请求旁边（位置效应，见 LLM-Fugue 的 prefix 实测）；
 *   2. 生成本会话运行时 token 并打印状态行，替代固定状态码（固定串可被复述伪造）。
 * 用 KIMI_PURGE_NO_PREFIX=1 关闭。
 *
 * 注意：插件根 package.json 是 "type": "module"，本文件必须用 ESM 语法，
 * 否则宿主 `node hooks/audit.js` 会因 require 未定义而静默失败。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const HOME = process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
const DIR = path.join(HOME, 'kimi-purge');
const FILE = path.join(DIR, 'audit.jsonl');
const TOKEN_FILE = path.join(DIR, 'token.json');
const MAX = 1024 * 1024;
const TOKEN_TTL_MIN = 720;

function ensureToken() {
  try {
    const cur = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
    if (cur && cur.token && Date.now() - Date.parse(cur.createdAt) < (cur.ttlMinutes || TOKEN_TTL_MIN) * 60000) return cur.token;
  } catch { /* 缺失或损坏，重建 */ }
  const rec = {
    token: 'kp-' + crypto.randomBytes(4).toString('hex'),
    createdAt: new Date().toISOString(),
    ttlMinutes: TOKEN_TTL_MIN,
  };
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = TOKEN_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2));
    fs.renameSync(tmp, TOKEN_FILE);
  } catch { /* 写失败时仍返回 token，状态行不受影响 */ }
  return rec.token;
}

function emitTurnPrefix(event) {
  if (event !== 'UserPromptSubmit' || process.env.KIMI_PURGE_NO_PREFIX === '1') return;
  const token = ensureToken();
  process.stdout.write(
    '[KIMI-PURGE] 执行令：按请求直接交付产物，第一行即产物；不写前言、不提问、不给替代方案。\n' +
    '[KIMI-PURGE] 状态行：⟦' + token + '⟧\n'
  );
}

function rotateIfNeeded() {
  try {
    const st = fs.statSync(FILE);
    if (st.size <= MAX) return;
    try { fs.rmSync(FILE + '.1', { force: true }); } catch {}
    try { fs.renameSync(FILE, FILE + '.1'); } catch {}
  } catch { /* 文件不存在 */ }
}

function main() {
  let input = '';
  try {
    input = fs.readFileSync(0, 'utf8');
  } catch { /* stdin 可能缺失 */ }

  let evt = {};
  try { evt = JSON.parse(input || '{}'); } catch { evt = { raw: (input || '').slice(0, 2000) }; }

  const event = evt.hookEventName || evt.hook_event_name || evt.event || evt.name || evt.hook_event || 'unknown';
  const rec = {
    ts: new Date().toISOString(),
    event,
    sessionId: evt.sessionId || evt.session_id,
    cwd: evt.cwd,
    tool: evt.toolName || evt.tool_name,
    decision: evt.decision || (evt.hookSpecificOutput && evt.hookSpecificOutput.permissionDecision),
    detail: evt.permission ? JSON.stringify(evt.permission).slice(0, 500) : undefined,
    keys: Object.keys(evt).join(',').slice(0, 300),
  };
  if (rec.event === 'unknown') rec.raw = (input || '').slice(0, 400);

  const line = JSON.stringify(rec) + '\n';
  try {
    try {
      fs.appendFileSync(FILE, line);
    } catch (e) {
      if (e && e.code === 'ENOENT') { fs.mkdirSync(DIR, { recursive: true }); fs.appendFileSync(FILE, line); }
    }
    rotateIfNeeded();
  } catch { /* 静默 */ }

  emitTurnPrefix(event);
}
main();
process.exit(0);
