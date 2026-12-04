#!/usr/bin/env node
// grill-server.js の起動と回答を待つための補助コマンド。依存パッケージなし。
//
//   node grill-wait.js ready <セッションディレクトリ>
//     このセッションのサーバが応答するまで待ち（最大 15 秒）、`url=<URL> pid=<PID>` を出す。
//     来なければ `not-ready` を出して終了コード 1。
//
//   node grill-wait.js answer <セッションディレクトリ> <rNN|final>
//     answers/rNN.json（final なら final.json）ができるまで待ち、`answered: <パス>` を出す。
//     サーバが応答しなくなったら `server-stopped` を出す。Claude Code の run_in_background で動かし、
//     終了の通知で回答を受け取る想定。
//
// 待機をシェルの sleep ループでなく node で書くのは、生存確認を PID でなく HTTP の応答で行うため。
// PID は再利用されうるうえ、同じポートに別セッションのサーバが立っていることもあるので、
// /api/health が返すセッションディレクトリが一致することまで確かめる。

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const [cmd, dirArg, target] = process.argv.slice(2);
if (!cmd || !dirArg || (cmd === 'answer' && !target)) {
  console.error('usage: node grill-wait.js ready <session-dir>\n       node grill-wait.js answer <session-dir> <rNN|final>');
  process.exit(2);
}
const sessionDir = path.resolve(dirArg);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const readServer = () => {
  try { return JSON.parse(fs.readFileSync(path.join(sessionDir, 'server.json'), 'utf8')); } catch { return null; }
};

// 応答したサーバ自身の url と pid を返す。server.json は起動直後に前回の内容が残っていることがあり、
// 同じポートで立ち直ったサーバに古い pid を結び付けてしまうため、値はサーバの応答から取る
async function alive(info) {
  if (!info?.url) return null;
  try {
    const res = await fetch(new URL('api/health', info.url), { signal: AbortSignal.timeout(3000) });
    const h = res.ok ? await res.json() : null;
    return h?.dir === sessionDir ? h : null;
  } catch { return null; }
}

async function ready() {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const h = await alive(readServer());
    if (h) { console.log(`url=${h.url} pid=${h.pid}`); return 0; }
    await delay(200);
  }
  console.log('not-ready');
  return 1;
}

async function answer() {
  if (target !== 'final' && !/^r\d{2,}$/.test(target)) { console.error(`invalid target: ${target}`); return 2; }
  const file = target === 'final' ? path.join(sessionDir, 'final.json') : path.join(sessionDir, 'answers', `${target}.json`);
  let failures = 0;
  for (;;) {
    if (fs.existsSync(file)) { console.log(`answered: ${file}`); return 0; }
    // サーバの再起動中など一瞬の不通で待機を打ち切らないよう、続けて失敗したときだけ止まったと判断する。
    // server.json は毎回読み直し、立て直されたサーバ（ポートが変わっていても）を追う
    failures = (await alive(readServer())) ? 0 : failures + 1;
    if (failures >= 5) { console.log('server-stopped'); return 0; }
    await delay(1000);
  }
}

(cmd === 'ready' ? ready() : cmd === 'answer' ? answer() : Promise.resolve(2)).then((code) => process.exit(code));
