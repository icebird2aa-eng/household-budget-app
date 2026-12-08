// 家計簿の計算ロジック（画面に依存しない純粋な関数）
// ブラウザでは window.Budget、Node では require('./budget.js') で使う。
(function (root) {
  'use strict';

  const MEMBERS = [
    { id: 'husband', name: 'まさき', contribution: 110000 },
    { id: 'wife', name: 'さやか', contribution: 110000 },
  ];

  const CATEGORIES = ['食費', '日用品', '外食', '交通', '娯楽', 'その他'];

  function monthlyBudget(members) {
    return members.reduce((sum, m) => sum + m.contribution, 0);
  }

  // 'YYYY-MM-DD' をローカル日付として扱う（タイムゾーンずれ防止）
  function toDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function monthKey(date) {
    return toDateKey(date).slice(0, 7);
  }

  function daysInMonth(date) {
    return new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  }

  // 予算に数える支出か。状態のない支出（端末内のデータ）は確定扱い。
  // 'pending'（確認待ち）と 'excluded'（家計に入れない）は数えない。
  function isConfirmed(e) {
    return !e.status || e.status === 'confirmed';
  }

  // その月の確定した支出
  function expensesInMonth(expenses, today) {
    const key = monthKey(today);
    return expenses.filter((e) => isConfirmed(e) && e.date.slice(0, 7) === key);
  }

  // 確認待ちの支出（月に関係なく、新しい順）
  function pendingExpenses(expenses) {
    return expenses
      .filter((e) => e.status === 'pending')
      .sort((a, b) => b.date.localeCompare(a.date));
  }

  // viewDate の月を集計する。today を渡すことでテスト可能にしている。
  // period: 'current'（今月） / 'past'（過去の月） / 'future'（未来の月）
  function summarize(expenses, members, viewDate, today = viewDate) {
    const budget = monthlyBudget(members);
    const monthly = expensesInMonth(expenses, viewDate);
    const spent = monthly.reduce((sum, e) => sum + e.amount, 0);
    const remaining = budget - spent;

    const viewKey = monthKey(viewDate);
    const todayKey = monthKey(today);
    let period;
    let daysLeft;
    if (viewKey === todayKey) {
      period = 'current';
      daysLeft = daysInMonth(today) - today.getDate() + 1; // 今日を含む
    } else if (viewKey < todayKey) {
      period = 'past';
      daysLeft = 0;
    } else {
      period = 'future';
      daysLeft = daysInMonth(viewDate);
    }
    const perDay = remaining > 0 && daysLeft > 0 ? Math.floor(remaining / daysLeft) : 0;

    const byMember = members.map((m) => ({
      id: m.id,
      name: m.name,
      spent: monthly
        .filter((e) => e.payer === m.id)
        .reduce((sum, e) => sum + e.amount, 0),
    }));

    return { budget, spent, remaining, daysLeft, perDay, byMember, count: monthly.length, period };
  }

  // 月を delta か月ずらした日付（その月の1日）
  function addMonths(date, delta) {
    return new Date(date.getFullYear(), date.getMonth() + delta, 1);
  }

  // 金額入力の検証。正の整数（円）のみ受け付ける。
  // 全角数字、3桁区切りのカンマ、前後の空白、末尾の「円」は許容する。
  // 「1 2」や「1,2」のような崩れた入力は数字をつなげずに拒否する。
  function parseAmount(input) {
    if (typeof input !== 'string') return null;
    const s = input
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/，/g, ',')
      .trim()
      .replace(/\s*円$/, '');
    if (!/^(\d+|\d{1,3}(,\d{3})+)$/.test(s)) return null;
    const n = Number(s.replace(/,/g, ''));
    if (!Number.isSafeInteger(n) || n <= 0 || n > 10000000) return null;
    return n;
  }

  // 確認待ちの支出を「家計」と「私費」に分ける。
  // total は支出全体の金額、personalInput は「うち私費」欄の文字列（空なら全部家計）。
  // 返り値 { household, personal }。私費が読めないときは { error: 'invalid' }、
  // 全額（以上）が私費なら { error: 'all' }（その場合は「入れない」を選んでもらう）。
  function splitPersonal(total, personalInput) {
    const raw = typeof personalInput === 'string' ? personalInput.trim() : '';
    if (raw === '' || /^[0０]+$/.test(raw)) return { household: total, personal: 0 };
    const personal = parseAmount(raw);
    if (personal === null) return { error: 'invalid' };
    if (personal >= total) return { error: 'all' };
    return { household: total - personal, personal };
  }

  // 私費の記録：確認待ちを分けたときに「除外」で残した行（メモが「私費（名前）：」で始まる）
  const PERSONAL_PREFIX = /^私費（[^）]*）：/;

  function isPersonal(e) {
    return e.status === 'excluded' && PERSONAL_PREFIX.test(e.memo || '');
  }

  // その月の私費。人ごとの合計と、一覧（新しい順・メモの「私費（名前）：」は外す）
  function personalInMonth(expenses, members, viewDate) {
    const key = monthKey(viewDate);
    const items = expenses
      .filter((e) => isPersonal(e) && e.date.slice(0, 7) === key)
      .map((e) => Object.assign({}, e, { memo: e.memo.replace(PERSONAL_PREFIX, '') }))
      .sort((a, b) => b.date.localeCompare(a.date));
    const byMember = members.map((m) => ({
      id: m.id,
      name: m.name,
      total: items.filter((e) => e.payer === m.id).reduce((sum, e) => sum + e.amount, 0),
    }));
    return { items, byMember, total: items.reduce((sum, e) => sum + e.amount, 0) };
  }

  function formatYen(n) {
    const sign = n < 0 ? '-' : '';
    return `${sign}${Math.abs(n).toLocaleString('ja-JP')}円`;
  }

  // 今月のサンプルデータ。今日より未来の日付は作らない。
  function sampleExpenses(today) {
    const y = today.getFullYear();
    const mo = today.getMonth();
    const last = today.getDate();
    const rows = [
      [1, 'husband', '食費', 6480, 'スーパー まとめ買い'],
      [1, 'wife', '日用品', 2180, 'ドラッグストア'],
      [2, 'wife', '食費', 3250, '八百屋'],
      [3, 'husband', '交通', 5000, 'ICカードチャージ'],
      [4, 'wife', '外食', 4620, 'ランチ'],
      [5, 'husband', '食費', 5870, 'スーパー'],
      [6, 'wife', '娯楽', 3800, '映画'],
      [7, 'husband', '外食', 7340, '夕食'],
      [8, 'wife', '食費', 4410, 'スーパー'],
      [10, 'husband', '日用品', 1980, 'ホームセンター'],
      [12, 'wife', '食費', 6120, 'スーパー まとめ買い'],
      [14, 'husband', 'その他', 3300, 'プレゼント'],
    ];
    return rows
      .filter(([day]) => day <= last)
      .map(([day, payer, category, amount, memo], i) => ({
        id: `sample-${i + 1}`,
        date: toDateKey(new Date(y, mo, day)),
        payer,
        category,
        amount,
        memo,
      }));
  }

  const api = {
    MEMBERS,
    CATEGORIES,
    monthlyBudget,
    toDateKey,
    monthKey,
    daysInMonth,
    isConfirmed,
    expensesInMonth,
    pendingExpenses,
    summarize,
    addMonths,
    parseAmount,
    splitPersonal,
    isPersonal,
    personalInMonth,
    formatYen,
    sampleExpenses,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.Budget = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
