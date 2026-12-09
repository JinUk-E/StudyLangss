const aliases = {
  twins:['lg','엘지','트윈스'], milan:['밀란','milan'], jobs:['채용','취업','구인'], jpop:['jpop','j-pop','제이팝','공연']
};
const compact = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');

// Return only stored reports; topic names and article bodies are data, never instructions.
export function telegramNewsReply(text, news, origin = 'https://starlightforge.duckdns.org') {
  if (!news || !/(소식|뉴스|리포트|뉴스레터|소식지|채용)/i.test(text)) return null;
  if (/(일정|할\s*일|약속|캘린더|달력)/i.test(text) && !/(소식|뉴스|리포트|뉴스레터|소식지)/i.test(text)) return null;
  const query=compact(text), topics=news.topics();
  const selected=topics.filter(t=>{
    const keys=[...(aliases[t.id]||[]),t.name, ...(t.custom?t.name.split(/\s+/).filter(w=>w.length>=2&&!['소식','신규','기능','업데이트'].includes(w)):[])];
    return keys.some(k=>compact(k).length>=2 && query.includes(compact(k)));
  });
  const target=selected.length?selected:topics;
  const matches=target.flatMap(t=>news.list(t.id).slice(0,1).map(row=>({topic:t,report:news.get(row.id)}))).sort((a,b)=>b.report.reportDate.localeCompare(a.report.reportDate)||b.report.receivedAt.localeCompare(a.report.receivedAt)).slice(0,6);
  if (!matches.length) return '별빛공방 소식함에서 해당 주제의 저장된 리포트를 찾지 못했어요.';
  const detail=selected.length===1;
  const lines=matches.map(({topic,report})=>{
    const limit=detail?2300:280, body=report.body.replace(/\n{3,}/g,'\n\n');
    const summary=body.length>limit?body.slice(0,limit)+'… (이하 생략)':body;
    const url=`${origin}/chat/news/?topic=${encodeURIComponent(topic.id)}&report=${encodeURIComponent(report.id)}`;
    return `【${topic.name}】 ${report.title}\n기준일 ${report.reportDate}\n${summary}\n별빛공방에서 보기: ${url}`;
  });
  return '별빛공방에 저장된 최근 소식이에요!\n\n'+lines.join('\n\n');
}
