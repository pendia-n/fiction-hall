const apps = [
  ['Jothable','https://jothable.online'],
  ['Neu','https://neu.jothable.online'],
  ['Fieldlingo','https://fieldlingo.jothable.online']
];
export function choices(node:HTMLElement){
  const controller=new AbortController();
  const signal=controller.signal;
  const destination=location.origin;
  const field=destination===apps[2][1];
  for(const [label,site] of apps){
    if(site===destination)continue;
    const url=site+'/api/auth/offer';
    fetch(url,{credentials:'include',signal,cache:'no-store'}).then(r=>r.json()).then(({username})=>{
      if(!username||signal.aborted)return;
      const button=document.createElement('button');
      button.type='button';
      button.className=field?'ink':destination===apps[1][1]?'secondary':'btn btn-primary';
      button.style.cssText='width:100%;margin:0 0 10px;overflow-wrap:anywhere;white-space:normal';
      button.textContent='Continue as '+username+' via '+label;
      button.onclick=async()=>{
        button.disabled=true;
        try{
          const source=await fetch(url,{method:'POST',credentials:'include',signal,headers:{'Content-Type':'application/json','X-Continue':'1'},body:JSON.stringify({username})});
          const {code}=await source.json();
          if(!source.ok||!code)throw Error();
          const result=await fetch(field?'/api':'/api/auth/continue',{method:'POST',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'continue',code})});
          if(!result.ok)throw Error();
          location.replace(field?'/':destination===apps[1][1]?'/boards':'/fiction');
        }catch{button.textContent='Sign in with your password below.'}
      };
      node.append(button);
    }).catch(()=>{});
  }
  return ()=>{controller.abort();node.replaceChildren()};
}
