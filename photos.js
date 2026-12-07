// レシート写真の保存（IndexedDB）と縮小。
// 写真は大きいので localStorage ではなく IndexedDB に入れ、支出には photoId だけを持たせる。
(function (root) {
  'use strict';

  const DB_NAME = 'household-budget-photos';
  const STORE = 'photos';
  const MAX_SIDE = 1600; // レシートの文字が読める程度の長辺（px）
  const QUALITY = 0.8;

  let dbPromise = null;

  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!root.indexedDB) {
          reject(new Error('IndexedDB が使えません'));
          return;
        }
        const req = root.indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      // 失敗したら次回また開き直せるようにする
      dbPromise.catch(() => { dbPromise = null; });
    }
    return dbPromise;
  }

  function run(mode, action) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, mode);
          const req = action(tx.objectStore(STORE));
          tx.oncomplete = () => resolve(req ? req.result : undefined);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('保存が中断されました'));
        })
    );
  }

  const put = (id, blob) => run('readwrite', (s) => s.put(blob, id));
  const get = (id) => run('readonly', (s) => s.get(id));
  const remove = (id) => run('readwrite', (s) => s.delete(id));
  const clear = () => run('readwrite', (s) => s.clear());

  // 画像ファイルを長辺 MAX_SIDE 以下の JPEG に縮小する。
  // 写真の向き（EXIF）はブラウザが <img> の表示時に反映するので、そのまま描けば正しい向きになる。
  function shrink(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff'; // 透過 PNG の背景を白に
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error('画像を変換できませんでした'))),
          'image/jpeg',
          QUALITY
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('画像を読み込めませんでした'));
      };
      img.src = url;
    });
  }

  root.Photos = { put, get, remove, clear, shrink };
})(window);
