import test from 'node:test'
import assert from 'node:assert/strict'
import { plan, defaults } from '../Linger/plan.js'

const user = {id:1, active:true, pinned:true, groupId:7}
const guard = {id:9, pinned:true, guard:{proof:'verified'}}
const win = (tabs, id=1) => ({id, type:'normal', tabs})
const step = (type,windowId=1) => ({type,windowId})
const release = {...step('release'), tabId:9, proof:'verified'}
const off = {...defaults, enabled:false}

test('只按普通窗口计数，不看焦点或顺序', () => {
  const a = {...win([user]),focused:false}
  const b = {...win([user],2),focused:true}
  const others = ['app','devtools','popup','panel'].map(type=>({...b,type}))
  others.push({...b,incognito:true})
  assert.deepEqual(plan([a,...others]),[step('pin')])
  assert.deepEqual(plan([b,a]),[])
  assert.deepEqual(plan([a,b,...others],{enabled:true,scope:'all'}),[step('pin'),step('pin',2)])
  assert.deepEqual(plan([a,{...b,closing:true}]),[step('pin')])
})

test('仅剩占位页时先补新页，再按开关清理', () => {
  for (const settings of [defaults,off]) {
    assert.deepEqual(plan([win([guard])],settings),[step('newTab')])
    assert.deepEqual(plan([win([guard,user])],settings),settings.enabled ? [] : [release])
  }
})

test('不以固定、激活、标题或位置推断归属，取消固定即视作用户页', () => {
  const fake = {...user,title:'留窗 · Linger',index:0}
  assert.deepEqual(plan([win([fake])]),[step('pin')])
  assert.deepEqual(plan([win([fake])],off),[])
  assert.deepEqual(plan([win([fake,{...guard,pinned:false}])]),[])
  assert.deepEqual(plan([win([{...guard,active:true},{...user,active:false}])]),[])
})

test('多页只清理已确认的占位文档，不改用户标签快照', () => {
  const input = [win([user,guard,{id:3,groupId:7}])]
  const before = structuredClone(input)
  assert.deepEqual(plan(input),[release])
  assert.deepEqual(input,before)
  assert.deepEqual(plan([win([guard,{...guard,id:8,active:true},user])]),[release])
  assert.deepEqual(plan([win([guard,user]),win([user],2)]),[release])
})

test('没有标签、正在关闭或等待文档确认时不写入', () => {
  assert.deepEqual(plan([win([])]),[])
  assert.deepEqual(plan([{...win([guard]),closing:true}]),[])
  assert.deepEqual(plan([{...win([guard]),waiting:true}]),[])
})
