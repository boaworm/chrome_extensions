const ATTR = 'data-ycf';
const OVERLAY_CLASS = 'ycf-overlay';
const PLAYER_OVERLAY_ID = 'ycf-player-overlay';
const BADGE_CLASS = 'ycf-sub-badge';
const BLOCKED_ATTR = 'data-ycf-blocked';

let subThreshold = 100000;
let viewThreshold = 50000;
let removeShorts = true;
let blockedChannels = [];
let watchPageDismissed = false;
let watchPageVersion = 0;
let lastWatchKey = null;

async function loadSettings() {
  const r = await chrome.storage.sync.get({ subThreshold: 100000, viewThreshold: 50000, removeShorts: true, blockedChannels: [] });
  blockedChannels = (r.blockedChannels || []).map(x => x.trim().toLowerCase()).filter(Boolean);
  subThreshold = r.subThreshold;
  viewThreshold = r.viewThreshold;
  removeShorts = r.removeShorts;
  document.documentElement.classList.toggle('ycf-hide-shorts', removeShorts);
}

const CARD_SELECTOR = [
  'ytd-rich-item-renderer',
  'ytd-video-renderer',
  'ytd-compact-video-renderer',
  'yt-lockup-view-model',
].join(', ');

const WATCH_CHANNEL_SELECTORS = [
  'ytd-video-owner-renderer ytd-channel-name a',
  '#owner ytd-channel-name a',
  'ytd-watch-metadata ytd-channel-name a',
  '#above-the-fold ytd-channel-name a',
];

// --- Helpers ---

function normalizeChannelUrl(href) {
  if (!href) return null;
  try {
    const u = new URL(href, 'https://www.youtube.com');
    return 'https://www.youtube.com' + u.pathname;
  } catch { return null; }
}

function normalizeVideoUrl(href) {
  if (!href) return null;
  try {
    const v = new URL(href).searchParams.get('v');
    return v ? `https://www.youtube.com/watch?v=${v}` : null;
  } catch { return null; }
}

function parseCount(text) {
  if (!text) return null;
  const m = text.match(/([\d,.]+)\s*([KMBkmb]?)/);
  if (!m) return null;
  const num = parseFloat(m[1].replace(/,/g, ''));
  const suffix = m[2].toUpperCase();
  if (suffix === 'K') return Math.round(num * 1_000);
  if (suffix === 'M') return Math.round(num * 1_000_000);
  if (suffix === 'B') return Math.round(num * 1_000_000_000);
  return Math.round(num);
}

// Extract view count from card's visible text ("134K views", "134,134 views")
function getViewCountFromCard(card) {
  const m = card.textContent.match(/([\d,.]+[KMBkmb]?)\s+views/i);
  return m ? parseCount(m[1]) : null;
}

// Extract view count from the watch page DOM
function getWatchPageViewCount() {
  const el = document.querySelector('ytd-video-view-count-renderer');
  if (!el) return null;
  const m = el.textContent.match(/([\d,.]+[KMBkmb]?)\s*views/i);
  return m ? parseCount(m[1]) : null;
}

// Extract subscriber count from the watch page DOM (already rendered by YouTube).
// Only reads the metadata block of the current video: YouTube is an SPA and keeps
// stale/hidden owner elements around, so a bare '#owner' query can return the
// previous video's channel.
function getWatchPageSubCount() {
  const videoId = new URLSearchParams(window.location.search).get('v');
  const flexy = document.querySelector('ytd-watch-flexy');
  if (!flexy || !videoId || flexy.getAttribute('video-id') !== videoId) return null;
  const ownerEl = flexy.querySelector('ytd-watch-metadata #owner');
  if (!ownerEl) return null;
  const subEl = ownerEl.querySelector('#owner-sub-count') || ownerEl;
  const m = subEl.textContent.match(/([\d,.]+[KMBkmb]?)\s+subscribers?/i);
  return m ? parseCount(m[1]) : null;
}

// --- Lookup URL for subscriber count ---

function getChannelUrlFromPolymer(card) {
  try {
    const d = card.data;
    if (!d) return null;
    const renderer =
      d.compactVideoRenderer ||
      d.videoRenderer ||
      d.richItemRenderer?.content?.videoRenderer ||
      d.richItemRenderer?.content?.reelItemRenderer;
    if (!renderer) return null;
    const runs =
      renderer.longBylineText?.runs ||
      renderer.shortBylineText?.runs ||
      renderer.ownerText?.runs;
    const base = runs?.[0]?.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl;
    if (base) return 'https://www.youtube.com' + base;
  } catch { /* ignore */ }
  return null;
}

function getLookupUrl(card) {
  // Set by page-world.js for new-style lockup cards, which have no channel link.
  const tagged = card.getAttribute('data-ycf-channel') ||
    card.querySelector('[data-ycf-channel]')?.getAttribute('data-ycf-channel');
  if (tagged) return tagged;
  const polymer = getChannelUrlFromPolymer(card);
  if (polymer) return polymer;
  const channelAnchor = card.querySelector(
    'ytd-channel-name a, #channel-name a, a[href^="/@"], a[href^="/channel/"], a[href^="/user/"]'
  );
  if (channelAnchor) return normalizeChannelUrl(channelAnchor.href);
  return null;
}

// --- Blocklist ---

// Blocklist entries:
//   "/@handle" (leading slash) matches that channel's URL path exactly. These are
//   what the "Block channel" menu item adds.
//   anything else is a case-insensitive substring of the channel URL or name.
function safeDecode(t) { try { return decodeURIComponent(t); } catch { return t; } }

function channelPath(url) {
  if (!url) return null;
  try { return safeDecode(new URL(url, 'https://www.youtube.com').pathname).toLowerCase(); } catch { return null; }
}

function matchesBlocklist(url, name) {
  if (blockedChannels.length === 0) return false;
  const path = channelPath(url);
  const text = `${safeDecode(url || '')}\n${name || ''}`.toLowerCase();
  return blockedChannels.some(entry =>
    entry.startsWith('/') ? entry === path : text.includes(entry));
}

function getCardChannelName(card) {
  const el = card.querySelector('ytd-channel-name, .ytContentMetadataViewModelMetadataText, [class*="metadata-text"]');
  return el ? el.textContent.trim() : '';
}

// --- Watched videos ---

const WATCHED_PERCENT = 50;

// Watched progress (0-100) from the red bar on the thumbnail, or null if none.
// Old markup: ytd-thumbnail-overlay-resume-playback-renderer #progress with
// style="width: 100%". New markup uses a view-model with "ProgressBar" in the
// class name; the same inline width style is assumed there.
function getWatchedPercent(card) {
  const bars = card.querySelectorAll(
    'ytd-thumbnail-overlay-resume-playback-renderer #progress, [class*="ProgressBar"][style*="width"], [class*="progress-bar"][style*="width"]'
  );
  let best = null;
  for (const el of bars) {
    const m = el.style.width.match(/([\d.]+)%/);
    if (m) best = Math.max(best ?? 0, parseFloat(m[1]));
  }
  return best;
}

// --- Overlays ---

function getThumbnail(card) {
  return card.querySelector('ytd-thumbnail, yt-thumbnail-view-model');
}

function applyCardOverlay(thumbnail, failingReasons) {
  let el = thumbnail.querySelector(`.${OVERLAY_CLASS}`);
  if (!el) {
    if (getComputedStyle(thumbnail).position === 'static') thumbnail.style.position = 'relative';
    el = document.createElement('div');
    el.className = OVERLAY_CLASS;
    const title = document.createElement('div');
    title.className = 'ycf-title';
    title.textContent = 'Likely garbage';
    el.appendChild(title);
    el.appendChild(document.createElement('div')).className = 'ycf-reasons';
    thumbnail.appendChild(el);
  }
  el.querySelector('.ycf-reasons').textContent = failingReasons.join('\n');
}

function removeCardOverlay(thumbnail) {
  thumbnail.querySelector(`.${OVERLAY_CLASS}`)?.remove();
  thumbnail.style.position = '';
}

function applyPlayerOverlay(failingReasons) {
  const reasonsText = failingReasons.join('\n');
  let el = document.getElementById(PLAYER_OVERLAY_ID);
  if (el) {
    const reasonsEl = el.querySelector('div');
    if (reasonsEl.textContent !== reasonsText) reasonsEl.textContent = reasonsText;
    return;
  }
  const player = document.querySelector('#movie_player');
  if (!player) return;
  if (getComputedStyle(player).position === 'static') player.style.position = 'relative';
  el = document.createElement('div');
  el.id = PLAYER_OVERLAY_ID;
  const label = document.createElement('span');
  label.textContent = 'Likely garbage';
  const reasonsEl = document.createElement('div');
  reasonsEl.style.cssText = 'font-size:14px;opacity:0.7;text-align:center;line-height:1.8;white-space:pre';
  const btn = document.createElement('button');
  btn.textContent = 'Watch anyway';
  btn.addEventListener('click', () => { watchPageDismissed = true; el.remove(); });
  el.appendChild(label);
  el.appendChild(reasonsEl);
  el.appendChild(btn);
  reasonsEl.textContent = reasonsText;
  player.appendChild(el);
}

function removePlayerOverlay() {
  document.getElementById(PLAYER_OVERLAY_ID)?.remove();
}

// --- Subscriber badge next to channel name ---

function formatCount(n) {
  if (n >= 1_000_000_000) return +(n / 1_000_000_000).toFixed(2) + 'B';
  if (n >= 1_000_000) return +(n / 1_000_000).toFixed(2) + 'M';
  if (n >= 1_000) return +(n / 1_000).toFixed(1) + 'K';
  return String(n);
}

function isVisible(el) {
  return el.getClientRects().length > 0 && !el.closest('[hidden]');
}

// Returns { el, where } describing where to insert the badge, or null.
// Tries, in order: visible channel-name element, first part of the first
// metadata row (new lockup cards), and finally right before the "N views" text.
function getBadgePlacement(card) {
  for (const el of card.querySelectorAll('ytd-channel-name')) {
    if (isVisible(el)) return { el, where: 'afterend' };
  }
  // New lockup cards: "Channel ✓ · ▶ 1k · 2 hr ago" in one metadata row.
  // Put the badge before the delimiter that precedes the views part, i.e. right
  // after the channel name(s) and verified icon.
  const row = card.querySelector('.ytContentMetadataViewModelMetadataRow, [class*="metadata-row"]');
  if (row && isVisible(row)) {
    const views = row.querySelector('[aria-label$=" views"], [aria-label$=" view"]');
    if (views) {
      let el = views;
      while (el.previousElementSibling && !/Delimiter/i.test(el.previousElementSibling.className)) {
        el = el.previousElementSibling;
      }
      const delim = el.previousElementSibling;
      return delim ? { el: delim, where: 'beforebegin' } : { el, where: 'beforebegin' };
    }
    const first = row.querySelector('.ytContentMetadataViewModelMetadataText, [class*="metadata-text"]');
    if (first) {
      const next = first.nextElementSibling;
      const afterIcon = next && /Icon/.test(next.className) && !/LeadingIcon/.test(next.className);
      return { el: afterIcon ? next : first, where: 'afterend' };
    }
  }
  for (const el of card.querySelectorAll('span, div, yt-formatted-string')) {
    if (el.children.length === 0 && /^\s*[\d,.]+\s*[KMB]?\s+views?\s*$/i.test(el.textContent) && isVisible(el)) {
      return { el, where: 'beforebegin' };
    }
  }
  return null;
}

// Color tier for the badge.
function subTier(count) {
  if (count < 10_000) return 'red';
  if (count < 100_000) return 'orange';
  if (count < 1_000_000) return 'yellow';
  return 'green';
}

function setBadgeTier(badge, count) {
  const tier = subTier(count);
  const cls = tier ? `${BADGE_CLASS} ycf-sub-${tier}` : BADGE_CLASS;
  if (badge.className !== cls) badge.className = cls;
}

function applySubBadge(card, count) {
  const text = `[${formatCount(count)} sub]`;
  const existing = card.querySelector(`.${BADGE_CLASS}`);
  if (existing) {
    if (existing.textContent !== text) existing.textContent = text;
    setBadgeTier(existing, count);
    return;
  }
  const placement = getBadgePlacement(card);
  if (!placement) {
    console.warn('[YCF] no place for sub badge on card', card.tagName, card);
    return;
  }
  const badge = document.createElement('span');
  setBadgeTier(badge, count);
  badge.textContent = text;
  placement.el.insertAdjacentElement(placement.where, badge);
  console.log(`[YCF] badge ${text} placed ${placement.where} <${placement.el.tagName.toLowerCase()} class="${placement.el.className}">`);
}

// --- "Block channel" item in YouTube's three-dot menu ---

const BLOCK_ITEM_ATTR = 'data-ycf-block-item';
let lastCard = null;
let lastCardTime = 0;

// The menu popup is detached from the card it belongs to, so remember the last
// card the user clicked inside (the click on its three-dot button).
document.addEventListener('click', e => {
  const card = e.target.closest?.(CARD_SELECTOR);
  if (card) { lastCard = card; lastCardTime = Date.now(); }
}, true);

// Deepest element whose own text is exactly/matches `re`, within `root`.
function findTextLeaf(root, re) {
  for (const el of root.querySelectorAll('*')) {
    if (el.children.length === 0 && re.test(el.textContent.trim()) && el.getClientRects().length > 0) return el;
  }
  return null;
}

// The menu item containing `leaf`: the child of the lowest ancestor that also
// contains `siblingLeaf`.
function itemOf(leaf, siblingLeaf) {
  let el = leaf;
  while (el.parentElement && !el.parentElement.contains(siblingLeaf)) el = el.parentElement;
  return el.parentElement ? el : null;
}

async function addBlockedChannel(card) {
  const path = channelPath(getLookupUrl(card));
  if (!path) { console.warn('[YCF] block: no channel URL for card', card); return; }
  const r = await chrome.storage.sync.get({ blockedChannels: [] });
  const list = r.blockedChannels || [];
  if (!list.some(x => x.trim().toLowerCase() === path)) {
    list.push(path);
    await chrome.storage.sync.set({ blockedChannels: list });
  }
  console.log('[YCF] blocked', path);
}

let lastDiag = '';
function diag(msg, ...rest) {
  if (msg === lastDiag) return;   // don't spam on every DOM mutation
  lastDiag = msg;
  console.log('[YCF menu]', msg, ...rest);
}

function injectBlockItem() {
  const reportLeaf = findTextLeaf(document.body, /^Report$/i);
  if (!reportLeaf) return;   // no menu open
  const dontLeaf = findTextLeaf(document.body, /^Don.t\s+recommend\s+channel$/i);
  if (!dontLeaf) { diag('Report found but no "Don\'t recommend channel" leaf', reportLeaf.parentElement); return; }
  const dontItem = itemOf(dontLeaf, reportLeaf);
  const reportItem = itemOf(reportLeaf, dontLeaf);
  if (!dontItem || !reportItem) { diag('could not resolve menu items', dontItem, reportItem); return; }
  if (dontItem.parentElement !== reportItem.parentElement) { diag('items have different parents', dontItem, reportItem); return; }
  if (reportItem.parentElement.querySelector(`[${BLOCK_ITEM_ATTR}]`)) return;

  const clone = dontItem.cloneNode(true);
  clone.setAttribute(BLOCK_ITEM_ATTR, '');
  const label = findTextLeaf(clone, /^Don.t recommend channel$/i) ||
    [...clone.querySelectorAll('*')].find(el => /recommend channel/i.test(el.textContent) && el.children.length === 0);
  if (label) label.textContent = 'YCF-Block channel';
  clone.addEventListener('click', async e => {
    e.preventDefault();
    e.stopPropagation();
    console.log('[YCF] Block channel clicked');
    const card = lastCard && Date.now() - lastCardTime < 60_000 ? lastCard : null;
    if (card) await addBlockedChannel(card);
    else console.warn('[YCF] block: menu was not opened from a known card; only telling YouTube');
    // Look up YouTube's item now: the menu is reused, so the element captured
    // when this row was created may be stale.
    const liveDontLeaf = findTextLeaf(document.body, /^Don.t\s+recommend\s+channel$/i);
    const liveReportLeaf = findTextLeaf(document.body, /^Report$/i);
    const liveItem = liveDontLeaf && liveReportLeaf ? itemOf(liveDontLeaf, liveReportLeaf) : null;
    if (liveItem) liveItem.click();   // YouTube's own "Don't recommend channel"
    else console.warn('[YCF] block: could not find "Don\'t recommend channel" to click');
  }, true);
  reportItem.insertAdjacentElement('afterend', clone);
  console.log('[YCF] Block channel item added to menu');
  // The popup is sized when it opens; ask YouTube to re-measure it so the extra
  // row isn't clipped (opening DevTools did this as a side effect).
  window.dispatchEvent(new Event('resize'));
  setTimeout(() => window.dispatchEvent(new Event('resize')), 100);
  setTimeout(() => {
    const r = c => { const b = c.getBoundingClientRect(); return `${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)}`; };
    const parent = reportItem.parentElement;
    const cs = getComputedStyle(clone);
    console.log('[YCF menu] diag', {
      connected: clone.isConnected,
      clone: r(clone), report: r(reportItem), dont: r(dontItem), parent: r(parent),
      display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
      parentScroll: `${parent.scrollHeight}/${parent.clientHeight}`,
      parentOverflow: getComputedStyle(parent).overflowY,
      cloneHTML: clone.outerHTML.slice(0, 600),
    });
  }, 300);
}

let menuRaf = 0;
new MutationObserver(() => {
  if (menuRaf) return;
  menuRaf = requestAnimationFrame(() => { menuRaf = 0; injectBlockItem(); });
}).observe(document.body, { childList: true, subtree: true });

// --- Processing ---

async function processCard(card) {
  const current = card.getAttribute(ATTR);
  if (current === 'pending') return;
  // Playlists/mixes are hidden by content.css; nothing to look up.
  if (card.querySelector('a[href*="list="]')) return;

  const lookupUrl = getLookupUrl(card);

  // Blocked channels and watched videos are hidden outright (content.css) and never looked up.
  const watched = (getWatchedPercent(card) ?? 0) >= WATCHED_PERCENT;
  const blocked = watched || matchesBlocklist(lookupUrl, getCardChannelName(card));
  if (blocked) card.setAttribute(BLOCKED_ATTR, '');
  else card.removeAttribute(BLOCKED_ATTR);
  if (blocked) return;

  if (!lookupUrl) return;

  // Already processed for this channel + threshold. YouTube recycles card
  // elements, so the key includes the channel URL. Re-insert the badge if
  // YouTube re-rendered the metadata and dropped it.
  const doneKey = `${subThreshold}|${lookupUrl}`;
  if (current === doneKey) {
    const known = card.dataset.ycfSubs;
    if (known) applySubBadge(card, Number(known));
    return;
  }

  card.setAttribute(ATTR, 'pending');

  let subCount = null;
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_SUBSCRIBER_COUNT', channelUrl: lookupUrl });
    subCount = resp?.count ?? null;
  } catch (e) {
    console.warn('[YCF] sendMessage failed', e);
  }

  card.setAttribute(ATTR, doneKey);
  if (subCount !== null) {
    card.dataset.ycfSubs = String(subCount);
    applySubBadge(card, subCount);
  } else {
    delete card.dataset.ycfSubs;
    card.querySelector(`.${BADGE_CLASS}`)?.remove();
  }

  const viewCount = getViewCountFromCard(card);
  const failing = [];
  const viewsFailing = viewCount !== null && viewCount < viewThreshold;
  const subsFailing = subCount !== null && subCount < subThreshold;
  if (viewsFailing && subsFailing) { failing.push('Too few views'); failing.push('Too few subscribers'); }
  else if (subsFailing) failing.push('Too few subscribers');

  console.log(`[YCF] card views=${viewCount} subs=${subCount} failing=${failing}`);

  const thumbnail = getThumbnail(card);
  if (!thumbnail) return;

  if (failing.length > 0) {
    applyCardOverlay(thumbnail, failing);
  } else {
    removeCardOverlay(thumbnail);
  }
}

function processWatchPage() {
  if (window.location.pathname !== '/watch') { removePlayerOverlay(); lastWatchKey = null; return; }
  if (watchPageDismissed) return;

  const ownerLink = document.querySelector(WATCH_CHANNEL_SELECTORS.join(', '));
  if (ownerLink && matchesBlocklist(normalizeChannelUrl(ownerLink.href), ownerLink.textContent)) {
    applyPlayerOverlay(['Blocked channel']);
    return;
  }

  const subCount = getWatchPageSubCount();
  const viewCount = getWatchPageViewCount();

  // DOM not ready yet — MutationObserver will retry when content loads
  if (subCount === null) return;

  // Re-evaluate whenever the video or the counts change (e.g. the owner block
  // finishes updating after an SPA navigation), but do nothing if unchanged so
  // we don't loop on our own DOM mutations.
  const key = `${window.location.href}|${subCount}|${viewCount}`;
  if (key === lastWatchKey) return;
  lastWatchKey = key;

  const failing = [];
  const viewsFailing = viewCount !== null && viewCount < viewThreshold;
  const subsFailing = subCount < subThreshold;
  if (viewsFailing && subsFailing) { failing.push('Too few views'); failing.push('Too few subscribers'); }
  else if (subsFailing) failing.push('Too few subscribers');

  const title = document.querySelector('h1.ytd-watch-metadata, h1[class*="title"] yt-formatted-string')?.textContent?.trim() ?? '?';
  console.log(`[YCF] [${title}] views=${viewCount} subs=${subCount} failing=${failing}`);

  if (failing.length > 0) {
    applyPlayerOverlay(failing);
  } else {
    removePlayerOverlay();
  }
}

function processAll() {
  document.querySelectorAll(CARD_SELECTOR).forEach(card => processCard(card));
  processWatchPage();
}

// --- Observers & init ---

let debounceTimer = null;
const observer = new MutationObserver(() => {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(processAll, 300);
});

function resetAndProcess() {
  document.querySelectorAll(`[${ATTR}]`).forEach(el => el.removeAttribute(ATTR));
  processAll();
}

window.addEventListener('yt-page-data-updated', resetAndProcess);

window.addEventListener('yt-navigate-finish', async () => {
  watchPageDismissed = false;
  await loadSettings();
  resetAndProcess();
  setTimeout(processAll, 800);
  setTimeout(processAll, 2000);
});

// Re-evaluate everything when settings (e.g. the blocklist) change, including
// changes synced from another browser.
chrome.storage.onChanged.addListener(async (_changes, area) => {
  if (area !== 'sync') return;
  await loadSettings();
  resetAndProcess();
});

async function init() {
  await loadSettings();
  processAll();
  observer.observe(document.body, {
    childList: true, subtree: true,
    attributes: true, attributeFilter: ['data-ycf-channel'],
  });
}

init();
