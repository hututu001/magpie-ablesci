(async()=>{
  let port=3496,theme='light',tokens={};
  try{const t=await window.magpie?.ready;theme=t?.dark?'dark':'light';tokens=t?.tokens||{};const o=await window.magpie?.options?.get();if(Number.isInteger(o?.port)&&o.port>0&&o.port<65536)port=o.port;}catch{}
  const u=new URL(window.magpie?.service||`http://127.0.0.1:${port}/`,location.href);u.searchParams.set('theme',theme);u.searchParams.set('tokens',btoa(unescape(encodeURIComponent(JSON.stringify(tokens)))));location.replace(u.href);
})();
