/* NES FORGE MODULE: src/ui/import-recovery.js
 * Slice 0C: one import workflow. Inside the Project intake (Open ROM / project / ZIP), a cartridge shows what is
 * recovered for it, keyed by its SHA-256 across the Resource Library, the RecoveryLedger and the translated layouts.
 * Each resource is available, partial or unresolved (missing runtime graphics are named). Missing resources are
 * recovered with the existing recovery runs:
 *   Quick    = Continue Recovery
 *   Standard = Investigate Missing Resources
 *   Deep     = Deep Recovery
 * When a run ends, the inventory is read again and what is new is named. Recovered editable scenes open directly.
 * A ROM project prepared here carries them, through the RE workspace's preparation and transactional import (the
 * intake's prepared-project route). Newly recovered scenes join an open project of the same cartridge without replacing
 * scenes already in it, so the user's edits stay. Captured copies are told apart from resources a native writer puts
 * back into the cartridge. Nothing here decodes, captures or stores resources itself.
 */
(()=>{
'use strict';
const F=window.Forge,services=F.services,R=services.RecoveryLedger;if(!R)return;
const el=(tag,id,text,cls)=>{const n=document.createElement(tag);if(id)n.id=id;if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
const RUNS=[['continue','Quick','Continue Recovery: up to 3 minutes of exploration from where earlier runs stopped'],
  ['missing','Standard','Investigate Missing Resources: up to 5 minutes, aimed at what the ledger lists as missing'],
  ['deep','Deep','Deep Recovery: up to 15 minutes, with CHR RAM tracing']];
const ADD_LIMIT=24; // recovered scenes added to an open project per click (each scene carries its own tile sheet)
const css=el('style');css.textContent='#importRecovery{margin:8px 0;padding:8px 10px;border:1px solid #4d7a6e;border-radius:6px;font:12px/1.45 system-ui}#importRecovery h3{margin:0 0 4px;font-size:13px;color:#a6e4d4}'+
  '#importRecovery table{border-collapse:collapse;margin:4px 0;width:100%}#importRecovery td,#importRecovery th{border:1px solid var(--bdr,#444);padding:2px 5px;text-align:left;vertical-align:top}'+
  '#importRecovery .ir-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:5px 0}#importRecovery button{font:inherit}#importRecovery .ir-note{opacity:.8}'+
  '#importRecovery .st-available{color:#8af57a}#importRecovery .st-partial{color:#ffd27f}#importRecovery .st-unresolved{color:#ff9a9a}#importRecovery .st-na{opacity:.7}#importRecoveryMessage{color:#cfe8ff}';
document.head.appendChild(css);
const state={host:null,report:null,options:null,inventory:null,previous:null,message:'',busy:'',token:0,wasRunning:false,error:null,categoriesOpen:false};
const sha=()=>state.report?.source?.sha256||null;
const short=id=>String(id).split('/').pop();
// the workflow continues in the intake after an action replaced or changed the project (the intake collapses itself when
// the project it was opened for changes)
const keepOpen=()=>{const panel=document.getElementById('projectGatewayPanel');if(panel)panel.open=true;};
const label={available:'Available',partial:'Partial',unresolved:'Unresolved','not applicable':'Left to another recovery'};
function mount(host,report,options){
  Object.assign(state,{host,report,options,inventory:null,previous:null,message:'',busy:'',error:null,wasRunning:false});
  render();void refresh();
}
const current=()=>state.report&&state.options?.isCurrent?.()!==false;
async function refresh(){
  const own=++state.token,report=state.report;if(!report)return;
  let inv=null,error=null;
  try{inv=await R.inventory(report.source.sha256,{bytes:state.options.read().bytes});}catch(e){error=e.message||String(e);}
  if(own!==state.token||report!==state.report)return;
  state.inventory=inv;state.error=error;render();
  return inv;
}
// the open project's cartridge: its preserved or imported source, or the source of the recovered scenes it holds
function projectCartridge(){
  try{const p=services.SourceContext?.project?.();if(p?.sha256)return p.sha256;}catch(_){}
  const m=(S.scenes||[]).find(s=>s.captureMeta?.cadPort?.sourceSha256);return m?m.captureMeta.cadPort.sourceSha256:null;
}
const sceneKey=s=>{const m=s?.captureMeta?.cadPort;return m?m.definition+'#'+m.screen+'#'+m.page:null;};
function render(){
  const host=state.host;if(!host)return;host.textContent='';
  const box=el('div','importRecovery');host.appendChild(box);
  box.appendChild(el('h3',null,'Recovery for this cartridge'));
  const inv=state.inventory,cart=inv?.cartridge;
  box.appendChild(el('p','importRecoveryIdentity','SHA-256 '+sha()+' · the same identity in the Resource Library, the recovery ledger and the ROM project'+(cart?' · '+(cart.chrRam?'CHR RAM: graphics are drawn at runtime':'CHR ROM: '+cart.chrKiB+' KiB of graphics stored in the cartridge'):''),'ir-note'));
  if(state.error)box.appendChild(el('p','importRecoveryError','The recovery inventory could not be read: '+state.error+'. Import the ROM again; if this repeats, the message names the step that failed.'));
  if(!inv){box.appendChild(el('p',null,'Reading what is recovered for this cartridge…','ir-note'));controls(box);return;}
  const ev=inv.evidence,earlier=ev.runs||ev.frames||ev.capturedPages;
  box.appendChild(el('p','importRecoveryEvidence',earlier?'Recognized: earlier recovery evidence for this cartridge: '+[ev.runs?ev.runs+' recovery run'+(ev.runs===1?'':'s')+(ev.lastRun?' (last: '+ev.lastRun.label+', '+ev.lastRun.state+')':''):null,ev.frames?ev.frames+' captured frames':null,ev.editablePages?ev.editablePages+' editable translated pages'+(ev.capturedPages?' ('+ev.capturedPages+' with graphics captured from the game)':''):null].filter(Boolean).join(', ')+'.'
    :'No earlier recovery for this cartridge'+(ev.editablePages?'; '+ev.editablePages+' translated pages are editable from the cartridge\'s own graphics':'')+'.'));
  // resources: translated layouts per definition, captured frames, native resources, the preserved source
  const t=el('table','importRecoveryTable'),h=el('tr');for(const c of ['Resource','State','Editable','Written back into the cartridge','Open'])h.appendChild(el('th',null,c));t.appendChild(h);
  const row=(name,st,stText,editable,writable,open)=>{const tr=el('tr');tr.appendChild(el('td',null,name));tr.appendChild(el('td',null,stText,'st-'+(st==='not applicable'?'na':st)));tr.appendChild(el('td',null,editable));tr.appendChild(el('td',null,writable));const td=el('td');for(const b of open||[])td.appendChild(b);tr.appendChild(td);t.appendChild(tr);};
  const defs=inv.translated?.definitions||[],shown=defs.filter(d=>d.state==='available'||d.state==='partial'),rest=defs.filter(d=>d.state==='unresolved'),na=defs.filter(d=>d.state==='not applicable');
  let k=0;
  for(const d of shown){const opens=d.parts.map((p,i)=>button('importRecoveryOpen-'+(k++),'Open'+(d.parts.length>1?' part '+(i+1):''),'Open '+p.path+' (replaces the current project)',()=>openPart(p)));
    row('Translated layout · '+short(d.id),d.state,label[d.state]+(d.state==='partial'&&d.graphicsFor?': graphics for '+d.graphicsFor:'')+(d.captured?' · graphics captured from the game':' · graphics from the cartridge'),d.editablePages+' of '+d.pages+' pages','No: captured or translated copies (no writer into the cartridge)',opens);}
  if(rest.length)row('Translated layouts · '+rest.length+(shown.length?' more':'')+' ('+rest.slice(0,4).map(d=>short(d.id)).join(', ')+(rest.length>4?', …':'')+')','unresolved',cart?.chrRam?'Unresolved: runtime graphics missing (layout only)':'Unresolved: graphics not established (layout only)','Layout only','No',[]);
  if(na.length)row('Translated layouts · '+na.length+' left to another recovery','not applicable',label['not applicable'],'–','–',[]);
  if(inv.translated?.error)row('Translated layouts','unresolved','Could not be read: '+inv.translated.error,'–','–',[]);
  row('Captured frames',inv.frames.total?'available':'unresolved',inv.frames.total?inv.frames.total+' frames captured from the game':'None yet',inv.frames.total?'Each opens as a new scene':'–','No: captured copies',
    inv.frames.latest[0]?[button('importRecoveryOpenFrame','Open latest as a new scene','Adds the most recent captured frame to the current project as a new scene (one undo step)',()=>openFrame(inv.frames.latest[0].id))]:[]);
  if(inv.native)row('Native resources · '+inv.native.profile,'available','Recognized native profile','Through Prepare / Open ROM project','Yes: '+inv.native.writes,[]);
  row('Original ROM','available','Preserved','–','Build output is the unchanged ROM unless a native writer applies',[]);
  box.appendChild(t);
  // missing runtime graphics, named
  if(inv.missingRuntimeGraphics.length)box.appendChild(el('p','importRecoveryMissing','Missing runtime graphics: '+inv.missingRuntimeGraphics.length+' translated definition'+(inv.missingRuntimeGraphics.length===1?'':'s')+' ('+inv.missingRuntimeGraphics.slice(0,5).map(short).join(', ')+(inv.missingRuntimeGraphics.length>5?', …':'')+') have no graphics. This cartridge draws its graphics into CHR RAM while it runs; a recovery run that reaches their screens captures them.'));
  // the reconstruction report, per category
  const det=el('details','importRecoveryCategories');det.open=state.categoriesOpen;det.addEventListener('toggle',()=>{state.categoriesOpen=det.open;});det.appendChild(el('summary',null,'Resource categories: '+['available','partial','unresolved'].map(st=>inv.categories.filter(c=>c.state===st).length+' '+st).join(', ')));
  const ct=el('table'),ch=el('tr');for(const c of ['Category','State','Captured','Decoded','Editable','Verified','Writable'])ch.appendChild(el('th',null,c));ct.appendChild(ch);
  for(const c of inv.categories){const tr=el('tr');tr.appendChild(el('td',null,c.category));tr.appendChild(el('td',null,label[c.state],'st-'+c.state));for(const v of [c.captured,c.decoded,c.editable,c.verified,c.writable])tr.appendChild(el('td',null,String(v)));ct.appendChild(tr);}
  det.appendChild(ct);box.appendChild(det);
  controls(box);
}
function button(id,text,title,fn,disabled){const b=el('button',id,text);b.type='button';b.title=title;b.disabled=!!disabled;b.addEventListener('click',()=>void Promise.resolve().then(fn).catch(e=>{state.message=e.message||String(e);state.busy='';render();}));return b;}
function controls(box){
  const inv=state.inventory,running=R.status().running.find(r=>r.sha256===sha()),sandbox=!!services.ExperimentSandbox?.available?.();
  const r1=el('div',null,undefined,'ir-row');r1.appendChild(el('span',null,'Recover missing resources:'));
  for(const [mode,text,title] of RUNS)r1.appendChild(button('importRecover-'+text.toLowerCase(),text,title+(sandbox?'':' (needs the standalone build: recovery runs in an isolated copy of the editor)'),()=>recover(mode),!!running||!!state.busy||!sandbox||!current()));
  r1.appendChild(button('importRecoveryStop','Stop','Stop the running recovery; what it found is kept',()=>{R.cancel(sha());},!running));
  box.appendChild(r1);
  if(running)box.appendChild(el('p','importRecoveryProgress',progressText(running)));
  const r2=el('div',null,undefined,'ir-row'),total=(inv?.translated?.definitions||[]).reduce((n,d)=>n+d.editablePages,0),own=projectCartridge()===sha();
  const prep=state.report?.actions?.some(a=>a.id==='rom-project');
  if(prep)r2.appendChild(button('importRecoveryOpenProject','Open ROM project'+(total?' with recovered scenes':''),'Prepares a ROM project from these bytes, with the scenes recovered for this cartridge, and opens it (replaces the current project; one undo step)',openProject,!!state.busy||!current()));
  if(own&&total)r2.appendChild(button('importRecoveryAddNew','Add new recovered scenes to the open project','Adds recovered scenes the open project does not have yet (up to '+ADD_LIMIT+' per click). Scenes already in the project, and your edits to them, are not changed.',addNew,!!state.busy));
  if(r2.childNodes.length)box.appendChild(r2);
  if(own)box.appendChild(el('p','importRecoveryProject','The open project belongs to this cartridge: it holds '+(S.scenes||[]).filter(s=>s.captureMeta?.cadPort?.sourceSha256===sha()).length+' of its recovered scenes. Recovery never changes the open project.','ir-note'));
  if(state.busy)box.appendChild(el('p','importRecoveryBusy',state.busy,'ir-note'));
  if(state.message)box.appendChild(el('p','importRecoveryMessage',state.message));
}
// ---------- actions ----------
const progressText=r=>'Running: '+r.label+(r.progress?' · '+r.progress.frames+' frames · '+r.progress.observations+' new observations':'')+(r.stopping?' · stopping':'');
async function recover(mode){
  const id=sha(),{bytes}=state.options.read(),name=state.report.source.name;
  state.previous=state.inventory;state.message=RUNS.find(r=>r[0]===mode)[1]+' recovery started ('+RUNS.find(r=>r[0]===mode)[2]+'). The open project is not changed by recovery.';render();
  let result=null,error=null;
  try{result=await R.run(bytes,name,{mode});}catch(e){error=e.message||String(e);}
  const inv=await refresh();if(id!==sha())return;
  state.message=error?'Recovery did not run: '+error:describeRun(result)+' '+describeNew(state.previous,inv);
  render();
}
function describeRun(r){if(!r?.run)return 'Recovery finished.';return r.run.label+': '+r.run.stopReason+'; '+(r.registered??0)+' new observation'+(r.registered===1?'':'s')+' added to the library.'+(r.cadPort?.error?' Translated layouts: '+r.cadPort.error+'.':'');}
// what the inventory gained since before the run
function describeNew(a,b){
  if(!b)return '';const out=[];
  const pages=(b.evidence.editablePages||0)-(a?.evidence.editablePages||0),frames=(b.frames.total||0)-(a?.frames.total||0);
  const before=new Map((a?.translated?.definitions||[]).map(d=>[d.id,d]));
  const gained=(b.translated?.definitions||[]).filter(d=>d.editablePages>(before.get(d.id)?.editablePages||0)).map(d=>short(d.id)+' ('+(d.editablePages-(before.get(d.id)?.editablePages||0))+' pages)');
  if(pages>0)out.push(pages+' new editable translated page'+(pages===1?'':'s')+(gained.length?': '+gained.join(', '):''));
  if(frames>0)out.push(frames+' new captured frame'+(frames===1?'':'s'));
  const cats=(b.categories||[]).filter(c=>{const p=(a?.categories||[]).find(x=>x.category===c.category);return p&&p.state!==c.state;}).map(c=>c.category+': '+label[c.state].toLowerCase());
  if(cats.length)out.push('now '+cats.join(', '));
  return out.length?'New: '+out.join('; ')+'.':'Nothing new was recovered by this run.';
}
async function openPart(part){
  if(window.Forge15?.dirty&&!confirm('Open '+part.path+'? It replaces the current project; save it first to retain changes.'))return;
  const r=await F.commands.run('library.openProject',{id:part.id});if(!r.ok)throw Error('The project could not be opened: '+r.error.message);
  if(typeof switchTab==='function')switchTab('scene');state.message='Opened '+part.path+' ('+S.scenes.length+' scenes).';keepOpen();render();
}
async function openFrame(id){
  const r=await F.commands.run('library.openFrameScene',{id});if(!r.ok)throw Error('The frame could not be opened: '+r.error.message);
  if(typeof switchTab==='function')switchTab('scene');state.message='Added the captured frame as scene “'+r.result.name+'”.';keepOpen();render();
}
async function openProject(){
  state.busy='Preparing the ROM project with this cartridge\'s recovered scenes…';render();
  try{const ok=await state.options.route('prepared-project');state.busy='';
    const recovered=S.scenes.filter(s=>s.captureMeta?.cadPort?.sourceSha256===sha()).length,native=S.nativeGame?.profile&&S.nativeGame.profile!==services.ROMProject?.profile?S.nativeGame.profile:null;
    state.message=ok!==true?'The ROM project was not opened.':native?'Native resources project opened ('+native+'): '+S.scenes.length+' scene'+(S.scenes.length===1?'':'s')+' whose native resources a writer puts back into the cartridge. Translated pages (captured copies) open from their row above. The original ROM bytes are preserved in the project.'
      :'ROM project opened: '+S.scenes.length+' scene'+(S.scenes.length===1?'':'s')+', '+recovered+' of them recovered for this cartridge (captured copies). The original ROM bytes are preserved in the project.';}
  catch(e){state.busy='';state.message=e.message;}
  if(typeof switchTab==='function'&&S.scenes.length)switchTab('scene');keepOpen();render();
}
// recovered scenes the open project does not have (by definition, screen and page), added in one undo step; scenes
// already in the project are never replaced, so edits to them stay
async function addNew(){
  const id=sha();if(projectCartridge()!==id)throw Error('The open project belongs to another cartridge.');
  state.busy='Reading the recovered scenes…';render();
  const inv=await refresh(),have=new Set((S.scenes||[]).map(sceneKey).filter(Boolean)),fresh=[],L=services.ResourceLibrary;
  for(const d of inv?.translated?.definitions||[])for(const p of d.parts){if(fresh.length>=ADD_LIMIT)break;
    const doc=JSON.parse(new TextDecoder().decode((await L.readEntry(p.id)).bytes));
    for(const sc of doc.scenes||[]){const k=sceneKey(sc);if(k&&!have.has(k)&&fresh.length<ADD_LIMIT){have.add(k);fresh.push({...sc,captureMeta:{...(sc.captureMeta||{}),libraryEntry:p.id}});}}}
  state.busy='';
  if(!fresh.length){state.message='No recovered scenes are missing from the open project; its scenes are unchanged.';render();return;}
  if(typeof saveCurrentScene==='function')saveCurrentScene();
  const doc=JSON.parse((await F.commands.run('project.save')).result.json),ids=new Set(doc.scenes.map(s=>s.id));
  for(const sc of fresh){const copy=JSON.parse(JSON.stringify(sc));while(ids.has(copy.id))copy.id+='-r';ids.add(copy.id);doc.scenes.push(copy);}
  const r=await F.commands.run('project.replace',{json:JSON.stringify(doc),intent:'add recovered scenes'});if(!r.ok)throw Error('The scenes could not be added: '+r.error.message);
  state.message='Added '+fresh.length+' recovered scene'+(fresh.length===1?'':'s')+' to the open project (one undo step). Scenes already in it, including your edits, were not changed.';keepOpen();render();
}
// a run's progress, and its end (the inventory is read again), while the intake shows this cartridge
R.subscribe(()=>{if(!state.host||!state.report)return;const run=R.status().running.find(r=>r.sha256===sha()),line=document.getElementById('importRecoveryProgress');
  if(run&&line&&state.wasRunning){line.textContent=progressText(run);return;}
  if(state.wasRunning&&!run)void refresh();state.wasRunning=!!run;if(!state.busy)render();});
// translated layouts registered or rebuilt (on import, after Record Gameplay or a run)
window.addEventListener('forge:cad-port-registered',()=>{if(state.host&&state.report&&!state.busy)void refresh();});
services.ImportRecoveryUI=Object.freeze({mount,refresh,getState:()=>({sha256:sha(),inventory:state.inventory,message:state.message,busy:state.busy})});
})();
