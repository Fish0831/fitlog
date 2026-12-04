// 健身日誌 AI — Cloudflare Worker（飲食估算＋月報分析）
// 你的 Claude API key 只存在 Cloudflare 的 Secret 裡，不會出現在網頁或 GitHub 上。
//
// 需要在 Worker 的 Settings → Variables and Secrets 設定：
//   ANTHROPIC_API_KEY  (Secret)  你的 Claude API key
//   APP_TOKEN          (Secret)  自己編的一串長密碼，App 設定裡要填一樣的
//   ALLOWED_ORIGIN     (Text)    你的 GitHub Pages 網址，例如 https://yourname.github.io（不要加結尾斜線和路徑）
//   MODEL              (Text，可不填) 預設 claude-haiku-5-5

const FOOD_PROMPT = (desc) => `你是台灣的營養估算助手。請估算這一餐每一樣食物的熱量（大卡）和蛋白質（克）。
規則：
- 用台灣常見份量判斷；自助餐、便當、外食的菜要把烹調用油算進去。
- 有寫重量就照重量算；有照片就從照片判斷份量和是什麼食物。
- 一樣食物一筆，名稱用繁體中文、簡短，可包含份量（例如「照燒雞腿」「白飯一碗」）。
- 只回覆一個 JSON 物件，不要有其他文字，格式：
{"items":[{"name":"照燒雞腿","kcal":240,"protein":20}],"note":"一句繁體中文提醒，例如哪一樣熱量特別高；沒有就留空字串"}
這餐的描述：${desc || '（沒有文字，請看照片）'}`;

const MONTHLY_PROMPT = (data) => `你是一位健身教練兼營養師。下面是使用者在健身 App 裡的紀錄統計（JSON），包含這個月（this_month）和上個月（last_month），以及他自己設定的每日目標（goals）。
請用繁體中文寫一份月報，幫他判斷有沒有在進步。

規則：
- 只根據資料說話。資料不足（例如記錄天數很少、動作只練一次）就直接說資料不足，不要編造。
- est_1rm_kg 是用每次最佳組推估的最大重量，用來比較同一個動作的進步。機器的重量只能和同一台機器比。
- days_counted 是這個月已經過了幾天；如果月份還沒結束，要用平均值來看，不要說次數太少。
- 飲食只能參考有記錄的天數（food_log_days），記錄天數少的話要提醒他多記錄。
- 格式：純文字，不要用 Markdown 符號（不要 #、*、**、表格）。使用下面四個小標題，每個小標題自成一行，內容每一點用「・」開頭：
【總結】2–3 句
【訓練】哪些動作進步、哪些停滯；訓練頻率和各部位是否平衡
【飲食】平均熱量、蛋白質和目標的差距，達標天數
【下個月建議】3 點具體、做得到的建議
- 全文 450 字以內。

資料：
${data}`;

function parseJSON(t) {
  const tries = [t, (t.match(/```(?:json)?\s*([\s\S]*?)```/) || [])[1], t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)];
  for (const s of tries) { if (!s) continue; try { return JSON.parse(s); } catch (e) {} }
  return null;
}

async function askClaude(env, content, maxTokens) {
  let r;
  try {
    r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.MODEL || 'claude-haiku-5-5', max_tokens: maxTokens, messages: [{ role: 'user', content }] }),
    });
  } catch (e) { return { ok: false, status: 0 }; }
  if (!r.ok) return { ok: false, status: r.status, detail: (await r.text()).slice(0, 300) };
  const data = await r.json();
  const text = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  return { ok: true, text, stop: data.stop_reason || '' };
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
    const okOrigin = allowed.length === 0 || allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin && origin ? origin : 'null',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type, x-app-token',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'content-type': 'application/json; charset=utf-8' } });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return json({ error: 'method' }, 405);
    if (!okOrigin) return json({ error: 'origin' }, 403);
    if (!env.APP_TOKEN || req.headers.get('x-app-token') !== env.APP_TOKEN) return json({ error: 'token' }, 401);
    if (!env.ANTHROPIC_API_KEY) return json({ error: 'no_key' }, 500);

    let body;
    try { body = await req.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }

    // ---- 月報分析 ----
    if (body.mode === 'monthly') {
      const data = JSON.stringify(body.data || {});
      if (data.length < 3 || data.length > 60000) return json({ error: 'empty' }, 400);
      const r = await askClaude(env, [{ type: 'text', text: MONTHLY_PROMPT(data) }], 8000);
      if (!r.ok) return json({ error: 'upstream', status: r.status, detail: r.detail }, 502);
      if (!r.text.trim()) return json({ error: 'parse', stop: r.stop }, 502);
      return json({ text: r.text });
    }

    // ---- 飲食估算 ----
    const text = String(body.text || '').slice(0, 2000);
    const img = body.image;
    if (!text && !img) return json({ error: 'empty' }, 400);

    const content = [];
    if (img) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(img.media_type) || typeof img.data !== 'string' || img.data.length > 5_000_000) {
        return json({ error: 'image' }, 400);
      }
      content.push({ type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } });
    }
    content.push({ type: 'text', text: FOOD_PROMPT(text) });

    const r = await askClaude(env, content, 4096);
    if (!r.ok) return json({ error: 'upstream', status: r.status, detail: r.detail }, 502);
    const parsed = parseJSON(r.text);
    if (!parsed) return json({ error: 'parse', stop: r.stop, raw: r.text.slice(0, 500) }, 502);
    return json(parsed);
  },
};
