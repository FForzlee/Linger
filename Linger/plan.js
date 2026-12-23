export const defaults = { enabled: true, scope: 'last' }

export function ordinary(win) {
  return win.type === 'normal' && !win.incognito
}

// One step per window. A window containing only guards must gain a real
// tab before any cleanup, even when protection has just been switched off.
export function plan(windows, settings = defaults) {
  const normal = windows.filter(win => ordinary(win) && !win.closing)
  const protect = settings.enabled && (settings.scope === 'all' || normal.length === 1)
  const steps = []
  for (const { id: windowId, tabs, waiting } of normal) {
    if (waiting || !tabs.length) continue
    const guards = tabs.filter(tab => tab.pinned && tab.guard)
    const users = tabs.length - guards.length
    if (!users) {
      steps.push({ type: 'newTab', windowId })
    } else if (protect && users === 1 && !guards.length) {
      steps.push({ type: 'pin', windowId })
    } else if (guards.length > Number(protect && users === 1)) {
      const target = guards.find(tab => !tab.active) ?? guards[0]
      steps.push({ type: 'release', windowId, tabId: target.id, ...target.guard })
    }
  }
  return steps
}
