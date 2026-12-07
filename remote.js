// Google スプレッドシート（gas/Code.gs の Web API）との通信。
// 接続先 URL と合言葉はこの端末の localStorage に保存する（コードには書かない）。
(function (root) {
  'use strict';

  const B = root.Budget;
  const CONFIG_KEY = 'household-budget.remote';
  const TIMEOUT_MS = 30000;

  function getConfig() {
    try {
      const c = JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null');
      if (c && typeof c.url === 'string' && typeof c.token === 'string') return c;
    } catch (e) { /* 無視 */ }
    return null;
  }

  function setConfig(config) {
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ url: config.url.trim(), token: config.token.trim() }));
  }

  function clearConfig() {
    localStorage.removeItem(CONFIG_KEY);
  }

  function isValidUrl(url) {
    try {
      const u = new URL(url);
      return u.protocol === 'https:' || u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    } catch (e) {
      return false;
    }
  }

  // ---- 払った人：アプリは ID（husband/wife）、シートは名前（まさき/さやか） ----
  function payerToName(id) {
    const m = B.MEMBERS.find((x) => x.id === id);
    return m ? m.name : id;
  }

  function payerFromName(name) {
    const m = B.MEMBERS.find((x) => x.name === name);
    return m ? m.id : name;
  }

  function fromRemote(e) {
    return Object.assign({}, e, { payer: payerFromName(e.payer) });
  }

  // ---- 通信 ----
  async function request(config, options) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(options.url, { method: options.method, body: options.body, headers: options.headers, signal: ctrl.signal, redirect: 'follow' });
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? '通信がタイムアウトしました' : 'スプレッドシートにつながりません（電波を確認してください）');
    } finally {
      clearTimeout(timer);
    }
    let data;
    try {
      data = await res.json();
    } catch (e) {
      throw new Error('スプレッドシートからの返事を読めませんでした（URL を確認してください）');
    }
    if (!data || !data.ok) throw new Error((data && data.error) || '不明なエラー');
    return data;
  }

  function get(config, params) {
    const q = new URLSearchParams(Object.assign({ token: config.token }, params));
    return request(config, { method: 'GET', url: `${config.url}?${q}` });
  }

  function post(config, body) {
    return request(config, {
      method: 'POST',
      url: config.url,
      // text/plain にすると、ブラウザの事前確認（CORS プリフライト）なしで Apps Script に送れる
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({ token: config.token }, body)),
    });
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  function base64ToBlob(base64, mimeType) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mimeType || 'image/jpeg' });
  }

  async function list(config) {
    const data = await get(config, { action: 'list' });
    return (data.expenses || []).map(fromRemote);
  }

  async function add(config, expense, photoBlob) {
    const body = {
      action: 'add',
      expense: Object.assign({}, expense, { payer: payerToName(expense.payer) }),
    };
    if (photoBlob) body.photo = { mimeType: photoBlob.type || 'image/jpeg', base64: await blobToBase64(photoBlob) };
    const data = await post(config, body);
    return fromRemote(data.expense);
  }

  async function update(config, id, changes) {
    const c = Object.assign({}, changes);
    if (c.payer) c.payer = payerToName(c.payer);
    const data = await post(config, { action: 'update', id, changes: c });
    return fromRemote(data.expense);
  }

  async function remove(config, id) {
    await post(config, { action: 'delete', id });
  }

  async function photo(config, id) {
    const data = await get(config, { action: 'photo', id });
    return base64ToBlob(data.base64, data.mimeType);
  }

  root.Remote = { getConfig, setConfig, clearConfig, isValidUrl, list, add, update, remove, photo, payerToName, payerFromName };
})(window);
