// Runs in its own tab: a folder picker opened from the popup would close the popup.
const message = document.getElementById('message');
const allowBtn = document.getElementById('allowBtn');
const chooseBtn = document.getElementById('chooseBtn');
const skipBtn = document.getElementById('skipBtn');

/** Start the download that was waiting for a folder, if any. */
async function finish(text) {
  const { pending } = await chrome.storage.session.get('pending');
  if (pending) {
    await chrome.storage.session.remove('pending');
    chrome.runtime.sendMessage(pending);
    text += ` Downloading ${pending.chapters.length} chapter(s).`;
  }
  message.textContent = pending ? `${text} Keep this tab open until they finish.` : `${text} You can close this tab.`;
  allowBtn.hidden = chooseBtn.hidden = skipBtn.hidden = true;
}

if (!window.showDirectoryPicker) {
  chooseBtn.hidden = true;
  message.textContent = 'This browser has folder access turned off. In Brave, open brave://flags/#file-system-access-api, '
    + 'set it to Enabled and relaunch. Or turn off "Ask where to save each file" in the browser\'s download settings.';
}

// The browser can drop access after a restart; one click gives it back
getFolder().then(async dir => {
  if (!dir || !window.showDirectoryPicker || await folderReady(dir)) return;
  allowBtn.textContent = `Allow saving to "${dir.name}"`;
  allowBtn.hidden = false;
  allowBtn.onclick = async () => {
    if (await dir.requestPermission({ mode: 'readwrite' }) === 'granted') finish(`Saving to "${dir.name}".`);
  };
});

chooseBtn.addEventListener('click', async () => {
  try {
    const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
    await setFolder(dir);
    await chrome.storage.local.remove('skipFolder');
    await finish(`Saving to "${dir.name}".`);
  } catch (err) {
    if (err.name !== 'AbortError') message.textContent = `Could not use that folder: ${err.message}`;
  }
});

skipBtn.addEventListener('click', async () => {
  await clearFolder();
  await chrome.storage.local.set({ skipFolder: true });
  await finish('Using normal browser downloads.');
});

chrome.runtime.onMessage.addListener(({ action, type }) => {
  if (action === 'downloadProgress' && type === 'allDone') message.textContent = 'All downloads finished. You can close this tab.';
});
