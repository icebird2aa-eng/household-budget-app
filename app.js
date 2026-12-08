// 画面の描画と操作。計算は budget.js（window.Budget）に任せる。
// 保存先は2通り：
//   - 端末内（local）：localStorage と IndexedDB。スプレッドシートとつなぐ前の試作モード。
//   - スプレッドシート（remote）：remote.js 経由で Google スプレッドシートに保存。
(function () {
  'use strict';

  const B = window.Budget;
  const P = window.Photos;
  const R = window.Remote;
  const STORAGE_KEY = 'household-budget.v1';
  const REMOTE_CACHE_KEY = 'household-budget.remote-cache';

  const $ = (id) => document.getElementById(id);

  let expenses = [];
  let remoteConfig = R.getConfig();
  const isRemote = () => remoteConfig !== null;

  const SAVE_FAILED = '保存できませんでした。ブラウザの空き容量や設定を確認して、もう一度お試しください。';
  const SOURCE_LABEL = { manual: '手入力', card: 'カード通知', order: '通販注文' };

  // ================================================================
  // 端末内に保存（local）
  // 変更のたびに「保存先の最新データを読む → 変更を加える → 書く」を行い、
  // 別タブで追加した支出を古いデータで上書きしないようにする。
  // ================================================================
  let storageAvailable = true;

  function isValidExpense(e) {
    return (
      e && typeof e === 'object' &&
      typeof e.id === 'string' &&
      typeof e.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date) &&
      Number.isSafeInteger(e.amount) && e.amount > 0
    );
  }

  // 保存済みの支出を読む。未保存（初回）なら null。
  function readStored() {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(isValidExpense);
    } catch (e) {
      // 下で退避する
    }
    // 壊れたデータは消さずに退避してから空で扱う
    localStorage.setItem(`${STORAGE_KEY}.broken-${Date.now()}`, raw);
    return [];
  }

  function writeStored(list) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  }

  function loadLocal() {
    try {
      const stored = readStored();
      if (stored === null) {
        expenses = B.sampleExpenses(new Date());
        writeStored(expenses);
      } else {
        expenses = stored;
      }
    } catch (e) {
      // localStorage が使えない（ブラウザ設定など）。この画面の中だけで動かす。
      storageAvailable = false;
      expenses = B.sampleExpenses(new Date());
    }
    $('storage-warning').hidden = storageAvailable;
  }

  function reloadFromStorage() {
    if (!storageAvailable || isRemote()) return;
    try {
      const stored = readStored();
      if (stored !== null) expenses = stored;
    } catch (e) {
      // 読めなければ手元のデータで表示を続ける
    }
  }

  // 支出の一覧を変更して保存する。保存できなかったら false を返し、画面のデータも変えない。
  function mutate(change) {
    if (!storageAvailable) {
      expenses = change(expenses);
      return true;
    }
    try {
      const latest = readStored() || [];
      const next = change(latest);
      writeStored(next);
      expenses = next;
      return true;
    } catch (e) {
      return false;
    }
  }

  const local = {
    async add(expense, photoBlob) {
      // 写真を先に保存してから支出を保存する（別タブで写真のない支出が見えないように）
      if (photoBlob) {
        expense.photoId = `photo-${expense.id}`;
        try {
          await P.put(expense.photoId, photoBlob);
        } catch (e) {
          throw new Error('写真を保存できませんでした。「写真を外す」で写真なしにするか、空き容量を確認してもう一度お試しください。');
        }
      }
      // 同じ ID がすでにあれば追加しない（送り直しで二重にならないように）
      if (!mutate((list) => (list.some((x) => x.id === expense.id) ? list : list.concat(expense)))) {
        if (expense.photoId) P.remove(expense.photoId).catch(() => {});
        throw new Error(SAVE_FAILED);
      }
    },
    async update(id, changes) {
      if (!mutate((list) => list.map((x) => (x.id === id ? Object.assign({}, x, changes) : x)))) {
        throw new Error(SAVE_FAILED);
      }
    },
    async remove(e) {
      if (!mutate((list) => list.filter((x) => x.id !== e.id))) throw new Error(SAVE_FAILED);
      if (e.photoId) P.remove(e.photoId).catch(() => {});
    },
    loadPhoto: (id) => P.get(id),
  };

  // ================================================================
  // スプレッドシートに保存（remote）
  // 画面はまず前回読み込んだ内容（キャッシュ）で表示し、裏で最新を取りに行く。
  // ================================================================
  let lastSyncedAt = null;
  let syncing = false;
  // つなぎ先を変えるたびに増やす。読み込み中につなぎ先が変わったら、その結果は捨てる。
  let connectionGen = 0;
  function switchConnection() {
    connectionGen += 1;
    syncing = false;
  }
  let syncError = '';

  function readRemoteCache() {
    try {
      const c = JSON.parse(localStorage.getItem(REMOTE_CACHE_KEY) || 'null');
      if (c && Array.isArray(c.expenses)) {
        lastSyncedAt = c.savedAt ? new Date(c.savedAt) : null;
        return c.expenses.filter(isValidExpense);
      }
    } catch (e) { /* 無視 */ }
    return [];
  }

  function writeRemoteCache() {
    try {
      localStorage.setItem(REMOTE_CACHE_KEY, JSON.stringify({ savedAt: lastSyncedAt ? lastSyncedAt.toISOString() : null, expenses }));
    } catch (e) { /* キャッシュは無くても動く */ }
  }

  function replaceExpense(updated) {
    const i = expenses.findIndex((x) => x.id === updated.id);
    expenses = i >= 0 ? expenses.map((x, j) => (j === i ? updated : x)) : expenses.concat(updated);
    writeRemoteCache();
  }

  const remote = {
    async add(expense, photoBlob) {
      replaceExpense(await R.add(remoteConfig, expense, photoBlob));
    },
    async update(id, changes) {
      replaceExpense(await R.update(remoteConfig, id, changes));
    },
    async remove(e) {
      await R.remove(remoteConfig, e.id);
      if (e.source && e.source !== 'manual') {
        // メールから入った支出はシートに「除外」として残る
        replaceExpense(Object.assign({}, e, { status: 'excluded' }));
      } else {
        expenses = expenses.filter((x) => x.id !== e.id);
        writeRemoteCache();
      }
    },
    loadPhoto: (id) => R.photo(remoteConfig, id),
  };

  const store = () => (isRemote() ? remote : local);

  async function refresh() {
    if (!isRemote() || syncing) return;
    syncing = true;
    renderSyncStatus();
    const gen = connectionGen;
    let list = null;
    let error = '';
    try {
      list = await R.list(remoteConfig);
    } catch (e) {
      error = e.message;
    }
    if (gen !== connectionGen) return; // 途中でつなぎ先が変わった
    syncing = false;
    if (list) {
      expenses = list;
      lastSyncedAt = new Date();
      syncError = '';
      writeRemoteCache();
    } else {
      syncError = error;
    }
    render();
  }

  function formatTime(d) {
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function renderSyncStatus() {
    const el = $('sync-status');
    $('refresh').hidden = !isRemote();
    el.hidden = !isRemote();
    if (!isRemote()) return;
    el.classList.toggle('error', !!syncError && !syncing);
    if (syncing) {
      el.textContent = 'スプレッドシートから読み込み中…';
    } else if (syncError) {
      el.textContent = `${syncError}。${lastSyncedAt ? `${formatTime(lastSyncedAt)} の内容を表示しています。` : ''}`;
    } else {
      el.textContent = lastSyncedAt ? `スプレッドシートと同期済み（${formatTime(lastSyncedAt)}）` : '';
    }
  }

  // ================================================================
  // レシート写真の表示
  // ================================================================
  // photoId -> Promise<objectURL|null>。一覧を描き直すたびに読み込み直さないようにする。
  const photoUrls = new Map();

  function photoUrl(id) {
    if (!photoUrls.has(id)) {
      const p = store().loadPhoto(id)
        .then((blob) => (blob ? URL.createObjectURL(blob) : null))
        .catch(() => null)
        .then((url) => {
          if (!url) photoUrls.delete(id); // 見つからなければ次回また探す
          return url;
        });
      photoUrls.set(id, p);
    }
    return photoUrls.get(id);
  }

  function forgetPhoto(id) {
    const p = photoUrls.get(id);
    photoUrls.delete(id);
    if (p) p.then((url) => url && URL.revokeObjectURL(url));
  }

  function forgetAllPhotos() {
    [...photoUrls.keys()].forEach(forgetPhoto);
  }

  function openViewer(url, caption) {
    $('viewer-img').src = url;
    $('viewer-caption').textContent = caption;
    $('photo-viewer').showModal();
  }

  // ================================================================
  // 表示
  // ================================================================
  let viewMonth = B.addMonths(new Date(), 0); // 表示中の月（1日）

  function memberName(id) {
    const m = B.MEMBERS.find((x) => x.id === id);
    return m ? m.name : id || '—';
  }

  function formatDay(dateKey) {
    const [, m, d] = dateKey.split('-').map(Number);
    return `${m}/${d}`;
  }

  function render() {
    const today = new Date();
    // 表示中の月が未来になっていたら今月に戻す（日付をまたいだ場合など）
    if (B.monthKey(viewMonth) > B.monthKey(today)) viewMonth = B.addMonths(today, 0);

    renderSyncStatus();
    $('storage-note').textContent = isRemote()
      ? 'データは Google スプレッドシートに保存されています。'
      : '試作版：データはこの端末のブラウザにだけ保存されます。右上の ⚙ からスプレッドシートとつなげます。';
    $('local-tools').hidden = isRemote();

    const s = B.summarize(expenses, B.MEMBERS, viewMonth, today);
    const isCurrent = s.period === 'current';
    const monthName = `${viewMonth.getMonth() + 1}月`;

    $('month-label').textContent = `${viewMonth.getFullYear()}年${monthName}`;
    $('next-month').disabled = isCurrent;
    $('back-today-wrap').hidden = isCurrent;

    const over = s.remaining < 0;
    const hero = document.querySelector('.hero');
    hero.classList.toggle('over', over);
    hero.classList.toggle('past', !isCurrent);
    const which = isCurrent ? '今月' : monthName;
    $('remaining-label').textContent = over
      ? `${which}の予算オーバー`
      : isCurrent ? '今月あと使える金額' : `${monthName}の残り`;
    $('remaining').textContent = B.formatYen(Math.abs(s.remaining));
    if (over) {
      $('per-day').textContent = `予算を${B.formatYen(-s.remaining)}超え${isCurrent ? 'ています' : 'ました'}`;
    } else if (isCurrent) {
      $('per-day').textContent = `1日あたり ${B.formatYen(s.perDay)}（残り${s.daysLeft}日）`;
    } else {
      $('per-day').textContent = `${monthName}は終わりました`;
    }

    const ratio = s.budget > 0 ? Math.min(100, Math.round((s.spent / s.budget) * 100)) : 0;
    $('meter-fill').style.width = `${ratio}%`;
    $('meter').setAttribute('aria-valuenow', String(ratio));

    $('budget').textContent = B.formatYen(s.budget);
    $('spent').textContent = B.formatYen(s.spent);

    // 確認待ちのうち、表示中の月の分は「まだ数えていない」と知らせる
    const pending = B.pendingExpenses(expenses);
    const pendingThisMonth = pending.filter((e) => e.date.slice(0, 7) === B.monthKey(viewMonth));
    const pendingNote = $('pending-note');
    pendingNote.hidden = pendingThisMonth.length === 0;
    if (pendingThisMonth.length) {
      const total = pendingThisMonth.reduce((sum, e) => sum + e.amount, 0);
      pendingNote.textContent = `ほかに確認待ちが${pendingThisMonth.length}件（${B.formatYen(total)}）あります`;
    }

    renderPending(pending);
    renderPersonal(which);

    $('members').replaceChildren(
      ...s.byMember.map((m) => {
        const li = document.createElement('li');
        const share = s.spent > 0 ? Math.round((m.spent / s.spent) * 100) : 0;
        li.innerHTML = '<div class="name"></div><div class="amount"></div><div class="share"></div>';
        li.querySelector('.name').textContent = `${m.name}が払った額`;
        li.querySelector('.amount').textContent = B.formatYen(m.spent);
        li.querySelector('.share').textContent = `支出全体の${share}%`;
        return li;
      })
    );

    const monthly = B.expensesInMonth(expenses, viewMonth)
      .slice()
      .sort((a, b) => (a.date === b.date ? b.id.localeCompare(a.id) : b.date.localeCompare(a.date)));

    $('list-title').textContent = `${which}の支出`;
    $('count').textContent = `${monthly.length}件`;
    $('empty').hidden = monthly.length > 0;

    $('expenses').replaceChildren(...monthly.map(renderExpense));
  }

  function renderExpense(e) {
    const li = document.createElement('li');
    li.className = 'expense';
    li.innerHTML =
      '<div class="info"><div class="title"></div><div class="meta"></div></div>' +
      '<div class="amount"></div>' +
      '<button type="button" class="delete">✕</button>';
    const label = e.memo || e.category;
    const caption = `${formatDay(e.date)}　${label}　${B.formatYen(e.amount)}`;
    const via = e.source && e.source !== 'manual' ? `・${SOURCE_LABEL[e.source] || ''}` : '';
    li.querySelector('.title').textContent = label;
    li.querySelector('.meta').textContent = `${formatDay(e.date)}・${e.category}・${memberName(e.payer)}${via}`;
    li.querySelector('.amount').textContent = B.formatYen(e.amount);

    if (e.photoId) {
      li.classList.add('has-photo');
      const thumb = document.createElement('button');
      thumb.type = 'button';
      thumb.className = 'thumb';
      thumb.setAttribute('aria-label', `${label} のレシートを見る`);
      thumb.textContent = '🧾';
      li.prepend(thumb);
      photoUrl(e.photoId).then((url) => {
        if (!url) return;
        const img = document.createElement('img');
        img.alt = '';
        img.src = url;
        thumb.replaceChildren(img);
      });
      thumb.addEventListener('click', async () => {
        const url = await photoUrl(e.photoId);
        if (url) openViewer(url, caption);
        else alert('写真を読み込めませんでした。');
      });
    }

    const del = li.querySelector('.delete');
    del.setAttribute('aria-label', `${label} ${B.formatYen(e.amount)} を削除`);
    del.addEventListener('click', async () => {
      const photoNote = e.photoId ? '（レシートの写真も消えます）' : '';
      if (!confirm(`「${label}」${B.formatYen(e.amount)} を削除しますか？${photoNote}`)) return;
      del.disabled = true;
      try {
        await store().remove(e);
        if (e.photoId) forgetPhoto(e.photoId);
      } catch (err) {
        alert(err.message);
      }
      render();
    });
    return li;
  }

  function renderPersonal(which) {
    const p = B.personalInMonth(expenses, B.MEMBERS, viewMonth);
    $('personal-section').hidden = p.items.length === 0;
    if (!p.items.length) return;
    $('personal-title').textContent = `${which}の私費`;
    $('personal-count').textContent = `${p.items.length}件`;
    $('personal-members').replaceChildren(
      ...p.byMember.map((m) => {
        const li = document.createElement('li');
        li.innerHTML = '<div class="name"></div><div class="amount"></div>';
        li.querySelector('.name').textContent = `${m.name}の私費`;
        li.querySelector('.amount').textContent = B.formatYen(m.total);
        return li;
      })
    );
    $('personal-list').replaceChildren(
      ...p.items.map((e) => {
        const li = document.createElement('li');
        li.className = 'expense';
        li.innerHTML = '<div class="info"><div class="title"></div><div class="meta"></div></div><div class="amount"></div>';
        li.querySelector('.title').textContent = e.memo || e.category;
        li.querySelector('.meta').textContent = `${formatDay(e.date)}・${e.category}・${memberName(e.payer)}`;
        li.querySelector('.amount').textContent = B.formatYen(e.amount);
        return li;
      })
    );
  }

  function renderPending(pending) {
    $('pending-section').hidden = pending.length === 0;
    $('pending-count').textContent = `${pending.length}件`;
    $('pending-list').replaceChildren(
      ...pending.map((e) => {
        const li = document.createElement('li');
        li.className = 'pending-item';
        li.innerHTML =
          '<div class="pending-main"><div class="info"><div class="title"></div><div class="meta"></div></div><div class="amount"></div></div>' +
          '<p class="dup" hidden></p>' +
          '<div class="pending-actions"><button type="button" class="secondary skip">入れない</button><button type="button" class="primary accept">家計に入れる</button></div>';
        const label = e.memo || e.category;
        li.querySelector('.title').textContent = label;
        li.querySelector('.meta').textContent = `${formatDay(e.date)}・${SOURCE_LABEL[e.source] || 'メール'}・${memberName(e.payer)}`;
        li.querySelector('.amount').textContent = B.formatYen(e.amount);

        const dupOf = e.duplicateOf && expenses.find((x) => x.id === e.duplicateOf && x.status !== 'excluded');
        if (dupOf) {
          const dup = li.querySelector('.dup');
          dup.hidden = false;
          dup.textContent = `⚠ ${formatDay(dupOf.date)}の「${dupOf.memo || dupOf.category}」${B.formatYen(dupOf.amount)}（${SOURCE_LABEL[dupOf.source] || '手入力'}）と同じ支払いかもしれません`;
        }

        li.querySelector('.accept').addEventListener('click', () => openForm(e));
        const skip = li.querySelector('.skip');
        skip.addEventListener('click', async () => {
          if (!confirm(`「${label}」${B.formatYen(e.amount)} を家計に入れませんか？`)) return;
          // スプレッドシートの返事は数秒かかることがあるので、画面は先に変える。
          // 保存できなかったら元に戻して知らせる。
          setStatusOnScreen(e.id, 'excluded');
          render();
          try {
            await store().update(e.id, { status: 'excluded' });
          } catch (err) {
            setStatusOnScreen(e.id, e.status);
            alert(`「${label}」を「入れない」にできませんでした：${err.message}`);
          }
          render();
        });
        return li;
      })
    );
  }

  // 画面上の支出の状態だけを変える（保存はしない）
  function setStatusOnScreen(id, status) {
    expenses = expenses.map((x) => (x.id === id ? Object.assign({}, x, { status }) : x));
  }

  function showMonth(date) {
    viewMonth = B.addMonths(date, 0);
    render();
  }

  // ================================================================
  // 入力フォーム（新規追加と、確認待ちの承認の両方に使う）
  // ================================================================
  const dialog = $('form-dialog');
  const form = $('expense-form');
  let reviewing = null; // 承認中の確認待ち支出。新規追加なら null。

  function radio(name, value, label, checked) {
    const wrap = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = name;
    input.value = value;
    input.checked = checked;
    const span = document.createElement('span');
    span.textContent = label;
    wrap.append(input, span);
    return wrap;
  }

  function buildOptions() {
    $('payer-options').replaceChildren(...B.MEMBERS.map((m, i) => radio('payer', m.id, m.name, i === 0)));
    $('category-options').replaceChildren(...B.CATEGORIES.map((c, i) => radio('category', c, c, i === 0)));
    $('split-owner-options').replaceChildren(...B.MEMBERS.map((m, i) => radio('splitOwner', m.id, m.name, i === 0)));
  }

  // ---- 確認待ちを「家計」と「私費」に分ける ----
  // 合計は金額欄、私費は「うち私費」欄。家計に入れるのはその差額。
  function readSplit() {
    const total = B.parseAmount($('amount').value);
    if (total === null) return { total: null };
    return Object.assign({ total }, B.splitPersonal(total, $('split-amount').value));
  }

  function updateSplitNote() {
    if (!reviewing) return;
    const s = readSplit();
    const hasPersonal = s.total !== null && !s.error && s.personal > 0;
    $('split-owner-wrap').hidden = !hasPersonal;
    $('split-error').hidden = true;
    if (s.total === null) {
      $('split-note').textContent = '';
    } else if (s.error) {
      $('split-note').textContent = '';
    } else if (hasPersonal) {
      $('split-note').textContent = `家計に入れるのは ${B.formatYen(s.household)}（私費 ${B.formatYen(s.personal)} は数えません）`;
    } else {
      $('split-note').textContent = `${B.formatYen(s.total)} をすべて家計に入れます`;
    }
  }

  $('amount').addEventListener('input', updateSplitNote);
  $('split-amount').addEventListener('input', updateSplitNote);
  // 払った人を選ぶと、誰の私費かも同じ人に合わせる（あとから変えられる）
  $('payer-options').addEventListener('change', () => {
    if (reviewing) form.elements.splitOwner.value = form.elements.payer.value;
  });

  let lastPayer = B.MEMBERS[0].id;

  // 添付予定の写真（縮小済み）
  let pendingPhoto = null;
  let previewUrl = null;
  let photoBusy = false;
  let saving = false;
  const submitButton = $('submit-button');
  const pickLabel = $('photo-pick').querySelector('span');
  const PICK_TEXT = pickLabel.textContent;

  // 入力画面を開くたび・閉じるたびに増やす。写真の読み込みが終わったとき、別の入力画面なら捨てる。
  let draftGen = 0;
  // 保存し直すときに同じ ID を使う（通信が途切れて実は保存できていた場合に、二重にならないように）
  let draftId = null;

  function setPendingPhoto(blob) {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    pendingPhoto = blob;
    previewUrl = blob ? URL.createObjectURL(blob) : null;
    $('photo-preview-img').src = previewUrl || '';
    $('photo-preview').hidden = !blob;
    $('photo-pick').hidden = !!blob;
  }

  function updateSubmitState() {
    submitButton.disabled = photoBusy || saving;
    if (saving) submitButton.textContent = '保存中…';
    else submitButton.textContent = reviewing ? '家計に入れる' : '追加する';
  }

  $('photo-input').addEventListener('change', async () => {
    const input = $('photo-input');
    const file = input.files && input.files[0];
    input.value = ''; // 同じ写真を選び直しても反応するように
    if (!file) return;
    $('photo-error').hidden = true;
    const gen = draftGen;
    photoBusy = true;
    pickLabel.textContent = '写真を読み込み中…';
    updateSubmitState();
    let blob = null;
    try {
      blob = await P.shrink(file);
    } catch (e) {
      blob = null;
    }
    if (gen !== draftGen) return; // その入力画面はもう閉じられた
    if (blob) {
      setPendingPhoto(blob);
    } else {
      $('photo-error').textContent = 'この写真は読み込めませんでした。別の写真でお試しください。';
      $('photo-error').hidden = false;
    }
    photoBusy = false;
    pickLabel.textContent = PICK_TEXT;
    updateSubmitState();
  });

  $('photo-remove').addEventListener('click', () => setPendingPhoto(null));

  function showFormError(message) {
    $('form-error').textContent = message;
    $('form-error').hidden = false;
  }

  function openForm(review) {
    reviewing = review && review.id ? review : null;
    resetDraft();
    draftId = `e-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    form.reset();
    $('photo-error').hidden = true;
    buildOptions();
    const today = new Date();
    const todayKey = B.toDateKey(today);
    $('date').max = todayKey;

    // 写真の添付は新規追加のときだけ
    $('photo-field').hidden = !!reviewing;
    $('form-title').textContent = reviewing ? '確認して家計に入れる' : '支出を追加';
    submitButton.textContent = reviewing ? '家計に入れる' : '追加する';
    $('form-source').hidden = !reviewing;
    $('split-field').hidden = !reviewing;
    $('split-owner-wrap').hidden = true;
    $('split-note').textContent = '';

    if (reviewing) {
      $('form-source').textContent = `${SOURCE_LABEL[reviewing.source] || 'メール'}から見つけた支出です。内容を直してから入れられます。`;
      $('amount').value = String(reviewing.amount);
      form.elements.payer.value = B.MEMBERS.some((m) => m.id === reviewing.payer) ? reviewing.payer : lastPayer;
      form.elements.category.value = B.CATEGORIES.includes(reviewing.category) ? reviewing.category : 'その他';
      $('date').value = reviewing.date;
      $('memo').value = reviewing.memo || '';
      form.elements.splitOwner.value = form.elements.payer.value;
      updateSplitNote();
    } else {
      form.elements.payer.value = lastPayer;
      // 過去の月を見ているときは、その月の末日を初期値にする
      $('date').value = B.monthKey(viewMonth) === B.monthKey(today)
        ? todayKey
        : B.toDateKey(new Date(viewMonth.getFullYear(), viewMonth.getMonth() + 1, 0));
    }
    $('amount-error').hidden = true;
    $('date-error').hidden = true;
    $('form-error').hidden = true;
    dialog.showModal();
    if (!reviewing) $('amount').focus();
  }

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (saving || photoBusy) return;
    $('form-error').hidden = true;

    const amount = B.parseAmount($('amount').value);
    $('amount-error').hidden = amount !== null;

    const todayKey = B.toDateKey(new Date());
    const date = /^\d{4}-\d{2}-\d{2}$/.test($('date').value) ? $('date').value : todayKey;
    const dateOk = date <= todayKey;
    $('date-error').hidden = dateOk;

    if (amount === null) { $('amount').focus(); return; }
    if (!dateOk) { $('date').focus(); return; }

    // 承認のときだけ、私費の分を分ける
    let split = { household: amount, personal: 0 };
    if (reviewing) {
      split = B.splitPersonal(amount, $('split-amount').value);
      if (split.error) {
        $('split-error').textContent = split.error === 'all'
          ? '全部が私費なら、キャンセルして「入れない」を選んでください'
          : '私費の金額を数字で入力してください（無ければ空のまま）';
        $('split-error').hidden = false;
        $('split-amount').focus();
        return;
      }
    }

    const payer = form.elements.payer.value;
    const fields = {
      date,
      payer,
      category: form.elements.category.value,
      amount,
      memo: $('memo').value.trim(),
    };

    saving = true;
    updateSubmitState();
    try {
      if (reviewing) {
        if (split.personal > 0) {
          // 私費の分は記録として「除外」の行で残す（予算には数えない）。
          // 先に追加し、同じ ID で送り直しても二重にならないようにする。
          const owner = form.elements.splitOwner.value;
          const what = fields.memo || fields.category;
          const personalRow = {
            id: draftId,
            date: fields.date,
            payer: owner,
            category: fields.category,
            amount: split.personal,
            memo: `私費（${memberName(owner)}）：${what}`.slice(0, 100),
            status: 'excluded',
          };
          fields.amount = split.household;
          fields.memo = `${what}（私費${B.formatYen(split.personal)}を除く）`.slice(0, 100);
          // 2つを同時に送って待ち時間を短くする。どちらも送り直して二重にならない
          // （追加は同じ ID、更新は同じ内容）ので、片方だけ失敗しても、もう一度押せばそろう。
          await Promise.all([
            store().add(personalRow, null),
            store().update(reviewing.id, Object.assign({ status: 'confirmed' }, fields)),
          ]);
        } else {
          await store().update(reviewing.id, Object.assign({ status: 'confirmed' }, fields));
        }
      } else {
        const expense = Object.assign({ id: draftId }, fields);
        await store().add(expense, pendingPhoto);
      }
    } catch (err) {
      // 入力内容は残したまま、もう一度試せるようにする
      showFormError(err.message || SAVE_FAILED);
      return;
    } finally {
      saving = false;
      updateSubmitState();
    }

    lastPayer = payer;
    dialog.close();
    // 追加した支出が見えるよう、その月を表示する
    const [y, m] = date.split('-').map(Number);
    showMonth(new Date(y, m - 1, 1));
  });

  // 閉じたら添付予定の写真を手放す
  function resetDraft() {
    draftGen += 1;
    photoBusy = false;
    pickLabel.textContent = PICK_TEXT;
    setPendingPhoto(null);
    updateSubmitState();
  }
  dialog.addEventListener('close', () => { resetDraft(); reviewing = null; draftId = null; });
  $('photo-viewer').addEventListener('close', () => { $('viewer-img').src = ''; });
  // 写真の外側をタップしても閉じる
  $('photo-viewer').addEventListener('click', (ev) => {
    if (ev.target === $('photo-viewer')) $('photo-viewer').close();
  });

  $('open-form').addEventListener('click', () => openForm(null));
  $('cancel').addEventListener('click', () => dialog.close());
  $('prev-month').addEventListener('click', () => showMonth(B.addMonths(viewMonth, -1)));
  $('next-month').addEventListener('click', () => showMonth(B.addMonths(viewMonth, 1)));
  $('back-today').addEventListener('click', () => showMonth(new Date()));
  $('refresh').addEventListener('click', refresh);

  // ---- 端末内モードだけの操作 ----
  $('clear-all').addEventListener('click', () => {
    if (!confirm('すべての支出（サンプル・レシートの写真も含む）を消して、空の状態から始めますか？')) return;
    replaceAll([]);
  });

  $('reset').addEventListener('click', () => {
    if (!confirm('入力した支出とレシートの写真を消して、サンプルデータに戻しますか？')) return;
    replaceAll(B.sampleExpenses(new Date()));
  });

  function replaceAll(list) {
    if (isRemote()) return;
    if (!mutate(() => list)) {
      alert(SAVE_FAILED);
    } else {
      forgetAllPhotos();
      P.clear().catch(() => {});
    }
    showMonth(new Date());
  }

  // ================================================================
  // 設定（スプレッドシートとつなぐ）
  // ================================================================
  const settings = $('settings-dialog');

  function openSettings() {
    $('settings-error').hidden = true;
    $('remote-url').value = remoteConfig ? remoteConfig.url : '';
    $('remote-token').value = remoteConfig ? remoteConfig.token : '';
    $('settings-state').textContent = isRemote()
      ? '今はスプレッドシートにつながっています。'
      : '今はこの端末だけで使っています。';
    $('settings-save').textContent = isRemote() ? '保存する' : 'つなぐ';
    $('settings-disconnect-wrap').hidden = !isRemote();
    $('settings-migrate-note').hidden = isRemote();
    settings.showModal();
  }

  function settingsError(message) {
    $('settings-error').textContent = message;
    $('settings-error').hidden = false;
  }

  $('settings-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    $('settings-error').hidden = true;
    const config = { url: $('remote-url').value.trim(), token: $('remote-token').value.trim() };
    if (!R.isValidUrl(config.url)) return settingsError('URL は https:// で始まる、Apps Script のウェブアプリ URL を入れてください');
    if (!config.token) return settingsError('合言葉を入れてください');

    const btn = $('settings-save');
    btn.disabled = true;
    btn.textContent = '確認中…';
    try {
      // 実際に読めることを確かめてから切り替える
      const list = await R.list(config);
      switchConnection();
      R.setConfig(config);
      remoteConfig = R.getConfig();
      forgetAllPhotos();
      expenses = list;
      lastSyncedAt = new Date();
      syncError = '';
      writeRemoteCache();
      settings.close();
      showMonth(new Date());
    } catch (e) {
      settingsError(`つなげませんでした：${e.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = isRemote() ? '保存する' : 'つなぐ';
    }
  });

  $('settings-disconnect').addEventListener('click', () => {
    if (!confirm('スプレッドシートとつなぐのをやめて、この端末だけで使いますか？（スプレッドシートのデータは消えません）')) return;
    switchConnection();
    R.clearConfig();
    remoteConfig = null;
    localStorage.removeItem(REMOTE_CACHE_KEY);
    forgetAllPhotos();
    loadLocal();
    settings.close();
    showMonth(new Date());
  });

  $('open-settings').addEventListener('click', openSettings);
  $('settings-cancel').addEventListener('click', () => settings.close());

  // ================================================================
  // 起動・再表示
  // ================================================================

  // 別タブでの変更を反映する（端末内モード）
  window.addEventListener('storage', (ev) => {
    if (!isRemote() && (ev.key === STORAGE_KEY || ev.key === null)) {
      reloadFromStorage();
      render();
    }
  });

  // アプリに戻ってきたとき、最新のデータと日付で表示し直す
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (isRemote()) {
      // 30秒以内に読んだばかりなら読み直さない
      if (!lastSyncedAt || Date.now() - lastSyncedAt.getTime() > 30000) refresh();
      else render();
    } else {
      reloadFromStorage();
      render();
    }
  });

  if (isRemote()) {
    expenses = readRemoteCache();
    render();
    refresh();
  } else {
    loadLocal();
    render();
  }
})();
