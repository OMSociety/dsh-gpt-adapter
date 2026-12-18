// Run with DSH's bundled Node, never against a live profile or real account.
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { Config, apply } from '../index.js'

const root = path.dirname(process.env.DSH_INSTALL_DIR)
const load = name => import(pathToFileURL(path.join(root, name)).href)
const { Context } = await load('cordis/lib/index.js')
const { LocalFileSystem } = await load('dsh-fs-local/lib/index.js')
const fs = new LocalFileSystem(new Context(), LocalFileSystem.Config({}))
const { PiAiAdapter } = await load('dsh-llm-pi-ai/lib/index.js')
const llm = await load('dsh-llm/lib/index.js')
const { openAIResponsesApi } = await load('../@earendil-works/pi-ai/dist/api/openai-responses.lazy.js')
const provider = 'mock-a', model = 'gpt-6.3-astra', sessionId = 'desktop-check'
const descriptor = { id: model, name: model, provider, api: 'openai-responses', baseUrl: 'https://mock.invalid/v1',
  input: ['text','image'], reasoning: false, contextWindow: 100000, maxTokens: 2000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
const piProvider = { id: provider, name: provider, getModels: () => [descriptor], auth: {apiKey:{name:provider, resolve:async ({credential})=>({auth:{apiKey:credential.key},source:provider})}},
  ...openAIResponsesApi() }
const profiles = new Map([[provider, { piProvider, modelErrors: new Map(), configuredMaxTokens: new Map(), streamIdleTimeoutMs: 30000 }]])
const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => 'sk-local-test-only' })
const saved = {routes:[{provider,model,revision:'1',audio:true,video:true}],precision:'compact'}
assert.deepEqual(Config({}).routes.get(),[])
const legacy = Config({routes:[{provider,revision:'old',audio:true,video:false}]}).routes.get()
assert.deepEqual(legacy,[{provider,model,revision:'old',audio:true,video:false}])
const config = Config(JSON.parse(JSON.stringify(saved)))
assert.deepEqual(config.routes.get(),saved.routes)
assert.equal(config.precision.get(),saved.precision)
const signal = new AbortController().signal
const data = await readFile(new URL('spoken-code.wav', import.meta.url))
const mp4 = await readFile(new URL('video-probe.mp4', import.meta.url))
const ref = { name:'spoken-code.wav', bytes:data.length, attachmentId:'sha256:'+createHash('sha256').update(data).digest('hex') }
const video = {name:'video-probe.mp4',bytes:mp4.length,attachmentId:'sha256:'+createHash('sha256').update(mp4).digest('hex')}
const message = llm.createUserMessage({ content:[{type:'text',text:'Listen'},{type:'file',attachment:ref},{type:'file',attachment:video}], source:{kind:'user',rpcId:'submission'} })
const options = llm.markAgentLoopRequest(Object.freeze({provider, model, sessionId, signal, messages:Object.freeze([message])}))
const agent = { model: { current: () => ({ provider, model }) }, session: { id: sessionId, seq:1, firstLiveSeq:0,
  isOwnSeq:()=>true, readEvents:async()=>[{type:'agent/inbox/spliced',seq:0,data:{inserted:[message]}}] } }
const listeners = {}
const runtime = Object.create(llm.LlmRuntime.prototype)
let registry
const ctx = { llm:runtime, on:(name,fn)=>{listeners[name]=fn}, inject(){}, tools:{include(source){registry=source}}, logger:{warn:assert.fail},
  fs, workingDirectory:{ensure:()=>import.meta.dirname}, attachments:{
    saveFile({name,data:bytes}) {
      const expected = name === ref.name ? ref : video
      assert.equal(name,expected.name)
      assert.equal('sha256:'+createHash('sha256').update(bytes).digest('hex'),expected.attachmentId)
      return expected
    },
    async *readFileStream({name}){yield name===ref.name?data:mp4},
  }, get:()=>undefined }
Object.defineProperties(runtime,{ctx:{value:ctx},adapters:{value:new Map([[provider,{provider:{id:provider},adapter}]])}})
const calls = []
const files = []
globalThis.fetch = async (url, init) => {
  if (url.endsWith('/files')) {
    assert.equal(init.body.get('purpose'),'user_data')
    assert.equal(init.body.get('file').size,mp4.length)
    files.push(url)
    return Response.json({id:'file-mock'})
  }
  if (init.method==='DELETE') {
    files.push(url)
    return new Response(null,{status:204})
  }
  calls.push(JSON.parse(init.body))
  assert.equal(url, 'https://mock.invalid/v1/responses')
  const event = { type:'response.completed', response:{ id:'resp_1', status:'completed', output:[], usage:{input_tokens:1,output_tokens:0,total_tokens:1} } }
  const item = {type:'message',id:'msg_1',role:'assistant',content:[]}
  const part = {type:'output_text',text:'',annotations:[]}
  const events = [{type:'response.output_item.added', item}, {type:'response.content_part.added',part},
    {type:'response.output_text.delta',delta:'ok'}, {type:'response.output_item.done', item:{...item,content:[{...part,text:'ok'}]}}, event]
  return new Response(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')+'data: [DONE]\n\n', {headers:{'content-type':'text/event-stream'}})
}
async function drain(stream) {
  let finish
  for await (const chunk of stream) if(chunk.type==='finish') finish=chunk.reason
  assert.equal(finish?.kind,'stop',finish?.failure?.message)
}
const next = () => runtime.adapterStream(options)
await drain(next())
const dispose = await apply(ctx,config)
try {
  listeners['agent/inbox/inserted']({agent,message})
  await listeners['agent/pre-step']({agent,signal,messages:[message],modelSelection:{provider,model}},async()=>({kind:'enter',messages:[message]}))
  await drain(listeners['llm/stream'](options,next))
} finally { await dispose() }
await drain(next())
assert.equal(calls.length, 3)
assert.deepEqual(calls[0].input[0].content.map(part => part.type), ['input_text', 'input_text', 'input_text'])
assert.deepEqual(calls[0].input,calls[2].input)
assert.equal(calls[1].input[0].content[1].type,'input_audio')
assert.deepEqual(calls[1].input[0].content[2],{type:'input_video_reference',execution:'server',file_id:'file-mock'})
assert.deepEqual(calls[1].tools,[{type:'video_read',execution:'server'}])
assert.deepEqual(files,['https://mock.invalid/v1/files','https://mock.invalid/v1/files/file-mock'])

// Start without attachments or user-supplied filenames. Only the tool calls admit these files.
const disposeReads = await apply(ctx,config)
try {
  const results = [], blocks = []
  const exec = { agent, signal, deferContext: () => assert.fail('unexpected context injection') }
  const step = messages => listeners['agent/pre-step']({agent,signal,messages,modelSelection:{provider,model}},
    async()=>({kind:'enter',messages}))
  await step([])
  const entries = await fs.listDir(await fs.resolve(import.meta.dirname),signal)
  for (const [name,fixture] of [['read_audio',ref],['read_video',video]]) {
    const file = entries.find(entry => entry.name === fixture.name)
    const id = `call_${name}`
    const args = {file_path:file.name}
    const tool = registry.get(name,agent)
    const text = await tool.execute(args,{...exec,callId:id,rootCallId:id})
    blocks.push({type:'tool-call',id,name,arguments:JSON.stringify(args)})
    results.push(llm.createToolResultMessage({callId:id,content:tool.output.render(args,text),isError:false}))
  }
  const pending = [llm.createAssistantMessage({source:{provider,model},content:blocks}), ...results]
  assert.equal(calls.length,3)
  assert.equal(files.length,2)
  await step(pending)
  const request = llm.markAgentLoopRequest(Object.freeze({provider,model,sessionId,signal,messages:pending}))
  await drain(listeners['llm/stream'](request,()=>runtime.adapterStream(request)))
  assert.deepEqual(calls.at(-1).input.flatMap(m=>m.content?.map(p=>p.type) ?? []),['input_audio','input_video_reference'])
  assert.equal(pending.length,3)
  assert.ok(results.every(m=>m.content.length===1 && m.content[0].type==='text'))
} finally { await disposeReads() }
assert.deepEqual(files.slice(2),files.slice(0,2))
console.log('Desktop Config + LocalFileSystem + read_audio/read_video + LlmRuntime + pi-ai + Responses + FFmpeg + Files + dispose: OK')
