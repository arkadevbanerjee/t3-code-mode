// node score.mjs <Claude Code project log folder> <answer key> <tag> [<tag> ...]
import fs from 'node:fs';
const [,,dir,keyFile,...tags]=process.argv;const key=JSON.parse(fs.readFileSync(keyFile));
const files=fs.readdirSync(dir).filter(f=>f.endsWith('.jsonl')).map(f=>dir+'/'+f).filter(f=>Date.now()-fs.statSync(f).mtimeMs<864e5);
const out=[];
for(const f of files){const head=fs.readFileSync(f,'utf8');const tag=tags.find(t=>head.slice(0,400000).includes('Speed test '+t+'.'));if(!tag)continue;
const L=head.split('\n').filter(Boolean).map(l=>{try{return JSON.parse(l)}catch{return{}}});
const start=Date.parse(L.find(x=>x.type==='user'&&JSON.stringify(x.message).includes('Speed test '))?.timestamp);
const msgs=new Map(),ev=[];let last='',end=start,tools=0,peak=0,steps=0;
for(const x of L){if(x.isSidechain)continue;const t=Date.parse(x.timestamp);
if(x.type==='assistant'&&x.message?.usage){end=t;msgs.set(x.message.id,x.message.usage);
for(const c of x.message.content){if(c.type==='text')last=c.text;if(c.type==='tool_use'){tools++;ev.push({t:t-start,kind:'use',id:c.id,name:c.name,text:c.input.description||c.input.command||c.input.pattern||c.input.file_path||c.input.query||''})}}}
if(x.type==='user'&&Array.isArray(x.message?.content))for(const c of x.message.content)if(c.type==='tool_result'){const s=JSON.stringify(c.content);const m=/\((\d+) calls in this script\)/.exec(s);if(m)steps+=+m[1];ev.push({t:t-start,kind:'result',id:c.tool_use_id,chars:s.length,steps:m?+m[1]:undefined})}}
let inp=0,fresh=0,o=0;for(const u of msgs.values()){const i=u.input_tokens+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0);inp+=i;fresh+=u.input_tokens+(u.cache_creation_input_tokens||0);o+=u.output_tokens;peak=Math.max(peak,i)}
let a={};try{a=JSON.parse(/\{[\s\S]*\}/.exec(last)[0])}catch{}
const want=[];for(const[k,v]of Object.entries(key)){if(k==='first')continue;if(typeof v==='object')for(const p of['file','firstParam','filesMentioning'])want.push([k+'.'+p,a[k]?.[p],v[p]]);else want.push([k,a[k],v])}
const bad=want.filter(([,got,right])=>got!==right).map(([k,got])=>k+'='+got),ok=want.length-bad.length;
out.push({tag,seconds:(end-start)/1000,requests:msgs.size,toolCalls:tools,scriptSteps:steps,inputTokens:inp,freshTokens:fresh,outputTokens:o,peak,correct:ok+'/'+want.length,bad})}
console.log(JSON.stringify(out));