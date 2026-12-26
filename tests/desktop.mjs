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
    const prefs = window.prefs = new Map()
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
        if (!window.holdReady) callback({ready:true})
        return () => { window.opened--; window.meter = null }
      }
    })
    const root = createRoot(document.getElementById('mount'))
    window.render = (sessionId='one') => {
      window.sessionId = sessionId
      window.route.focusedSessionId.set(sessionId)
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
      export const ToggleRow = props => jsx('button',{onClick:()=>props.onChange(!props.checked),children:props.description})
      window.historyReads=0
      window.route={
        focusedSessionOwner:atom({connectionId:'local',profile:'default'}),
        focusedSessionId:atom(null),connectionId:atom('local')
      }
      export const host = {state:window.route,notify: alert => notices.push(alert.message), request: async (method,args)=>{
        if(method!=='session.history' || !args.session_id) throw Error('Bad request')
        window.historyReads++
        if (window.offline) throw Error('Offline')
        return {messages:window.rows || Array.from({length:turns*2},(_,i)=>({role:i%2?'assistant':'user',text:'Message'}))}
      }}
      const onActivity = fn => { window.activity=fn; return ()=>{window.activity=null} }
      export const useChatOverlay=()=>({width:780,height:520,composer:{top:460},
        focused:true,busy:!!window.busy,sessionId:window.sessionId,onActivity})
    `}))
  }}], bundle:true,write:false,nodePaths:[resolve('work/node_modules')],define:{'process.env.NODE_ENV':'"production"'}
})
const browser = await chromium.launch({channel:process.env.CHROME_CHANNEL || undefined})
try {
  const page = await browser.newPage({viewport:{width:780,height:520},deviceScaleFactor:2})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.clock.install()
  await page.setContent('<div id="mount"></div><div id="settings"></div>')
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
  assert.match(await page.locator('button').innerText(), /Works only in chats with Hermes' original default profile, even if you've set another agent as your default\./)
  const owner = (connectionId,profile) => page.evaluate(([connectionId,profile])=>{
    route.focusedSessionOwner.set({connectionId,profile})
  },[connectionId,profile])
  await page.evaluate(()=>{window.holdReady=true})
  await change(4,'two')
  await check(0,1)
  await page.evaluate(()=>meter({ready:true}))
  await check(4,1)
  const before = await page.evaluate(()=>historyReads)
  await owner('local','secondary')
  await check(0,0)
  await change(12,'secondary-chat')
  await page.clock.fastForward(100000)
  await check(0,0)
  assert.equal(await page.evaluate(()=>historyReads),before)
  assert.deepEqual(await page.evaluate(()=>notices),[])
  await owner('remote','default')
  await page.waitForTimeout(50)
  await check(0,0)
  assert.equal(await page.evaluate(()=>historyReads),before)
  await page.evaluate(()=>route.connectionId.set('remote'))
  await owner('local','default')
  await page.waitForTimeout(50)
  await check(0,0)
  assert.equal(await page.evaluate(()=>historyReads),before)
  await page.evaluate(()=>{
    route.focusedSessionId.set('other-tile')
    route.connectionId.set('local')
    window.holdReady=false
  })
  await page.waitForTimeout(50)
  await check(0,0)
  assert.equal(await page.evaluate(()=>historyReads),before)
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
  await page.evaluate(()=>activity({type:'pointer',x:19,y:115}))
  assert.deepEqual((await widths()).slice(0,4),[26,20,14,10])
  await page.evaluate(()=>activity({type:'leave'}))
  await page.emulateMedia({reducedMotion:'reduce'})
  await check(0,0)
  await page.emulateMedia({reducedMotion:'no-preference'})
  await check(24,1)
  await toggle()
  await check(0,0)
  await change(120,'four')
  await toggle()
  await check(36,1)
  await page.evaluate(()=>meter({ready:true}))
  await page.clock.fastForward(100000)
  await check(36,1)
  assert.deepEqual(await page.evaluate(()=>notices),[])
  for (const count of [120,300]) {
    await change(count,'chat'+count)
    await check(36,1)
    await page.evaluate(levels=>meter({levels}),values)
    const expanded=await widths()
    assert.ok(expanded.every(w=>w>6),expanded)
    await page.evaluate(()=>meter({levels:[1,...Array(23).fill(0)]}))
    assert.equal((await widths())[0],26)
    await page.clock.fastForward(20000)
    await check(36,1)
    assert.ok((await widths()).every(w=>w===6))
    await page.evaluate(()=>meter({levels:[...Array(23).fill(0),1]}))
    assert.equal((await widths()).at(-1),26)
    assert.equal(await page.evaluate(()=>prefs.get('enabled')),true)
  }
  await page.evaluate(()=>{
    window.rows=[{role:'user',text:'One message'},
      ...['model_switch','process_complete','async_delegation_complete','auto_continue',
        'personality_switch','plugin_card'].map(display_kind=>({role:'user',display_kind,text:'Event'})),
      {role:'user',text:'[IMPORTANT: Background process complete]'},
      {role:'user',text:'[System: Changed model]'},
      {role:'assistant',text:'Working'}]
    window.busy=true
    render('events')
  })
  await check(0,0)
  await page.evaluate(()=>{
    rows.push({role:'user',display_kind:'steer',text:'One more detail'},
      {role:'user',display_kind:'skill_invocation',text:'/skill'},
      {role:'assistant',text:'Done'})
    render('three-real')
  })
  await page.waitForTimeout(80)
  await check(0,0)
  await page.evaluate(()=>{
    rows.push({role:'user',text:'Fourth message'})
    window.offline=true
    render('four-real')
  })
  await page.waitForTimeout(80)
  await page.clock.runFor(18000)
  await check(0,0)
  await page.evaluate(()=>{window.offline=false})
  await page.clock.runFor(31000)
  await check(4,1)
  assert.deepEqual(await page.evaluate(()=>notices),[])
  await page.evaluate(()=>{
    for (let i=0;i<5;i++) {
      meter({ready:true})
      meter({levels:Array(24).fill(.3)})
      meter({error:'start'})
    }
  })
  await check(0,1)
  assert.equal(await page.evaluate(()=>notices.length),1)
  await page.evaluate(()=>meter({error:'permission'}))
  assert.equal(await page.evaluate(()=>notices.length),2)
  await check(0,0)
  assert.match(await page.evaluate(()=>notices.at(-1)),/system audio recording/)
  assert.equal(await page.evaluate(()=>prefs.get('enabled')),true)
  await toggle()
  await check(0,0)
  await toggle()
  await check(4,1)
  await page.evaluate(()=>meter({error:'start'}))
  assert.equal(await page.evaluate(()=>notices.length),3)
  await page.evaluate(()=>dispose())
  await check(0,0)
  assert.deepEqual(errors,[])
  console.log('PASS: owner, remote, secondary, readiness, silence, 20s gaps, history recovery, typed turns, grouping, hover, Reduce Motion, 120/300 turns, permission, repeated failures, disposal')
} finally { await browser.close() }
