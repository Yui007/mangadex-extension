importScripts('lib/jszip.min.js', 'folder-store.js');

// ============================================================
//  MangaDex API Constants
// ============================================================
const API_BASE = 'https://api.mangadex.org';
const API_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Origin': 'https://mangadex.org',
  'Referer': 'https://mangadex.org/',
};

// ============================================================
//  Settings
// ============================================================
const DEFAULTS = {
  downloadAs: 'zip',
  concurrentChapters: 3,
  concurrentImages: 5,
  retryCount: 3,
  retryDelay: 1000,
  dataSaver: false,
  includeChapterNumber: false,
};

let settings = { ...DEFAULTS };
let chapterQueue = [];
let activeChapterWorkers = 0;

async function getSettings() {
  return new Promise(resolve => {
    chrome.storage.sync.get(DEFAULTS, s => resolve(s));
  });
}

async function loadSettings() {
  settings = await getSettings();
}

loadSettings();
chrome.storage.onChanged.addListener(loadSettings);

// ============================================================
//  Declarative Net Request (DNR) Rules
// ============================================================
const RULES = [
  {
    id: 1,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        {
          header: 'Referer',
          operation: 'set',
          value: 'https://mangadex.org/'
        }
      ]
    },
    condition: {
      urlFilter: '*://*.mangadex.network/*',
      resourceTypes: ['xmlhttprequest', 'main_frame', 'sub_frame', 'other', 'image']
    }
  },
  {
    id: 2,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        {
          header: 'Referer',
          operation: 'set',
          value: 'https://mangadex.org/'
        }
      ]
    },
    condition: {
      urlFilter: '*://uploads.mangadex.org/*',
      resourceTypes: ['xmlhttprequest', 'main_frame', 'sub_frame', 'other', 'image']
    }
  }
];

async function setupNetRequestRules() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [1, 2],
      addRules: RULES
    });
    console.log('[bg] DNR rules registered successfully.');
  } catch (err) {
    console.error('[bg] Failed to register DNR rules:', err);
  }
}

setupNetRequestRules();

// ============================================================
//  Utility Functions
// ============================================================
function sanitize(text) {
  return (text || '').toString()
    .replace(/[<>:"/\\|?*~\p{Cc}\p{Cf}]+/gu, '')
    .slice(0, 150)
    .replace(/^[.\s]+|[.\s]+$/g, '');
}

/** "Ch.1 - Title"; `tag` (scanlator) only tells apart releases with the same number and title. */
function buildChapterName({ chapter, title, tag }, includeNumber = true) {
  const num = chapter ? `Ch.${chapter}` : '';
  const text = sanitize((title || '').replace(/^(?:chapter|ch\.?)\s*\d+(?:\.\d+)?\b[:\-\s.]*/i, ''));
  const base = [includeNumber && num, text].filter(Boolean).join(' - ') || num || 'Oneshot';
  return sanitize(tag ? `${base} [${tag}]` : base);
}

// ============================================================
//  Downloads
// ============================================================
// If another extension watches download names (IDM does), Chrome drops the
// `filename` given to download() and saves "download.zip". Suggesting it again
// from our own listener fixes that. The listener stays until our downloads have
// finished (removing it sooner discards the suggestions), then goes, so we don't
// do the same to anyone else's downloads.
const pendingNames = new Map(); // url -> [{ filename, conflictAction }]
let activeDownloads = 0;

function suggestName(item, suggest) {
  const wanted = item.byExtensionId === chrome.runtime.id && pendingNames.get(item.url)?.shift();
  if (wanted) suggest(wanted);
  else suggest();
}

/** chrome.downloads.download that keeps the file name; resolves once saved. */
function startDownload(url, filename, conflictAction) {
  if (activeDownloads++ === 0) chrome.downloads.onDeterminingFilename.addListener(suggestName);
  if (!pendingNames.has(url)) pendingNames.set(url, []);
  pendingNames.get(url).push({ filename, conflictAction });

  return new Promise((resolve, reject) => {
    let id;
    const done = (error) => {
      chrome.downloads.onChanged.removeListener(onChanged);
      if (--activeDownloads === 0) {
        chrome.downloads.onDeterminingFilename.removeListener(suggestName);
        pendingNames.clear();
      }
      if (error) reject(error);
      else resolve(id);
    };
    const onChanged = (delta) => {
      if (delta.id !== id) return;
      if (delta.state?.current === 'complete') done();
      else if (delta.state?.current === 'interrupted') done(new Error(`Interrupted: ${delta.error?.current}`));
    };
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.download({ url, filename, conflictAction }, (downloadId) => {
      if (chrome.runtime.lastError) done(new Error(chrome.runtime.lastError.message));
      else id = downloadId;
    });
  });
}

let creatingOffscreen;

/** The offscreen page makes blob URLs and PDFs, which a service worker can't. */
function ensureOffscreen() {
  creatingOffscreen ||= (async () => {
    if (await chrome.offscreen.hasDocument()) return;
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Create download URLs and PDFs.',
    });
  })().finally(() => { creatingOffscreen = null; });
  return creatingOffscreen;
}

// A blob URL is a short string. A data URL holds the whole file, and Chrome copies it
// around for every download, including to other extensions: slow and memory hungry.
async function createBlobUrl(blob) {
  await ensureOffscreen();
  const key = crypto.randomUUID();
  await putBlob(key, blob);
  return chrome.runtime.sendMessage({ action: 'blobUrl', key });
}

/** Into the chosen folder if there is one (no "Save As" prompt), else a normal download. */
async function saveFile(blob, filename, overwrite) {
  try {
    const dir = await getFolder();
    if (await folderReady(dir)) return await writeToFolder(dir, filename, blob, overwrite);
  } catch (err) {
    console.warn(`[save] Folder write failed for ${filename}, downloading instead:`, err);
  }
  const url = await createBlobUrl(blob);
  try {
    await startDownload(url, filename, overwrite ? 'overwrite' : 'uniquify');
  } finally {
    chrome.runtime.sendMessage({ action: 'revokeBlobUrl', url }).catch(() => {});
  }
}

// ============================================================
//  MangaDex API Methods
// ============================================================

/** Extract manga UUID from a MangaDex title URL */
function parseMangaUuid(url) {
  const m = url.match(/mangadex\.org\/title\/([a-f0-9-]+)/i);
  return m ? m[1] : null;
}

/** Extract chapter UUID from a MangaDex chapter URL */
function parseChapterUuid(url) {
  const m = url.match(/mangadex\.org\/chapter\/([a-f0-9-]+)/i);
  return m ? m[1] : null;
}

async function apiGet(path) {
  const res = await fetch(`${API_BASE}${path}`, { headers: API_HEADERS });
  if (!res.ok) throw new Error(`API ${res.status}`);
  return res.json();
}

function pickTitle(attributes) {
  const titles = attributes?.title || {};
  return titles.en || Object.values(titles)[0] || 'Manga';
}

function toChapter({ id, attributes, relationships }) {
  return {
    id,
    chapter: attributes.chapter,
    title: attributes.title || '',
    volume: attributes.volume,
    groups: relationships
      .filter(r => r.type === 'scanlation_group' && r.attributes)
      .map(r => r.attributes.name),
  };
}

/** Fetch every release (one per scanlator) of every chapter */
async function apiGetChapters(mangaUuid, langCode) {
  // Lang code map: gb → en, br → pt-br, etc.
  const langMap = {
    gb: 'en', br: 'pt-br', ru: 'ru', 'es-la': 'es-la',
    fr: 'fr', id: 'id', vn: 'vi',
  };
  const lang = langMap[langCode] || 'en';
  const limit = 500;
  const chapters = [];

  for (let offset = 0, total = 1; offset < total; offset += limit) {
    const params = new URLSearchParams({
      limit, offset,
      'translatedLanguage[]': lang,
      'includes[]': 'scanlation_group',
      'order[volume]': 'asc',
      'order[chapter]': 'asc',
      includeExternalUrl: 0,
      includeEmptyPages: 0,
      includeFuturePublishAt: 0,
    });
    for (const r of ['safe', 'suggestive', 'erotica', 'pornographic']) params.append('contentRating[]', r);
    const json = await apiGet(`/manga/${mangaUuid}/feed?${params}`);
    total = json.total;
    chapters.push(...json.data.map(toChapter));
  }
  // Sort ascending by chapter number
  chapters.sort((a, b) => (parseFloat(a.chapter) || 0) - (parseFloat(b.chapter) || 0));
  return chapters;
}

/** Fetch chapter images from MD@Home server */
async function apiGetChapterImages(chapterId) {
  const url = `${API_BASE}/at-home/server/${chapterId}?forcePort443=false`;
  const res = await fetch(url, { headers: API_HEADERS });
  if (!res.ok) throw new Error(`API at-home ${res.status}`);
  const json = await res.json();
  const { baseUrl, chapter } = json;
  const imageList = settings.dataSaver ? chapter.dataSaver : chapter.data;
  const hash = chapter.hash;
  const qualityPath = settings.dataSaver ? 'data-saver' : 'data';
  return imageList.map(f => `${baseUrl}/${qualityPath}/${hash}/${f}`);
}

// ============================================================
//  Message Handlers
// ============================================================
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  (async () => {
    try {
      switch (request.action) {

        // --- Popup requests chapter list for a manga URL ---
        case 'fetchChapterList': {
          const mangaUuid = parseMangaUuid(request.url);
          if (!mangaUuid) throw new Error('Could not extract manga UUID from URL');
          const [chapters, manga] = await Promise.all([
            apiGetChapters(mangaUuid, request.language || 'gb'),
            apiGet(`/manga/${mangaUuid}`),
          ]);
          sendResponse({ ok: true, chapters, mangaTitle: pickTitle(manga.data.attributes) });
          return;
        }

        // --- Popup triggers batch download of selected chapters ---
        case 'downloadChapters': {
          await loadSettings();
          // chapters: [{ id, chapter, title, tag }]
          chapterQueue.unshift(...request.chapters.map(ch => ({
            ...ch,
            name: buildChapterName(ch),
            mangaTitle: request.mangaTitle,
          })));
          processChapterQueue();
          sendResponse({ ok: true, queued: request.chapters.length });
          return;
        }

        // --- Download single chapter from current tab (fallback) ---
        case 'downloadSingleChapter': {
          await loadSettings();
          const chapterId = parseChapterUuid(request.url);
          if (!chapterId) throw new Error('Could not extract chapter UUID from URL');
          const { data } = await apiGet(`/chapter/${chapterId}?includes[]=manga`);
          const info = toChapter(data);
          const chapter = {
            ...info,
            name: buildChapterName(info),
            mangaTitle: pickTitle(data.relationships.find(r => r.type === 'manga')?.attributes),
          };
          chapterQueue.unshift(chapter);
          processChapterQueue();
          sendResponse({ ok: true, name: chapter.name });
          return;
        }

        // --- Handle PDF downloads from offscreen document ---
        case 'downloadPdf': {
          await saveFile(await takeBlob(request.key), request.filename, false);
          sendResponse({ ok: true });
          return;
        }
      }
    } catch (err) {
      console.error('[bg] Handler error:', err);
      sendResponse({ ok: false, error: err.message });
    }
  })();
  return true; // keep channel open for async response
});

// ============================================================
//  Queue Processing
// ============================================================
function processChapterQueue() {
  while (activeChapterWorkers < settings.concurrentChapters && chapterQueue.length > 0) {
    activeChapterWorkers++;
    const chapter = chapterQueue.shift();
    processChapter(chapter);
  }
  if (chapterQueue.length === 0 && activeChapterWorkers === 0) {
    broadcastProgress({ type: 'allDone', message: 'All chapters downloaded.' });
  }
}

/** Send progress update to popup */
function broadcastProgress(data) {
  chrome.runtime.sendMessage({ action: 'downloadProgress', ...data }).catch(() => {
    // popup may not be open, ignore
  });
}

// ============================================================
//  Chapter Processing
// ============================================================
async function processChapter(chapter) {
  try {
    broadcastProgress({
      type: 'chapterStart',
      chapterTitle: chapter.name,
      mangaTitle: chapter.mangaTitle,
      index: activeChapterWorkers,
    });

    // Get image URLs from API
    const imageUrls = await apiGetChapterImages(chapter.id);
    if (imageUrls.length === 0) {
      console.warn(`[chapter] No images for ${chapter.id}`);
      return;
    }

    broadcastProgress({
      type: 'chapterImages',
      chapterTitle: chapter.name,
      totalImages: imageUrls.length,
    });

    if (settings.downloadAs === 'images') {
      await downloadChapterImages(imageUrls, chapter);
    } else if (settings.downloadAs === 'zip') {
      await createArchive(imageUrls, chapter, 'zip');
    } else if (settings.downloadAs === 'pdf') {
      await createPdfOffscreen(imageUrls, chapter);
    }

    broadcastProgress({
      type: 'chapterDone',
      chapterTitle: chapter.name,
    });
  } catch (err) {
    console.error(`[chapter] Failed ${chapter.id}:`, err);
  } finally {
    finishChapter(chapter);
  }
}

function finishChapter(chapter) {
  activeChapterWorkers--;
  processChapterQueue();
}

// ============================================================
//  Image Download (Individual Mode)
// ============================================================
async function downloadChapterImages(imageUrls, chapter) {
  const folderName = `${sanitize(chapter.mangaTitle) || 'Manga'}/${buildChapterName(chapter, settings.includeChapterNumber)}`;
  const total = imageUrls.length;
  let completedCount = 0;
  let idx = 0;

  const concurrency = settings.concurrentImages || 5;

  const worker = async () => {
    while (idx < total) {
      const i = idx++;
      const pageNum = String(i + 1).padStart(3, '0');
      const ext = imageUrls[i].split('.').pop().split('?')[0];
      const filename = `${folderName}/${pageNum}.${ext}`;

      try {
        await downloadImageWithRetry(imageUrls[i], filename, settings.retryCount);
      } catch (err) {
        console.error(`[dl] Failed ${filename}:`, err);
      }

      completedCount++;
      broadcastProgress({
        type: 'imageProgress',
        completed: completedCount,
        total,
        percent: Math.round((completedCount / total) * 100),
      });
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, total) }, () => worker());
  await Promise.all(workers);
}

async function downloadImageWithRetry(url, filename, retries) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const blob = await imageSourceToBlob(url);
      await saveFile(blob, filename, true);
      return; // success

    } catch (err) {
      if (attempt < retries) {
        await new Promise(r => setTimeout(r, settings.retryDelay));
      } else {
        throw err;
      }
    }
  }
}

// ============================================================
//  ZIP Archive
// ============================================================
function dataUrlToBlob(dataUrl) {
  const [header, base64 = ''] = dataUrl.split(',');
  const mime = header.match(/^data:(.*?);base64$/i)?.[1] || 'image/jpeg';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function imageSourceToBlob(source) {
  if (source.startsWith('data:')) return dataUrlToBlob(source);
  // CDN images require User-Agent + Referer headers
  const response = await fetch(source, {
    mode: 'cors',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Referer': 'https://mangadex.org/',
      'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.blob();
}

function getBlobExtension(blob, source) {
  const mime = blob.type || '';
  const ext = mime.split('/')[1];
  if (ext) return ext === 'jpeg' ? 'jpg' : ext;
  try {
    const e = new URL(source).pathname.split('.').pop();
    if (e && e.length <= 5) return e.toLowerCase();
  } catch (_) {}
  return 'bin';
}

async function createArchive(imageUrls, chapter, type) {
  try {
    const zip = new JSZip();
    const folder = zip.folder(chapter.name);
    const sources = imageUrls.filter(s => typeof s === 'string' && s.trim());

    const concurrency = settings.concurrentImages || 5;
    let idx = 0;

    const processNext = async () => {
      while (idx < sources.length) {
        const i = idx++;
        try {
          const blob = await imageSourceToBlob(sources[i]);
          const ext = getBlobExtension(blob, sources[i]);
          folder.file(`${String(i + 1).padStart(3, '0')}.${ext}`, blob);
        } catch (err) {
          console.warn(`[zip] Failed image ${i + 1}:`, err);
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => processNext()));

    const zipBlob = await zip.generateAsync({ type: 'blob' });
    await saveFile(zipBlob, `${chapter.name}.${type}`, false);
  } catch (err) {
    console.error(`[zip] Failed:`, err);
  }
}

// ============================================================
//  PDF (Offscreen Document)
// ============================================================
async function createPdfOffscreen(imageUrls, chapter) {
  const sources = imageUrls.filter(s => typeof s === 'string' && s.trim());
  if (sources.length === 0) return;

  try {
    await ensureOffscreen();
    // Answered once the PDF is saved, so "Concurrent Chapters" limits PDFs too
    await chrome.runtime.sendMessage({ action: 'createPdfOffscreen', imageUrls: sources, chapter });
  } catch (err) {
    console.error('[pdf] Failed:', err);
  }
}
