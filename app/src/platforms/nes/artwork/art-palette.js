/* Native Art 03: standalone worker-friendly joint image optimizer.
 * Static scenes only; explicit preview and apply. No external dependencies. */
(()=>{
'use strict';
function optimizeNativeArt(input,rgb,NP,options={},progress=()=>{}){
 const opts={dithering:50,edgePriority:90,lockBackdrop:false,regions:[],...options};
 const clone=o=>JSON.parse(JSON.stringify(o));
 input=clone(input);input.captureMeta=input.captureMeta||{};
 const legal=Array.from({length:64},(_,i)=>i).filter(c=>c===15||(c%16<13||c===45||c===61));
 if(rgb.length!==256*240*3)throw Error('Expected fitted 256×240 RGB');
const ZERO_TILE=()=>Array.from({length:8},()=>Array(8).fill(0));
const BAYER4=[[0,8,2,10],[12,4,14,6],[3,11,1,9],[15,7,13,5]].map(r=>r.map(v=>v/15-0.5));

// Shared CIELAB perceptual color conversion (cached across calls)
let _palLabCache=null;
function rgbToLab(r,g,b){
  const lin=v=>{v/=255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;};
  const rl=lin(r),gl=lin(g),bl=lin(b);
  const f=x=>x>0.008856?Math.cbrt(x):7.787*x+16/116;
  const x=f((0.4124564*rl+0.3575761*gl+0.1804375*bl)/0.95047);
  const y=f(0.2126729*rl+0.7151522*gl+0.0721750*bl);
  const z=f((0.0193339*rl+0.1191920*gl+0.9503041*bl)/1.08883);
  return [116*y-16,500*(x-y),200*(y-z)];
}
function getPalLab(){
  if(!_palLabCache)_palLabCache=NP.map(c=>rgbToLab(c[0],c[1],c[2]));
  return _palLabCache;
}

function computeSourceMetrics(rgb){
  const palLab=getPalLab(),N=256*240;
  const srcL=new Float32Array(N),srcA=new Float32Array(N),srcB=new Float32Array(N);
  const lum=new Float32Array(N),edge=new Float32Array(N),weight=new Float32Array(N);
  const rawErr=new Float32Array(N*64);
  for(let i=0;i<N;i++){
    const b=i*3,r=rgb[b],g=rgb[b+1],bl=rgb[b+2];
    const [L,A,B]=rgbToLab(r,g,bl);
    srcL[i]=L;srcA[i]=A;srcB[i]=B;
    lum[i]=r*0.299+g*0.587+bl*0.114;
  }
  for(let y=0;y<240;y++){
    for(let x=0;x<256;x++){
      const i=y*256+x;
      const gx=x>0&&x<255?(lum[i+1]-lum[i-1])*0.5:0;
      const gy=y>0&&y<239?(lum[i+256]-lum[i-256])*0.5:0;
      const e=Math.min(1,Math.hypot(gx,gy)/18);
      edge[i]=e;
      let w=1+2*e*opts.edgePriority/90;for(const r of opts.regions||[])if(x>=r.x&&x<r.x+r.width&&y>=r.y&&y<r.y+r.height)w+=Math.max(0,Math.min(8,r.weight||2));
      weight[i]=w;
      const L=srcL[i],A=srcA[i],B=srcB[i],base=i*64;
      for(let c=0;c<64;c++){
        const q=palLab[c],dL=L-q[0],dA=A-q[1],dB=B-q[2];
        rawErr[base+c]=w*(1.15*dL*dL+dA*dA+dB*dB);
      }
    }
  }
  return {srcL,srcA,srcB,edge,weight,rawErr};
}

function buildAttrMap(attr){
  const out=new Uint8Array(256*240);
  for(let y=0;y<240;y++){
    const ty=y>>3,ay=(ty>>2)*8,sy=(ty&2)<<1;
    for(let x=0;x<256;x++){
      const tx=x>>3;
      out[y*256+x]=(attr[ay+(tx>>2)]>>(sy|(tx&2)))&3;
    }
  }
  return out;
}

function renderBgIndices(chr,nt){
  const idx=new Uint8Array(256*240);
  for(let t=0;t<960;t++){
    const ty=t>>5,tx=t&31,tile=chr[nt[t]];
    for(let y=0;y<8;y++){
      const row=tile[y],dst=(ty*8+y)*256+tx*8;
      for(let x=0;x<8;x++)idx[dst+x]=row[x];
    }
  }
  return idx;
}

function canonicalSpritePattern(pat,h){
  const strOf=grid=>{let s='';for(let y=0;y<h;y++)for(let x=0;x<8;x++)s+=grid[y][x];return s;};
  let bestKey=null,bestGrid=null,bestFlip=0;
  for(const flip of [0,64,128,192]){
    const g=Array.from({length:h},(_,y)=>Array.from({length:8},(_,x)=>pat[flip&128?(h-1-y):y][flip&64?7-x:x]));
    const k=strOf(g);
    if(bestKey===null||k<bestKey){bestKey=k;bestGrid=g;bestFlip=flip;}
  }
  return {key:bestKey,grid:bestGrid,flip:bestFlip};
}

function allocOverlay(sc,metrics,h){
  const N=256*240,{atMap,bgIdx}=background(sc);
  const bgErr=new Float32Array(N);
  for(let i=0;i<N;i++)bgErr[i]=metrics.rawErr[i*64+(sc.pal[atMap[i]][bgIdx[i]]&63)];

  // Precompute best sprite sub-palette error & pixel color index (1..3) for all 4 sprite palettes
  const bestSprErr=new Float32Array(4*N),bestSprCol=new Uint8Array(4*N);
  for(let p=0;p<4;p++){
    const c1=sc.sprPal[p][1]&63,c2=sc.sprPal[p][2]&63,c3=sc.sprPal[p][3]&63,off=p*N;
    for(let i=0;i<N;i++){
      const b=i*64,e1=metrics.rawErr[b+c1],e2=metrics.rawErr[b+c2],e3=metrics.rawErr[b+c3];
      if(e1<=e2&&e1<=e3){bestSprErr[off+i]=e1;bestSprCol[off+i]=1;}
      else if(e2<=e3){bestSprErr[off+i]=e2;bestSprCol[off+i]=2;}
      else{bestSprErr[off+i]=e3;bestSprCol[off+i]=3;}
    }
  }

  const mask=new Uint8Array(N),counts=new Uint8Array(240),oam=[],sprBank=[],keys=new Map();
  const maxTiles=h===16?254:256;
  const gain=new Float32Array(N),integ=new Float64Array(257*241);

  for(let k=0;k<64;k++){
    let bestGain=0.1,bestY=-1,bestX=-1,bestP=0;
    for(let p=0;p<4;p++){
      const off=p*N;
      for(let i=0;i<N;i++){
        if(mask[i]){gain[i]=0;continue;}
        const d=bgErr[i]-bestSprErr[off+i]-3;
        gain[i]=d>0?d:0;
      }
      // Build 2D summed-area table (257x241)
      integ.fill(0);
      for(let y=0;y<240;y++){
        let rowSum=0;
        const srcRow=y*256,prevRow=y*257,curRow=(y+1)*257;
        for(let x=0;x<256;x++){
          rowSum+=gain[srcRow+x];
          integ[curRow+x+1]=integ[prevRow+x+1]+rowSum;
        }
      }
      // Scan all 1px-aligned positions (Y=0 excluded per NES OAM hardware)
      for(let y=1;y<=240-h;y++){
        let full=false;
        for(let yy=y;yy<y+h;yy++)if(counts[yy]>=8){full=true;break;}
        if(full)continue;
        const r0=y*257,r1=(y+h)*257;
        for(let x=0;x<=248;x++){
          const g=integ[r1+x+8]-integ[r0+x+8]-integ[r1+x]+integ[r0+x];
          if(g>bestGain){bestGain=g;bestY=y;bestX=x;bestP=p;}
        }
      }
    }
    if(bestY<0)break;

    const pat=Array.from({length:h},()=>Array(8).fill(0));
    const off=bestP*N;
    let nonZero=false;
    for(let y=0;y<h;y++){
      for(let x=0;x<8;x++){
        const i=(bestY+y)*256+(bestX+x);
        if(!mask[i]&&bgErr[i]-bestSprErr[off+i]>3){
          pat[y][x]=bestSprCol[off+i];
          nonZero=true;
        }
      }
    }
    if(!nonZero)break;

    const {key,grid,flip}=canonicalSpritePattern(pat,h);
    let tileIdx=keys.get(key);
    if(tileIdx===undefined){
      if(sprBank.length>=maxTiles)break;
      tileIdx=sprBank.length;
      keys.set(key,tileIdx);
      sprBank.push(grid.slice(0,8));
      if(h===16)sprBank.push(grid.slice(8,16));
    }

    const entry={x:bestX,y:bestY,tile:tileIdx,attr:bestP|flip,active:true,height:h};
    if(h===16)entry.tile2=tileIdx+1;
    oam.push(entry);
    for(let yy=bestY;yy<bestY+h;yy++)counts[yy]++;
    for(let y=0;y<h;y++){
      for(let x=0;x<8;x++){
        if(pat[y][x]){
          const i=(bestY+y)*256+(bestX+x);
          mask[i]=1;
          bgErr[i]=bestSprErr[off+i];
        }
      }
    }
  }

  while(oam.length<64)oam.push({x:0,y:0,tile:0,attr:0,active:false,height:h});
  while(sprBank.length<256)sprBank.push(ZERO_TILE());
  sc.oam=oam;
  sc.sprChr=sprBank;
  return {mask,counts,uniqueTiles:keys.size};
}

function background(s){const r=s.captureMeta?.nativeRaster,atMap=buildAttrMap(r?r.attr:s.attr),bgIdx=renderBgIndices(r?r.top:s.chr,r?r.nt:s.nt);if(r)bgIdx.set(renderBgIndices(r.bottom,r.nt).subarray(120*256),120*256);return {atMap,bgIdx};}
function slotMap(s){const {atMap,bgIdx}=background(s),out=new Uint8Array(61440),claimed=new Uint8Array(61440);for(let i=0;i<out.length;i++)out[i]=bgIdx[i]?atMap[i]*4+bgIdx[i]:0;
 for(const o of s.oam){if(o.active===false)continue;const h=o.height===16?16:8,a=o.attr||0;for(let y=0;y<h;y++){const sy=a&128?h-1-y:y,yy=o.y+y;if(yy<0||yy>=240)continue;const row=s.sprChr[sy<8?o.tile:(o.tile2??((o.tile+1)&255))][sy&7];for(let x=0;x<8;x++){const xx=o.x+x;if(xx<0||xx>=256)continue;const c=row[a&64?7-x:x],i=yy*256+xx;if(!c||claimed[i])continue;claimed[i]=1;if(!(a&32)||!bgIdx[i])out[i]=16+(a&3)*4+c;}}}return out;}
function paletteFlat(s){return [...s.pal,...s.sprPal].flat();}
function score(s,m){const slots=slotMap(s),pal=paletteFlat(s);let sum=0,w=0;for(let i=0;i<slots.length;i++){sum+=m.rawErr[i*64+pal[slots[i]]];w+=m.weight[i];}return sum/w;}
function picture(s){const slots=slotMap(s),pal=paletteFlat(s),out=new Uint8ClampedArray(61440*4);for(let i=0;i<slots.length;i++){out.set(NP[pal[slots[i]]],i*4);out[i*4+3]=255;}return out;}
function setBackdrop(s,c){s.bgColor=c;for(const p of [...s.pal,...s.sprPal])p[0]=c;}
function recolor(s,m){s=clone(s);const slots=slotMap(s),sums=new Float64Array(32*64),count=new Uint32Array(32);for(let i=0;i<slots.length;i++){const q=slots[i];count[q]++;for(const c of legal)sums[q*64+c]+=m.rawErr[i*64+c];}const best=q=>legal.reduce((a,c)=>sums[q*64+c]<sums[q*64+a]?c:a,legal[0]);for(let p=0;p<8;p++)for(let c=1;c<4;c++)if(count[p*4+c])([...s.pal,...s.sprPal])[p][c]=best(p*4+c);if(!opts.lockBackdrop&&count[0])setBackdrop(s,best(0));return s;}
function packAttrs(assign){const a=Array(64).fill(0);for(let y=0;y<15;y++)for(let x=0;x<16;x++)a[(y>>1)*8+(x>>1)]|=assign[y*16+x]<<((y&1)*4+(x&1)*2);return a;}
function assignAttrs(s,m){const a=new Uint8Array(240),e=m.rawErr;for(let by=0;by<15;by++)for(let bx=0;bx<16;bx++){let best=Infinity;for(let p=0;p<4;p++){const q=s.pal[p];let v=0;for(let y=by*16;y<by*16+16;y++)for(let x=bx*16;x<bx*16+16;x++){const k=(y*256+x)*64;v+=Math.min(e[k+q[0]],e[k+q[1]],e[k+q[2]],e[k+q[3]]);}if(v<best){best=v;a[by*16+bx]=p;}}}return a;}
function searchBg(s,m){const e=m.rawErr;for(let it=0;it<2;it++){const a=assignAttrs(s,m);for(let p=0;p<4;p++)for(let c=1;c<4;c++){const q=s.pal[p],other=q.filter((_,i)=>i!==c),sum=new Float64Array(64);for(let by=0;by<15;by++)for(let bx=0;bx<16;bx++){if(a[by*16+bx]!==p)continue;for(let y=by*16;y<by*16+16;y++)for(let x=bx*16;x<bx*16+16;x++){const k=(y*256+x)*64,b=Math.min(...other.map(t=>e[k+t]));for(const n of legal)sum[n]+=Math.min(b,e[k+n]);}}let best=legal.includes(q[c])?q[c]:legal[0];for(const n of legal)if(!other.includes(n)&&sum[n]<sum[best])best=n;q[c]=best;}
 if(!opts.lockBackdrop){const sum=new Float64Array(64);for(let y=0;y<240;y++)for(let x=0;x<256;x++){const q=s.pal[a[(y>>4)*16+(x>>4)]],k=(y*256+x)*64,b=Math.min(e[k+q[1]],e[k+q[2]],e[k+q[3]]);for(const c of legal)sum[c]+=Math.min(b,e[k+c]);}let best=legal.includes(s.bgColor)?s.bgColor:legal[0];for(const n of legal)if(sum[n]<sum[best])best=n;setBackdrop(s,best);}}
 s.attr=packAttrs(assignAttrs(s,m));}
function searchSpr(s,m){const {atMap,bgIdx}=background(s),e=m.rawErr;for(let p=0;p<4;p++){const coords=new Uint8Array(61440),q=s.sprPal[p];for(const o of s.oam){if(o.active===false||(o.attr&3)!==p)continue;for(let y=o.y;y<Math.min(240,o.y+o.height);y++)for(let x=o.x;x<Math.min(256,o.x+8);x++)coords[y*256+x]=1;}for(let c=1;c<4;c++){const other=q.filter((_,i)=>i!==0&&i!==c),sum=new Float64Array(64);for(let i=0;i<coords.length;i++){if(!coords[i])continue;const k=i*64,b=Math.min(e[k+s.pal[atMap[i]][bgIdx[i]]],e[k+other[0]],e[k+other[1]]);for(const n of legal)sum[n]+=Math.min(b,e[k+n]);}let best=legal.includes(q[c])?q[c]:legal[0];for(const n of legal)if(!other.includes(n)&&sum[n]<sum[best])best=n;q[c]=best;}}}
function makeCosts(s,m,mask){const at=buildAttrMap(s.attr),palLab=getPalLab(),seam=new Uint8Array(61440),tc=new Float32Array(960*256);for(let y=0;y<240;y++)for(let x=16;x<256;x+=16)if(at[y*256+x-1]!==at[y*256+x])for(let dx=-2;dx<2;dx++)seam[y*256+x+dx]=1;for(let y=16;y<240;y+=16)for(let x=0;x<256;x++)if(at[(y-1)*256+x]!==at[y*256+x])for(let dy=-2;dy<2;dy++)seam[(y+dy)*256+x]=1;
 for(let t=0;t<960;t++){const ty=t>>5,tx=t&31,p=s.pal[at[ty*8*256+tx*8]];for(let k=0;k<64;k++){const y=ty*8+(k>>3),x=tx*8+(k&7),i=y*256+x,L=m.srcL[i]+(seam[i]?0:BAYER4[y&3][x&3]*24*opts.dithering/100*(1-m.edge[i])),w=m.weight[i]*(mask?.[i] ? .05 : 1);for(let c=0;c<4;c++){const q=palLab[p[c]],dl=L-q[0],da=m.srcA[i]-q[1],db=m.srcB[i]-q[2];tc[t*256+k*4+c]=w*(1.15*dl*dl+da*da+db*db);}}}return tc;}
function cluster(cost,indices,seeds,locked=[]){const patterns=[],keys=new Set();const add=q=>{const key=q.join('');if(!keys.has(key)&&patterns.length<256){keys.add(key);patterns.push(q.slice());}};locked.forEach(add);seeds.forEach(add);const lockCount=locked.length,ideal=t=>Array.from({length:64},(_,k)=>{const base=t*256+k*4;let b=0;for(let c=1;c<4;c++)if(cost[base+c]<cost[base+b])b=c;return b;});const err=(t,q)=>{let v=0,base=t*256;for(let k=0;k<64;k++)v+=cost[base+k*4+q[k]];return v;};const targets=indices.map(ideal),targetCost=indices.map((t,i)=>err(t,targets[i]));
 const initial=indices.map(t=>patterns.reduce((v,q)=>Math.min(v,err(t,q)),Infinity));const order=indices.map((_,i)=>i).sort((a,b)=>(initial[b]-targetCost[b])-(initial[a]-targetCost[a]));for(const i of order)add(targets[i]);while(patterns.length<256)patterns.push(Array(64).fill(0));
 const nt=new Array(indices.length);for(let it=0;it<4;it++){const sums=new Float64Array(256*256),counts=new Uint16Array(256),benefit=new Float64Array(256),loss=[];for(let i=0;i<indices.length;i++){const t=indices[i];let b=Infinity,second=Infinity,id=0;for(let j=0;j<256;j++){const v=err(t,patterns[j]);if(v<b){second=b;b=v;id=j;}else if(v<second)second=v;}nt[i]=id;counts[id]++;benefit[id]+=second-b;loss[i]=b-targetCost[i];for(let k=0;k<256;k++)sums[id*256+k]+=cost[t*256+k];}if(it===3)break;for(let j=lockCount;j<256;j++)if(counts[j])for(let k=0;k<64;k++){let b=0;for(let c=1;c<4;c++)if(sums[j*256+k*4+c]<sums[j*256+k*4+b])b=c;patterns[j][k]=b;}const used=new Set(patterns.map(q=>q.join(''))),bad=indices.map((_,i)=>i).sort((a,b)=>loss[b]-loss[a]),low=Array.from({length:256-lockCount},(_,i)=>i+lockCount).sort((a,b)=>benefit[a]-benefit[b]).slice(0,12);let n=0;for(const j of low)while(n<bad.length){const q=targets[bad[n++]],k=q.join('');if(!used.has(k)){patterns[j]=q.slice();used.add(k);break;}}}
 return {nt,bank:patterns.map(q=>Array.from({length:8},(_,y)=>q.slice(y*8,y*8+8)))};}
function refineBank(s,m,mask){const costs=makeCosts(s,m,mask),ids=Array.from({length:960},(_,i)=>i),q=cluster(costs,ids,s.chr.map(t=>t.flat()));s.chr=q.bank;s.nt=q.nt;}
function refineRaster(s,m,mask){const costs=makeCosts(s,m,mask),r=s.captureMeta.nativeRaster,pattern=t=>r?(t<480?r.top:r.bottom)[r.nt[t]].flat():s.chr[s.nt[t]].flat(),seam=[],keys=new Map(),nt=new Array(960);for(let t=448;t<512;t++){const q=pattern(t),k=q.join('');if(!keys.has(k)){keys.set(k,seam.length);seam.push(q);}nt[t]=keys.get(k);}const a=Array.from({length:448},(_,i)=>i),b=Array.from({length:448},(_,i)=>i+512),top=cluster(costs,a,a.map(pattern),seam),bottom=cluster(costs,b,b.map(pattern),seam);for(let i=0;i<448;i++){nt[i]=top.nt[i];nt[i+512]=bottom.nt[i];}s.captureMeta.nativeRaster={version:1,splitLine:120,baseSignature:'pending',top:top.bank,bottom:bottom.bank,nt,attr:s.attr.slice()};}
function overlay(s,m,h){const a=allocOverlay(s,m,h);s.captureMeta.nativeArtSpriteHeight=h;s.captureMeta.nativeArtProfile='mmc3';s.captureMeta.spriteOverlay={method:'browser joint palette/CHR/OAM',spriteCount:s.oam.filter(o=>o.active).length,maxPerScanline:Math.max(...a.counts),height:h,uniqueSpriteTiles:a.uniqueTiles*(h===16?2:1)};return a.mask;}
const m=computeSourceMetrics(rgb),baseline=score(input,m),candidates=[];let best=clone(input),value=baseline,winner='baseline';
function consider(s,label){const v=score(s,m);candidates.push({label,score:v});if(v<value-1e-6){best=clone(s);value=v;winner=label;}progress({label,score:v,best:value,baseline});}
const fixed=recolor(input,m);consider(fixed,'Visible palette slots');
for(const h of [8,16]){const s=clone(fixed);delete s.captureMeta.nativeRaster;searchBg(s,m);refineBank(s,m,null);let mask=overlay(s,m,h);searchSpr(s,m);mask=overlay(s,m,h);refineBank(s,m,mask);mask=overlay(s,m,h);consider(s,`8×${h} banked`);refineRaster(s,m,mask);consider(s,`8×${h} raster`);mask=overlay(s,m,h);searchSpr(s,m);mask=overlay(s,m,h);refineRaster(s,m,mask);consider(recolor(s,m),`8×${h} joint raster`);}
best.captureMeta.nativeArtPaletteOptimization={version:1,baseline,score:value,improvementPercent:baseline?(1-value/baseline)*100:0,method:winner};return {scene:best,baseline,score:value,winner,candidates,before:picture(input),after:picture(best)};
}
const native=()=>Forge.services.NativeArt;
function workerSource(){return `const optimize=${optimizeNativeArt.toString()};self.onmessage=e=>{try{const {scene,rgb,palette,options}=e.data;const result=optimize(scene,rgb,palette,options,p=>self.postMessage({type:'progress',...p}));self.postMessage({type:'result',result},[result.before.buffer,result.after.buffer]);}catch(e){self.postMessage({type:'error',message:e.message||String(e)});}};`;}
let activeJob=null;
function start(scene,rgb,options,onProgress){if(typeof Worker==='undefined')throw Error('Web Workers unavailable in this browser');const url=URL.createObjectURL(new Blob([workerSource()],{type:'text/javascript'})),worker=new Worker(url);URL.revokeObjectURL(url);let rejectJob;const promise=new Promise((resolve,reject)=>{rejectJob=reject;worker.onmessage=e=>{const d=e.data;if(d.type==='progress'){onProgress?.(d);return;}worker.terminate();if(d.type==='error'){reject(Error(d.message));return;}resolve(d.result);};worker.onerror=e=>{worker.terminate();reject(Error(e.message||'Art worker failed'));};worker.postMessage({scene,rgb,palette:NP,options});});return {promise,cancel:()=>{worker.terminate();rejectJob(Error('Cancelled'));}};}
function button(label,fn){const b=document.createElement('button');b.textContent=label;b.onclick=fn;b.style.margin='4px';return b;}
function canvasRGBA(bytes){const cv=document.createElement('canvas');cv.width=256;cv.height=240;cv.style.cssText='width:100%;max-width:256px;image-rendering:pixelated;border:1px solid #657';const ctx=cv.getContext('2d'),d=ctx.createImageData(256,240);d.data.set(bytes);ctx.putImageData(d,0,0);return cv;}
async function importSource(event){const file=event.target.files?.[0];event.target.value='';if(!file||activeJob)return;let dlg;try{saveCurrentScene();if(['extended','multi'].includes(native().selectedProfile(S)))throw Error('Joint Art currently prepares single/two-bank art only. Switch to Two-bank / standard profile first; existing advanced assets may become stale.');const sc=S.scenes[S.activeScene],sig=native().signature(sc),idx=S.activeScene;if(sc.sceneType!=='static'||sc.entities?.length||sc.metatiles?.length||sc.tileProps?.some(Boolean))throw Error('Joint Art is for static artwork without gameplay tiles/entities/metatiles.');if(sc.captureMeta?.nativeRaster)native().validateRaster(sc,sc.captureMeta.nativeRaster);const url=URL.createObjectURL(file);let im;try{im=await new Promise((resolve,reject)=>{const a=new Image();a.onload=()=>resolve(a);a.onerror=()=>reject(Error('Image decode failed'));a.src=url;});}finally{URL.revokeObjectURL(url);}const cv=document.createElement('canvas');cv.width=256;cv.height=240;const ctx=cv.getContext('2d');ctx.fillStyle='#000';ctx.fillRect(0,0,256,240);const scale=Math.min(256/im.width,240/im.height),w=Math.round(im.width*scale),h=Math.round(im.height*scale);ctx.drawImage(im,Math.floor((256-w)/2),Math.floor((240-h)/2),w,h);const rgba=ctx.getImageData(0,0,256,240).data,rgb=new Uint8Array(61440*3);for(let i=0;i<61440;i++)rgb.set(rgba.subarray(i*4,i*4+3),i*3);
 dlg=document.createElement('dialog');dlg.id='nativeArtJointDialog';dlg.style.cssText='background:#171924;color:#eee;border:1px solid #778;border-radius:8px;padding:16px;max-width:95vw;max-height:90vh;overflow:auto';document.body.appendChild(dlg);const title=document.createElement('h2');title.textContent='Joint Art — '+sc.name;dlg.appendChild(title);const status=document.createElement('p');status.textContent='Choose conversion options. Existing scene stays unchanged until Apply.';dlg.appendChild(status);const opts=document.createElement('div');dlg.appendChild(opts);function control(label,type,value){const l=document.createElement('label');l.textContent=label+' ';l.style.margin='6px';const el=document.createElement('input');el.type=type;if(type==='checkbox')el.checked=value;else{el.min=0;el.max=100;el.value=value;el.style.width='60px';}l.appendChild(el);opts.appendChild(l);return el;}const dith=control('Dithering %','number',50),edge=control('Edge priority %','number',90),lock=control('Lock backdrop','checkbox',false);const images=document.createElement('div');images.style.cssText='display:flex;gap:10px;flex-wrap:wrap';dlg.appendChild(images);function addImage(label,canvas){const box=document.createElement('div'),p=document.createElement('p');p.textContent=label;box.append(p,canvas);images.appendChild(box);}addImage('Source (drag a detail priority region)',cv);cv.style.cssText='width:256px;max-width:100%;image-rendering:pixelated;cursor:crosshair';let from=null,region=null;const coord=e=>{const r=cv.getBoundingClientRect();return [Math.max(0,Math.min(255,Math.floor((e.clientX-r.left)*256/r.width))),Math.max(0,Math.min(239,Math.floor((e.clientY-r.top)*240/r.height)))];};cv.onpointerdown=e=>{from=coord(e);cv.setPointerCapture(e.pointerId);};cv.onpointerup=e=>{if(!from)return;const to=coord(e);region={x:Math.min(from[0],to[0]),y:Math.min(from[1],to[1]),width:Math.abs(to[0]-from[0])+1,height:Math.abs(to[1]-from[1])+1,weight:2};from=null;ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba),256,240),0,0);ctx.strokeStyle='#ffe66e';ctx.lineWidth=1;ctx.strokeRect(region.x+.5,region.y+.5,region.width-1,region.height-1);};
 const actions=document.createElement('div');dlg.appendChild(actions);let result=null,job=null,lastOptions=null;const close=()=>{job?.cancel();activeJob=null;dlg.close();dlg.remove();};dlg.oncancel=e=>{e.preventDefault();close();};const cancel=button('Cancel',close);actions.appendChild(cancel);const run=button('Optimize',async()=>{if(job)return;run.disabled=true;apply.disabled=true;status.textContent='Analyzing source…';try{lastOptions={dithering:Math.max(0,Math.min(100,+dith.value)),edgePriority:Math.max(0,Math.min(100,+edge.value)),lockBackdrop:lock.checked,regions:region?[region]:[]};job=start(sc,rgb,lastOptions,p=>status.textContent=`${p.label} — best error ${p.best.toFixed(2)} / ${p.baseline.toFixed(2)}`);result=await job.promise;if(!dlg.isConnected)return;while(images.children.length>1)images.lastChild.remove();addImage('Current raster / banked',canvasRGBA(result.before));addImage('Best candidate',canvasRGBA(result.after));status.textContent=`${result.winner}: ${result.baseline.toFixed(2)} → ${result.score.toFixed(2)} weighted error (${(result.baseline?100*(1-result.score/result.baseline):0).toFixed(2)}% lower).`;apply.disabled=result.score>=result.baseline-1e-6;}catch(e){if(dlg.isConnected)status.textContent=e.message;}finally{job=null;run.disabled=false;}});actions.appendChild(run);const apply=button('Apply candidate',()=>{try{if(!result||result.score>=result.baseline-1e-6)return;saveCurrentScene();if(S.activeScene!==idx||S.scenes[idx]!==sc||native().signature(sc)!==sig)throw Error('Scene changed during optimization; reopen Joint Art.');const next=result.scene;if(next.captureMeta.nativeRaster)next.captureMeta.nativeRaster.baseSignature=native().signature(next);next.captureMeta.nativeArtProfile='mmc3';next.captureMeta.mode='image';next.captureMeta.importOptions={...(next.captureMeta.importOptions||{}),fit:'contain',...lastOptions};const project=Forge.services.ProjectStore.capture();project.scenes[idx]=next;for(const k of ['chr','sprChr','nt','attr','pal','sprPal','oam','tileProps'])project[k]=next[k];native().compile(project,{raster:project.scenes.some(s=>s.buildInclude!==false&&s.captureMeta?.nativeRaster)});snapshot();S.scenes[idx]=next;loadSceneData(idx);rebuildAllUI();notify('nativeArtJoint');close();showToast('Joint Art candidate applied. Save project to keep it.');}catch(e){status.textContent=e.message;}});apply.disabled=true;actions.appendChild(apply);activeJob=dlg;dlg.showModal();}catch(e){if(dlg)dlg.remove();activeJob=null;reportError(e);}}
Forge.services.NativeArtPalette=Object.freeze({optimize:optimizeNativeArt,start,importSource});
})();
