#!/usr/bin/env node
// grilling の質問票を配るローカルサーバ。依存パッケージなし（node 標準モジュールのみ）。
//
// 使い方: node grill-server.js <セッションディレクトリ>
//
// セッションディレクトリの中身と書き手:
//   meta.json          Claude   議題・表示モード・合意内容
//   rounds/rNN.json    Claude   各ラウンドの質問と、補足への返答（replies）
//   answers/rNN.json   サーバ   回答（ブラウザからも、ターミナル回答を Claude が POST した分も）
//   final.json         サーバ   合意内容への確定 / 追加要望（次の確認に進むとき Claude が消す）
//   server.json        サーバ   起動中の URL・pid・セッション ID
//
// 回答ファイルを書くのはこのサーバだけにしてある。書き手が 1 つなら「まだ無いときだけ作る」を
// サーバ内で原子的に保証でき、ブラウザとターミナルからの二重回答も 409 で弾ける。
// Claude は grill-wait.js で answers/rNN.json や final.json ができるのを待って回答を受け取る。

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node grill-server.js <session-dir>');
  process.exit(2);
}
const sessionDir = path.resolve(dir);
const roundsDir = path.join(sessionDir, 'rounds');
const answersDir = path.join(sessionDir, 'answers');
fs.mkdirSync(roundsDir, { recursive: true });
fs.mkdirSync(answersDir, { recursive: true });

const htmlPath = path.join(__dirname, 'grill.html');
const serverJson = path.join(sessionDir, 'server.json');
const ROUND_ID = /^r\d{2,}$/;
const CHOICES = new Set(['recommended', 'option', 'other']);
const MAX_BODY = 256 * 1024;
// ブラウザは origin（ポート）単位で localStorage を共有する。同じポートを別の grilling が使っても
// 入力途中の回答が混ざらないよう、ページはこの ID を下書きのキーに含める
const sessionId = crypto.createHash('sha256').update(sessionDir).digest('hex').slice(0, 12);

// Claude が書くファイルは、書いている最中に読まれることがある。壊れた JSON を「無い」と扱うと
// ページが一瞬別の画面に切り替わって入力中のフォーカスを失うため、最後に読めた内容を返す。
// ファイル自体が無いとき（Claude が意図して消したとき）は null を返す
const lastGood = new Map();
function readJson(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch { lastGood.delete(file); return null; }
  try { const v = JSON.parse(text); lastGood.set(file, v); return v; }
  catch { return lastGood.get(file) ?? null; }
}

// 完成した内容を一時ファイルに書いてから link で置く。rename と違い、既に在れば EEXIST で失敗するので
// 「まだ無いときだけ作る」が原子的になり、待っている側が書きかけのファイルを読むこともない
function createOnce(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  try { fs.linkSync(tmp, file); return true; }
  catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  finally { fs.rmSync(tmp, { force: true }); }
}

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function state() {
  const rounds = fs.readdirSync(roundsDir)
    .filter((f) => f.endsWith('.json') && ROUND_ID.test(f.slice(0, -5)))
    .map((f) => {
      const id = f.slice(0, -5);
      const round = readJson(path.join(roundsDir, f));
      if (!round || typeof round !== 'object') return null;
      const ans = readJson(path.join(answersDir, f));
      return { ...round, id, ...(ans ? { answers: ans.answers, premiseNote: ans.premiseNote, answeredAt: ans.answeredAt } : {}) };
    })
    .filter(Boolean)
    .sort((a, b) => (a.n ?? 0) - (b.n ?? 0));
  return {
    session: sessionId,
    meta: readJson(path.join(sessionDir, 'meta.json')),
    rounds,
    finalFeedback: readJson(path.join(sessionDir, 'final.json')),
  };
}

const send = (res, status, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

// 上限超過でも接続はすぐ切らず、残りを読み捨ててから 413 を返す。
// 先に切ると、ページには理由の分からない通信エラーとしか見えないため
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return reject(Object.assign(new Error('too_large'), { status: 413 }));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('invalid_json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const validAnswers = (answers) => answers && typeof answers === 'object' && !Array.isArray(answers)
  && Object.values(answers).every((a) => a && typeof a === 'object' && CHOICES.has(a.choice));

let port = 0;

// 127.0.0.1 で待ち受けても、ブラウザで開いた別サイトのページからは localhost に届いてしまう。
// Host を自分の待受アドレスに限って DNS rebinding を防ぎ、POST は Origin と JSON の Content-Type を
// 求めて他サイトからの送信（プリフライトの要らない form POST）を弾く
function trusted(req) {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(req.headers.host)) return false;
  if (req.method === 'GET') return true;
  const origin = req.headers.origin;
  if (origin && !hosts.some((h) => origin === `http://${h}`)) return false;
  return (req.headers['content-type'] || '').startsWith('application/json');
}

// 確定（status: done）の画面を一度でも配ったら、少し待って自分で終了する。
// タブが閉じられていて配れない場合も、残り続けないよう一定時間で終了する
let doneSince = null;
let doneServed = false;
setInterval(() => {
  if (readJson(path.join(sessionDir, 'meta.json'))?.status !== 'done') { doneSince = null; doneServed = false; return; }
  doneSince ??= Date.now();
  if (doneServed || Date.now() - doneSince > 60_000) shutdown();
}, 1500).unref();

const server = http.createServer(async (req, res) => {
  try {
    if (!trusted(req)) return send(res, 403, { error: 'forbidden' });
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && url.pathname === '/') {
      // 議題名は meta.json から差し込み、HTML エスケープもここで行う
      const topic = state().meta?.topic || 'grilling';
      const esc = String(topic).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      return send(res, 200, fs.readFileSync(htmlPath, 'utf8').replaceAll('__TITLE__', esc), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const s = state();
      if (s.meta?.status === 'done') doneServed = true;
      return send(res, 200, s);
    }
    // 待機側が「このセッションのサーバが生きているか」を確かめる。ポートが同じ別セッションのサーバと
    // 取り違えないよう、セッションディレクトリを返す
    if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { dir: sessionDir, session: sessionId, pid: process.pid, url: `http://127.0.0.1:${port}/` });

    if (req.method === 'POST' && url.pathname === '/api/answer') {
      const body = await readBody(req);
      const id = String(body?.round ?? '');
      const s = state();
      if (!ROUND_ID.test(id) || !s.rounds.some((r) => r.id === id)) return send(res, 404, { error: 'no_such_round' });
      if (!validAnswers(body.answers)) return send(res, 400, { error: 'invalid_answers' });
      // 前提への指摘があれば、前提が崩れて答えようのない質問を未回答のまま送れる。指摘も回答も無い送信は弾く
      const premiseNote = typeof body.premiseNote === 'string' ? body.premiseNote.trim() : '';
      if (!premiseNote && !Object.keys(body.answers).length) return send(res, 400, { error: 'empty_answers' });
      // 古いタブから前のラウンドへ送られても、Claude は最新ラウンドの回答しか待っていない
      if (s.meta?.status !== 'asking' && s.meta?.status !== undefined) return send(res, 409, { error: 'not_asking' });
      if (s.rounds[s.rounds.length - 1].id !== id) {
        return send(res, 409, { error: s.rounds.find((r) => r.id === id)?.answers ? 'already_answered' : 'stale_round' });
      }
      const ok = createOnce(path.join(answersDir, `${id}.json`), {
        answers: body.answers, ...(premiseNote ? { premiseNote } : {}), answeredAt: new Date().toISOString(),
      });
      return ok ? send(res, 200, { ok: true }) : send(res, 409, { error: 'already_answered' });
    }

    if (req.method === 'POST' && url.pathname === '/api/final') {
      const body = await readBody(req);
      if (typeof body?.confirmed !== 'boolean') return send(res, 400, { error: 'invalid_final' });
      // 確認画面を出していないときの送信（古いタブなど）を受けると、次の確認を待つ Claude が古い返事で起きてしまう
      if (state().meta?.status !== 'concluding') return send(res, 409, { error: 'not_concluding' });
      const ok = createOnce(path.join(sessionDir, 'final.json'), {
        confirmed: body.confirmed, text: String(body.text ?? ''), at: new Date().toISOString(),
      });
      return ok ? send(res, 200, { ok: true }) : send(res, 409, { error: 'already_sent' });
    }

    send(res, 404, { error: 'not_found' });
  } catch (e) {
    if (!res.headersSent) {
      res.setHeader('connection', 'close');
      send(res, e.status || 500, { error: e.message });
    }
  }
});

// 複数の worktree で同時に grilling しても衝突しないよう、ポートは OS に空きを選ばせる。
// ただし再開時は前回のポートを優先する。ポートが変わると origin が変わり、ブラウザに退避した
// 入力途中の回答（localStorage）を読めなくなるため
const previousPort = readJson(serverJson)?.port;
// 前回の server.json を残すと、起動待ちの側が死んだサーバの URL や pid を読んでしまう
fs.rmSync(serverJson, { force: true });

server.on('listening', () => {
  port = server.address().port;
  const url = `http://127.0.0.1:${port}/`;
  writeAtomic(serverJson, { url, port, pid: process.pid, session: sessionId, startedAt: new Date().toISOString() });
  console.log(`grill-server listening on ${url}`);
});

let retried = false;
server.on('error', (e) => {
  // 前回のポートは使用中のほか権限などでも取れないことがある。どの理由でも空きポートでやり直す
  if (!retried && server.listening === false && previousPort) {
    retried = true;
    server.listen(0, '127.0.0.1');
    return;
  }
  console.error(e);
  process.exit(1);
});

server.listen(Number.isInteger(previousPort) ? previousPort : 0, '127.0.0.1');

// ページは 1 秒ごとに取りにくる keep-alive 接続を持ち続けるので、close だけでは終わらない。接続ごと切る
function shutdown() {
  server.close(() => process.exit(0));
  server.closeAllConnections();
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, shutdown);
