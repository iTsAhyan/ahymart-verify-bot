# AhyMart WhatsApp Verification Bot

এই bot টা AhyMart-এর customer verification-এর জন্য। Customer ওয়েবসাইট থেকে পাওয়া
verification code টা এই bot-এর WhatsApp নম্বরে পাঠালে bot code টা খুঁজে বের করে
AhyMart-এর API-তে পাঠিয়ে দেয়, আর customer-কে WhatsApp-এই জানিয়ে দেয় verify
হয়েছে কিনা।

> ⚠️ এটা existing AhyMart WhatsApp (sales / আইরা) bot থেকে সম্পূর্ণ আলাদা।
> ওই bot-এ কোনো পরিবর্তন করা হয়নি। এই bot-এর জন্য আলাদা একটা WhatsApp নম্বর লাগবে।

## কীভাবে কাজ করে

1. Customer `https://ahymart.com`-এ verification code (15–20 character-এর
   alphanumeric code, যেমন `X7K9P2QW8ER5TY6U`) পায়।
2. Customer code টা এই bot-এর WhatsApp নম্বরে মেসেজ করে পাঠায়।
   মেসেজে code ছাড়া অন্য লেখা থাকলেও চলবে, bot code টা খুঁজে নেয়।
3. Bot API-তে POST করে:

   ```
   POST https://ahymart.com/api/auth?action=wa-verify
   Header: x-verify-secret: <VERIFY_BOT_SECRET>
   Body:   { "code": "X7K9P2QW8ER5TY6U", "from": "8801XXXXXXXXX" }
   ```

   `from` হলো customer-এর WhatsApp নম্বর (country code সহ, শুধু digit)।
4. API success বললে customer পায়: "✅ ধন্যবাদ! আপনার AhyMart অ্যাকাউন্ট verify হয়ে গেছে…"
   Code ভুল/মেয়াদ শেষ হলে পায় নতুন code নেওয়ার মেসেজ।
   Code ছাড়া সাধারণ মেসেজে bot কোনো reply দেয় না (চুপ থাকে)।
   Group, status broadcast আর নিজের পাঠানো মেসেজ ignore করা হয়।

## Environment variables

| Variable | লাগবেই? | কী |
|---|---|---|
| `VERIFY_WA_NUMBER` | হ্যাঁ (pairing-এর জন্য) | Bot-এর নিজের WhatsApp নম্বর, country code সহ শুধু digit। যেমন `8801XXXXXXXXX`-এর জায়গায় আসল নম্বর। Placeholder থাকলে pairing code আসবে না। |
| `VERIFY_BOT_SECRET` | হ্যাঁ | API-র `x-verify-secret` header-এর secret। ওয়েবসাইটের (Cloudflare) দিকেও একই secret সেট থাকতে হবে। Secret কাউকে দেখাবেন না, কোডে লিখবেন না — শুধু env-এ রাখুন। |
| `SUPABASE_URL` | না (দিলে ভালো) | দিলে WhatsApp login (auth state) Supabase-এর `wa_auth` table-এ `verify:` prefix দিয়ে save হয়। Render restart/redeploy হলেও আবার pairing লাগে না। |
| `SUPABASE_SERVICE_KEY` | না (দিলে ভালো) | Supabase service role key। `SUPABASE_URL`-এর সাথে দুটোই থাকলে তবেই Supabase ব্যবহার হবে, নাহলে local `auth/` folder-এ save হবে। |
| `PORT` | না | Health endpoint-এর port। Default `3000`। Render নিজেই এটা সেট করে দেয়। |
| `VERIFY_API_URL` | না | Default `https://ahymart.com/api/auth?action=wa-verify`। Test করার সময় অন্য URL দিতে চাইলে এটা বদলান। |

### Supabase table

`wa_auth` table আগে থেকে থাকলে (sales bot ব্যবহার করে) নতুন কিছু লাগবে না —
এই bot শুধু `verify:` দিয়ে শুরু হওয়া row ব্যবহার করে, sales bot-এর row-তে হাত দেয় না।
Table না থাকলে Supabase SQL editor-এ চালান:

```sql
create table if not exists public.wa_auth (
  name text primary key,
  data text not null
);
alter table public.wa_auth enable row level security;
```

(Service role key RLS bypass করে, তাই আলাদা policy লাগবে না।)

## চালানো

### Local-এ

```bash
cd ahymart-verify-bot
npm install
VERIFY_WA_NUMBER=8801XXXXXXXXX VERIFY_BOT_SECRET=your-secret npm start
```

Node.js 18 বা তার বেশি লাগবে (global `fetch` ব্যবহার করা হয়েছে)।

### Render-এ (sales bot-এর মতোই)

1. Render-এ নতুন **Web Service** বানান, এই folder টা (`ahymart-verify-bot`) root হিসেবে দিন।
2. Build command: `npm install` — Start command: `npm start`
3. Environment variables-এ উপরের table অনুযায়ী `VERIFY_WA_NUMBER`,
   `VERIFY_BOT_SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` বসান।
4. Deploy হলে service-এর URL খুলুন — health endpoint-এ status দেখা যাবে।

## প্রথমবার pairing (QR scan লাগবে না)

1. Bot চালু হলে log-এ আর health endpoint (`/`) -এ **pairing code** দেখা যাবে।
2. Bot-এর নম্বরের ফোনে WhatsApp খুলুন →
   **Settings → Linked Devices → Link a Device → Link with phone number instead**
3. Pairing code টা বসান। হয়ে গেলে health endpoint-এ `"status": "open"` দেখাবে।

খেয়াল রাখুন:

- Pairing code বার বার চাইবেন না — WhatsApp rate limit দিয়ে দেয়। Bot নিজেই
  ২ মিনিটের মধ্যে দ্বিতীয়বার code চায় না।
- WhatsApp-এর **Linked Devices** থেকে এই device টা log out করবেন না,
  করলে আবার pairing করতে হবে।

## Health endpoint

`GET /` (বা `/health`) — JSON status, যেমন:

```json
{
  "ok": true,
  "service": "ahymart-verify-bot",
  "status": "open",
  "registered": true,
  "authStorage": "supabase:wa_auth (verify: prefix)",
  "secretConfigured": true,
  "numberConfigured": true
}
```

Pairing বাকি থাকলে এখানে `pairingCode`-ও দেখা যাবে। Code টা শুধু bot-এর নম্বরের
WhatsApp app-এই বসানো যায়, তাই health page-এ দেখালেও অন্য কেউ bot দখল করতে পারে না।
`status`-এর মান হতে পারে: `starting`, `waiting_pairing`, `open`, `close`, `logged_out`।

## সমস্যা হলে

- **`waiting_pairing` আর pairing code আসছে না** → `VERIFY_WA_NUMBER` ঠিকমতো
  সেট হয়েছে কিনা দেখুন (country code সহ শুধু digit, `+` বা space ছাড়া)।
  Health endpoint-এ `numberConfigured: false` থাকলে নম্বর ঠিক নেই।
- **`logged_out` দেখাচ্ছে** → WhatsApp থেকে device log out হয়ে গেছে। Supabase
  `wa_auth` table থেকে `verify:` দিয়ে শুরু হওয়া row গুলো delete করুন
  (local হলে `auth/` folder delete করুন), তারপর bot restart দিয়ে আবার pairing করুন।
  Sales bot-এর row (prefix ছাড়া) delete করবেন না!
- **Code পাঠালেও verify হচ্ছে না** → log দেখুন। `[verify] code ... -> HTTP ...`
  লাইনে API-র status দেখা যাবে। `VERIFY_BOT_SECRET env set nai` লেখা থাকলে
  env-এ secret বসান। HTTP 401/403 হলে bot আর ওয়েবসাইটের secret মিলছে না।
- **Render restart-এর পর আবার pairing চাইছে** → `SUPABASE_URL` আর
  `SUPABASE_SERVICE_KEY` দুটোই সেট আছে কিনা দেখুন। Local `auth/` folder
  Render-এ restart হলে মুছে যায়, তাই Supabase-ই ভরসা।

## ফাইল

- `bot.js` — পুরো bot (Baileys দিয়ে WhatsApp, Express দিয়ে health endpoint)
- `package.json` — dependencies: `@whiskeysockets/baileys`, `express`, `pino`
- `auth/` — local auth folder (শুধু Supabase env না থাকলে তৈরি হয়; কারো সাথে share করবেন না)
