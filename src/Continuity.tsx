import {useEffect,useRef,useState} from "react";
import {Link} from "react-router-dom";
import "./continuity.css";
type Place={path:string;title:string;amount:number};
const key=(user:string,kind:string)=>"jothable:"+user+":"+kind;
function retrieve(user:string,kind:string):Place|null{
  try{
    const v=JSON.parse(localStorage.getItem(key(user,kind))||"null");
    return v && /^\/fiction\/collections\/\d+\/notes\/\d+(\/write)?$/.test(v.path) && typeof v.title==="string" && Number.isFinite(v.amount)?v:null
  }catch{return null}
}
function save(user:string,kind:string,value:Place){
  try{localStorage.setItem(key(user,kind),JSON.stringify(value))}catch{/* local persistence is optional */}
}
export function ContinueShelf({user}:{user:string}){
 const [hidden,hide]=useState(false);
 const reading=retrieve(user,'read'),writing=retrieve(user,'write');
 if(hidden||(!reading&&!writing))return null;
 return <section aria-label="Continue where you left off" className="continue-shelf">
   {writing&&<Link to={writing.path}><small>BACK TO YOUR DRAFT · {writing.amount} WORDS</small><b>{writing.title} →</b></Link>}
   {reading&&<Link to={reading.path+"#resume"}><small>CONTINUE READING · {Math.round(reading.amount*100)}%</small><b>{reading.title} →</b></Link>}
   <button onClick={()=>{try{for(const kind of ['read','write'])localStorage.removeItem(key(user,kind))}catch{}hide(true)}}>Clear on this device</button>
 </section>
}
export function ReadingPlace({user,title}:{user:string;title:string}){
 const path=location.pathname;
 const [last,remember]=useState(()=>retrieve(user,'read'));
 const jump=()=>{
   const el=document.querySelector('.note-body');
   if(el&&last?.path===path)window.scrollTo(0,el.getBoundingClientRect().top+scrollY+last.amount*Math.max(0,el.scrollHeight-innerHeight*.65)-100);
   remember(null)
 };
 useEffect(()=>{
   let timer=0,scrolled=false;
   const update=()=>{
     if(!scrolled&&last?.path===path)return;
     const el=document.querySelector('.note-body');if(!el)return;
     const amount=Math.max(0,Math.min(1,(100-el.getBoundingClientRect().top)/Math.max(1,el.scrollHeight-innerHeight*.65)));
     save(user,'read',{path,title,amount})
   };
   const scroll=()=>{scrolled=true;clearTimeout(timer);timer=window.setTimeout(update,350)};
   const start=window.setTimeout(()=>{if(location.hash==='#resume'&&last?.path===path)jump();else update()},240);
   window.addEventListener('scroll',scroll,{passive:true});window.addEventListener('pagehide',update);
   return ()=>{clearTimeout(timer);clearTimeout(start);window.removeEventListener('scroll',scroll);window.removeEventListener('pagehide',update)}
 },[path,user,title]);
 return last?.path===path&&last.amount>.03?<button type="button" className="btn btn-outline" onClick={jump}>Return to {Math.round(last.amount*100)}% ↓</button>:null
}
const neu='https://neu.jothable.online';
export function WritingPace({user,title,words,editor,live,existing}:{user:string; title:string;words:number;editor:React.RefObject<HTMLTextAreaElement|null>;live:boolean;existing:boolean}){
 const path=location.pathname;
 const [goal,change]=useState(()=>{try{return Number(localStorage.getItem(key(user,'goal')))||500}catch{return 500}});
 const [feedback,say]=useState('');
 const pending=useRef<{tab:Window;text:string}|null>(null);
 useEffect(()=>{
   if(!existing||live||!title)return;
   const id=setTimeout(()=>save(user,'write',{title,path,amount:words}),350);
   return ()=>clearTimeout(id)
 },[title,path,words,user,live,existing]);
 useEffect(()=>{
   function receive(e:MessageEvent){
     const item=pending.current;
     if(!item||e.origin!==neu||e.source!==item.tab||e.data?.type!=='neu-ready')return;
     if(e.data.user!==user){say("Please use your matching Neu account. Nothing was sent.");pending.current=null;return}
     item.tab.postMessage({type:"neu-quote",text:item.text},neu);
     pending.current=null;
     say("Review the passage in Neu, then choose a garden and plant it.")
   }
   window.addEventListener('message',receive);
   return ()=>{window.removeEventListener('message',receive);pending.current=null}
 },[user]);
 function carry(){
   const el=editor.current;
   const excerpt=el?.value.slice(el.selectionStart,el.selectionEnd).trim();
   if(!excerpt||excerpt.length>5000){say("Select between 1 and 5,000 characters in your chapter first.");el?.focus();return}
   const tab=window.open(neu+'/boards#from-writer','_blank');
   if(!tab){say("Allow the Neu tab to open, then try again.");return}
   pending.current={tab,text:excerpt};say("Waiting for your matching Neu account. Sign in there if needed.")
 }
 return <div className="writing-pace">
    <label>Chapter goal <select value={goal} onChange={e=>{const n=Number(e.target.value);change(n);try{localStorage.setItem(key(user,'goal'),String(n))}catch{}}}>
      {[100,250,500,1000,1500,2000,3000,5000].map(n=><option key={n} value={n}>{n.toLocaleString()} words</option>)}
    </select></label>
    <progress aria-label="Chapter word goal" value={Math.min(words,goal)} max={goal}/>
    <span>{words>=goal?"Goal reached":(goal-words).toLocaleString()+" to go"} · {Math.max(1,Math.ceil(words/220))} min read</span>
    <button type="button" onMouseDown={e=>e.preventDefault()} onClick={carry}>Send selection to Neu ↗</button>
    {feedback&&<span role="status">{feedback}</span>}
 </div>
}
