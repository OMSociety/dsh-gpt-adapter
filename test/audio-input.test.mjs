import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { install } from '../index.js'

const astra = 'gpt-6.3-astra'
const row = (provider, audio = true, video = true) => ({provider, audio, video, revision:randomUUID()})
const audio = Buffer.from('mock audio')
const video = Buffer.from('0000ftypisom')
const attachment = (name, data) => ({ type:'file', attachment:{ name, bytes:data.length,
  attachmentId:'sha256:'+createHash('sha256').update(data).digest('hex') } })
const mixed = () => ({role:'user', id:randomUUID(), source:{kind:'user',rpcId:randomUUID()}, content:[
  {type:'text',text:'listen'}, {type:'image',url:'mock'}, attachment('a.wav',audio),
  attachment('v.mp4',video), attachment('doc.txt',audio),
]})
const tools = [{type:'function',name:'read'}]
const parts = body => body.input.flatMap(m=>m.content)
const media = body => parts(body).filter(p=>['input_audio','input_video_reference'].includes(p.type))

function harness(t) {
  const events = {}, history = [], log = [], reads = [], uploads = [], deletes = [], bodies = []
  const h = {reads,uploads,deletes,bodies,log,events,rows:[row('A'),row('B')],provider:'A',model:astra,
    base:'https://mock.invalid/v1',api:'openai-responses',key:'one',main:true,callbacks:0}
  const selection = () => ({provider:h.provider,model:h.model})
  const session = {id:'session',firstLiveSeq:0,seq:0,isOwnSeq:()=>true,readEvents:async (_,end)=>log.slice(0,end)}
  const agent = {session,model:{current:selection}}
  const fetch = async (url, init) => {
    if (init.method === 'DELETE') {
      deletes.push([url,init.headers.get('authorization')])
      return new Response(null,{status:h.failDelete?500:204})
    }
    if (url.endsWith('/files')) {
      assert.equal(init.body.get('purpose'),'user_data')
      uploads.push([url,init.headers.get('authorization')])
      if (h.failUpload) throw Error('server secret')
      return Response.json({id:`file-${uploads.length}`})
    }
    bodies.push(JSON.parse(init.body))
    return new Response(null,{status:h.failResponse?400:200})
  }
  const models = {
    applyAuth: async (requestModel,requestOptions)=>({requestModel,requestOptions}),
    async *streamSimple(model,context,opts) {
      const body = {model:model.id,tools,input:context.map(m=>({role:m.role,content:m.content.map(b=>
        b.type==='image'?{type:'input_image',image_url:b.url}:{type:'input_text',text:b.text})}))}
      await opts.onPayload(body)
      const res = await opts.fetch((h.wireBase??model.baseUrl)+'/responses',{method:'POST',body:JSON.stringify(body),
        headers:{...h.headers,...h.wireHeaders,authorization:`Bearer ${h.wireKey??h.key}`},signal:opts.signal})
      yield {type:'finish',reason:{kind:res.ok?'stop':'error'}}
    },
  }
  const snapshot = {profiles:new Map([['A',{}],['B',{}]]),models}
  class PiAiAdapter {
    config = { resolveApiKey:async ()=>h.key }
    current(){return snapshot}
    modelOf(_,provider,id){return {provider,id,api:h.api,baseUrl:h.base,headers:h.headers}}
    async *streamWithSnapshot(opts,snap){
      const model=this.modelOf(snap,opts.provider,opts.model)
      yield* snap.models.streamSimple(model,opts.messages,{fetch,signal:opts.signal,sessionId:opts.sessionId,
        onPayload:async body=>{h.callbacks++;body.store=false}})
    }
  }
  const adapter = new PiAiAdapter()
  const ctx = {on:(name,fn)=>{events[name]=fn},llm:{adapters:new Map([['A',{adapter}],['B',{adapter}]])},
    logger:{warn:text=>{h.warning=text}},tools:{include:source=>{h.source=source}},
    attachments:{async *readFileStream(ref){
      reads.push(ref.name)
      yield ref.name==='a.wav'?audio:video
      h.afterRead?.()
    }}}
  const args = [ctx,{routes:{get:()=>h.rows}},{PiAiAdapter,isAgentLoopRequest:()=>h.main,
    createUserMessage: input => ({...input,role:'user',id:randomUUID()}),
    encode:async ()=>({item:{type:'input_audio',audio_url:'data:audio/mpeg;base64,YQ=='},decodedBytes:123})}]
  const original = PiAiAdapter.prototype.streamWithSnapshot
  h.proto = PiAiAdapter.prototype
  ctx.workingDirectory = { ensure: () => 'D:\\media' }
  ctx.fs = { resolve: name => name, stat: name => ({type:'file',size:name==='a.wav'?audio.length:video.length}),
    readBytes: name => name === 'a.wav' ? audio : video }
  ctx.attachments.saveFile = ({name,data}) => attachment(name,data).attachment
  h.read = (kind, rootCallId) => h.source.get(`read_${kind}`,agent).execute(
    {file_path:kind === 'audio' ? 'a.wav' : 'v.mp4'},
    {agent,signal:h.signal,callId:randomUUID(),rootCallId,deferContext:assert.fail})
  h.start = ()=>{h.dispose=install(...args)}
  h.start()
  t.after(async()=>{await h.dispose();assert.equal(PiAiAdapter.prototype.streamWithSnapshot,original)})
  h.insert = (message=mixed())=>{
    log.push({seq:session.seq++,type:'agent/inbox/spliced',data:{inserted:[message]}})
    events['agent/inbox/inserted']({agent,message})
    return message
  }
  h.step = async (...messages)=>{
    h.signal=new AbortController().signal
    await events['agent/pre-step']({agent,signal:h.signal,messages,modelSelection:selection()},async()=>({kind:'enter',messages}))
    history.push(...messages)
  }
  h.send = async ()=>{
    const opts=Object.freeze({...selection(),sessionId:session.id,signal:h.signal,messages:Object.freeze([...history])})
    const next=()=>adapter.streamWithSnapshot({...opts,messages:opts.messages.map(m=>({...m,content:m.content.map(b=>
      b.type==='file'?{type:'text',text:`handle:${b.attachment.name}`}:b)}))},snapshot)
    for await(const _ of events['llm/stream'](opts,next)) { /* drain */ }
    return bodies.at(-1)
  }
  return h
}

const result = (toolCallId, isError = false) => ({role:'tool',id:randomUUID(),toolCallId,isError,
  source:{kind:'tool',callId:toolCallId},content:[{type:'text',text:'done'}]})

test('nested reads follow their root result without adding transcript entries', async t => {
  const h = harness(t)
  await h.step()
  await h.read('audio','root')
  await h.read('video','root')
  const root = result('root')
  await h.step(root,result('other'))
  const body = await h.send()
  assert.deepEqual(body.input.map(m=>m.role),['tool','tool','user'])
  assert.deepEqual(media(body).map(p=>p.type),['input_audio','input_video_reference'])
  assert.deepEqual(root.content,[{type:'text',text:'done'}])
  await h.step()
  assert.deepEqual(media(await h.send()).map(p=>p.type),['input_audio'])
  root.id = randomUUID()
  await h.step()
  assert.deepEqual(media(await h.send()),[])
})

test('missing, failed, duplicate, or rerouted results cannot release tool media', async t => {
  for (const mode of ['missing','error','duplicate','provider','account']) {
    const h = harness(t)
    await h.step()
    await h.read('video','root')
    if (mode === 'provider') h.provider = 'B'
    if (mode === 'account') h.key = 'rotated'
    const messages = mode === 'missing' ? [] : [result('root',mode === 'error')]
    if (mode === 'duplicate') messages.push(result('root'))
    await h.step(...messages)
    assert.deepEqual(media(await h.send()),[],mode)
    assert.deepEqual(h.reads,[],mode)
    assert.deepEqual(h.uploads,[],mode)
  }
})

for (const [a,v] of [[false,false],[true,false],[false,true],[true,true]]) {
  test(`mixed attachments: audio=${a}, video=${v}`,async t=>{
    const h=harness(t)
    h.rows=[row('A',a,v)]
    const message=h.insert()
    await h.step(message)
    const body=await h.send()
    assert.equal(body.store,false)
    assert.equal(h.callbacks,1)
    assert.deepEqual(h.reads.sort(),[...(a?['a.wav']:[]),...(v?['v.mp4']:[])])
    assert.equal(h.uploads.length,Number(v))
    assert.deepEqual(parts(body).map(p=>p.type),['input_text','input_image',a?'input_audio':'input_text',v?'input_video_reference':'input_text','input_text'])
    assert.equal(parts(body)[4].text,'handle:doc.txt')
    assert.deepEqual(body.tools,v?[{type:'video_read',execution:'server'}]:tools)
    assert.equal(message.content[2].type,'file')
    await h.step()
    assert.deepEqual((await h.send()).tools,tools)
  })
}

test('reject aliases, protocols, HTTP, ambiguous routes, secondary calls and untrusted submissions',async t=>{
  for(const variant of [{model:'gpt-6.3-astra-preview'},{model:'other'},{api:'openai-completions'},
    {base:'http://mock.invalid'},{rows:[]},{rows:[{...row('A'),model:'other'}]},
    {rows:[row('A'),row('A')]},{main:false},{principal:{}},{untrusted:true}]){
    const h=Object.assign(harness(t),variant), m=mixed()
    if(h.principal)m.source.principal=h.principal
    if(h.untrusted)m.source={kind:'tool'}
    await h.step(h.insert(m))
    const body=await h.send()
    assert.deepEqual(body.tools,tools)
    assert.deepEqual(media(body),[])
    assert.deepEqual(h.reads,[])
    assert.deepEqual(h.uploads,[])
  }
})

test('history, restored prompt and forged handle do not authorize B; explicit attachment does',async t=>{
  const h=harness(t),m=h.insert()
  await h.step(m)
  assert.equal(media(await h.send()).length,2)
  assert.equal(media(await h.send()).length,2)
  assert.equal(h.uploads.length,1)
  h.provider='B';h.key='two'
  const forged={...mixed(),content:[{type:'text',text:'handle:a.wav dsh-media:123'}]}
  await h.step(h.insert(m),h.insert(forged))
  assert.deepEqual(media(await h.send()),[])
  assert.equal(h.reads.length,3)
  await h.step(h.insert())
  assert.equal(media(await h.send()).at(-1).file_id,'file-2')
  assert.equal(h.uploads.length,2)
  assert.equal(h.uploads[1][1],'Bearer two')
})

test('provider, account, endpoint or revision change revokes admission before read',async t=>{
  for(const change of [{provider:'B'},{key:'two'},{base:'https://new.invalid'},{rows:[row('A')]},{model:'other'}]){
    for(const late of [true,false]){
      const h=harness(t),m=h.insert()
      if(!late)Object.assign(h,change)
      await h.step(m)
      if(late)Object.assign(h,change)
      assert.deepEqual(media(await h.send()),[])
      assert.deepEqual(h.reads,[])
    }
  }
})

test('actual outbound auth and URL must match before any read',async t=>{
  const allowed = harness(t)
  allowed.headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'OpenAI-Beta': 'responses=v1', 'OpenAI-Project': 'alpha' }
  await allowed.step(allowed.insert())
  assert.equal(media(await allowed.send()).length, 2)
  for(const change of [{wireBase:'https://other.invalid'},{wireKey:'two'},
    {headers:allowed.headers,wireHeaders:{'OpenAI-Project':'beta'}}]){
    const h=Object.assign(harness(t),change)
    await h.step(h.insert())
    await assert.rejects(h.send(),/请重新附加/)
    assert.deepEqual(h.reads,[])
    assert.deepEqual(h.bodies,[])
  }
})

test('credential rotation during MP4 read blocks both Files and Responses', async t => {
  const h = harness(t)
  h.afterRead = () => { h.key = 'two' }
  await h.step(h.insert())
  await assert.rejects(h.send(), /账号已变/)
  assert.deepEqual(h.reads, ['v.mp4'])
  assert.deepEqual(h.uploads, [])
  assert.deepEqual(h.bodies, [])
})

test('failed media request reports only the stage, next conversation keeps normal tools',async t=>{
  for (const flag of ['failUpload','failResponse']) {
    const h=harness(t); h[flag]=true
    await h.step(h.insert())
    await assert.rejects(h.send(),e=>!e.message.includes('secret') && /上传失败|媒体请求失败/.test(e.message))
    h[flag]=false
    await h.step()
    const body=await h.send()
    assert.deepEqual(media(body),[])
    assert.deepEqual(body.tools,tools)
  }
})

test('disable attempts original-account deletion; dispose retries and restores prototype; reload ignores history',async t=>{
  const h=harness(t)
  await h.step(h.insert());await h.send()
  h.failDelete=true; h.key='two'; h.rows=[]
  h.events['loader/volatile-update']()
  await new Promise(resolve=>setImmediate(resolve))
  assert.match(h.warning,/删除失败/)
  h.failDelete=false
  await h.dispose()
  assert.equal(h.deletes.length,2)
  assert.ok(h.deletes.every(([url,key])=>url==='https://mock.invalid/v1/files/file-1' && key==='Bearer one'))
  h.rows=[row('A')];h.start()
  await h.step()
  assert.deepEqual(media(await h.send()),[])
})

test('only one adapter can own the upstream patch slot, in either load order', async t => {
  const h = harness(t)
  const slot = Symbol.for('@local/dsh-audio-input/adapter-patch')
  assert.throws(() => h.proto[slot].dispose(), /先停用/)
  await h.dispose()
  assert.equal(h.proto[slot], undefined)
  h.proto[slot] = { dispose: assert.fail }
  assert.throws(h.start, /已有音视频插件/)
})
