'use strict';
/*
 * 乃木坂46ファン同士の匿名ランダムトーク（非公式）
 * - テキストのみ / アカウント不要 / チャット内容はサーバーに保存・記録しない
 * - 通報は「日時・理由・セッションID」だけを reports.jsonl に記録する
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const REPORT_FILE = path.join(__dirname, 'reports.jsonl');

const MAX_MSG_LEN = 500;
const MIN_MSG_INTERVAL_MS = 1000; // 1秒に1通まで
const MAX_NICK_LEN = 20;
const MAX_OSHI_LEN = 30;

// 現役メンバー（2026年12月時点・33名）。卒業等があったらここを更新する。
// 伊藤理々杏は2026年12月18日に卒業セレモニー・年内卒業予定（12月12日時点では現役）。
const MEMBERS = [
  // 3期生
  '伊藤理々杏', '岩本蓮加',
  // 4期生
  '遠藤さくら', '賀喜遥香', '金川紗耶', '黒見明香', '柴田柚菜',
  '田村真佑', '筒井あやめ', '林瑠奈', '弓木奈於',
  // 5期生
  '五百城茉央', '池田瑛紗', '一ノ瀬美空', '井上和', '岡本姫奈', '小川彩',
  '奥田いろは', '川﨑桜', '菅原咲月', '冨里奈央', '中西アルノ',
  // 6期生
  '愛宕心響', '大越ひなの', '小津玲奈', '海邉朱莉', '川端晃菜', '鈴木佑捺',
  '瀬戸口心月', '長嶋凛桜', '増田三莉音', '森平麗心', '矢田萌華',
];
const MEMBER_SET = new Set(MEMBERS);

const TOPICS = [
  '推しメンの好きなところを3つ挙げるなら？',
  '一番好きな楽曲と、その理由は？',
  'ライブで一番印象に残っている瞬間は？',
  'ミーグリで推しに伝えたいことは？',
  '乃木坂を好きになったきっかけは？',
  '好きなMVはどれ？ どのシーンが好き？',
  '推しの好きな衣装は？',
  'カラオケでよく歌う乃木坂の曲は？',
  '乃木坂工事中で好きな企画は？',
  '行ってみたい聖地・ロケ地はある？',
  '推しの好きな髪型・ビジュアルの時期は？',
  'ライブで聴きたいレア曲は？',
  '好きなカップリング曲・ユニット曲は？',
  '推しメンの尊いエピソードを教えて',
  '乃木坂の曲で泣いたことはある？',
  '好きな歌詞の一節は？',
  '現地参戦したライブで一番良かったのは？',
  '推しの写真集・雑誌で好きなものは？',
  '乃木坂を布教するとき、最初に聴かせる曲は？',
  '好きなフォーメーション・ダンスの見どころは？',
  '推しの好きなセリフ・名言は？',
  'いつか行ってみたい会場は？',
  '好きなシングルのジャケット写真は？',
  '乃木坂のバラエティで笑った回は？',
  '推しにやってほしいお仕事は？',
  '好きなアンダー曲は？',
  'ライブのグッズで一番お気に入りは？',
  '乃木坂の曲を聴くのはどんなとき？',
  '推しの好きなパフォーマンス（歌・ダンス・表情）は？',
  '次のライブ、どんなセトリを期待してる？',
];

// NGワード・個人情報パターン（送信をブロックして本人にだけ警告）
const NG_PATTERNS = [
  { re: /0[5789]0[- ]?\d{4}[- ]?\d{4}/, label: '電話番号' },
  { re: /[\w.+-]+@[\w-]+\.[\w.]+/, label: 'メールアドレス' },
  { re: /https?:\/\/|www\./i, label: 'URL' },
  { re: /line\s*(id|交換|教えて|きいて|聞いて)/i, label: '連絡先の交換' },
  { re: /(連絡先|住所|本名|学校名|勤務先)(は|を)?(教えて|交換)/, label: '個人情報' },
  { re: /死ね|殺す|消えろ|クズ|ブス|デブ/, label: '誹謗中傷' },
];

function findNg(text) {
  for (const p of NG_PATTERNS) {
    if (p.re.test(text)) return p.label;
  }
  return null;
}

function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

// 「その他（卒業生など）」の自由入力用：空白除去・小文字化・カタカナ→ひらがなで表記ゆれを吸収
function normalizeOshi(s) {
  return s.replace(/[\s　]/g, '').toLowerCase()
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

// 年齢はそのまま出さず年代表示にする（正確な年齢はサーバーに保持しない）
function ageBand(age) {
  if (age < 20) return '10代後半';
  const decade = Math.floor(age / 10) * 10;
  return `${decade}代${age % 10 < 5 ? '前半' : '後半'}`;
}

// ---- 静的ファイル配信 ----
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not Found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

// ---- マッチング ----
const clients = new Map(); // id -> client
let queue = []; // 待機中の client

function send(client, obj) {
  if (client.ws.readyState === client.ws.OPEN) {
    client.ws.send(JSON.stringify(obj));
  }
}

function compatible(a, b) {
  if (a.blocked.has(b.id) || b.blocked.has(a.id)) return false;
  const sameOshi = a.oshiKey && b.oshiKey && a.oshiKey === b.oshiKey;
  // どちらかが「同じ推し優先」で推しが違う場合は組まない
  if (a.pref === 'same' && a.oshi && !sameOshi) return false;
  if (b.pref === 'same' && b.oshi && !sameOshi) return false;
  return true;
}

function tryMatch(client) {
  // 候補: 互換性があり、直前の相手でない人を優先
  const candidates = queue.filter((c) => c !== client && c.state === 'waiting' && compatible(client, c));
  if (candidates.length === 0) return false;
  const partner = candidates.find((c) => c.id !== client.lastPartnerId) || candidates[0];

  queue = queue.filter((c) => c !== client && c !== partner);
  client.state = 'chatting'; partner.state = 'chatting';
  client.partnerId = partner.id; partner.partnerId = client.id;
  client.lastPartnerId = partner.id; partner.lastPartnerId = client.id;

  const topic = TOPICS[Math.floor(Math.random() * TOPICS.length)];
  send(client, { type: 'matched', partner: { nickname: partner.nickname, oshi: partner.oshi, ageBand: partner.ageBand }, topic });
  send(partner, { type: 'matched', partner: { nickname: client.nickname, oshi: client.oshi, ageBand: client.ageBand }, topic });
  return true;
}

function joinQueue(client) {
  client.state = 'waiting';
  client.partnerId = null;
  if (!queue.includes(client)) queue.push(client);
  if (!tryMatch(client)) {
    send(client, { type: 'waiting' });
  }
}

function leaveQueue(client) {
  queue = queue.filter((c) => c !== client);
  if (client.state === 'waiting') client.state = 'idle';
}

// 相手との接続を切り、相手に知らせる（相手は待機画面に戻る）
function unpair(client, reason) {
  const partner = client.partnerId ? clients.get(client.partnerId) : null;
  client.partnerId = null;
  if (client.state === 'chatting') client.state = 'idle';
  if (partner) {
    partner.partnerId = null;
    if (partner.state === 'chatting') partner.state = 'idle';
    send(partner, { type: 'partner_left', reason: reason || 'left' });
  }
  return partner;
}

const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

wss.on('connection', (ws) => {
  const client = {
    id: crypto.randomUUID(),
    ws,
    state: 'idle',
    nickname: '',
    oshi: '', // 表示用（メンバー名 or その他の自由入力）
    oshiKey: '', // 同じ推し判定用キー
    ageBand: '',
    pref: 'any',
    partnerId: null,
    lastPartnerId: null,
    blocked: new Set(),
    lastMsgAt: 0,
    alive: true,
  };
  clients.set(client.id, client);
  send(client, { type: 'hello', online: clients.size });

  ws.on('pong', () => { client.alive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'join': {
        // 登録画面：年齢（18歳以上）と推しメン、ルール同意が必須
        if (msg.agreed !== true) {
          send(client, { type: 'error', message: 'ルールへの同意が必要です。' });
          return;
        }
        const age = Number(msg.age);
        if (!Number.isInteger(age) || age < 18 || age > 99) {
          send(client, { type: 'error', message: 'このサービスは18歳以上の方のみ利用できます。年齢を正しく入力してください。' });
          return;
        }
        // 推しメンは現役メンバーからの選択式。「その他」の場合だけ自由入力を受け付ける
        const oshiRaw = cleanText(msg.oshi, MAX_OSHI_LEN);
        let oshi = '';
        let oshiKey = '';
        if (MEMBER_SET.has(oshiRaw)) {
          oshi = oshiRaw;
          oshiKey = 'm:' + oshiRaw;
        } else if (msg.oshiIsOther === true && oshiRaw) {
          oshi = oshiRaw;
          oshiKey = 'o:' + normalizeOshi(oshiRaw);
        } else {
          send(client, { type: 'error', message: '推しメンを選択してください。' });
          return;
        }
        if (client.state === 'chatting') unpair(client, 'left');
        client.nickname = cleanText(msg.nickname, MAX_NICK_LEN);
        client.oshi = oshi;
        client.oshiKey = oshiKey;
        client.ageBand = ageBand(age); // 正確な年齢は保持しない
        client.pref = msg.pref === 'same' ? 'same' : 'any';
        joinQueue(client);
        break;
      }
      case 'cancel_wait': {
        leaveQueue(client);
        send(client, { type: 'idle' });
        break;
      }
      case 'message': {
        if (client.state !== 'chatting' || !client.partnerId) return;
        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        if (!text) return;
        if (text.length > MAX_MSG_LEN) {
          send(client, { type: 'warning', message: `メッセージは${MAX_MSG_LEN}文字までです。` });
          return;
        }
        const now = Date.now();
        if (now - client.lastMsgAt < MIN_MSG_INTERVAL_MS) {
          send(client, { type: 'warning', message: '送信が速すぎます。少し待ってから送ってください。' });
          return;
        }
        const ng = findNg(text);
        if (ng) {
          send(client, { type: 'warning', message: `${ng}を含む内容は送れません。ルールを確認してください。` });
          return;
        }
        client.lastMsgAt = now;
        const partner = clients.get(client.partnerId);
        if (partner) send(partner, { type: 'message', text });
        break;
      }
      case 'topic': {
        if (client.state !== 'chatting' || !client.partnerId) return;
        const topic = TOPICS[Math.floor(Math.random() * TOPICS.length)];
        send(client, { type: 'topic', topic });
        const partner = clients.get(client.partnerId);
        if (partner) send(partner, { type: 'topic', topic });
        break;
      }
      case 'next': {
        // 次の人へ：自分はそのまま待機列へ、相手は待機画面へ
        unpair(client, 'next');
        joinQueue(client);
        break;
      }
      case 'block': {
        if (client.partnerId) client.blocked.add(client.partnerId);
        unpair(client, 'left');
        joinQueue(client);
        break;
      }
      case 'report': {
        const reason = cleanText(msg.reason, 100) || '未指定';
        const record = {
          at: new Date().toISOString(),
          reason,
          reporter: client.id,
          reported: client.partnerId || null,
        };
        // チャット内容は記録しない。日時・理由・セッションIDのみ。
        fs.appendFile(REPORT_FILE, JSON.stringify(record) + '\n', () => {});
        send(client, { type: 'reported' });
        break;
      }
      case 'leave': {
        leaveQueue(client);
        unpair(client, 'left');
        send(client, { type: 'idle' });
        break;
      }
      default:
        break;
    }
  });

  ws.on('close', () => {
    leaveQueue(client);
    unpair(client, 'disconnected');
    clients.delete(client.id);
  });
  ws.on('error', () => {});
});

// 死んだ接続の掃除
setInterval(() => {
  for (const client of clients.values()) {
    if (!client.alive) { client.ws.terminate(); continue; }
    client.alive = false;
    try { client.ws.ping(); } catch { /* ignore */ }
  }
}, 30000).unref();

server.listen(PORT, () => {
  console.log(`nogizaka-random-talk listening on port ${PORT}`);
});
