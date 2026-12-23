import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { listen } from '../Linger/controller.js'

function event() {
  let listener
  return {
    addListener(fn) { listener = fn },
    fire(...args) { listener?.(...args) }
  }
}

// No URL, title or favicon on any tab in this model. Documents are a
// separate source of truth. Calls/events may race with each other.
function setup(t) {
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const win = {id:10,type:'normal',tabs:[]}
  const docs = new Map()
  const writes = []
  const attempts = []
  const db = {session:{},local:{}}
  const storage = {onChanged:event()}
  for (const area of ['local','session']) {
    storage[area] = {
      async get(defaults) { return structuredClone({...defaults,...db[area]}) },
      async set(values) {
        Object.assign(db[area],structuredClone(values))
        writes.push(area)
        storage.onChanged.fire(values,area)
      }
    }
  }
  let serial = 0
  const api = {
    storage,
    windows: {
      onCreated:event(), onRemoved:event(),
      async getAll() { return [structuredClone(win)] },
      async get(id) {
        if (id !== win.id) throw Error('window gone')
        return structuredClone(win)
      }
    },
    runtime: {
      id:'test', onInstalled:event(), onStartup:event(), onMessage:event(),
      getURL: path => 'chrome-extension://test/'+path,
      async getContexts(filter) {
        return [...docs.values()].filter(d=>!filter.documentIds || filter.documentIds.includes(d.documentId))
      },
      async sendMessage(msg) {
        if (msg.type === 'identify') {
          for (const doc of docs.values()) ready(doc)
          return
        }
        const doc = docs.get(msg.tabId)
        if (msg.proof !== doc?.documentId || win.tabs.length < 2) return false
        writes.push('release')
        remove(msg.tabId)
        return true
      }
    },
    tabs: {
      onCreated:event(), onRemoved:event(), onUpdated:event(), onReplaced:event(),
      onDetached:event(), onAttached:event(),
      async get(id) { return structuredClone(win.tabs.find(t=>t.id===id)) },
      async create(params) {
        attempts.push(params)
        if (api.failures-- > 0) throw Error('Tabs cannot be edited right now')
        const tab = add(params.pinned, params.active)
        if (params.pinned) {
          writes.push('pin')
          const doc = {documentId:'doc-'+tab.id,documentUrl:params.url,
            frameId:0,windowId:10,tabId:tab.id,contextType:'TAB'}
          docs.set(tab.id,doc)
          if (!api.loading) ready(doc)
          else tab.status = 'loading'
        } else writes.push('newTab')
        return {...tab}
      }
    },
    failures:0
  }
  function ready(doc) {
    api.runtime.onMessage.fire({type:'ready',proof:doc.documentId},
      {...doc,id:'test',url:doc.documentUrl,tab:{id:doc.tabId}})
  }
  function add(pinned=false,active=true) {
    if (active) for (const tab of win.tabs) tab.active = false
    const tab = {id:++serial,pinned,active,windowId:10,status:'complete'}
    win.tabs.push(tab)
    api.tabs.onCreated.fire(tab)
    return tab
  }
  function remove(id,closing=false) {
    win.tabs = win.tabs.filter(t=>t.id!==id)
    docs.delete(id)
    api.tabs.onRemoved.fire(id,{windowId:10,isWindowClosing:closing})
  }
  async function tick(ms=0) {
    t.mock.timers.tick(ms)
    await setImmediate()
  }
  async function settle() {
    for (let n=0;n<10;n++) await tick(2000)
  }
  const first = add()
  listen(api)
  return {api,win,first,docs,writes,attempts,db,add,remove,ready,tick,settle}
}

test('合并重复事件，稳定后不写入，再次唤醒也不重复创建', async t=>{
  const s = setup(t)
  for(let i=0;i<40;i++) s.api.runtime.onStartup.fire()
  await s.settle()
  assert.equal(s.attempts.length,1)
  assert.equal(s.attempts[0].active,false)
  s.writes.length = 0
  listen(s.api)
  await s.settle()
  assert.deepEqual(s.writes,[])
  assert.equal(s.win.tabs.length,2)
})

test('关闭到零并再次关闭两次，省略 url，每次仅补一页', async t=>{
  const s = setup(t)
  const b = s.add(), c = s.add()
  await s.settle()
  s.remove(c.id)
  await s.settle()
  assert.equal(s.attempts.length,0)
  s.remove(b.id)
  await s.settle()
  const [original] = s.docs.keys()
  for(let i=0;i<3;i++) {
    s.remove(s.win.tabs.find(t=>!t.pinned).id)
    await s.settle()
    assert.equal(s.win.tabs.length,2)
    assert.deepEqual([...s.docs.keys()],[original])
    assert.equal(s.attempts.length,i+2)
    assert.deepEqual(s.attempts.at(-1),{windowId:10,active:true,pinned:false})
  }
})

test('异步创建失败后有限重试，关闭保护仍先补页再释放', async t=>{
  const s = setup(t)
  await s.settle()
  s.writes.length = 0
  s.api.failures = 2
  s.remove(s.first.id)
  await s.api.storage.local.set({enabled:false})
  await s.settle()
  assert.equal(s.attempts.length,4)
  assert.deepEqual(s.writes.filter(w=>w!=='local' && w!=='session'),['newTab','release'])
  assert.equal(s.win.tabs.length,1)
  assert.equal(s.win.tabs[0].pinned,false)
})

test('持续不可编辑会停止重试，下次事件可恢复', async t=>{
  const s = setup(t)
  s.api.failures=100
  await s.settle()
  await s.settle()
  assert.equal(s.attempts.length,5)
  s.api.failures = 0
  s.api.runtime.onInstalled.fire()
  await s.settle()
  assert.equal(s.win.tabs.length,2)
})

test('整窗关闭打断正在读取的快照，不补页', async t=>{
  const s=setup(t)
  await s.settle()
  let finish
  const get = s.api.windows.getAll
  s.api.windows.getAll = ()=>new Promise(resolve=>{finish=resolve})
  s.remove(s.first.id)
  await s.tick()
  s.api.windows.getAll=get
  s.api.tabs.onRemoved.fire(99,{windowId:10,isWindowClosing:true})
  finish([structuredClone(s.win)])
  await s.settle()
  assert.equal(s.attempts.length,1)
})

test('快速关闭用户页和占位页，不重建空窗口', async t=>{
  const s = setup(t)
  await s.settle()
  s.remove(s.first.id)
  s.remove(s.win.tabs[0].id,true)
  s.api.windows.onRemoved.fire(10)
  await s.settle()
  assert.equal(s.attempts.length,1)
  assert.equal(s.win.tabs.length,0)
})

test('窗口消失时拒绝从旧快照创建新页', async t=>{
  const s = setup(t)
  await s.settle()
  s.api.windows.get = async ()=>{ throw Error('No window with id: 10') }
  s.remove(s.first.id)
  await s.settle()
  assert.equal(s.attempts.length,1)
  assert.equal(s.docs.size,1)
})

test('创建前快照已经改变时不抢先补第二张用户页', async t=>{
  const s = setup(t)
  await s.settle()
  const get=s.api.windows.get
  s.api.windows.get = async id=>{
    s.win.tabs.push({id:22,pinned:false,active:true,windowId:10})
    return get(id)
  }
  s.remove(s.first.id)
  await s.settle()
  assert.equal(s.attempts.length,1)
  assert.equal(s.win.tabs.length,2)
})

test('移动尚未完成时不误补，移回后保持不变', async t=>{
  const s=setup(t)
  await s.settle()
  s.win.tabs.shift()
  s.api.tabs.onDetached.fire(s.first.id,{oldWindowId:10})
  await s.tick(500)
  s.api.tabs.onAttached.fire(s.first.id,{newWindowId:10})
  await s.tick(60)
  s.win.tabs.push(s.first)
  await s.settle()
  assert.equal(s.attempts.length,1)
})

test('导航发生在清理复核期间，原 tabId 对应的网页必须保留', async t=>{
  const s=setup(t)
  await s.settle()
  const [id]=s.docs.keys()
  const get=s.api.tabs.get
  s.api.tabs.get=async id=>{
    s.docs.delete(id)
    s.api.tabs.onUpdated.fire(id,{status:'complete'})
    return get(id)
  }
  s.add()
  await s.settle()
  assert.equal(s.win.tabs.length,3)
  assert(s.win.tabs.some(t=>t.id===id && t.pinned))
  assert.deepEqual(s.db.local.tokens,[])
  assert(!s.writes.includes('release'))
})

test('占位页加载中、未握手或文档已替换时保留，可靠事件后再处理', async t=>{
  const s=setup(t)
  s.api.loading=true
  await s.settle()
  const [doc]=s.docs.values()
  s.remove(s.first.id)
  await s.settle()
  assert.equal(s.attempts.length,1)
  s.win.tabs[0].status='complete'
  s.api.tabs.onUpdated.fire(doc.tabId,{status:'complete'})
  s.ready({...doc,documentId:'outdated'})
  await s.settle()
  assert.equal(s.attempts.length,1)
  s.ready(doc)
  await s.settle()
  assert.equal(s.attempts.length,2)
})

test('恢复会话后重新绑定，取消固定再固定也不接管',async t=>{
  const s=setup(t)
  await s.settle()
  s.db.session={}
  listen(s.api)
  await s.settle()
  const [id]=s.docs.keys()
  assert.equal(Object.values(s.db.session.owners)[0],id)
  s.api.tabs.onUpdated.fire(id,{pinned:false})
  s.api.tabs.onUpdated.fire(id,{pinned:true})
  await s.api.storage.local.set({enabled:false})
  await s.settle()
  assert.equal(s.win.tabs.length,2)
  assert.deepEqual(s.db.local.tokens,[])
})

test('已登记的占位被替换后，新页面不会因旧身份被移除',async t=>{
  const s=setup(t)
  await s.settle()
  const [id]=s.docs.keys()
  s.docs.delete(id)
  s.win.tabs[1].id=200
  s.api.tabs.onReplaced.fire(200,id)
  await s.settle()
  assert.equal(s.win.tabs[1].id,200)
  assert.deepEqual(s.db.local.tokens,[])
})
