// The worker is never entrusted with a seed or password.
chrome.runtime.onInstalled.addListener(async (details) => {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  if (details.reason === "update") await chrome.storage.local.remove('access')
  if (details.reason === "install") chrome.tabs.create({ url: chrome.runtime.getURL('index.html') })
})
