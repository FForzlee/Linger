import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'

export const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
export const newProfile = () => mkdtempSync(join(tmpdir(), 'linger-test-'))

// Only connect through pipes to the new child process. Never attach to an existing Chrome.
export async function launch(profile, ...flags) {
  const child = spawn(process.env.LINGER_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--user-data-dir='+profile,'--no-first-run','--no-default-browser-check',
    '--headless=new','--disable-background-networking','--disable-sync',
    '--remote-debugging-pipe','--enable-unsafe-extension-debugging', ...flags
  ], { windowsHide: true, stdio: ['ignore','ignore','inherit','pipe','pipe'] })
  const ended = once(child,'exit')
  const pending = new Map()
  let serial = 0, partial = ''
  child.stdio[4].setEncoding('utf8').on('data', data => {
    const parts = (partial+data).split('\0')
    partial = parts.pop()
    for (const item of parts) {
      const msg = JSON.parse(item)
      if (msg.method === 'Target.detachedFromTarget') {
        for (const reply of pending.values()) {
          if (reply.sessionId === msg.params.sessionId) reply({error:{message:'target closed'}})
        }
      }
      pending.get(msg.id)?.(msg)
    }
  })
  function call(method, params={}, sessionId) {
    const id = ++serial
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(Error('Timeout: '+method))
      }, 12000)
      pending.set(id, msg => {
        clearTimeout(timer)
        pending.delete(id)
        if (msg.error) reject(Error(method+' '+msg.error.message))
        else resolve(msg.result)
      })
      pending.get(id).sessionId = sessionId
      child.stdio[3].write(JSON.stringify({id, method, params, sessionId})+'\0')
    })
  }
  async function close() {
    if (child.exitCode === null) await call('Browser.close').catch(()=>child.kill())
    await ended
  }
  try {
    const {product} = await call('Browser.getVersion')
    console.log(product)
    return {call,close}
  } catch (error) {
    child.kill()
    throw error
  }
}
