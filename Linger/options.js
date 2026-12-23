import { defaults } from './plan.js'

const form = document.querySelector('form')
const status = document.querySelector('[role=status]')
const { enabled, scope } = form.elements
const range = form.querySelector('fieldset')

async function refresh() {
  try {
    const values = await chrome.storage.local.get(defaults)
    enabled.checked = values.enabled
    enabled.disabled = false
    scope.value = values.scope === 'all' ? 'all' : 'last'
    range.disabled = !enabled.checked
  } catch {
    status.textContent = '无法读取设置，请重新打开此页。'
  }
}

form.addEventListener('change', async ({ target }) => {
  range.disabled = !enabled.checked
  status.textContent = ''
  try {
    await chrome.storage.local.set({
      [target.name]: target === enabled ? enabled.checked : target.value
    })
  } catch {
    status.textContent = '保存失败，请重试。'
    await refresh()
  }
})

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.enabled || changes.scope)) refresh()
})
refresh()
