// One process, one synthetic mailbox, two layouts. No external data required.
import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const n=Number(process.argv[2]??1000);
assert.ok(process.argv.length<=3 && [1000,10000,100000,1000000].includes(n),
  'Usage: node experiments/inbox-scale.mjs [1000|10000|100000|1000000]');
const send=obj=>process.stdout.write(JSON.stringify(obj)+'\n');
const home=fs.mkdtempSync(path.join(os.tmpdir(),'qi-inbox-scale-'));
try {
  for (const key of ['HOME','USERPROFILE','DSH_HOME','OneDrive','APPDATA','LOCALAPPDATA']) process.env[key]=home;
  delete process.env.SOUL_VESSEL_QQ_CONFIG;
  await benchmark(path.join(home,'memory'));
} finally {
  fs.rmSync(home,{recursive:true,force:true,maxRetries:3});
}

async function benchmark(memoryDir) {
  const {readEpisode}=await import('../src/memory-autobiography.js');
  const {accountKey}=await import('../src/qq-account-scope.js');
  const {INBOX_ARCHIVE_DIR}=await import('../src/memory-tape-fields.js');
  const monthly=path.join(memoryDir,INBOX_ARCHIVE_DIR), live=path.join(memoryDir,'memory-inbox.jsonl'), older=live+'.1';
  const account=accountKey('532'), key='private:900';
  const width=368, limit=2**20, span=Math.floor(limit/width)+1;
  const start=span*Math.floor((n-1)/span), prior=Math.max(0,start-span);
  const target=start?start-Math.floor(span/2):Math.floor(n*0.7);
  const needle='铜藻风筝', per=n/10, month=i=>Math.floor(i/per);
  const stamp=i=>Date.UTC(2032,month(i),10,2)+(i%per)*1000;
  const date=t=>new Date(t).toISOString(), mid=stamp(target);
  const monthFile=i=>path.join(monthly,date(stamp(i)).slice(0,7)+'.jsonl');
  const num=i=>String(7500000000000000+i*3);
  function row(i,alias=false){
    const self=!!(i%2);
    const item={at:date(stamp(i)),platform:'qq',kind:'private',private:true,conversationKey:key,
      messageId:num(alias?target:i),senderId:self?'532':'900',isSelf:self,isOwner:!self,qqScope:account,
      platformTimeSec:stamp(i)/1000,text:i===target?needle+'穿过蓝色石门':('纸船第'+i+'号驶向'+['浅滩','北港','码头','木桥'][i%4])};
    const line=JSON.stringify(item)+'\n';
    const left=width-Buffer.byteLength(line);
    assert.ok(left>=1);
    return line.slice(0,-3)+'。'.repeat(Math.floor(left/3))+'~'.repeat(left%3)+line.slice(-3);
  }
  function writeRange(file,a,b,append=false){
    const fd=fs.openSync(file,append?'a':'wx');
    try{
      let buf='';
      for(let i=a;i<b;i++){
        buf+=row(i);
        if(buf.length>131072){fs.writeFileSync(fd,buf);buf='';}
      }
      if(buf)fs.writeFileSync(fd,buf);
    } finally {fs.closeSync(fd);}
  }
  const round=x=>Math.round(x*10)/10;
  let active=false, disk=0;
  function layout(to){
    if(active!==to){
      if(to){
        // The actual writer archives the completed batch and retains the old file as .1.
        if(start>0)writeRange(older,prior,start);
        writeRange(live,start,n);
        for(let i=month(start);i<10;i++){
          const f=monthFile(i*per), keep=Math.max(0,start-i*per);
          if(keep)fs.truncateSync(f,keep*width);
          else fs.unlinkSync(f);
        }
      }else{
        for(let i=month(start);i<10;i++){
          const a=Math.max(start,i*per);
          writeRange(monthFile(a),a,(i+1)*per,a>i*per);
        }
        fs.unlinkSync(live);
        if(start>0)fs.unlinkSync(older);
      }
      active=to;
    }
    const bytes=f=>fs.statSync(f,{throwIfNoEntry:false})?.size??0;
    const archived=fs.readdirSync(monthly).reduce((acc,f)=>acc+bytes(path.join(monthly,f)),0);
    disk=archived+bytes(live)+bytes(older);
    assert.equal(archived+bytes(live),n*width);
    assert.equal(bytes(older),active?(start-prior)*width:0);
    assert.ok(disk<(400*2**20));
    send({event:'layout',active,archived,live:bytes(live),prior:bytes(older),disk});
  }

  const wide={mode:'find',kind:'speech',cues:[needle]};
  const focused={...wide,clock:'recorded',from:date(mid-8000),to:date(mid+8000)};
  let timeouts=0, successes=0;
  const known=new Map();
  async function one(kind,roundNo){
    const query=kind==='full'?wide:focused;
    const started=performance.now();
    const reply=await readEpisode({memoryDir,key,account,originalAccount:account,query});
    const elapsed=performance.now()-started;
    const contains=reply.ok && reply.text.includes(needle);
    const result={event:'result',kind,round:roundNo,active,disk,elapsedMs:round(elapsed),
      code:reply.ok?'OK':reply.code,contains:!!contains,units:reply.text?.length||0,digest:hash('sha256',JSON.stringify(reply))};
    if(!reply.ok)result.reason=reply.error;

    send(result);
    if(!reply.ok) {assert.equal(reply.code,'EPISODE_LIMIT');timeouts++;return;}
    successes++;
    if(kind==='collision'){
      assert.equal(contains,false);
      assert.ok(reply.text.includes('没有可交付的命中'));
    }
    else{
      assert.equal(contains,true);
      assert.ok(reply.text.includes('第 1/1 项') && reply.text.includes(date(mid)));
      if(known.has(kind))assert.equal(known.get(kind),result.digest);
      known.set(kind,result.digest);
    }
  }
  fs.mkdirSync(monthly,{recursive:true});
  send({event:'begin',n,width,logicalBytes:n*width,target,from:focused.from,to:focused.to,oldStart:prior,liveStart:start});
  for(let i=0;i<10;i++)writeRange(monthFile(i*per),i*per,(i+1)*per);
  assert.equal(n*width,fs.readdirSync(monthly).reduce((sum,f)=>sum+fs.statSync(path.join(monthly,f)).size,0));
  for(const a of [false,true]){
    layout(a);
    for(const q of !a?['full','window']:['window','full'])await one(q,1);
  }
  // No change in archive size, queried month or any row inside the interval.
  {
    layout(false);
    const file=monthFile(0), fd=fs.openSync(file,'r+');
    try{
      const before=Buffer.from(row(0)), after=Buffer.from(row(0,true));
      assert.equal(after.length,width);
      assert.ok(month(target)!==0 && date(stamp(0))<focused.from);
      const current=Buffer.alloc(width);
      assert.equal(fs.readSync(fd,current,0,width,0),width);
      assert.deepEqual(current,before);
      assert.equal(fs.writeSync(fd,after,0,width,0),width);
    }finally{fs.closeSync(fd);}
    await one('collision',0);
  }
  send({event:'complete',n,timeouts,successes});
  if (timeouts) process.exitCode=2;
}
