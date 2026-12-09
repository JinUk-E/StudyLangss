const link=document.querySelector('#contact-admin'),status=document.querySelector('#contact-status');
try {
  const response=await fetch('/api/portfolio/public',{cache:'no-store'});
  if(!response.ok)throw new Error();
  const data=await response.json(),email=data?.profile?.email;
  if(typeof email==='string'&&/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)){
    link.href=`mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent('별빛공방 AI 대화 이용 문의')}`;link.hidden=false;
  } else status.textContent='연락처를 준비 중입니다.';
} catch {status.textContent='연락처를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.';}
