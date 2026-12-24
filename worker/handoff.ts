export const sites = ['https://jothable.online','https://neu.jothable.online','https://fieldlingo.jothable.online'];
export function lifetime(now = new Date()) {
  const end = new Date(now);
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth()+8,0);
  end.setUTCDate(Math.min(now.getUTCDate(),end.getUTCDate()));
  return (end.getTime()-now.getTime())/1000;
}
export async function offer(req:Request, lookup:()=>Promise<{marker:string,username:string}|null>, issue:(marker:string,target:string)=>Promise<string|null>){
  const origin=req.headers.get('Origin')||'';
  if(!sites.includes(origin)||!sites.includes(new URL(req.url).origin))return new Response(null,{status:403});
  const headers={'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Credentials':'true','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type,X-Continue','Vary':'Origin','Cache-Control':'no-store'};
  if(req.method==='OPTIONS')return new Response(null,{status:204,headers});
  const user=await lookup();
  if(!user?.marker?.startsWith('j:'))return Response.json({},{headers});
  if(req.method==='GET')return Response.json({username:user.username},{headers});
  if(req.method!=='POST'||req.headers.get('X-Continue')!=='1'||(await req.json() as {username:string}).username!==user.username)return Response.json({},{headers,status:403});
  const code=await issue(user.marker,origin);
  return Response.json({code},{headers,status:code?200:403});
}
