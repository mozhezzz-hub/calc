/*
 * 计算器聊天的「叫醒服务」
 * 作用：iPhone 上的网页 App 关掉后收不到消息，这里负责用 Web Push 把它叫起来。
 *
 * 接口：
 *   GET  /            → 健康检查 + 前端需要的 VAPID 公钥
 *   POST /sub         → { topic, sub }  存一个设备的推送订阅
 *   POST /sub/remove  → { topic, endpoint } 退订
 *   POST /notify      → { topic, title?, body? } 给这个 topic 的所有设备推一条
 */

import { buildPushPayload } from '@block65/webcrypto-web-push';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-max-age': '86400',
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'content-type': 'application/json' },
  });

const MAX_SUBS_PER_TOPIC = 8;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

    if (url.pathname === '/' && req.method === 'GET') {
      return json({ ok: true, version: 1, publicKey: env.VAPID_PUBLIC });
    }

    if (url.pathname === '/sub' && req.method === 'POST') {
      let body;
      try { body = await req.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }
      const { topic, sub, dev } = body || {};
      if (!topic || !sub || !sub.endpoint || !sub.keys) {
        return json({ ok: false, error: 'missing topic/sub' }, 400);
      }
      if (!/^fsh\/[0-9a-f]{20}$/.test(topic)) {
        return json({ ok: false, error: 'bad topic' }, 400);
      }
      const key = 't:' + topic;
      let list = [];
      try { list = JSON.parse((await env.SUBS.get(key)) || '[]'); } catch (e) { list = []; }
      list = list.filter((x) => x.endpoint !== sub.endpoint);
      list.push({ endpoint: sub.endpoint, keys: sub.keys, dev: dev || '', at: Date.now() });
      while (list.length > MAX_SUBS_PER_TOPIC) list.shift();
      await env.SUBS.put(key, JSON.stringify(list));
      return json({ ok: true, count: list.length });
    }

    if (url.pathname === '/sub/remove' && req.method === 'POST') {
      let body;
      try { body = await req.json(); } catch (e) { return json({ ok: false }, 400); }
      const { topic, endpoint } = body || {};
      if (!topic) return json({ ok: false }, 400);
      const key = 't:' + topic;
      let list = [];
      try { list = JSON.parse((await env.SUBS.get(key)) || '[]'); } catch (e) { list = []; }
      list = list.filter((x) => x.endpoint !== endpoint);
      await env.SUBS.put(key, JSON.stringify(list));
      return json({ ok: true, count: list.length });
    }

    if (url.pathname === '/notify' && req.method === 'POST') {
      let body;
      try { body = await req.json(); } catch (e) { return json({ ok: false }, 400); }
      const { topic, title, body: text, dev: senderDev } = body || {};
      if (!topic) return json({ ok: false, error: 'missing topic' }, 400);

      const key = 't:' + topic;
      let list = [];
      try { list = JSON.parse((await env.SUBS.get(key)) || '[]'); } catch (e) { return json({ ok: true, sent: 0 }); }
      if (!list.length) return json({ ok: true, sent: 0 });

      // 注意：库里要的 privateKey 是「d」那一段 base64url，不是整个 JWK
      const vapid = {
        subject: env.VAPID_SUBJECT || 'mailto:noreply@example.com',
        publicKey: env.VAPID_PUBLIC,
        privateKey: env.VAPID_PRIVATE,
      };
      const message = {
        data: {
          title: title || '有新消息',
          body: text || '打开看一下吧',
          tag: 'calc-msg',
        },
        options: { ttl: 600, urgency: 'high' },
      };

      let sent = 0;
      const dead = [];
      await Promise.all(
        list.filter((sub) => !senderDev || sub.dev !== senderDev).map(async (sub) => {
          try {
            const payload = await buildPushPayload(message, sub, vapid);
            const res = await fetch(sub.endpoint, payload);
            if (res.status === 404 || res.status === 410) dead.push(sub.endpoint);
            else sent++;
          } catch (e) {
            dead.push(sub.endpoint);
          }
        })
      );

      if (dead.length) {
        const alive = list.filter((x) => !dead.includes(x.endpoint));
        await env.SUBS.put(key, JSON.stringify(alive));
      }
      return json({ ok: true, sent, dead: dead.length });
    }

    return json({ ok: false, error: 'not found' }, 404);
  },
};
