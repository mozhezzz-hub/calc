// 端到端测试台：两个 jsdom 实例 = 两部手机，共享一个内存 MQTT broker
// 真实加载 index.html 并驱动 UI
process.on('unhandledRejection', e => console.log('!! UNHANDLED:', e && (e.stack || e.message || e)));
import jsdomPkg from 'jsdom';
const { JSDOM, ResourceLoader } = jsdomPkg;
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

/* ---------------- 内存 broker ---------------- */
function makeBroker() {
  const clients = new Set();
  const published = [];
  return {
    published,
    connect(url, opts) {
      const h = {};
      const client = {
        _topic: null,
        _url: url,
        on(ev, cb) { (h[ev] ||= []).push(cb); },
        _emit(ev, ...a) { (h[ev] || []).forEach(f => { try { f(...a); } catch (e) { console.error('handler err', e); } }); },
        subscribe(topic) { client._topic = topic; return true; },
        publish(topic, payload) {
          const str = String(payload);
          published.push({ topic, payload: str });
          for (const c of clients) {
            if (c !== client && c._topic === topic) {
              setTimeout(() => c._emit('message', topic, Buffer.from(str)), 0);
            }
          }
        },
        end() { clients.delete(client); },
      };
      clients.add(client);
      setTimeout(() => client._emit('connect'), 3);
      return client;
    },
  };
}

/* ---------------- 资源加载：把 mqtt.min.js 换成内存桩 ---------------- */
const MQTT_STUB = `<script>window.mqtt = { connect: function(u, o){ return window.__broker.connect(u, o); } };<\/script>`;

const htmlRaw = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
const html = htmlRaw.replace('<script src="mqtt.min.js"></script>', MQTT_STUB);
if (html === htmlRaw) { console.error('!! 没能把 mqtt.min.js 换成桩，检查 index.html 里的标签'); process.exit(9); }

function boot(name, broker) {
  const vc = [];
  const dom = new JSDOM(html, {
    url: 'https://example.com/calc/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.__broker = broker;
      window.__name = name;
      try {
        Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
      } catch (e) { window.crypto = webcrypto; }
      if (!window.TextEncoder) window.TextEncoder = TextEncoder;
      if (!window.TextDecoder) window.TextDecoder = TextDecoder;
      window.confirm = () => true;
      window.__notifs = [];
      window.Notification = class {
        constructor(t, o) { window.__notifs.push({ t, o }); }
        static get permission() { return 'granted'; }
        static requestPermission() { return Promise.resolve('granted'); }
      };
      window.addEventListener('error', e => vc.push('ERR ' + (e.error?.stack || e.message)));
    },
  });
  dom.virtualConsole.on('jsdomError', e => vc.push('JSDOM ' + e.message));
  return { dom, win: dom.window, doc: dom.window.document, errors: vc, name };
}

/* ---------------- 工具 ---------------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, label, timeout = 4000) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = fn(); } catch (e) { v = false; }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('超时等待: ' + label);
    await sleep(25);
  }
}
const $ = (p, s) => p.doc.querySelector(s);
function click(p, sel) {
  const el = $(p, sel);
  if (!el) throw new Error('找不到元素 ' + sel);
  el.dispatchEvent(new p.win.MouseEvent('click', { bubbles: true }));
}
function acceptDisc(p) {
  const d = $(p, '#discSheet');
  if (d && d.hidden === false) { $(p, '#discAgree').click(); return true; }
  return false;
}
function typeCode(p, code) {
  for (const ch of code) click(p, `#calc .k[data-k="${ch}"]`);
}

let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  ✅ ' + label); }
  else { fail++; console.log('  ❌ ' + label + (extra ? '  → ' + extra : '')); }
}

/* ---- 外部客户端：用同一套加密算法直接跟 app 对话 ---- */
const TE = new TextEncoder(), TD = new TextDecoder();
const hx = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
async function deriveFor(pass) {
  const h = await webcrypto.subtle.digest('SHA-256', TE.encode(pass));
  const hs = hx(h);
  const base = await webcrypto.subtle.importKey('raw', TE.encode(pass), 'PBKDF2', false, ['deriveKey']);
  const key = await webcrypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: TE.encode(hs.slice(0, 16)), iterations: 120000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { key, topic: 'fsh/' + hs.slice(0, 20) };
}
async function makeSpy(broker, pass) {
  const { key, topic } = await deriveFor(pass);
  const cli = broker.connect('wss://spy', {});
  cli.subscribe(topic);
  const spy = {
    topic, cli, onNeed: null, received: [],
    async send(obj) {
      const iv = webcrypto.getRandomValues(new Uint8Array(12));
      const ct = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, TE.encode(JSON.stringify(obj)));
      cli.publish(topic, JSON.stringify({ v: 1, iv: Buffer.from(iv).toString('base64'), ct: Buffer.from(new Uint8Array(ct)).toString('base64') }));
    },
  };
  cli.on('message', async (t, payload) => {
    try {
      const p = JSON.parse(String(payload));
      const pt = await webcrypto.subtle.decrypt(
        { name: 'AES-GCM', iv: Uint8Array.from(Buffer.from(p.iv, 'base64')) }, key,
        Uint8Array.from(Buffer.from(p.ct, 'base64')));
      const obj = JSON.parse(TD.decode(pt));
      spy.received.push(obj);
      if (obj.t === 'need' && spy.onNeed) spy.onNeed(obj.sid);
    } catch (e) {}
  });
  return spy;
}

/* ================= 测试 ================= */
const broker = makeBroker();
const A = boot('A-安卓', broker);
const B = boot('B-苹果', broker);
const PASS = 'FISH-TEST-9QX4-2B8V';

async function main() {
  await sleep(150);

  console.log('\n[1] 伪装：计算器本身要真能算');
  ok($(A, '#calc').hidden === false, '启动后显示计算器');
  ok($(A, '#chat').hidden === true, '聊天层默认隐藏');
  click(A, '#calc .k[data-k="AC"]');
  for (const k of ['1', '2', '+', '8', '=']) click(A, `#calc .k[data-k="${k}"]`);
  ok($(A, '#cdMain').textContent === '20', '1 2 + 8 = 20', $(A, '#cdMain').textContent);
  click(A, '#calc .k[data-k="AC"]');
  for (const k of ['9', '/', '0', '=']) click(A, `#calc .k[data-k="${k}"]`);
  ok($(A, '#cdMain').textContent === '错误', '9÷0 显示错误', $(A, '#cdMain').textContent);

  console.log('\n[2] 暗号解锁');
  click(A, '#calc .k[data-k="AC"]');
  typeCode(A, '5201314');
  ok($(A, '#cdMain').textContent === '5201314', '输入 5201314 时屏上正常显示这个数');
  click(A, '#calc .k[data-k="="]');
  await sleep(120);
  ok($(A, '#discSheet').hidden === false, '首次解锁先弹出免责声明');
  $(A, '#discAgree').click();
  await sleep(120);
  ok($(A, '#sheet').hidden === false, '同意后弹出配对面板（首次）');
  ok($(A, '#cdMain').textContent === '0', '解锁后计算器复位', $(A, '#cdMain').textContent);

  console.log('\n[3] 配对（两边填同一口令）');
  for (const [p, name] of [[A, '小鱼'], [B, '阿远']]) {
    if ($(p, '#sheet').hidden) { // B 也解锁
      typeCode(p, '5201314');
      click(p, '#calc .k[data-k="="]');
      await sleep(100);
      acceptDisc(p);
      await sleep(80);
    }
    $(p, '#fMe').value = name;
    $(p, '#fPass').value = PASS;
    click(p, '#fSave');
  }
  await waitFor(() => $(A, '#chat').hidden === false && $(B, '#chat').hidden === false, '两边进入聊天', 6000);
  ok(true, '两边都进入聊天界面');
  await waitFor(() => $(A, '#peerName').textContent === '阿远' && $(B, '#peerName').textContent === '小鱼', '双方互换昵称', 6000);
  ok($(A, '#peerName').textContent === '阿远', 'A 看到对方名字=阿远', $(A, '#peerName').textContent);
  ok($(B, '#peerName').textContent === '小鱼', 'B 看到对方名字=小鱼', $(B, '#peerName').textContent);

  console.log('\n[4] 互发文字');
  $(A, '#input').value = '在吗？我洗完澡了';
  click(A, '#sendBtn');
  await waitFor(() => $(B, '#msgs').textContent.includes('在吗'), 'B 收到 A 的消息', 6000);
  ok(true, 'B 收到 A 发来的文字');
  ok($(A, '#msgs').textContent.includes('在吗'), 'A 自己这边也显示');

  const bCount = $(B, '#msgs').querySelectorAll('.row').length;
  await sleep(600);
  ok($(B, '#msgs').querySelectorAll('.row').length === bCount, '没有重复消息（回声已过滤）', 'now=' + $(B, '#msgs').querySelectorAll('.row').length + ' was=' + bCount);

  $(B, '#input').value = '刚洗完，头发还滴水';
  click(B, '#sendBtn');
  await waitFor(() => $(A, '#msgs').textContent.includes('滴水'), 'A 收到 B 的回复', 6000);
  ok(true, 'A 收到 B 发来的文字');
  ok($(A, '#msgs').querySelectorAll('.row.me').length === 1, 'A 的界面里"我"的气泡只有 1 条', String($(A, '#msgs').querySelectorAll('.row.me').length));

  console.log('\n[5] 表情 & 大表情');
  click(A, '#btnEmoji');
  ok($(A, '#emojiPanel').hidden === false, '表情面板打开');
  click(A, '#emojiPanel [data-em="😘"]');
  ok($(A, '#input').value.includes('😘'), '点表情插入到输入框', $(A, '#input').value);
  click(A, '#emojiPanel [data-tb="big"]');
  click(A, '#emojiPanel [data-em="💗"]');
  await waitFor(() => $(B, '#msgs').querySelectorAll('.bub.big').length >= 1, 'B 收到大表情', 6000);
  ok(true, '大表情发出去并且对方收到');
  click(A, '#btnEmoji'); // 收起

  console.log('\n[6] 悬浮球一键伪装');
  const orb = $(A, '#orb');
  ok(orb.hidden === false, '聊天时悬浮球可见');
  orb.dispatchEvent(new A.win.MouseEvent('pointerdown', { bubbles: true, clientX: 300, clientY: 400 }));
  orb.dispatchEvent(new A.win.MouseEvent('pointerup', { bubbles: true, clientX: 300, clientY: 400 }));
  await sleep(120);
  ok($(A, '#chat').hidden === true, '点悬浮球 → 聊天立刻隐藏');
  ok($(A, '#calc').hidden === false, '点悬浮球 → 回到计算器');
  ok(orb.hidden === true, '悬浮球跟着隐藏');

  console.log('\n[7] 后台来消息 → 再解锁能看到');
  const before = $(A, '#msgs').querySelectorAll('.row').length;
  $(B, '#input').value = '你怎么突然跑了';
  click(B, '#sendBtn');
  await sleep(900);
  ok($(A, '#chat').hidden === true, '在计算器界面时不会自己跳回聊天（安全）');
  typeCode(A, '5201314');
  click(A, '#calc .k[data-k="="]');
  acceptDisc(A);
  await waitFor(() => $(A, '#msgs').textContent.includes('突然跑了'), '解锁后能看到离线期间的消息', 5000);
  ok(true, '离线期间的消息没丢，解锁后可见');
  ok($(A, '#msgs').querySelectorAll('.row').length === before + 1, '刚好多了 1 条', String($(A, '#msgs').querySelectorAll('.row').length - before));

  console.log('\n[8] 加密：中转站看不到明文');
  const leaked = broker.published.filter(p => /在吗|滴水|突然跑了|😘/.test(p.payload));
  ok(leaked.length === 0, 'broker 里没有任何明文消息', leaked.length ? JSON.stringify(leaked[0]).slice(0, 120) : '');
  ok(broker.published.every(p => { try { return JSON.parse(p.payload).v === 1; } catch { return false; } }), '所有报文都是 {v:1,iv,ct} 加密信封');
  ok(broker.published.every(p => p.topic.startsWith('fsh/')), 'topic 是口令哈希，不含个人信息');

  console.log('\n[9] 错误口令收不到对方消息');
  const C = boot('C-陌生人', broker);
  await sleep(100);
  typeCode(C, '5201314');
  click(C, '#calc .k[data-k="="]');
  await sleep(100);
  acceptDisc(C);
  await sleep(80);
  $(C, '#fMe').value = '路人';
  $(C, '#fPass').value = 'WRONG-PASS-1234-5678';
  click(C, '#fSave');
  await sleep(800);
  ok($(C, '#msgs').textContent.indexOf('滴水') === -1, '错口令的人收不到消息');

  console.log('\n[10] 送达回执 / 正在输入 / 长按删除');
  $(A, '#input').value = '收到没';
  click(A, '#sendBtn');
  const mine = $(A, '#msgs').querySelectorAll('.row.me');
  const mid = mine[mine.length - 1].querySelector('.bub').dataset.mid;
  ok(!!mid, '发出的消息带 data-mid', String(mid));
  await waitFor(() => ['✓✓', '已读'].includes($(A, `#msgs .bub[data-mid="${mid}"] .tick`)?.textContent), '对方回执', 6000);
  ok(true, '对方收到后，发送方有回执标记');
  await waitFor(() => $(A, `#msgs .bub[data-mid="${mid}"] .tick`)?.textContent === '已读', '变成已读', 6000);
  ok(true, '对方正在看的时候，发送方显示「已读」');

  $(B, '#input').value = '在';
  $(B, '#input').dispatchEvent(new B.win.Event('input', { bubbles: true }));
  await waitFor(() => $(A, '#peerState').textContent === '正在输入…', 'A 看到对方正在输入', 5000);
  ok(true, '「对方正在输入」能同步');

  const beforeDel = $(A, '#msgs').querySelectorAll('.row').length;
  const target = $(A, `#msgs .bub[data-mid="${mid}"]`);
  target.dispatchEvent(new A.win.MouseEvent('pointerdown', { bubbles: true }));
  await sleep(800);
  ok($(A, '#actSheet').hidden === false, '长按消息弹出操作菜单');
  const delBtn = $(A, '#actIn [data-a="del"]');
  ok(!!delBtn, '菜单里有「删除」');
  delBtn.click();
  await sleep(150);
  ok($(A, '#msgs').querySelectorAll('.row').length === beforeDel - 1, '删除生效', `before=${beforeDel} after=${$(A, '#msgs').querySelectorAll('.row').length}`);

  console.log('\n[10a] 撤回 / 日期分隔 / 背景');
  ok($(A, '#msgs').textContent.includes('今天'), '消息上方有日期分隔「今天」');
  $(A, '#input').value = '这条我要撤回';
  click(A, '#sendBtn');
  await sleep(300);
  const recallBub = [...$(A, '#msgs').querySelectorAll('.row.me .bub')].pop();
  const rid = recallBub.dataset.mid;
  recallBub.dispatchEvent(new A.win.MouseEvent('pointerdown', { bubbles: true }));
  await sleep(800);
  const recBtn = $(A, '#actIn [data-a="recall"]');
  ok(!!recBtn, '自己发的消息能撤回');
  recBtn.click();
  await sleep(400);
  ok($(A, '#msgs').textContent.includes('你撤回了一条消息'), 'A 这边显示已撤回');
  await waitFor(() => $(B, '#msgs').textContent.includes('对方撤回了一条消息'), 'B 那边也撤回了', 6000);
  ok(true, '撤回会同步到对方');

  click(A, '#btnGear');
  await sleep(80);
  const wallBtn = $(A, '#sheetIn .wallgrid button[data-wall="w2"]');
  ok(!!wallBtn, '设置里有背景可选');
  wallBtn.click();
  await sleep(120);
  ok(($(A, '#msgs').style.backgroundImage || '').includes('linear-gradient'), '换背景生效', $(A, '#msgs').style.backgroundImage);
  click(A, '#fClose');
  await sleep(50);

  console.log('\n[10b] 头像同步');
  click(A, '#btnGear');
  await sleep(80);
  const avBtn = $(A, '#sheetIn .avgrid button[data-av="🐱"]');
  ok(!!avBtn, '设置里有头像可选');
  avBtn.click();
  await waitFor(() => $(B, '#peerAv').innerHTML.includes('🐱'), 'B 收到 A 换的头像', 6000);
  ok(true, '换头像后对方立刻看到');
  click(A, '#fClose');

  console.log('\n[10c] 自定义表情包（缺图→索要→补发）');
  const spy = await makeSpy(broker, PASS);
  ok(!!spy, '外部客户端接入成功');
  const stkData = 'data:image/jpeg;base64,' + Buffer.from('fake-img').toString('base64');
  spy.onNeed = (sid) => spy.send({ t: 'stk', sid, d: stkData });
  spy.send({ t: 'm', id: 'stkmsg1', from: '小明', kind: 'sticker', sid: 'sTEST1', ts: Date.now() });
  await waitFor(() => spy.received.some(x => x.t === 'need' && x.sid === 'sTEST1'), 'B 向对方索要表情', 5000);
  ok(true, '收到没见过的表情时，会主动向对方索要');
  await waitFor(() => $(B, '#msgs').querySelector('img[src^="data:image/jpeg"]'), '收到图片并渲染', 8000);
  ok(true, '对方补发图片后，这边正常显示成表情包');

  console.log('\n[10d] 收到图片消息');
  const imgData = 'data:image/jpeg;base64,' + Buffer.from('fake-photo').toString('base64');
  spy.send({ t: 'm', id: 'imgmsg1', from: '小明', kind: 'img', d: imgData, ts: Date.now() });
  await waitFor(() => $(B, '#msgs').querySelector('.bub.pic img'), 'B 显示收到的图片', 6000);
  ok(true, '图片消息能正常接收并显示');

  console.log('\n[11] 换口令后必须真的重建连接（审计 S1）');
  click(A, '#btnGear');
  await sleep(60);
  const NEWPASS = 'NEWPASS-AAAA-BBBB-CCCC';
  $(A, '#fPass').value = NEWPASS;
  $(A, '#fSave').click();
  await sleep(700);

  const D = boot('D-新口令', broker);
  await sleep(120);
  typeCode(D, '5201314');
  click(D, '#calc .k[data-k="="]');
  await sleep(120);
  acceptDisc(D);
  await sleep(80);
  $(D, '#fMe').value = '新朋友';
  $(D, '#fPass').value = NEWPASS;
  $(D, '#fSave').click();
  await waitFor(() => $(D, '#chat').hidden === false, 'D 进入聊天', 8000);
  $(D, '#input').value = '新口令下的消息';
  click(D, '#sendBtn');
  await waitFor(() => $(A, '#msgs').textContent.includes('新口令下'), 'A 用新口令收到消息', 9000);
  ok(true, '换口令后旧连接被拆掉、新连接能收到消息');

  console.log('\n[12] 设置面板打字不该串进计算器（审计 M3）');
  click(A, '#btnGear');
  await sleep(60);
  click(A, '#calc .k[data-k="AC"]');
  const beforeCalc = $(A, '#cdMain').textContent;
  $(A, '#fMe').focus();
  A.win.dispatchEvent(new A.win.KeyboardEvent('keydown', { key: '9', bubbles: true }));
  ok($(A, '#cdMain').textContent === beforeCalc, '表单聚焦时按键不进计算器', $(A, '#cdMain').textContent);
  click(A, '#fClose');

  console.log('\n[13] 非法暗号必须被拒绝（审计 S3：否则会永久锁死）');
  click(A, '#btnGear');
  await sleep(60);
  const badSecrets = ['0123', '1234567890123456', 'abcd', '5201314'];
  let rejected = 0;
  for (const bad of badSecrets) {
    $(A, '#fSecret').value = bad;
    $(A, '#fMe').value = '小鱼';
    $(A, '#fPass').value = NEWPASS;
    click(A, '#fSave');
    await sleep(120);
    if ($(A, '#sheet').hidden === false) rejected++;
  }
  ok(rejected === 3, '0开头 / 16位 / 非数字 都被拦下（合法暗号放行）', `rejected=${rejected}`);
  await waitFor(() => $(A, '#sheet').hidden === true, '合法暗号保存成功', 6000);
  ok($(A, '#sheet').hidden === true, '合规暗号能正常保存');

  console.log('\n[13b] 返回键 / 返回箭头（用户反馈）');
  ok(!$(A, '#btnHome'), '聊天左上角的返回箭头已经移除');
  ok($(A, '#chat').hidden === false, 'A 现在在聊天界面');
  click(A, '#btnGear');
  await sleep(100);
  ok($(A, '#sheet').hidden === false, '设置面板已打开');
  A.win.dispatchEvent(new A.win.Event('popstate'));
  await sleep(120);
  ok($(A, '#sheet').hidden === true, '按返回先关掉设置面板');
  ok($(A, '#chat').hidden === false, '关面板后仍留在聊天界面', 'chatHidden=' + $(A, '#chat').hidden);
  A.win.dispatchEvent(new A.win.Event('popstate'));
  await sleep(120);
  ok($(A, '#chat').hidden === true, '再按一次返回才回计算器');

  console.log('\n[15] 抖音式输入栏（用户反馈）');
  ok(!!$(A, '#btnPanels'), '左边有 ⊞ 按钮');
  ok(!!$(A, '#btnMore'), '右边有 ⊕ 按钮');
  ok(($(A, '#input').placeholder || '').includes('按住说话'), '输入框提示是「发消息或按住说话…」', $(A, '#input').placeholder);

  console.log('\n[16] 科学计算器（用户反馈）');
  const press = (k) => click(A, `#calc .k[data-k="${k}"]`);
  press('AC');
  ok($(A, '#sciPad').hidden === true, '默认是普通计算器样子');
  click(A, '#sciToggle');
  ok($(A, '#sciPad').hidden === false, '≡ 展开科学按键');
  ['RT', '9'].forEach(press); press('=');
  ok($(A, '#cdMain').textContent === '3', '√9 = 3', $(A, '#cdMain').textContent);
  press('AC');
  ['(', '2', '+', '3', ')', '*', '4'].forEach(press); press('=');
  ok($(A, '#cdMain').textContent === '20', '(2+3)×4 = 20（支持括号）', $(A, '#cdMain').textContent);
  press('AC');
  ['2', 'POW', '1', '0'].forEach(press); press('=');
  ok($(A, '#cdMain').textContent === '1024', '2^10 = 1024', $(A, '#cdMain').textContent);
  press('AC');
  ['PI'].forEach(press); press('=');
  ok($(A, '#cdMain').textContent === '3.1415926536', 'π 能用', $(A, '#cdMain').textContent);
  press('AC');
  ['5', 'INV'].forEach(press); press('=');
  ok($(A, '#cdMain').textContent === '0.2', '1/x：5 → 0.2', $(A, '#cdMain').textContent);
  click(A, '#sciToggle');
  ok($(A, '#sciPad').hidden === true, '再点 ≡ 收回');

  console.log('\n[17] 备注名（用户反馈）');
  typeCode(A, '5201314');
  press('=');
  acceptDisc(A);
  await waitFor(() => $(A, '#chat').hidden === false, '重新进入聊天', 6000);
  click(A, '#btnGear');
  await sleep(100);
  ok(!!$(A, '#fRemark'), '设置里有备注框');
  $(A, '#fRemark').value = '小狗';
  $(A, '#fSave').click();
  await waitFor(() => $(A, '#peerName').textContent === '小狗', '备注生效', 8000);
  ok($(A, '#peerName').textContent === '小狗', '标题显示备注名而不是对方昵称');

  console.log('\n[18] 离线留言：sync 补发（用户反馈）');
  // 第 11 步换过口令了，外部客户端要用新口令重连
  const spy2 = await makeSpy(broker, NEWPASS);
  const mBefore = spy2.received.filter(x => x.t === 'm').length;
  spy2.send({ t: 'sync', since: 0 });
  await waitFor(() => spy2.received.filter(x => x.t === 'm').length > mBefore, '收到补发的历史消息', 8000);
  const backfilled = spy2.received.filter(x => x.t === 'm' && x.from && x.from !== '小明');
  ok(backfilled.length > 0, '对方重连时能补齐漏掉的消息', '补齐 ' + backfilled.length + ' 条');

  console.log('\n[19] 通知只在聊天页弹（用户反馈）');
  typeCode(A, '5201314');
  press('=');
  acceptDisc(A);
  await waitFor(() => $(A, '#chat').hidden === false, '进入聊天', 6000);
  click(A, '#btnGear');
  await sleep(100);
  click(A, '#fNotify');
  await sleep(250);

  click(A, '#fClose');
  await sleep(80);

  A.win.__notifs.length = 0;
  spy2.send({ t: 'm', id: 'nn1', from: '小明', kind: 'text', body: '测试通知一', ts: Date.now() });
  await sleep(700);
  ok(A.win.__notifs.length > 0, '在聊天页收到消息会弹通知', 'n=' + A.win.__notifs.length);

  const orb2 = $(A, '#orb');
  orb2.dispatchEvent(new A.win.MouseEvent('pointerdown', { bubbles: true }));
  orb2.dispatchEvent(new A.win.MouseEvent('pointerup', { bubbles: true }));
  await sleep(200);
  ok($(A, '#chat').hidden === true, '已伪装回计算器');
  A.win.__notifs.length = 0;
  spy2.send({ t: 'm', id: 'nn2', from: '小明', kind: 'text', body: '不该弹的通知', ts: Date.now() });
  await sleep(1000);
  ok(A.win.__notifs.length === 0, '计算器界面绝不弹通知', 'n=' + A.win.__notifs.length);

  console.log('\n[20] 发送方补发（对方长时间离线时的兜底）');
  // 用一对全新的实例，避免别的实例帮忙回执
  const P3 = 'OUTBOX-TEST-AAAA-BBBB';
  const E = boot('E-补发', broker);
  await sleep(150);
  typeCode(E, '5201314');
  click(E, '#calc .k[data-k="="]');
  await sleep(150);
  acceptDisc(E);
  await sleep(80);
  $(E, '#fMe').value = '测试E';
  $(E, '#fPass').value = P3;
  $(E, '#fSave').click();
  await waitFor(() => $(E, '#chat').hidden === false, 'E 进入聊天', 9000);

  const spy3 = await makeSpy(broker, P3);
  await sleep(400);
  const countMine = () => spy3.received.filter(x => x.t === 'm' && x.body === '没人给我回执的消息').length;
  $(E, '#input').value = '没人给我回执的消息';
  click(E, '#sendBtn');
  await waitFor(() => countMine() > 0, '替身先收到一次', 6000);
  ok(true, '消息发出去了，但对方从没回执');

  await sleep(24000);                       // 等应用层的重试全部跑完，排除干扰
  const n1 = countMine();
  spy3.send({ t: 'hi', me: '替身', r: 1 });  // 假装对方刚上线
  await sleep(2500);
  const n2 = countMine();
  ok(n2 > n1, '对方上线后，没送达的消息会自动再补一遍', `before=${n1} after=${n2}`);

  console.log('\n[21] 输入框/面板互斥 + 最左按钮（用户反馈）');
  ok(/🖼/.test($(A, '#btnPanels').textContent || ''), '最左边按钮改成了发图片', $(A, '#btnPanels').textContent);
  click(A, '#btnEmoji');
  await sleep(120);
  ok($(A, '#emojiPanel').hidden === false, '表情面板能打开');
  $(A, '#input').dispatchEvent(new A.win.Event('focus', { bubbles: true }));
  await sleep(120);
  ok($(A, '#emojiPanel').hidden === true, '点输入框后表情面板自动收起');

  console.log('\n[22] 设置里有「添加到主屏幕」');
  click(A, '#btnGear');
  await sleep(100);
  ok(!!$(A, '#fInstall'), '设置面板里有安装按钮');
  click(A, '#fClose');

  console.log('\n[23] 免责声明：不同意就进不去');
  const F = boot('F-免责', broker);
  await sleep(120);
  typeCode(F, '5201314');
  click(F, '#calc .k[data-k="="]');
  await sleep(120);
  ok($(F, '#discSheet').hidden === false, '弹出免责声明');
  $(F, '#discClose').click();
  await sleep(120);
  ok($(F, '#discSheet').hidden === true && $(F, '#sheet').hidden === true && $(F, '#chat').hidden === true,
     '点「不同意」→ 留在计算器，进不去');
  typeCode(F, '5201314');
  click(F, '#calc .k[data-k="="]');
  await sleep(120);
  ok($(F, '#discSheet').hidden === false, '再次解锁仍要求同意');

  console.log('\n[14] 运行期报错检查');
  const errs = [...A.errors, ...B.errors, ...C.errors].filter(e => !/Not implemented/.test(e));
  ok(errs.length === 0, '无 JS 运行错误', errs.slice(0, 3).join(' | '));

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  if (fail) {
    console.log('\n--- 运行期错误详情 ---');
    [...A.errors, ...B.errors, ...C.errors].slice(0, 10).forEach(e => console.log(e));
  }
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('\n💥 测试崩了:', e); process.exit(2); });
