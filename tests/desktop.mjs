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
    window.turns = window.saved ? 4 : 3
    window.opened = 0
    window.notices = []
    const prefs = window.prefs = new Map(Object.entries(window.saved || {}))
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
      window.route.focusedStoredSessionId.set('stored-'+sessionId)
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
      window.mode = atom('dark')
      export const useTheme = () => ({resolvedMode:'dark',renderedMode:useValue(mode)})
      export const ToggleRow = props => jsx('button',{role:'switch',onClick:()=>props.onChange(!props.checked),children:props.description})
      window.historyReads=0
      window.requests=[]
      window.route={
        focusedSessionOwner:atom({connectionId:'local',profile:'default'}),
        focusedSessionId:atom(null),focusedStoredSessionId:atom(null),connectionId:atom('local')
      }
      export const host = {state:window.route,notify: alert => notices.push(alert.message), request: async (method,args)=>{
        if(method!=='session.transcript' || args.session_id!=='stored-'+window.sessionId ||
            args.limit!==500 || args.order!=='oldest') throw Error('Bad request')
        window.historyReads++
        requests.push(args)
        if (window.offline) throw Error('Offline')
        const source=window.rows || Array.from({length:turns*2},(_,i)=>({role:i%2?'assistant':'user',text:'Message'}))
        const reset=!!window.resetNext || !args.cursor
        window.resetNext=false
        const offset=reset?0:Number(args.cursor.slice(1))
        const page=source.slice(offset,offset+args.limit)
        if (window.pauseAt && window.pauseAt===args.cursor) {
          window.pauseAt=null
          await new Promise(resolve=>{window.resumePage=()=>{window.resumePage=null;resolve()}})
        }
        return {rows:page,next_cursor:'c'+(offset+page.length),reset}
      }}
      const onActivity = fn => { window.activity=fn; return ()=>{window.activity=null} }
      export const useChatOverlay=()=>({width:780,height:520,composer:{top:window.composerTop ?? 460},scrolledUp:!!window.scrolledUp,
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
  const toggle = ()=>page.getByRole('switch').evaluate(b=>b.click())
  const widths = ()=>page.locator('#mount span').evaluateAll(nodes=>nodes.map(n=>Math.round(n.getBoundingClientRect().width)))
  await check(0,0)
  await toggle()
  await page.waitForTimeout(80)
  await check(0,0)
  assert.match(await page.getByRole('switch').innerText(), /Works only in chats with Hermes' original default profile, even if you've set another agent as your default\./)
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
  // Appearance is independent of capture. Only input packets advance motion.
  const style = name => page.getByRole('button',{name,exact:true})
  const select = name => style(name).evaluate(button=>button.click())
  const field = name => page.getByLabel(name,{exact:true})
  const setHex = async (name,value)=>{
    await field(name+' hex').fill(value)
    await field(name+' hex').press('Enter')
  }
  const row = page.locator('#mount span').first()
  const assertPitch = async () => {
    const pitch = await page.locator('#mount span').evaluateAll(nodes =>
      nodes[1].getBoundingClientRect().top - nodes[0].getBoundingClientRect().top)
    assert.equal(pitch,10)
  }
  const part = i => row.locator('i').nth(i)
  const css = (loc,key) => loc.evaluate((node,key)=>getComputedStyle(node)[key],key)
  const layout = async (top,scrolledUp,n=24) => {
    await page.evaluate(([top,up])=>{
      window.composerTop=top
      window.scrolledUp=up
      render(sessionId)
    },[top,scrolledUp])
    await page.waitForFunction(([top,n])=>{
      const rail=document.querySelector('#mount > div')
      return rail.children.length===n && rail.offsetTop===Math.round((top-10*n)/2)
    },[top,n],{timeout:1000})
  }
  const frame = value => page.evaluate(v=>meter({levels:Array(24).fill(v)}),value)
  assert.deepEqual(await page.getByRole('group',{name:'Bar style'}).getByRole('button').allTextContents(),
    ['Classic','Pearl','Peak','Ember'])
  assert.equal(await style('Classic').getAttribute('aria-pressed'),'true')
  await page.evaluate(()=>{window.originalMeter=meter})
  await assertPitch()
  await setHex('Bars','#10C0FF')
  await setHex('Highlight','ff1122')
  await page.waitForTimeout(120)
  assert.equal(await css(row,'color'),'rgb(16, 192, 255)')
  assert.equal(await css(page.locator('#mount span').last(),'color'),'rgb(255, 17, 34)')
  await page.evaluate(()=>meter({ready:true}))
  await select('Pearl')
  await assertPitch()
  // Single-palette skin paints light while the Desktop preference stays dark.
  await page.evaluate(()=>mode.set('light'))
  assert.equal(await field('Bars hex').inputValue(),'#2b4a6d')
  assert.equal(await css(part(0),'backgroundColor'),'rgb(43, 74, 109)')
  await page.evaluate(()=>mode.set('dark'))
  assert.equal(await css(part(0),'backgroundColor'),'rgb(214, 232, 255)')
  await frame(0)
  await frame(1)
  assert.equal(await css(part(0),'height'),'3px')
  assert.ok(Math.abs(parseFloat(await css(part(0),'width'))-19.6)<.1)
  await frame(0)
  const decay=await css(part(0),'width')
  assert.ok(parseFloat(decay)>14 && parseFloat(decay)<16)
  await page.evaluate(()=>activity({type:'pointer',x:19,y:115}))
  assert.equal(await css(part(0),'width'),'26px')
  await page.evaluate(()=>activity({type:'leave'}))
  assert.equal(await css(part(0),'width'),decay)
  await layout(440,false)
  assert.equal(await css(part(0),'width'),decay)
  await layout(440,true)
  await page.waitForFunction(()=>Number(document.querySelector('#mount span:last-child').style.opacity)<.8)
  assert.equal(await css(part(0),'width'),decay)
  await layout(236,true,22)
  assert.equal(await css(part(0),'width'),decay)
  await layout(460,false)
  assert.equal(await css(part(0),'width'),decay)
  await field('Bars color').fill('#01acfe')
  assert.equal(await css(part(0),'backgroundColor'),'rgb(1, 172, 254)')
  await select('Peak')
  await assertPitch()
  await setHex('Start','#ffaa00')
  await setHex('End','ee3399')
  await setHex('Dots','#00ffee')
  assert.match(await css(part(0),'backgroundImage'),/255, 170, 0.*238, 51, 153/)
  assert.equal(await css(part(1),'backgroundColor'),'rgb(0, 255, 238)')
  await frame(1)
  await frame(0)
  assert.equal(await css(part(0),'width'),'4px')
  assert.equal(await css(part(1),'left'),'23px')
  await layout(440,false)
  assert.equal(await css(part(1),'left'),'23px')
  await layout(440,true)
  await page.waitForFunction(()=>document.querySelector('#mount span:last-child i:first-child').style.opacity==='0.42')
  // No extra decay on redraw, and the first frame's hold age must survive.
  await frame(0)
  await frame(0)
  assert.equal(await css(part(1),'left'),'23px')
  await frame(0)
  const falling=await css(part(1),'left')
  assert.ok(parseFloat(falling)<23 && parseFloat(falling)>21)
  await layout(236,true,22)
  assert.equal(await css(part(1),'left'),falling)
  await layout(460,false)
  assert.equal(await css(part(1),'left'),falling)
  assert.ok(parseFloat(await css(part(1),'left'))<23)
  await page.clock.fastForward(300)
  assert.equal(await css(part(1),'left'),'5.5px')
  await select('Ember')
  await assertPitch()
  await setHex('Bars','#123456')
  await setHex('Highs','#fff000')
  await frame(1)
  assert.equal(await row.locator('i').count(),8)
  assert.equal(await css(part(0),'backgroundColor'),'rgb(18, 52, 86)')
  assert.equal(await css(part(7),'backgroundColor'),'rgb(255, 240, 0)')
  assert.equal(await css(part(7),'opacity'),'1')
  await frame(0)
  assert.equal(await css(part(7),'opacity'),'0.075')
  await setHex('Highs','oops')
  assert.equal(await field('Highs hex').inputValue(),'#fff000')
  await select('Reset colors')
  assert.equal(await field('Bars hex').inputValue(),'#ff873e')
  await page.evaluate(()=>mode.set('light'))
  assert.equal(await field('Bars hex').inputValue(),'#c54a09')
  await select('Classic')
  assert.equal(await field('Bars hex').inputValue(),'#10c0ff')
  await select('Pearl')
  assert.equal(await field('Bars hex').inputValue(),'#01acfe')
  await select('Peak')
  assert.equal(await field('Dots hex').inputValue(),'#00ffee')
  assert.equal(await page.evaluate(()=>originalMeter===meter && opened===1),true)
  // Re-register with a fresh SDK and the serialized values from the first run.
  const saved = await page.evaluate(()=>Object.fromEntries(prefs))
  const reload = async values=>{
    const next = await browser.newPage()
    try {
      await next.setContent('<div id="mount"></div><div id="settings"></div>')
      await next.evaluate(data=>window.saved=data,values)
      await next.addScriptTag({content:bundle.outputFiles[0].text})
      await next.waitForSelector('#mount span',{timeout:2500})
      return await next.evaluate(()=>[document.querySelector('button[aria-pressed=true]').innerText,
        [...document.querySelectorAll('input[type=text]')].map(el=>el.value)])
    } finally { await next.close() }
  }
  assert.equal(saved.appearance.colors.Classic.Bars,'#10c0ff')
  assert.ok(!('Current' in saved.appearance.colors))
  assert.deepEqual(await reload({enabled:true,appearance:{style:'Current',colors:{Current:{Bars:'#55ccff'}}}}),['Classic',['#55ccff','']])
  assert.deepEqual(await reload(saved),['Peak',['#ffaa00','#ee3399','#00ffee']])
  assert.deepEqual(await reload({enabled:true,appearance:{style:'constructor',colors:{Classic:{Bars:'url(bad)'}}}}),['Classic',['','']])
  await select('Classic')
  await select('Reset colors')
  await page.evaluate(()=>mode.set('dark'))
  console.log('PASS: custom skin, composer resize, scroll, held peaks, Classic migration, style previews, live switching, colors, hex validation, reset, themes, persistence, motion and stale frames')
  await page.emulateMedia({reducedMotion:'reduce'})
  await check(0,0)
  await page.emulateMedia({reducedMotion:'no-preference'})
  await check(24,1)
  await toggle()
  await check(0,0)
  await change(120,'four')
  await select('Peak')
  await setHex('Dots','#ddee11')
  await check(0,0)
  assert.equal(await page.evaluate(()=>prefs.get('enabled')),false)
  await select('Reset colors')
  await select('Classic')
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
  // A stored chat can have a different id from its active runtime. Only the
  // final empty page proves the count, even if a page is shorter than 500.
  const calls = () => page.evaluate(()=>requests.map(r=>[r.session_id,r.cursor]))
  const turn = () => page.evaluate(()=>{window.busy=!window.busy;render(sessionId)})
  await page.evaluate(()=>{
    window.requests=[]
    window.rows=[
      ...Array.from({length:498},()=>({role:'assistant'})),
      {role:'user',text:'Archived question'},
      {role:'user',display_kind:'model_switch',text:'Event'},
      {role:'system',row_kind:'compaction',text:'Summary'},
      {role:'user',display_kind:'process_complete',text:'Event'},
      ...Array.from({length:5},()=>({role:'user',text:'Question'}))]
    render('paged')
  })
  await check(6,1)
  assert.deepEqual(await calls(),[['stored-paged',undefined],['stored-paged','c500'],['stored-paged','c507']])
  await page.evaluate(()=>rows.push({role:'user',text:'New question'},{role:'assistant'}))
  await turn()
  await check(7,1)
  assert.deepEqual((await calls()).slice(3),[['stored-paged','c507'],['stored-paged','c509']])
  await page.evaluate(()=>{
    window.rows=[{role:'user',text:'Kept opening'},...Array.from({length:499},()=>({role:'assistant'})),
      ...Array.from({length:7},()=>({role:'user',text:'Question'}))]
    window.resetNext=true
    window.pauseAt='c500'
  })
  await turn()
  await page.waitForFunction(()=>!!window.resumePage)
  await page.waitForTimeout(50)
  await check(7,1)
  await page.evaluate(()=>resumePage())
  await check(8,1)
  await page.evaluate(()=>{
    window.pagedRows=rows
    window.rows=null
    window.pauseAt='c500'
    window.requests=[]
    window.turns=1100
    render('huge')
  })
  await page.waitForFunction(()=>!!window.resumePage)
  await check(0,0)
  await change(5,'small')
  await check(5,1)
  await page.evaluate(()=>resumePage())
  await page.waitForTimeout(80)
  await check(5,1)
  assert.deepEqual((await calls()).filter(([id])=>id==='stored-huge').map(([,cursor])=>cursor),[undefined,'c500'])
  await page.evaluate(()=>{window.rows=pagedRows;render('paged')})
  await page.waitForFunction(()=>requests.some(r=>r.session_id==='stored-paged'))
  assert.equal((await calls()).find(([id])=>id==='stored-paged')[1],'c507')
  await check(8,1)
  console.log('PASS: stored id, paging, archived notices, growth, cursor reuse, reset without flicker, cancellation and return')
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
