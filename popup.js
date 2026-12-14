document.addEventListener('DOMContentLoaded', () => {
  const downloadChapterBtn = document.getElementById('downloadChapterBtn');
  const mangaView = document.getElementById('mangaView');
  const languageSelect = document.getElementById('languageSelect');
  const scanlatorSelect = document.getElementById('scanlatorSelect');
  const chapterListDiv = document.getElementById('chapterList');
  const downloadSelectedBtn = document.getElementById('downloadSelectedBtn');
  const statusDiv = document.getElementById('status');
  const selectAllCheckbox = document.getElementById('selectAllCheckbox');
  const selectionCounter = document.getElementById('selectionCounter');

  // Progress elements
  const progressContainer = document.getElementById('progressContainer');
  const progressBar = document.getElementById('progressBar');
  const progressText = document.getElementById('progressText');

  const downloadAsInput = document.getElementById('downloadAs');
  const concurrentChaptersInput = document.getElementById('concurrentChapters');
  const concurrentImagesInput = document.getElementById('concurrentImages');
  const retryCountInput = document.getElementById('retryCount');
  const retryDelayInput = document.getElementById('retryDelay');
  const dataSaverInput = document.getElementById('dataSaver');
  const includeChapterNumberInput = document.getElementById('includeChapterNumber');
  const saveSettingsBtn = document.getElementById('saveSettingsBtn');
  const settingsStatusDiv = document.getElementById('settingsStatus');
  const folderName = document.getElementById('folderName');
  const chooseFolderBtn = document.getElementById('chooseFolderBtn');

  const tabButtons = document.querySelectorAll('.tab');
  const panels = document.querySelectorAll('.panel');

  let currentTab;
  let mangaTitle = 'Manga';
  let mangaUuid = null;
  let lastCheckedCheckbox = null;
  let allChapters = [];

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    currentTab = tabs[0];
    const url = currentTab.url || '';

    if (url.includes('mangadex.org/chapter/')) {
      downloadChapterBtn.hidden = false;
    } else if (url.includes('mangadex.org/title/')) {
      mangaView.hidden = false;
      mangaUuid = extractMangaUuid(url);
      requestChaptersFromApi(languageSelect.value);
    } else {
      statusDiv.textContent = 'Not a valid MangaDex page.';
    }
  });

  loadAndDisplaySettings();

  // --- Tabs ---
  tabButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.dataset.tab;
      tabButtons.forEach(b => b.classList.remove('active'));
      panels.forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(tabId).classList.add('active');
    });
  });

  // --- Download Current Chapter ---
  downloadChapterBtn.addEventListener('click', () => {
    statusDiv.textContent = 'Starting chapter download...';
    const chapterId = extractChapterUuid(currentTab.url);
    if (!chapterId) {
      statusDiv.textContent = 'Error: Could not find chapter ID.';
      return;
    }

    chrome.runtime.sendMessage({
      action: 'downloadSingleChapter',
      url: currentTab.url,
    }, (resp) => {
      if (resp?.ok) {
        statusDiv.textContent = `Queued: ${resp.name}`;
        showProgress();
      } else {
        statusDiv.textContent = `Error: ${resp?.error || 'Unknown'}`;
      }
    });
  });

  // --- Language Select ---
  languageSelect.addEventListener('change', () => {
    requestChaptersFromApi(languageSelect.value);
  });

  // --- Scanlator Select ---
  scanlatorSelect.addEventListener('change', () => renderChapterList());

  // --- Select All ---
  selectAllCheckbox.addEventListener('change', () => {
    const checkboxes = chapterListDiv.querySelectorAll('input[type="checkbox"]');
    checkboxes.forEach(cb => { cb.checked = selectAllCheckbox.checked; });
    updateSelectionState();
  });

  // --- Shift+Click Range ---
  chapterListDiv.addEventListener('click', (e) => {
    const checkbox = e.target.closest('input[type="checkbox"]');
    if (!checkbox) return;
    if (e.shiftKey && lastCheckedCheckbox) {
      const checkboxes = Array.from(chapterListDiv.querySelectorAll('input[type="checkbox"]'));
      const start = checkboxes.indexOf(lastCheckedCheckbox);
      const end = checkboxes.indexOf(checkbox);
      if (start !== -1 && end !== -1) {
        const [lo, hi] = start < end ? [start, end] : [end, start];
        for (let i = lo; i <= hi; i++) checkboxes[i].checked = checkbox.checked;
      }
    }
    lastCheckedCheckbox = checkbox;
    updateSelectionState();
  });

  // --- Download Selected ---
  downloadSelectedBtn.addEventListener('click', async () => {
    // Releases sharing a number and title get the scanlator added to the file name
    const nameKey = ch => `${ch.chapter}|${ch.title.toLowerCase()}`;
    const counts = {};
    allChapters.forEach(ch => { counts[nameKey(ch)] = (counts[nameKey(ch)] || 0) + 1; });
    const ids = new Set(Array.from(chapterListDiv.querySelectorAll('input:checked'), cb => cb.dataset.chapterId));
    const selected = allChapters.filter(ch => ids.has(ch.id)).map(ch => ({
      id: ch.id,
      chapter: ch.chapter,
      title: ch.title,
      tag: counts[nameKey(ch)] > 1 ? groupsOf(ch).join(' & ') : '',
    }));

    if (selected.length === 0) return;

    statusDiv.textContent = `Queuing ${selected.length} chapters...`;
    downloadSelectedBtn.disabled = true;
    showProgress();

    const message = { action: 'downloadChapters', chapters: selected, mangaTitle };
    if (await needsFolder()) {
      // folder.js sends this once a folder is picked
      await chrome.storage.session.set({ pending: message });
      chrome.tabs.create({ url: 'folder.html' });
      return;
    }

    chrome.runtime.sendMessage(message, (resp) => {
      if (resp?.ok) {
        statusDiv.textContent = `Queued ${resp.queued} chapters.`;
      } else {
        statusDiv.textContent = `Error: ${resp?.error || 'Unknown'}`;
        downloadSelectedBtn.disabled = false;
      }
    });
  });

  // --- Save folder ---
  getFolder().then(dir => { if (dir) folderName.textContent = dir.name; });
  chooseFolderBtn.addEventListener('click', async () => {
    await chrome.storage.session.remove('pending');
    chrome.tabs.create({ url: 'folder.html' });
  });

  async function needsFolder() {
    if (!window.showDirectoryPicker) return false;
    const { skipFolder } = await chrome.storage.local.get('skipFolder');
    return !skipFolder && !(await folderReady(await getFolder()));
  }

  // --- Settings ---
  saveSettingsBtn.addEventListener('click', async () => {
    const newSettings = {
      downloadAs: downloadAsInput.value,
      concurrentChapters: parseInt(concurrentChaptersInput.value, 10),
      concurrentImages: parseInt(concurrentImagesInput.value, 10),
      retryCount: parseInt(retryCountInput.value, 10),
      retryDelay: parseInt(retryDelayInput.value, 10),
      dataSaver: dataSaverInput.checked,
      includeChapterNumber: includeChapterNumberInput.checked,
    };
    await saveSettings(newSettings);
    settingsStatusDiv.textContent = '✓ Settings saved';
    settingsStatusDiv.style.opacity = '1';
    setTimeout(() => { settingsStatusDiv.style.opacity = '0'; }, 2000);
  });

  // --- Progress Listener ---
  chrome.runtime.onMessage.addListener((request) => {
    if (request.action === 'downloadProgress') {
      updateProgressDisplay(request);
    }
  });

  // ============================================================
  //  API-based chapter listing
  // ============================================================
  function resetChapterList() {
    chapterListDiv.innerHTML = '';
    downloadSelectedBtn.disabled = true;
    selectAllCheckbox.checked = false;
    updateIndeterminate(selectAllCheckbox, false);
    selectionCounter.textContent = '0 selected';
    lastCheckedCheckbox = null;
  }

  function groupsOf(ch) {
    return ch.groups.length ? ch.groups : ['No Group'];
  }

  function requestChaptersFromApi(lang) {
    statusDiv.textContent = 'Loading chapters...';
    resetChapterList();
    allChapters = [];
    scanlatorSelect.replaceChildren(new Option('All scanlators', ''));

    if (!mangaUuid) {
      statusDiv.textContent = 'Error: No manga UUID found.';
      return;
    }

    chrome.runtime.sendMessage({
      action: 'fetchChapterList',
      url: currentTab.url,
      language: lang,
      mangaTitle,
    }, (response) => {
      if (!response || !response.ok) {
        statusDiv.textContent = `API error: ${response?.error || 'No response'}`;
        return;
      }
      mangaTitle = response.mangaTitle || mangaTitle;
      allChapters = response.chapters;
      populateScanlators();
      renderChapterList();
    });
  }

  function populateScanlators() {
    const counts = new Map();
    allChapters.forEach(ch => groupsOf(ch).forEach(g => counts.set(g, (counts.get(g) || 0) + 1)));
    [...counts].sort((a, b) => a[0].localeCompare(b[0])).forEach(([name, n]) => {
      scanlatorSelect.add(new Option(`${name} (${n})`, name));
    });
  }

  function renderChapterList() {
    const group = scanlatorSelect.value;
    const chapters = group ? allChapters.filter(ch => groupsOf(ch).includes(group)) : allChapters;
    resetChapterList();
    if (chapters.length === 0) {
      statusDiv.textContent = 'No chapters found for this language.';
      selectionCounter.textContent = '0 selected';
      return;
    }

    chapters.forEach(ch => {
      // A <label> row: a click anywhere in it toggles its checkbox
      const item = document.createElement('label');
      item.className = 'chapter-item';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.chapterId = ch.id;

      const chkCustom = document.createElement('span');
      chkCustom.className = 'chk-custom';

      const label = document.createElement('span');
      label.className = 'ch-label';
      const volStr = ch.volume && ch.volume !== 'none' ? `[Vol.${ch.volume}] ` : '';
      const num = ch.chapter ? `Ch. ${ch.chapter}` : 'Oneshot';
      label.textContent = `${volStr}${num}${ch.title ? ` - ${ch.title}` : ''} · ${groupsOf(ch).join(' & ')}`;
      label.title = label.textContent;

      item.appendChild(checkbox);
      item.appendChild(chkCustom);
      item.appendChild(label);
      chapterListDiv.appendChild(item);
    });

    selectionCounter.textContent = `0 of ${chapters.length} selected`;
    statusDiv.textContent = `Found ${chapters.length} chapters.`;
  }

  // ============================================================
  //  Progress Display
  // ============================================================
  function showProgress() {
    progressContainer.hidden = false;
    progressBar.style.width = '0%';
    progressText.textContent = 'Initializing…';
  }

  function updateProgressDisplay(data) {
    progressContainer.hidden = false;

    switch (data.type) {
      case 'chapterStart':
        progressText.textContent = `Downloading: ${data.chapterTitle || ''}`;
        progressBar.style.width = '0%';
        break;
      case 'chapterImages':
        progressText.textContent = `${data.chapterTitle}: 0/${data.totalImages} pages`;
        break;
      case 'imageProgress':
        progressBar.style.width = `${data.percent}%`;
        progressText.textContent = `${data.completed}/${data.total} pages`;
        break;
      case 'chapterDone':
        progressText.textContent = `✓ ${data.chapterTitle} done`;
        progressBar.style.width = '100%';
        break;
      case 'allDone':
        progressText.textContent = '✓ All downloads complete!';
        progressBar.style.width = '100%';
        setTimeout(() => { progressContainer.hidden = true; }, 3000);
        break;
    }
  }

  // ============================================================
  //  Selection State
  // ============================================================
  function updateSelectionState() {
    const checkboxes = chapterListDiv.querySelectorAll('input[type="checkbox"]');
    const checkedCount = chapterListDiv.querySelectorAll('input:checked').length;
    const totalCount = checkboxes.length;
    downloadSelectedBtn.disabled = checkedCount === 0;
    const allChecked = totalCount > 0 && checkedCount === totalCount;
    selectAllCheckbox.checked = allChecked;
    updateIndeterminate(selectAllCheckbox, !allChecked && checkedCount > 0);
    selectionCounter.textContent = `${checkedCount} of ${totalCount} selected`;
  }

  function updateIndeterminate(checkbox, state) {
    checkbox.indeterminate = state;
    // Style parent's .checkmark based on indeterminate state
    const checkmark = checkbox.parentElement?.querySelector('.checkmark');
    if (checkmark) {
      checkmark.style.setProperty('--indet', state ? '1' : '0');
    }
  }

  // ============================================================
  //  Helpers
  // ============================================================
  function extractMangaUuid(url) {
    const m = url.match(/mangadex\.org\/title\/([a-f0-9-]+)/i);
    return m ? m[1] : null;
  }

  function extractChapterUuid(url) {
    const m = url.match(/mangadex\.org\/chapter\/([a-f0-9-]+)/i);
    return m ? m[1] : null;
  }

  async function loadAndDisplaySettings() {
    const s = await getSettings();
    downloadAsInput.value = s.downloadAs;
    concurrentChaptersInput.value = s.concurrentChapters;
    concurrentImagesInput.value = s.concurrentImages;
    retryCountInput.value = s.retryCount;
    retryDelayInput.value = s.retryDelay;
    dataSaverInput.checked = s.dataSaver;
    includeChapterNumberInput.checked = s.includeChapterNumber;
  }
});
