// DeepSeek Usage+ 诊断片段（只读：仅 GET 请求与读存储，不写任何东西）
// 用法：登录 https://platform.deepseek.com/usage ，F12 打开 Console，逐块粘贴运行。
// 判读方法见 docs/排查记录-2026-12.md 的接口契约一节。

// ─────────────────────────────────────────────────────────────
// 片段 1：token 提取 + 参数校验探针（按天对齐 vs 非对齐）
// 预期：按天对齐（A/B/C）biz_code:0；非对齐（D）biz_code:1 INVALID_PARAM
// ─────────────────────────────────────────────────────────────
(async () => {
  const out = { when: new Date().toISOString() };
  const ok = s => s && s.length >= 16 && s.length <= 4096 && !/\s/.test(s) && /^[A-Za-z0-9._~+/=-]+$/.test(s);
  let tok = '';
  for (const st of [localStorage, sessionStorage]) {
    try {
      for (let i = 0; i < st.length; i++) {
        const k = st.key(i);
        if (!k || !/token/i.test(k) || /(hcaptcha|captcha|turnstile|apdid|csrf|xsrf|apple|google)/i.test(k)) continue;
        let v = st.getItem(k) || '';
        try { v = JSON.parse(v); } catch (e) {}
        const arr = [];
        (function w(o, d) { if (d > 4 || o == null) return; if (typeof o === 'string') arr.push(o); else if (Array.isArray(o)) o.forEach(w); else if (typeof o === 'object') Object.values(o).forEach(w); })(v, 0);
        for (const s of arr) { const t = String(s).trim().replace(/^Bearer\s+/i, ''); if (ok(t) && t.length > tok.length) tok = t; }
      }
    } catch (e) {}
  }
  out.tokenFound = !!tok;

  const hit = async u => {
    const h = { accept: 'application/json, text/plain, */*' };
    if (tok) h.Authorization = 'Bearer ' + tok;
    try {
      const r = await fetch(u, { credentials: 'include', headers: h });
      const t = await r.text();
      let j = null; try { j = JSON.parse(t); } catch (e) {}
      const b = j && j.data && j.data.biz_data;
      return { http: r.status, code: j?.code, biz_code: j?.data?.biz_code, biz_msg: j?.data?.biz_msg,
        dataNull: b === null, keys: (b && typeof b === 'object' && !Array.isArray(b)) ? Object.keys(b) : null,
        series: (b && Array.isArray(b.series)) ? b.series.length : null, head: t.slice(0, 140) };
    } catch (e) { return { err: String(e) }; }
  };

  const B = Math.floor(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) / 1000);
  const N = Math.floor(Date.now() / 1000);
  out['A_按天对齐_tz0'] = await hit(`/api/v0/usage/by_api_key/amount?start=${B - 6 * 86400}&end=${B + 86400}&tz=0`);
  out['B_按天对齐_tz28800'] = await hit(`/api/v0/usage/by_api_key/amount?start=${B - 6 * 86400}&end=${B + 86400}&tz=28800`);
  out['C_非对齐基线_预期失败'] = await hit(`/api/v0/usage/by_api_key/amount?start=${N - 30 * 86400}&end=${N}&tz=0`);
  console.log(JSON.stringify(out, null, 2));
  return out;
})();

// ─────────────────────────────────────────────────────────────
// 片段 2：整月结构 dump（找新增/变更字段用）
// 关注：models / series / functions / function_series 的条数与样本
// ─────────────────────────────────────────────────────────────
(async () => {
  const out = { when: new Date().toISOString() };
  const ok = s => s && s.length >= 16 && s.length <= 4096 && !/\s/.test(s) && /^[A-Za-z0-9._~+/=-]+$/.test(s);
  let tok = '';
  for (const st of [localStorage, sessionStorage]) {
    try {
      for (let i = 0; i < st.length; i++) {
        const k = st.key(i);
        if (!k || !/token/i.test(k) || /(hcaptcha|captcha|turnstile|apdid|csrf|xsrf|apple|google)/i.test(k)) continue;
        let v = st.getItem(k) || '';
        try { v = JSON.parse(v); } catch (e) {}
        const arr = [];
        (function w(o, d) { if (d > 4 || o == null) return; if (typeof o === 'string') arr.push(o); else if (Array.isArray(o)) o.forEach(w); else if (typeof o === 'object') Object.values(o).forEach(w); })(v, 0);
        for (const s of arr) { const t = String(s).trim().replace(/^Bearer\s+/i, ''); if (ok(t) && t.length > tok.length) tok = t; }
      }
    } catch (e) {}
  }
  out.tokenFound = !!tok;

  const hit = async u => {
    const h = { accept: 'application/json, text/plain, */*' };
    if (tok) h.Authorization = 'Bearer ' + tok;
    try {
      const r = await fetch(u, { credentials: 'include', headers: h });
      const t = await r.text();
      let j = null; try { j = JSON.parse(t); } catch (e) {}
      const b = j && j.data && j.data.biz_data;
      if (!b || typeof b !== 'object' || Array.isArray(b)) return { biz_code: j?.data?.biz_code, biz_msg: j?.data?.biz_msg, head: t.slice(0, 150) };
      const info = { biz_code: j?.data?.biz_code, keys: Object.keys(b) };
      for (const k of Object.keys(b)) if (Array.isArray(b[k])) info[k] = b[k].length;
      const samp = x => Array.isArray(x) && x[0] ? JSON.stringify(x[0]).slice(0, 200) : undefined;
      for (const [key, val] of Object.entries({ series: b.series, function_series: b.function_series, data: b.data, total: b.total, days: b.days })) {
        const s = samp(val); if (s) info[key + 'Sample'] = s;
      }
      return info;
    } catch (e) { return { err: String(e) }; }
  };

  const now = new Date();
  const B = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1000);
  const dec1 = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000);
  out['本月'] = await hit(`/api/v0/usage/by_api_key/amount?start=${dec1}&end=${B + 86400}&tz=0`);
  out['本月cost'] = await hit(`/api/v0/usage/by_api_key/cost?start=${dec1}&end=${B + 86400}&tz=0`);
  out['旧接口对照'] = await hit(`/api/v0/usage/amount?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}`);
  console.log(JSON.stringify(out, null, 2));
  return out;
})();

// ─────────────────────────────────────────────────────────────
// 片段 3：官方请求捕获钩子（看官方页现在到底发什么请求）
// 运行后去页面上切一下时间筛选（如 近7天 → 近30天），再运行片段 3 末尾的
// `window.__dsCap` 读取捕获结果。
// ─────────────────────────────────────────────────────────────
(() => {
  window.__dsCap = window.__dsCap || [];
  const cap = (url, respText) => {
    const m = String(url).match(/\/api\/v0\/usage\/by_api_key\/(amount|cost)\?([^#]*)/);
    if (!m) return;
    let j = null; try { j = JSON.parse(respText); } catch (e) {}
    window.__dsCap.push({ type: m[1], query: m[2], biz_code: j?.data?.biz_code, biz_msg: j?.data?.biz_msg });
  };
  if (!window.__dsHooked) {
    window.__dsHooked = true;
    const of = window.fetch;
    window.fetch = async function (input, init) {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : (input && input.url) || '');
      const r = await of.apply(this, arguments);
      if (url.includes('/api/v0/usage/by_api_key/')) { try { cap(url, await r.clone().text()); } catch (e) {} }
      return r;
    };
    const oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) { this.__u = String(u || ''); return oo.apply(this, arguments); };
    XMLHttpRequest.prototype.send = function () {
      if (this.__u && this.__u.includes('/api/v0/usage/by_api_key/')) {
        this.addEventListener('loadend', () => { try { cap(this.responseURL || this.__u, this.responseText); } catch (e) {} });
      }
      return os.apply(this, arguments);
    };
  }
  console.log('钩子已装。切一下时间筛选触发官方请求后，运行：console.table(window.__dsCap)');
})();
// 读取：console.table(window.__dsCap)