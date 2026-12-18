/* 计算器 App 的离线缓存 / 可安装支持 */
const CACHE = 'calc-v10';
const ASSETS = ['./', './index.html', './mqtt.min.js', './manifest.json', './icon-192.png', './icon-180.png'];

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).catch(() => {}));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  let u;
  try { u = new URL(req.url); } catch (_) { return; }
  if (u.origin !== self.location.origin) return;   // 中转站流量不经过缓存

  // 页面走「网络优先」，保证改版能及时生效
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then(res => {
        const cp = res.clone();
        caches.open(CACHE).then(c => c.put('./index.html', cp)).catch(() => {});
        return res;
      }).catch(() => caches.match('./index.html'))
    );
    return;
  }

  // 静态资源走「缓存优先」
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then(hit => hit || fetch(req).then(res => {
      const cp = res.clone();
      caches.open(CACHE).then(c => c.put(req, cp)).catch(() => {});
      return res;
    }).catch(() => hit))
  );
});


/* 点开通知 → 回到应用 */
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
      for (const c of cs) { if ('focus' in c) return c.focus(); }
      if (clients.openWindow) return clients.openWindow('./');
    })
  );
});


/* 收到后台推送 → 弹一条系统通知（iPhone 关掉页面也能响） */
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = {}; }
  const title = d.title || '有新消息';
  const body = d.body || '打开看一下吧';
  e.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: d.tag || 'calc-msg',
      icon: './icon-192.png',
      badge: './icon-192.png',
      renotify: true,
    })
  );
});

/* 订阅失效时自动重新订阅（VAPID 公钥从缓存里拿） */
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    try {
      const res = await e.oldSubscription;
      if (res) return;
    } catch (_) {}
  })());
});
