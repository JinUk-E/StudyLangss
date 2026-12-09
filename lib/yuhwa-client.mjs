import {request} from 'node:http';
import {resolve} from 'node:path';
import {spawn} from 'node:child_process';

// Direct loopback HTTP: native fetch adds Sec-Fetch headers rejected by Yuhwa.
export function createYuhwaKeychain(root) {
  const script=resolve(root,'scripts/yuhwa-keychain.swift');
  const run=(action,input='')=>new Promise((ok,fail)=>{const p=spawn('/usr/bin/swift',[script,action],{stdio:['pipe','pipe','ignore'],env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME||''}});let out='';let done=false;const timer=setTimeout(()=>{p.kill();finish(Error('키체인에 접근하지 못했습니다.'));},30000);function finish(e,v){if(done)return;done=true;clearTimeout(timer);e?fail(e):ok(v);}p.stdout.on('data',c=>{out+=c;if(out.length>256){p.kill();finish(Error('키체인 오류'));}});p.on('error',()=>finish(Error('키체인 오류')));p.on('close',code=>code===0?finish(null,out.trim()):finish(Error('키체인에 접근하지 못했습니다.')));p.stdin.on('error',()=>{});p.stdin.end(input);});
  return {status:async()=>await run('status')==='configured',read:()=>run('read')};
}
export function createYuhwaClient({keychain,port=8530,transport=request}={}) {
  if(!Number.isInteger(port)||port<1024||port>65535)throw Error('유화 포트 설정 오류');
  async function call(method,path,body,expectImage=false) {
    if(!/^\/v1\/(health|jobs(?:\/[a-f0-9-]{36}(?:\/image)?)?)$/.test(path))throw Error('지원하지 않는 유화 경로');
    let token;try{token=await keychain.read();}catch{throw Object.assign(Error('유화 연결 키를 읽지 못했어요. Mac 키체인을 확인해 주세요.'),{status:503});}if(!/^mat_[A-Za-z0-9_-]{43}$/.test(token))throw Error('유화 연결 인증을 확인해 주세요.');
    const bytes=body?Buffer.from(JSON.stringify(body)):null;if(bytes&&bytes.length>16384)throw Error('스케치 요청이 너무 깁니다.');
    return await new Promise((resolve,reject)=>{let ended=false;const finish=(err,data)=>{if(ended)return;ended=true;err?reject(err):resolve(data);};const req=transport({host:'127.0.0.1',port,path,method,headers:{Authorization:`Bearer ${token}`,...(bytes?{'Content-Type':'application/json','Content-Length':bytes.length}:{})},timeout:15000},res=>{const chunks=[];let n=0;res.on('data',chunk=>{n+=chunk.length;if(n>(expectImage?2097152:65536)){req.destroy();finish(Error('유화 응답이 너무 큽니다.'));}else chunks.push(chunk);});res.on('error',()=>finish(Error('유화 응답을 받지 못했어요.')));res.on('end',()=>{if(res.statusCode<200||res.statusCode>=300)return finish(Object.assign(Error(`유화 연결 실패 (${res.statusCode})`),{status:res.statusCode}));const data=Buffer.concat(chunks);if(expectImage){if(res.headers['content-type']!=='image/png'||!data.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))return finish(Error('유화 이미지가 올바르지 않습니다.'));return finish(null,data);}try{finish(null,JSON.parse(data.toString('utf8')));}catch{finish(Error('유화 응답 형식 오류'));}});});req.on('timeout',()=>req.destroy());req.on('error',()=>finish(Object.assign(Error('유화 로컬 연결이 아직 활성화되지 않았어요.'),{status:503})));if(bytes)req.write(bytes);req.end();});
  }
  return {health:()=>call('GET','/v1/health'),submit:(prompt,ref)=>call('POST','/v1/jobs',{prompt,client_ref:ref,width:512,height:512,steps:4}),status:id=>call('GET',`/v1/jobs/${id}`),image:id=>call('GET',`/v1/jobs/${id}/image`,null,true)};
}
