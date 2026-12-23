const button = document.querySelector('button')
const address = location.href
const proof = crypto.randomUUID()
let leaving = false

// A delayed message must never act on a subsequent document in this tab.
window.navigation.addEventListener('navigate', () => { leaving = true })
window.navigation.addEventListener('navigateerror', () => { leaving = false })
window.addEventListener('pagehide', () => { leaving = true })

function identify() {
  if (!leaving && window === window.top) {
    chrome.runtime.sendMessage({ type: 'ready', proof }).catch(() => {})
  }
}

async function release({ windowId, tabId, userId }) {
  const self = await chrome.tabs.getCurrent()
  if (self?.windowId !== windowId || self.id !== tabId) return false
  const tabs = await chrome.tabs.query({ windowId })
  const current = tabs.find(tab => tab.id === tabId)
  return !leaving && location.href === address && tabs.some(tab => tab.id === userId) &&
    current?.pinned && current.status === 'complete' && !current.pendingUrl
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab) return
  if (message.type === 'identify') identify()
  if (message.type !== 'release' || message.proof !== proof) return
  release(message).then(ok => {
    respond(ok)
    if (ok && !leaving) window.close()
  }, () => respond(false))
  return true
})

button.addEventListener('click', async () => {
  button.disabled = true
  try {
    const { windowId } = await chrome.tabs.getCurrent()
    await chrome.tabs.create({ windowId, active: true, pinned: false })
  } catch {
    document.querySelector('[role=status]').textContent = '暂时无法打开，请稍后重试。'
  } finally {
    button.disabled = false
  }
})

window.addEventListener('pageshow', () => {
  leaving = false
  identify()
})
