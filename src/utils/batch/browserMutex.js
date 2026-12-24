// 临界区只允许同步读写本地状态。网络请求及任务执行一律在锁外。
export async function withBrowserMutex(key, action, env = globalThis) {
  const run = () => env.indexedDB ? inTransaction(key, action, env.indexedDB) : action();
  if (env.navigator?.locks?.request) {
    return env.navigator.locks.request("xyzw:" + key, { mode: "exclusive" }, run);
  }
  if (!env.indexedDB) throw new Error("浏览器不支持跨页互斥");
  return run();
}

function inTransaction(key, action, database) {
  // 同一个对象仓库上的 readwrite 事务会串行执行，包括不同页面上的事务。
  return new Promise((resolve, reject) => {
    const open = database.open("xyzw_batch_mutex_v1", 1);
    let blocked = false;
    open.onupgradeneeded = () => open.result.createObjectStore("mutex");
    open.onblocked = () => { blocked = true; reject(new Error("互斥存储被阻塞")); };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => db.close();
      try {
        const tx = db.transaction("mutex", "readwrite");
        const store = tx.objectStore("mutex");
        let result, failure;
        tx.oncomplete = () => { db.close(); resolve(result); };
        tx.onabort = () => { db.close(); reject(failure || tx.error || new Error("互斥事务中止")); };
        const read = store.get(key);
        read.onsuccess = () => {
          try {
            // 计划的最新登记分钟随事务提交，独立于 localStorage 在其他进程的可见时间。
            result = action({ previous: read.result, remember: value => store.put(value, key) });
            if (result?.then) throw new Error("互斥操作必须同步完成");
          } catch (error) { failure = error; tx.abort(); }
        };
      } catch (error) { db.close(); reject(error); }
    };
  });
}
