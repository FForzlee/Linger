import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { rmSync } from 'node:fs'
import { launch, newProfile, pause } from './chrome.mjs'

const profile = newProfile()
let browser, id, session
const call = (...args) => browser.call(...args)
const targets = async () => (await call('Target.getTargets')).targetInfos
const pages = async () => (await targets()).filter(t=>t.type==='page')
const attach = async targetId => (await call('Target.attachToTarget',{targetId,flatten:true})).sessionId
async function connect() {
  for (let i = 0; i < 50; i++) {
    const worker = (await targets()).find(t => t.url === 'chrome-extension://'+id+'/worker.js')
    if (worker) {
      session = await attach(worker.targetId)
      return
    }
    await pause(100)
  }
  throw Error('Worker not found')
}
async function run(expression, target=session) {
  const {result,exceptionDetails} = await call('Runtime.evaluate',
    {expression,awaitPromise:true,returnByValue:true},target)
  if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
  return result?.value
}
const api = (name,...args) => run('chrome.'+name+'(...'+JSON.stringify(args)+')')
async function state() {
  return run(`(async () => {
    const wins = await chrome.windows.getAll({populate:true})
    const docs = await chrome.runtime.getContexts({contextTypes:['TAB']})
    return wins.filter(w => w.type==='normal').sort((a,b)=>a.id-b.id).map(w => ({
      id:w.id, tabs:w.tabs.map(({id,pinned,active,groupId,status,discarded}) =>
        ({id,pinned,active,groupId,status,discarded,guard:docs.some(d=>d.tabId===id && d.documentUrl.includes('/guard.html?'))}))
    }))
  })()`)
}
async function check(label, predicate, delay=200) {
  await pause(delay)
  let wins
  for (let i=0; i<35; i++) {
    wins = await state()
    if (predicate(...wins)) {
      console.log('PASS', label)
      return wins
    }
    await pause(100)
  }
  console.dir(wins,{depth:6})
  console.log(await api('storage.session.get',null), await api('storage.local.get',null))
  throw Error(label)
}
const guard = w => w.tabs.find(t=>t.guard)
const user = w => w.tabs.find(t=>!t.guard)
const pair = w => w?.tabs.length===2 && guard(w)?.pinned && user(w)?.active
const single = w => w?.tabs.length===1 && !!user(w)
const add = windowId => api('tabs.create',{windowId,url:'about:blank'})
const remove = tab => api('tabs.remove',tab.id)
const set = values => api('storage.local.set',values)
async function shortcut(page, key='W', modifiers=2) {
  const sid = await attach(page.targetId)
  const code = key === 'W' ? 'KeyW' : key
  const vk = key === 'W' ? 87 : 115
  try {
    for (const type of ['rawKeyDown','keyUp']) {
      await call('Input.dispatchKeyEvent',{type,modifiers,code,key:key.toLowerCase(),
        windowsVirtualKeyCode:vk,nativeVirtualKeyCode:vk},sid)
    }
  } catch (e) {
    if (!/target closed|Session with given id not found/i.test(e.message)) throw e
  }
}
try {
  browser = await launch(profile,'about:blank')
  ;({id} = await call('Extensions.loadUnpacked',{path:resolve('Linger')}))
  await connect()
  let [w] = await check('one background guard',pair)
  const original = w.id
  const initial = user(w).id
  const testPage = n => api('tabs.create',{windowId:original,url:'about:blank#test-'+n})
  await testPage(2)
  await check('second page releases guard',a=>a.tabs.length===2 && !guard(a))
  await testPage(3)
  ;[w] = await check('three pages',a=>a.tabs.length===3 && !guard(a))
  await shortcut((await pages()).find(t=>t.url.endsWith('#test-3')))
  ;[w] = await check('Ctrl+W 3 -> 2',a=>a.tabs.length===2 && !guard(a))
  await shortcut((await pages()).find(t=>t.url.endsWith('#test-2')))
  ;[w] = await check('Ctrl+W 2 -> 1',a=>pair(a) && user(a).id===initial)
  const retained = guard(w).id
  for (let i=1;i<=3;i++) {
    const prev = user(w).id
    await shortcut((await pages()).find(t=>!t.url.includes('/guard.html?')))
    ;[w] = await check('Ctrl+W same window and guard, new default tab '+i,
      a=>pair(a) && a.id===original && guard(a).id===retained && !user(a).pinned && user(a).id!==prev)
    assert((await pages()).some(t=>t.url.startsWith('chrome://newtab')))
  }
  await api('tabs.update',retained,{active:true})
  await check('activation alone does not open a tab',a=>a.tabs.length===2 && guard(a)?.active)
  const guardTarget = (await pages()).find(t=>t.url.includes('/guard.html?'))
  const guardSession = await attach(guardTarget.targetId)
  await run('document.querySelector("button").click()',guardSession)
  ;[w] = await check('guard button',a=>a.tabs.length===2 && !guard(a) && a.tabs[1].active)
  await remove(w.tabs[1])
  ;[w] = await check('guard returns',pair)
  const before = guard(w).id
  await remove(guard(w))
  ;[w] = await check('manual guard close',a=>pair(a) && guard(a).id!==before)
  const pin = user(w).id
  await api('tabs.update',pin,{pinned:true})
  const second = await add(original)
  await check('user pin survives cleanup',a=>!guard(a) && a.tabs.length===2 && a.tabs[0].id===pin && a.tabs[0].pinned)
  await remove(second)
  ;[w] = await check('only user tab pinned',a=>pair(a) && user(a).pinned)
  await api('tabs.update',pin,{pinned:false})
  const unpinned = guard(w).id
  await api('tabs.update',unpinned,{pinned:false})
  await set({enabled:false})
  await check('unpin releases ownership',a=>a.tabs.length===2 && a.tabs.some(t=>t.id===unpinned && !t.pinned))
  await api('tabs.remove',unpinned)
  await set({enabled:true})
  ;[w] = await check('enable',pair)
  const nav = guard(w).id
  await api('tabs.update',nav,{url:'about:blank'})
  await check('navigation retains pinned user page',a=>!guard(a) && a.tabs.length===2 && a.tabs.some(t=>t.id===nav && t.pinned))
  await api('tabs.remove',nav)
  ;[w] = await check('new guard after navigation',pair)
  const copy = await api('tabs.duplicate',guard(w).id)
  await check('duplicated document survives',a=>a.tabs.length===2 && guard(a)?.id===copy.id)
  await remove(copy)
  ;[w] = await check('clean after duplication',pair)
  const popup = await api('windows.create',{type:'popup',url:'about:blank'})
  await check('popup excluded',(a,b)=>pair(a) && !b)
  const other = await api('windows.create',{url:'about:blank'})
  await check('last-window mode', (a,b)=>single(a)&&single(b))
  await set({scope:'all'})
  await check('all-window mode', (a,b)=>pair(a)&&pair(b))
  await set({enabled:false})
  await check('disable in both windows',(a,b)=>single(a)&&single(b))
  await set({enabled:true})
  ;[w] = await check('re-enable in both windows',(a,b)=>pair(a)&&pair(b))
  const extra = await add(original)
  await check('prepare move', (a,b)=>a.tabs.length===2 && !guard(a) && pair(b))
  await api('tabs.move',extra.id,{windowId:other.id,index:-1})
  await check('move between windows', (a,b)=>pair(a) && b.tabs.length===2 && !guard(b))
  const detached = await api('windows.create',{tabId:extra.id})
  await check('move to new window', (a,b,c)=>pair(a)&&pair(b)&&pair(c))
  await api('windows.remove',detached.id)
  await set({scope:'last'})
  await check('back to last-window mode',(a,b,c)=>single(a)&&single(b)&&!c)
  await api('windows.remove',other.id)
  ;[w] = await check('window closure and remaining protection',(a,b)=>pair(a)&&!b&&a.id===original)
  await api('windows.remove',popup.id)
  const options = await api('tabs.create',{url: 'chrome-extension://'+id+'/options.html'})
  await check('settings as a user tab',a=>!guard(a)&&a.tabs.length===2)
  const page = (await pages()).find(t=>t.url.endsWith('/options.html'))
  const settings = await attach(page.targetId)
  await run('document.querySelector("[value=all]").click()',settings)
  await pause(150)
  assert.equal((await api('storage.local.get','scope')).scope,'all')
  console.log('PASS native settings')
  await remove(options)
  ;[w] = await check('after settings',pair)
  const grouped = user(w).id
  const groupId = await api('tabs.group',{tabIds:[grouped]})
  const next = await add(original)
  ;[w] = await check('group, selection and order after cleanup',a=>a.tabs.length===2 &&
    a.tabs[0].id===grouped && a.tabs[0].groupId===groupId && a.tabs[1].active && a.tabs[1].id===next.id)
  await remove(next)
  ;[w] = await check('single grouped page keeps its group',a=>pair(a) && user(a).groupId===groupId)
  await api('tabs.ungroup',grouped)
  for (const [label,key,modifiers] of [['Ctrl+Shift+W','W',10],['Alt+F4','F4',1]]) {
    await api('windows.create',{url:'about:blank#shortcut'})
    await check('prepare '+label,(a,b)=>pair(a)&&pair(b))
    await shortcut((await pages()).find(t=>t.url.endsWith('#shortcut')),key,modifiers)
    ;[w] = await check(label+' no reopening',(a,b)=>pair(a) && a.id===original && !b,500)
  }
  const stress = await api('windows.create',{url:'about:blank#fast1'})
  for (const n of [2,3]) await api('tabs.create',{windowId:stress.id,url:'about:blank#fast'+n})
  await check('prepare rapid close',(a,b)=>pair(a) && b.tabs.length===3 && !guard(b))
  const fast = await pages()
  for (const n of [3,2,1]) await shortcut(fast.find(p=>p.url.endsWith('#fast'+n)))
  const after = await check('rapid Ctrl+W: stable or closed, no replacement window',
    (a,b,c)=>pair(a) && !c && (!b || (b.id===stress.id && pair(b))),700)
  console.log('Rapid-close window:',after.length===1?'closed':'retained')
  if (after.length===2) await api('windows.remove',stress.id)
  const oldGuard = guard(w).id
  await call('Target.detachFromTarget',{sessionId:session})
  const worker = (await targets()).find(t=>t.url.endsWith(id+'/worker.js'))
  await call('Target.closeTarget',{targetId:worker.targetId})
  await pause(500)
  assert(!(await targets()).some(t=>t.targetId===worker.targetId))
  await call('Target.createTarget',{url:'about:blank'})
  await connect()
  ;[w] = await check('worker wake cleans up existing guard',a=>a.tabs.length===2 && !guard(a) && !a.tabs.some(t=>t.id===oldGuard))
  await remove(w.tabs[1])
  ;[w] = await check('worker wake protects again',pair)
  await browser.close()
  browser = await launch(profile,'--restore-last-session')
  await pause(1100)
  // CDP unpacked installs can be temporary. Chrome restored the guard URL
  // before it could load its HTML. Reinstall and reload just that test page.
  const restored = (await pages()).find(t=>t.url.startsWith('chrome-extension://'+id+'/guard.html?'))
  assert(restored)
  if (!(await call('Extensions.getExtensions')).extensions.some(e=>e.id===id)) {
    console.log('Temporary install: reloading extension and restored guard document')
    await call('Extensions.loadUnpacked',{path:resolve('Linger')})
    await call('Page.reload',{},await attach(restored.targetId))
  }
  await connect()
  ;[w] = await check('restart with session restore',(a,b)=>pair(a)&&!b,600)
  const fixture = await call('Extensions.loadUnpacked',{path:resolve('tests/fixture')})
  await remove(user(w))
  ;[w] = await check('new tab with another extension installed',pair,600)
  const actual = await pages()
  console.log('NTP:',actual.map(t=>[t.url,t.title]))
  assert(actual.some(t=>t.url.includes(fixture.id) || t.title==='Linger test NTP'))
  await api('windows.remove',w.id)
  await pause(600)
  assert.equal((await pages()).length,0)
  console.log('PASS close without reopening')
} finally {
  if (browser) await browser.close()
  rmSync(profile,{recursive:true,force:true,maxRetries:4})
}
