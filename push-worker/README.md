# 推送服务（可选）

iPhone 上的网页 App 关掉后收不到消息，这个 Cloudflare Worker 负责用 Web Push 把它叫醒。

## 部署步骤

```bash
cd push-worker
npm install
npx wrangler login                      # 登录你的 Cloudflare 账号

# 1. 生成 VAPID 密钥（公钥给前端，私钥只给服务端）
node -e "
const { webcrypto } = require('node:crypto');
(async () => {
  const kp = await webcrypto.subtle.generateKey({name:'ECDSA', namedCurve:'P-256'}, true, ['sign','verify']);
  const priv = await webcrypto.subtle.exportKey('jwk', kp.privateKey);
  const raw = new Uint8Array(await webcrypto.subtle.exportKey('raw', kp.publicKey));
  const b64u = b => Buffer.from(b).toString('base64').replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
  console.log('PUBLIC :', b64u(raw));
  console.log('PRIVATE:', priv.d);
})();
"

# 2. 创建 KV 命名空间，把返回的 id 填进 wrangler.toml 的 id 字段
npx wrangler kv namespace create SUBS

# 3. 写入密钥
npx wrangler secret put VAPID_PUBLIC
npx wrangler secret put VAPID_PRIVATE

# 4. 部署
npm run deploy
```

部署完会得到一个 `https://calc-push.你的子域.workers.dev` 地址。

## 接进应用

打开应用 → 设置 → 「iPhone 推送」→ 填入上面的地址 → 点「订阅这台设备的通知」。

- 安卓 Chrome、iOS 16.4+ 的「添加到主屏幕」网页 App 都支持
- 消息内容不会经过 worker（只发「有新消息」这个固定文案），隐私仍然由端到端加密保证

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 返回健康状态和 VAPID 公钥 |
| POST | `/sub` | 登记一台设备的订阅 `{topic, sub, dev}` |
| POST | `/sub/remove` | 删除订阅 `{topic, endpoint}` |
| POST | `/notify` | 给该 topic 的设备发推送 `{topic, dev, title, body}` |
