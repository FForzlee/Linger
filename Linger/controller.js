import { defaults, ordinary, plan } from './plan.js'

const delays = [40, 120, 350, 900]

export function listen(api) {
  const { runtime, tabs, windows, storage } = api
  const prefix = runtime.getURL('guard.html') + '?id='
  function tokenOf(url) {
    if (!url?.startsWith(prefix)) return
    const token = url.slice(prefix.length)
    if (/^[0-9a-f-]{36}$/.test(token)) return token
  }

  const closing = new Set()
  const detached = new Map()
  const retired = new Set()
  const proofs = new Map()
  let generation = 0
  let settlingUntil = 0
  let scheduled, running = false, failures = 0

  // Timers only coalesce events, let a move settle, or retry a failed edit.
  function schedule(delay = 0) {
    clearTimeout(scheduled)
    if (!running) {
      scheduled = setTimeout(run, Math.max(delay, settlingUntil - Date.now()))
    }
  }

  function changed() {
    generation++
    failures = 0
    schedule()
  }

  function retire(id) {
    retired.add(id)
    proofs.delete(id)
  }

  runtime.onInstalled.addListener(changed)
  runtime.onStartup.addListener(changed)
  windows.onCreated.addListener(changed)
  windows.onRemoved.addListener(id => {
    closing.add(id)
    for (const [tab, source] of detached) if (source === id) detached.delete(tab)
    changed()
  })
  tabs.onCreated.addListener(changed)
  tabs.onRemoved.addListener((id, info) => {
    detached.delete(id)
    proofs.delete(id)
    if (info.isWindowClosing) closing.add(info.windowId)
    else retire(id)
    changed()
  })
  tabs.onUpdated.addListener((id, info) => {
    if (info.pinned === false || (info.url && !tokenOf(info.url))) retire(id)
    if ('pinned' in info || info.status || info.url || 'discarded' in info) changed()
  })
  tabs.onReplaced.addListener((added, removed) => {
    detached.delete(removed)
    retire(removed)
    changed()
  })
  tabs.onDetached.addListener((id, info) => {
    detached.set(id, info.oldWindowId)
    changed()
  })
  tabs.onAttached.addListener(id => {
    detached.delete(id)
    settlingUntil = Date.now() + 140
    changed()
  })
  storage.onChanged.addListener((diff, area) => {
    if (area === 'local' && (diff.enabled || diff.scope)) changed()
  })
  runtime.onMessage.addListener((msg, sender) => {
    if (msg?.type !== 'ready' || sender.id !== runtime.id || sender.frameId !== 0 ||
        !sender.tab || sender.tab.incognito || !sender.documentId || !tokenOf(sender.url)) return
    proofs.set(sender.tab.id, { documentId: sender.documentId, proof: msg.proof })
    changed()
  })

  // Local random tokens survive session restore. A session binding prevents
  // a pinned duplicate (same URL, different tab) inheriting the original.
  async function snapshot() {
    const [wins, contexts, settings, session] = await Promise.all([
      windows.getAll({ populate: true, windowTypes: ['normal'] }),
      runtime.getContexts({ contextTypes: ['TAB'], frameIds: [0], incognito: false }),
      storage.local.get({ ...defaults, tokens: [] }),
      storage.session.get({ owners: {} })
    ])
    const { owners } = session
    const oldOwners = JSON.stringify(owners)
    const tokens = new Set(settings.tokens)
    const byTab = new Map()
    const copies = new Map()
    for (const doc of contexts) {
      const token = tokenOf(doc.documentUrl)
      if (!tokens.has(token) || !doc.documentId) continue
      byTab.set(doc.tabId, { ...doc, token })
      copies.set(token, (copies.get(token) ?? 0) + 1)
    }

    const abandoned = [...retired]
    const moving = new Set(detached.values())
    const liveWindows = new Set(wins.map(w => w.id))
    const liveTabs = new Set(wins.flatMap(win => win.tabs.map(tab => tab.id)))
    for (const id of closing) if (!liveWindows.has(id)) closing.delete(id)
    const bindings = new Map(Object.entries(owners).map(([token,id]) => [id,token]))
    for (const id of abandoned) {
      const token = bindings.get(id)
      if (token) {
        tokens.delete(token)
        delete owners[token]
      }
    }
    // Window closure ends the tab binding but session restore may need
    // the token again. Keep a binding if a duplicate is still visible.
    for (const [id, token] of bindings) {
      if (!liveTabs.has(id) && !detached.has(id) && !copies.has(token)) delete owners[token]
    }

    for (const win of wins) {
      win.closing = closing.has(win.id)
      win.waiting = moving.has(win.id)
      if (win.closing || win.incognito) continue
      for (const tab of win.tabs) {
        const doc = byTab.get(tab.id)
        const previous = bindings.get(tab.id)
        if (previous && tokens.has(previous) && (!tab.pinned || doc?.token !== previous)) {
          // The created tab may not have committed yet. Never replace or
          // remove it based on a tab id while its document is uncertain.
          if (tab.pinned && (tab.status !== 'complete' || tab.discarded)) {
            win.waiting = true
            continue
          }
          delete owners[previous]
          tokens.delete(previous)
        }
        if (!doc || !tab.pinned || !tokens.has(doc.token) || retired.has(tab.id)) continue
        const owner = owners[doc.token]
        if (owner !== undefined && owner !== tab.id) continue
        if (owner === undefined && copies.get(doc.token) !== 1) continue
        if (doc.windowId !== win.id || tab.status !== 'complete' || tab.pendingUrl) {
          win.waiting = true
          continue
        }
        const handshake = proofs.get(tab.id)
        if (!handshake || handshake.documentId !== doc.documentId) {
          win.waiting = true
          continue
        }
        owners[doc.token] = tab.id
        tab.guard = { documentId: doc.documentId, proof: handshake.proof, token: doc.token }
      }
    }
    return { wins, steps: plan(wins, settings), oldOwners, owners, tokens, abandoned, settings }
  }

  async function save(state, oldOwners) {
    const { tokens, owners, settings } = state
    if (tokens.size !== settings.tokens.length || settings.tokens.some(t => !tokens.has(t))) {
      await storage.local.set({ tokens: [...tokens] })
      settings.tokens = [...tokens]
    }
    if (JSON.stringify(owners) !== oldOwners) await storage.session.set({ owners })
    for (const id of state.abandoned) retired.delete(id)
  }

  async function edit(step, state, version) {
    const { windowId, type } = step
    if (type === 'release') {
      const [tab, docs] = await Promise.all([
        tabs.get(step.tabId),
        runtime.getContexts({ contextTypes: ['TAB'], frameIds: [0], windowIds: [windowId],
          tabIds: [step.tabId], documentIds: [step.documentId], documentUrls: [prefix + step.token] })
      ])
      if (version !== generation || docs.length !== 1 || !tab.pinned || tab.pendingUrl ||
          tab.windowId !== windowId || tab.status !== 'complete') return false
      const win = state.wins.find(win => win.id === windowId)
      const user = win.tabs.find(tab => !tab.guard)
      if (!user) return false
      return await runtime.sendMessage({ ...step, userId: user.id })
    }
    // Storage I/O or other windows' edits can outlive the original snapshot.
    // Reject a vanished window or a changed tab strip before either create.
    const beforeTabs = state.wins.find(win => win.id === windowId).tabs
    const current = await windows.get(windowId, { populate: true })
    if (version !== generation || closing.has(windowId) || !ordinary(current) ||
        current.tabs?.length !== beforeTabs.length ||
        current.tabs.some((tab, i) => tab.id !== beforeTabs[i].id ||
          tab.pinned !== beforeTabs[i].pinned ||
          (type === 'newTab' && (tab.pendingUrl || tab.status !== 'complete')))) return false
    if (type === 'newTab') {
      const created = await tabs.create({ windowId, active: true, pinned: false })
      return created?.windowId === windowId
    }
    const token = crypto.randomUUID()
    const tab = await tabs.create({ windowId, active: false, pinned: true, url: prefix + token })
    if (!tab?.id) return false
    const before = JSON.stringify(state.owners)
    state.owners[token] = tab.id
    state.tokens.add(token)
    // Bound stale entries left by ended sessions, preserving current bindings.
    for (const old of state.tokens) {
      if (state.tokens.size <= 512) break
      if (!(old in state.owners)) state.tokens.delete(old)
    }
    await save(state, before)
    return true
  }

  async function run() {
    if (running) return
    running = true
    const version = generation
    let retry = false, wrote = false
    try {
      const state = await snapshot()
      if (generation !== version) return
      await save(state, state.oldOwners)
      for (const step of state.steps) {
        if (generation !== version) break
        if (closing.has(step.windowId)) continue
        try {
          if (await edit(step, state, version)) wrote = true
          else retry = true
        } catch {
          retry = true
        }
      }
    } catch {
      retry = true
    } finally {
      running = false
      if (generation !== version) schedule()
      else if (wrote || retry) {
        if (failures < delays.length) schedule(delays[failures++])
      } else failures = 0
    }
  }

  // A worker waking up has lost its in-memory document proofs.
  runtime.sendMessage({ type: 'identify' }).catch(() => {})
  changed()
}
