// The chosen save folder. A directory handle can't go in chrome.storage, so it lives in IndexedDB.
function folderDb(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('save-folder', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', mode);
      const request = run(tx.objectStore('kv'));
      tx.oncomplete = () => { open.result.close(); resolve(request.result); };
      tx.onerror = () => reject(tx.error);
    };
  });
}

const getFolder = () => folderDb('readonly', store => store.get('dir'));
const setFolder = dir => folderDb('readwrite', store => store.put(dir, 'dir'));
const clearFolder = () => folderDb('readwrite', store => store.delete('dir'));

// Messages between extension pages can't carry a Blob, so it is handed over through the same store
const putBlob = (key, blob) => folderDb('readwrite', store => store.put(blob, key));
async function takeBlob(key) {
  const blob = await folderDb('readonly', store => store.get(key));
  await folderDb('readwrite', store => store.delete(key));
  return blob;
}

async function folderReady(dir) {
  return !!dir && (await dir.queryPermission({ mode: 'readwrite' })) === 'granted';
}

let folderWrites = Promise.resolve();

/** Write `blob` to `path` ("sub/dirs/name.ext") inside `root`. */
function writeToFolder(root, path, blob, overwrite) {
  const write = async () => {
    const parts = path.split('/');
    let name = parts.pop();
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    if (!overwrite) name = await freeName(dir, name);
    const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await writable.write(blob);
    await writable.close();
  };
  if (overwrite) return write();
  // One at a time, so two files with the same name can't both claim it
  const result = folderWrites.then(write);
  folderWrites = result.catch(() => {});
  return result;
}

/** "name.zip", or "name (1).zip" and so on if taken. */
async function freeName(dir, name) {
  const dot = name.lastIndexOf('.');
  for (let n = 0; ; n++) {
    const candidate = n ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : name;
    try {
      await dir.getFileHandle(candidate);
    } catch (err) {
      if (err.name === 'NotFoundError') return candidate;
      throw err;
    }
  }
}
