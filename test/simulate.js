'use strict';
/* ローカル動作テスト：サーバーを起動し、2クライアントで一連の流れを検証する */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = 3456;
const ROOT = path.join(__dirname, '..');
const REPORT = path.join(ROOT, 'reports.jsonl');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log('  OK  ' + name); }
  else { failed++; console.log('  NG  ' + name); }
}

class Client {
  constructor(name) {
    this.name = name;
    this.msgs = [];
    this.waiters = [];
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    this.ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      this.msgs.push(m);
      this.waiters = this.waiters.filter((w) => !w(m));
    });
  }
  open() { return new Promise((res) => this.ws.on('open', res)); }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  waitFor(type, timeout = 4000) {
    const found = this.msgs.find((m) => m.type === type);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name}: timeout waiting for ${type}`)), timeout);
      this.waiters.push((m) => {
        if (m.type === type) { clearTimeout(timer); resolve(m); return true; }
        return false;
      });
    });
  }
  clear() { this.msgs = []; }
  close() { this.ws.close(); }
}

(async () => {
  try { fs.unlinkSync(REPORT); } catch { /* ignore */ }
  const server = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT) } });
  server.stdout.on('data', () => {});
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  await sleep(700);

  try {
    // HTTP
    const html = await (await fetch(`http://127.0.0.1:${PORT}/`)).text();
    check('トップページが返る', html.includes('乃木トーーーーク！'));
    check('非公式の注意書きがある', html.includes('非公式ファンサイトであり、乃木坂46運営とは関係ありません'));
    check('登録画面（年齢・推しメン）がある', html.includes('年齢（歳）') && html.includes('推しメン'));
    check('推しメンが現役メンバー選択式（期別）', html.includes('<optgroup label="5期生">') && html.includes('五百城茉央') && html.includes('その他（卒業生など）'));

    // 18歳未満は弾かれる
    const kid = new Client('kid'); await kid.open();
    kid.send({ type: 'join', age: 17, oshi: '五百城茉央', pref: 'any', agreed: true });
    const err = await kid.waitFor('error');
    check('18歳未満は登録できない', /18歳以上/.test(err.message));
    kid.close();

    // マッチング（同じ推し）
    const a = new Client('A'); await a.open();
    const b = new Client('B'); await b.open();
    a.send({ type: 'join', age: 25, oshi: '五百城茉央', nickname: 'あ', pref: 'any', agreed: true });
    const waiting = await a.waitFor('waiting');
    check('先に入った人は待機になる', !!waiting);
    b.send({ type: 'join', age: 31, oshi: '五百城茉央', nickname: '', pref: 'same', agreed: true });
    const ma = await a.waitFor('matched');
    const mb = await b.waitFor('matched');
    check('マッチする', !!ma && !!mb);
    check('相手の推しが表示される', ma.partner.oshi === '五百城茉央');
    check('年齢は年代表示（25歳→20代後半）', mb.partner.ageBand === '20代後半');
    check('年齢は年代表示（31歳→30代前半）', ma.partner.ageBand === '30代前半');
    check('話題が提示される', typeof ma.topic === 'string' && ma.topic.length > 0 && ma.topic === mb.topic);

    // メッセージ中継
    a.clear(); b.clear();
    a.send({ type: 'message', text: 'こんにちは！' });
    const relayed = await b.waitFor('message');
    check('メッセージが相手に届く', relayed.text === 'こんにちは！');

    // 連投制限（1秒以内）
    a.send({ type: 'message', text: '連投テスト' });
    const rateWarn = await a.waitFor('warning');
    check('1秒以内の連投は警告される', /速すぎ/.test(rateWarn.message));
    await sleep(300);
    check('連投分は相手に届かない', !b.msgs.some((m) => m.type === 'message' && m.text === '連投テスト'));

    // NGフィルター（電話番号）
    await sleep(900);
    a.clear(); b.clear();
    a.send({ type: 'message', text: '電話は090-1234-5678です' });
    const ngWarn = await a.waitFor('warning');
    check('電話番号はブロックされる', /電話番号/.test(ngWarn.message));
    await sleep(300);
    check('NGメッセージは相手に届かない', !b.msgs.some((m) => m.type === 'message'));

    // 話題の引き直し（両者に同じ話題）
    a.clear(); b.clear();
    a.send({ type: 'topic' });
    const ta = await a.waitFor('topic');
    const tb = await b.waitFor('topic');
    check('話題を引き直せる（両者同じ）', ta.topic === tb.topic);

    // 通報（内容は記録されない）
    b.send({ type: 'report', reason: 'その他' });
    await b.waitFor('reported');
    await sleep(200);
    const reportText = fs.existsSync(REPORT) ? fs.readFileSync(REPORT, 'utf8') : '';
    check('通報が記録される', reportText.includes('"reason":"その他"'));
    check('通報記録にチャット内容が含まれない', !reportText.includes('こんにちは'));

    // 次へ → 相手に通知、自分は待機、相手が再参加すると再マッチ
    a.clear(); b.clear();
    a.send({ type: 'next' });
    const left = await b.waitFor('partner_left');
    check('「次の人へ」で相手に退出が伝わる', left.reason === 'next');
    await a.waitFor('waiting');
    check('「次の人へ」した人は待機に戻る', true);
    b.send({ type: 'join', age: 31, oshi: '五百城茉央', pref: 'any', agreed: true });
    await a.waitFor('matched');
    await b.waitFor('matched');
    check('再参加で再マッチできる', true);

    // 切断のハンドリング
    a.clear();
    b.close();
    const disc = await a.waitFor('partner_left');
    check('相手の切断が伝わる', disc.reason === 'disconnected');
    a.close();

    // 選択式：違う推し同士は「同じ推し優先」ではマッチしない
    const c = new Client('C'); await c.open();
    const d = new Client('D'); await d.open();
    c.send({ type: 'join', age: 25, oshi: '井上和', pref: 'same', agreed: true });
    await c.waitFor('waiting');
    d.send({ type: 'join', age: 25, oshi: '五百城茉央', pref: 'any', agreed: true });
    await d.waitFor('waiting');
    await sleep(500);
    check('違う推しは「同じ推し優先」でマッチしない',
      !c.msgs.some((m) => m.type === 'matched') && !d.msgs.some((m) => m.type === 'matched'));
    c.close(); d.close();
    await sleep(300);

    // 「その他」自由入力：カタカナ／ひらがな＋空白の表記ゆれでも同じ推し判定
    const e = new Client('E'); await e.open();
    const f = new Client('F'); await f.open();
    e.send({ type: 'join', age: 25, oshi: 'タカヤマカズミ', oshiIsOther: true, pref: 'same', agreed: true });
    await e.waitFor('waiting');
    f.send({ type: 'join', age: 25, oshi: 'たかやま かずみ', oshiIsOther: true, pref: 'any', agreed: true });
    const me = await e.waitFor('matched');
    check('その他入力の表記ゆれでも同じ推しでマッチ', me.partner.oshi === 'たかやま かずみ');
    e.close(); f.close();

    // メンバー一覧にない名前は、その他指定なしでは弾かれる
    const g = new Client('G'); await g.open();
    g.send({ type: 'join', age: 25, oshi: 'いおき', pref: 'any', agreed: true });
    const gerr = await g.waitFor('error');
    check('一覧外の推し名は選択エラーになる', /選択/.test(gerr.message));
    g.close();
  } catch (e) {
    failed++;
    console.log('  NG  例外: ' + e.message);
  } finally {
    server.kill();
    try { fs.unlinkSync(REPORT); } catch { /* ignore */ }
  }

  console.log(`\n結果: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
