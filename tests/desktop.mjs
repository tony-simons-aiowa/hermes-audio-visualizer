// Run from the project root with dev-only npm packages in work/.
import { build } from '../work/node_modules/esbuild/lib/main.js'
import { chromium } from '../work/node_modules/playwright/index.mjs'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'

const bundle = await build({
  stdin: { contents: `
    import plugin from './desktop/plugin.js'
    import { jsx } from 'react/jsx-runtime'
    import { createRoot } from 'react-dom/client'
    import { useSyncExternalStore } from 'react'
    window.turns = 3
    window.opened = 0
    window.notices = []
    const prefs = new Map()
    let Overlay, Settings
    plugin.register({
      storage: {get: (key, fallback) => prefs.get(key) ?? fallback, set: (k,v) => prefs.set(k,v)},
      registerSettingsPage(page) { Settings = page.render },
      register(entry) {
        if (entry.area !== 'chat.overlay') throw Error('Bad registration')
        Overlay = entry.render
      },
      onDispose(fn) { window.dispose = fn },
      socket(path, callback) {
        if (path !== '/spectrum') throw Error('Bad path')
        window.opened++
        window.meter = callback
        return () => { window.opened--; window.meter = null }
      }
    })
    const root = createRoot(document.getElementById('mount'))
    window.render = (sessionId='one') => {
      window.sessionId = sessionId
      root.render(jsx(Overlay, {}))
    }
    createRoot(document.getElementById('settings')).render(jsx(Settings, {}))
    render()
  `, resolveDir: process.cwd() },
  plugins: [{name:'fixture',setup(api) {
    api.onResolve({filter:/^@hermes\/plugin-sdk$/}, () => ({path:'sdk', namespace:'mock'}))
    api.onLoad({filter:/.*/,namespace:'mock'}, () => ({ resolveDir: process.cwd(), contents: `
      import { jsx } from 'react/jsx-runtime'
      import { useSyncExternalStore } from 'react'
      export const CHAT_OVERLAY_AREA='chat.overlay'
      export function atom(value) {
        const subs = new Set()
        return {get:()=>value, set:v=>{value=v;subs.forEach(f=>f())},subscribe:f=>{subs.add(f);return()=>subs.delete(f)}}
      }
      export const useValue = atom => useSyncExternalStore(atom.subscribe,atom.get)
      export const ToggleRow = props => jsx('button',{onClick:()=>props.onChange(!props.checked),children:props.label})
      export const host = {notify: alert => notices.push(alert.message), request: async (method,args)=>{
        if(method!=='session.history' || !args.session_id) throw Error('Bad request')
        return {messages:Array.from({length:turns*2},(_,i)=>({role:i%2?'assistant':'user'}))}
      }}
      const onActivity = fn => { window.activity=fn; return ()=>{window.activity=null} }
      export const useChatOverlay=()=>({width:780,height:520,composer:{top:460},
        busy:false,sessionId:window.sessionId,onActivity})
    `}))
  }}], bundle:true,write:false,nodePaths:[resolve('work/node_modules')],define:{'process.env.NODE_ENV':'"production"'}
})
const browser = await chromium.launch({channel:process.env.CHROME_CHANNEL || undefined})
try {
  const page = await browser.newPage({viewport:{width:780,height:520},deviceScaleFactor:2})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.setContent(`<style>
  body{margin:0;background:#171717;color:#eee;--ui-text-secondary:#aaa;--ui-text-primary:#eee;font:15px/1.55 -apple-system,sans-serif}
  #mount{position:absolute;inset:0;pointer-events:none}
  main{width:602px;margin:0 auto;padding:36px 0}
  p{margin:0 0 24px} .user{background:#2a2a2a;border-radius:18px;padding:10px 16px;width:fit-content;margin-left:auto}
  strong{font-size:16px} #settings{position:absolute;top:600px}
  .composer{position:absolute;bottom:14px;border-radius:18px;box-sizing:border-box;border:1px solid #424242;width:602px;padding:12px 16px;color:#aaa}
  </style><main><p class="user">Where does the first take get loud?</p>
  <p><strong>At 0:18, just before the second line.</strong> The next peak comes at 0:42.</p>
  <p class="user">What changes in the second take?</p>
  <p>The opening stays quiet for four more seconds. The voice comes in closer to the microphone, and the room sounds less prominent.</p>
  <p class="user">Which one should I keep?</p>
  <p>I’d keep take two. There’s enough room at the start to fade in, and you can hear the first word clearly.</p>
  <div class="composer">Message Hermes</div></main><div id="mount"></div><div id="settings"></div>`)
  await page.addScriptTag({content:bundle.outputFiles[0].text})
  const check = async (expected, active) => page.waitForFunction(([n,streams]) =>
    document.querySelectorAll('#mount span').length===n && opened===streams,[expected,active],{timeout:2000})
  const change = (n,id)=>page.evaluate(([n,id])=>{turns=n;render(id)},[n,id])
  const toggle = ()=>page.locator('button').evaluate(b=>b.click())
  const widths = ()=>page.locator('#mount span').evaluateAll(nodes=>nodes.map(n=>Math.round(n.getBoundingClientRect().width)))
  await check(0,0)
  await toggle()
  await page.waitForTimeout(80)
  await check(0,0)
  await change(4,'two')
  await check(4,1)
  await page.evaluate(()=>meter({levels:[1,...Array(22).fill(0),.5]}))
  assert.deepEqual(await widths(),[26,6,6,16])
  await page.waitForTimeout(310)
  assert.deepEqual(await widths(),[6,6,6,6])
  await change(24,'three')
  await check(24,1)
  const values = [.1,.21,.44,.65,.89,.71,.43,.25,.58,.87,.95,.67,.36,.42,.26,.62,.34,.16,.44,.75,.32,.23,.07,.04]
  await page.evaluate(levels=>meter({levels}),values)
  if (process.env.SHOT) await page.screenshot({path:'docs/rail.png'})
  await page.evaluate(()=>activity({type:'pointer',x:19,y:115}))
  assert.deepEqual((await widths()).slice(0,4),[26,20,14,10])
  await page.evaluate(()=>activity({type:'leave'}))
  await page.emulateMedia({reducedMotion:'reduce'})
  await check(24,0)
  assert.ok((await widths()).every(n=>n===6))
  await page.emulateMedia({reducedMotion:'no-preference'})
  await check(24,1)
  await toggle()
  await check(0,0)
  await change(120,'four')
  await toggle()
  await check(36,1)
  await page.evaluate(()=>meter({error:'permission'}))
  await check(0,0)
  assert.match(await page.evaluate(()=>notices.at(-1)),/system audio recording/)
  assert.deepEqual(errors,[])
  console.log('PASS: threshold, grouping, freshness, hover, reduced motion, toggle, long chat, permission error')
} finally { await browser.close() }
