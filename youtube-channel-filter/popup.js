const subInput = document.getElementById('subThreshold');
const viewInput = document.getElementById('viewThreshold');
const removeShortsInput = document.getElementById('removeShorts');
const blockAIInput = document.getElementById('blockAI');
const blockedInput = document.getElementById('blockedChannels');
const btn = document.getElementById('save');
const savedMsg = document.getElementById('saved-msg');

chrome.storage.sync.get({ subThreshold: 100000, viewThreshold: 50000, removeShorts: true, blockAI: true, blockedChannels: [] }, r => {
  blockedInput.value = (r.blockedChannels || []).join('\n');
  subInput.value = r.subThreshold;
  viewInput.value = r.viewThreshold;
  removeShortsInput.checked = r.removeShorts;
  blockAIInput.checked = r.blockAI;
});

btn.addEventListener('click', () => {
  const subThreshold = parseInt(subInput.value, 10);
  const viewThreshold = parseInt(viewInput.value, 10);
  const blockedChannels = blockedInput.value.split('\n').map(x => x.trim()).filter(Boolean);
  if (isNaN(subThreshold) || isNaN(viewThreshold)) return;
  chrome.storage.sync.set({ subThreshold, viewThreshold, removeShorts: removeShortsInput.checked, blockAI: blockAIInput.checked, blockedChannels }, () => {
    savedMsg.classList.add('show');
    setTimeout(() => savedMsg.classList.remove('show'), 2500);
  });
});
