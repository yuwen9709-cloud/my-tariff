/* 中国联通资费监控 · 全量数据版 前端逻辑（原生 JS，无依赖） */
"use strict";

// 数据走 jsDelivr CDN 加速（国内访问 github.io 慢）；本地预览时自动用本地 data/
const DATA = (location.hostname === "localhost" || location.hostname === "127.0.0.1")
  ? "./data/"
  : "https://cdn.jsdelivr.net/gh/yuwen9709-cloud/my-tariff@main/data/";
const cache = {};
const FIELDS = {
  name:"业务名称", reportNo:"备案编号", codeType:"编码类型", feesStandard:"资费标准",
  feeUnit:"计费单位", minute:"语音时长", commonData:"通用流量", dataUnit:"流量单位",
  sms:"短信", orientTraffic:"定向流量", iptv:"IPTV", broadBand:"宽带",
  extraFees:"其他费用", serviceContent:"服务内容", useScope:"使用范围",
  validPeriod:"有效期", onlinePeriod:"上架时间", saleChnl:"销售渠道",
  onDate:"上架日期", offDate:"下架日期", unsubscribe:"退订方式",
  responsibility:"合约责任", otherNotes:"其他说明", firstLevelType:"一级类型", secondLevelType:"二级类型"
};
const LONG_KEYS = new Set(["serviceContent","responsibility","otherNotes","useScope"]);
let SECTIONS = [], LATEST = null, CURRENT = [], FILTERED = [];
let page = 1, pageSize = 20, sortKey = "default", sortDir = 1;
const $ = id => document.getElementById(id);
const esc = s => String(s==null?"":s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const fmt = n => Number(n||0).toLocaleString("zh-CN");

/* ---------- 数据加载 ---------- */
function loadJson(file, nocache) {
  if (!nocache && cache[file]) return Promise.resolve(cache[file]);
  const ctrl = new AbortController();
  const t = setTimeout(()=>ctrl.abort(), 60000);
  return fetch(DATA+file, {cache:"no-store", signal:ctrl.signal})
    .then(r=>{ if(!r.ok) throw new Error(file+" 读取失败(HTTP "+r.status+")"); return r.json(); })
    .then(j=>{ cache[file]=j; return j; })
    .catch(e=>{ if(e && e.name==="AbortError") throw new Error(file+" 加载超时(60秒)，国内访问 github.io 较慢，请把仓库数据改用 CDN 或换个网络重试"); throw e; })
    .finally(()=>clearTimeout(t));
}
function loadSection(sec) {
  return loadJson(sec==="quanguo"?"quanguo.json":sec+".json").then(d=>d.items||[]);
}

/* ---------- 深色模式 ---------- */
(function(){
  let dark=false; try{ dark=localStorage.getItem("trf_dark")==="1"; }catch(e){}
  function apply(d){ document.body.classList.toggle("dark",d); $("themeBtn").textContent=d?"浅色":"深色";
    try{localStorage.setItem("trf_dark",d?"1":"0");}catch(e){} }
  apply(dark);
  $("themeBtn").addEventListener("click",()=>apply(!document.body.classList.contains("dark")));
})();

/* ---------- Tab 切换 ---------- */
document.querySelectorAll(".tab").forEach(tab=>{
  tab.addEventListener("click",()=>{
    document.querySelectorAll(".tab").forEach(t=>t.classList.remove("active"));
    document.querySelectorAll(".view").forEach(v=>v.classList.remove("active"));
    tab.classList.add("active");
    $("view-"+tab.dataset.view).classList.add("active");
    if(tab.dataset.view==="charts") renderCharts();
  });
});

/* ---------- 初始化 ---------- */
loadJson("latest.json").then(d=>{
  LATEST=d; SECTIONS=d.sections||[];
  $("updateTime").textContent="更新 "+(d.updated||"—");
  const opts=SECTIONS.map(s=>`<option value="${esc(s.section)}">${esc(s.name)}</option>`).join("");
  $("fSection").innerHTML=opts; $("cSection").innerHTML=opts;
  // 默认选全网（若存在）
  const def=[...$("fSection").options].some(o=>o.value==="quanguo")?"quanguo":(SECTIONS[0]&&SECTIONS[0].section);
  if(def){ $("fSection").value=def; $("cSection").value=def; }
  renderOverview(d);
  loadSection(def).then(items=>{ CURRENT=items; applyFilter(); });
}).catch(e=>{
  $("updateTime").textContent="加载失败";
  document.querySelectorAll(".loading").forEach(el=>el.textContent="数据加载失败："+e.message);
});

/* ---------- 总览 ---------- */
function renderOverview(d){
  const provs=SECTIONS.filter(s=>s.section!=="quanguo");
  const gq=SECTIONS.find(s=>s.section==="quanguo");
  const provSum=provs.reduce((a,s)=>a+(s.total||0),0);
  const allSum=SECTIONS.reduce((a,s)=>a+(s.total||0),0);
  $("stQuanguo").textContent=fmt(gq?gq.total:0);
  $("stProvSum").textContent=fmt(provSum);
  $("stOnsale").textContent=fmt(gq?(gq.onsale!=null?gq.onsale:gq.total):0);
  $("stTotalAll").textContent=fmt(allSum);
  $("provinceCount").textContent="共 "+provs.length+" 个板块";
  // 省份排行
  const sorted=[...provs].sort((a,b)=>(b.total||0)-(a.total||0));
  $("provinceGrid").innerHTML=sorted.map(s=>
    `<div class="prov-cell" data-sec="${esc(s.section)}"><span class="pn">${esc(s.name)}</span><span class="pc">${fmt(s.total)}</span></div>`
  ).join("")||'<div class="empty">暂无数据</div>';
  document.querySelectorAll(".prov-cell").forEach(c=>c.addEventListener("click",()=>{
    const sec=c.dataset.sec;
    document.querySelector('.tab[data-view="browse"]').click();
    $("fSection").value=sec; loadSection(sec).then(items=>{CURRENT=items;applyFilter();});
  }));
  // 默认环形图用全网
  const def=gq||SECTIONS[0];
  if(def) loadSection(def.section).then(items=>renderDonut(items));
}
function renderDonut(items){
  const cnt={}; items.forEach(it=>{const k=it.firstLevel||"其他";cnt[k]=(cnt[k]||0)+1;});
  const colors=["var(--c1)","var(--c2)","var(--c3)","var(--c4)","var(--c5)","var(--c6)"];
  const entries=Object.entries(cnt).sort((a,b)=>b[1]-a[1]);
  const total=items.length||1;
  let acc=0; const stops=entries.map((e,i)=>{
    const from=acc/total*360; acc+=e[1]; const to=acc/total*360;
    return `${colors[i%colors.length]} ${from}deg ${to}deg`;
  });
  $("distDonut").style.background=`conic-gradient(${stops.join(",")})`;
  $("distTotal").textContent=fmt(items.length);
  $("distLegend").innerHTML=entries.map((e,i)=>
    `<div class="legend-row"><span class="legend-dot" style="background:${colors[i%colors.length]}"></span>`+
    `<span class="legend-name">${esc(e[0])}</span><span class="legend-num">${fmt(e[1])}</span>`+
    `<span class="legend-pct">${(e[1]/total*100).toFixed(1)}%</span></div>`
  ).join("");
}

/* ---------- 检索筛选 ---------- */
function getFeeNum(it){
  const d=it.detail||{};
  const raw=d.feesStandard||it.fee||"0";
  const n=parseFloat(String(raw).replace(/[^\d.]/g,""))||0;
  return n;
}
function syncLevel2(){
  const l1=$("fLevel1").value;
  const set=new Set();
  CURRENT.forEach(it=>{ if(!l1||(it.firstLevel||"其他")===l1) (it.secondLevel||"")&&set.add(it.secondLevel); });
  const cur=$("fLevel2").value;
  $("fLevel2").innerHTML='<option value="">全部</option>'+[...set].sort().map(v=>`<option value="${esc(v)}">${esc(v)}</option>`).join("");
  if(set.has(cur)) $("fLevel2").value=cur;
}
function applyFilter(){
  const sec=$("fSection").value;
  const secObj=SECTIONS.find(s=>s.section===sec);
  $("dataAge").textContent=secObj&&secObj.updated?("快照 "+secObj.updated):"";
  // 一级分类选项
  const l1set=new Set(CURRENT.map(it=>it.firstLevel||"其他"));
  const cur1=$("fLevel1").value;
  $("fLevel1").innerHTML='<option value="">全部</option>'+[...l1set].sort().map(v=>`<option value="${esc(v)}">${esc(v)}</option>`).join("");
  if(l1set.has(cur1)) $("fLevel1").value=cur1;
  syncLevel2();

  const kw=$("fSearch").value.trim().toLowerCase();
  const l1=$("fLevel1").value, l2=$("fLevel2").value, price=$("fPrice").value;
  const salesOnly=$("fSalesOnly").checked;
  FILTERED=CURRENT.filter(it=>{
    if(kw){ const d=it.detail||{}; const hay=(it.title+" "+(d.name||"")+" "+(d.serviceContent||"")).toLowerCase();
      if(!hay.includes(kw)) return false; }
    if(l1&&(it.firstLevel||"其他")!==l1) return false;
    if(l2&&(it.secondLevel||"")!==l2) return false;
    const fee=getFeeNum(it);
    if(price==="0"&&fee!==0) return false;
    if(price==="1-30"&&!(fee>0&&fee<=30)) return false;
    if(price==="30-100"&&!(fee>30&&fee<=100)) return false;
    if(price==="100-200"&&!(fee>100&&fee<=200)) return false;
    if(price==="200+"&&!(fee>200)) return false;
    if(salesOnly&&it.firstLevel==="停售套餐") return false;
    return true;
  });
  // 排序
  if(sortKey==="price") FILTERED.sort((a,b)=>sortDir*(getFeeNum(a)-getFeeNum(b)));
  else if(sortKey==="title") FILTERED.sort((a,b)=>sortDir*String(a.title||"").localeCompare(String(b.title||""),"zh"));
  page=1;
  renderList();
}
function renderList(){
  $("resultCount").textContent=`共 ${fmt(FILTERED.length)} 条`;
  const pages=Math.max(1,Math.ceil(FILTERED.length/pageSize));
  const start=(page-1)*pageSize, slice=FILTERED.slice(start,start+pageSize);
  $("cardList").innerHTML=slice.map((it,idx)=>{
    const d=it.detail||{};
    const fee=d.feesStandard||it.fee||"—";
    const desc=[d.commonData&&("流量 "+d.commonData+d.dataUnit), d.minute&&("语音 "+d.minute),
      d.broadBand&&("宽带 "+d.broadBand), d.validPeriod&&("有效期 "+d.validPeriod)]
      .filter(Boolean).join(" · ");
    const off=it.firstLevel==="停售套餐";
    return `<div class="tariff-card" data-idx="${start+idx}">
      <div class="tc-head"><div class="tc-title">${esc(it.title||d.name||"未命名")}</div><div class="tc-fee">${esc(fee)}${fee&&fee!=="0"?"元":""}</div></div>
      <div class="tc-tags"><span class="tag l1">${esc(it.firstLevel||"其他")}</span>`+
      (it.secondLevel?`<span class="tag">${esc(it.secondLevel)}</span>`:"")+
      (off?`<span class="tag off">已停售</span>`:"")+`</div>`+
      (desc?`<div class="tc-desc">${esc(desc)}</div>`:"")+`</div>`;
  }).join("")||'<div class="empty">没有匹配的资费，试试调整筛选条件</div>';
  document.querySelectorAll(".tariff-card").forEach(c=>c.addEventListener("click",()=>openModal(FILTERED[+c.dataset.idx])));
  // 分页
  let ph=`<button ${page<=1?"disabled":""} data-p="prev">上一页</button>`;
  const win=2, from=Math.max(1,page-win), to=Math.min(pages,page+win);
  if(from>1) ph+=`<button data-p="1">1</button><span class="page-info">…</span>`;
  for(let i=from;i<=to;i++) ph+=`<button class="${i===page?"active":""}" data-p="${i}">${i}</button>`;
  if(to<pages) ph+=`<span class="page-info">…</span><button data-p="${pages}">${pages}</button>`;
  ph+=`<button ${page>=pages?"disabled":""} data-p="next">下一页</button><span class="page-info">${page}/${pages}</span>`;
  $("pager").innerHTML=ph;
  document.querySelectorAll(".pager button:not(:disabled)").forEach(b=>b.addEventListener("click",()=>{
    const p=b.dataset.p; page=p==="prev"?page-1:p==="next"?page+1:+p; renderList();
    document.querySelector("#view-browse").scrollIntoView({behavior:"smooth"});
  }));
}

/* ---------- 事件绑定 ---------- */
$("fSection").addEventListener("change",e=>{ loadSection(e.target.value).then(items=>{CURRENT=items;applyFilter();}); });
["fSearch","fLevel1","fLevel2","fPrice","fSalesOnly"].forEach(id=>{
  $(id).addEventListener(id==="fSearch"?"input":"change",applyFilter);
});
document.querySelectorAll(".sort-btn").forEach(b=>b.addEventListener("click",()=>{
  const s=b.dataset.sort;
  if(s==="dir"){ sortDir*=-1; }
  else { sortKey=s; document.querySelectorAll(".sort-btn[data-sort]").forEach(x=>{if(x.dataset.sort!=="dir")x.classList.remove("active");}); b.classList.add("active"); }
  applyFilter();
}));
$("resetBtn").addEventListener("click",()=>{
  $("fSearch").value=""; $("fLevel1").value=""; $("fLevel2").value=""; $("fPrice").value="";
  $("fSalesOnly").checked=false; sortKey="default"; sortDir=1;
  document.querySelectorAll(".sort-btn").forEach(x=>x.classList.toggle("active",x.dataset.sort==="default"));
  applyFilter();
});
$("refreshBtn").addEventListener("click",()=>{
  const b=$("refreshBtn"); b.textContent="刷新中…"; b.disabled=true;
  // 清空全部缓存，强制重新拉取所有数据文件
  Object.keys(cache).forEach(k=>delete cache[k]);
  loadJson("latest.json",true).then(d=>{
    LATEST=d; SECTIONS=d.sections||[]; $("updateTime").textContent="更新 "+(d.updated||"—");
    renderOverview(d);
    return loadSection($("fSection").value||"quanguo");
  }).then(items=>{CURRENT=items;applyFilter();renderCharts();})
    .catch(e=>alert("刷新失败："+e.message+"\n\n请检查 data 文件夹里的 JSON 文件是否都上传成功、文件名是否正确。"))
    .finally(()=>{b.textContent="↻ 刷新";b.disabled=false;});
});

/* ---------- 可视化 ---------- */
function renderCharts(){
  const sec=$("cSection").value;
  $("chartScopeName").textContent=(SECTIONS.find(s=>s.section===sec)||{}).name||sec;
  loadSection(sec).then(items=>{
    // 一级分类横向条
    const l1={}; items.forEach(it=>{const k=it.firstLevel||"其他";l1[k]=(l1[k]||0)+1;});
    renderHBar("chartLevel1",l1,6);
    // 价格区间
    const bands={"0元":0,"1-30":0,"30-100":0,"100-200":0,"200-500":0,"500+":0};
    items.forEach(it=>{const f=getFeeNum(it);
      if(f===0)bands["0元"]++; else if(f<=30)bands["1-30"]++; else if(f<=100)bands["30-100"]++;
      else if(f<=200)bands["100-200"]++; else if(f<=500)bands["200-500"]++; else bands["500+"]++; });
    renderVBar("chartPrice",bands);
    // 二级分类 top15
    const l2={}; items.forEach(it=>{const k=it.secondLevel||"未分类";l2[k]=(l2[k]||0)+1;});
    const top=Object.entries(l2).sort((a,b)=>b[1]-a[1]).slice(0,15);
    renderHBar("chartLevel2",Object.fromEntries(top),6);
  });
}
function renderHBar(id,obj,colors){
  const max=Math.max(1,...Object.values(obj));
  const cs=["var(--c1)","var(--c2)","var(--c3)","var(--c4)","var(--c5)","var(--c6)"];
  $(id).innerHTML=Object.entries(obj).sort((a,b)=>b[1]-a[1]).map((e,i)=>
    `<div class="hbar-row"><span title="${esc(e[0])}">${esc(e[0])}</span>`+
    `<div class="hbar-track"><div class="hbar-fill" style="width:${e[1]/max*100}%;background:${cs[i%colors]}"></div></div>`+
    `<span class="hbar-num">${fmt(e[1])}</span></div>`).join("")||'<div class="empty">无数据</div>';
}
function renderVBar(id,obj){
  const max=Math.max(1,...Object.values(obj));
  $(id).innerHTML=Object.entries(obj).map(e=>
    `<div class="vbar-col"><span class="vbar-val">${fmt(e[1])}</span>`+
    `<div class="vbar-bar" style="height:${e[1]/max*100}%"></div>`+
    `<span class="vbar-lb">${esc(e[0])}</span></div>`).join("");
}
$("cSection").addEventListener("change",renderCharts);

/* ---------- 详情弹窗 ---------- */
function openModal(it){
  if(!it) return;
  const d=it.detail||{};
  $("modalTitle").textContent=it.title||d.name||"资费详情";
  const pairs=[];
  pairs.push(["业务名称",it.title||d.name||"—"]);
  pairs.push(["一级分类",it.firstLevel||"—"]);
  pairs.push(["二级分类",it.secondLevel||"—"]);
  Object.keys(FIELDS).forEach(k=>{
    if(k==="name"||k==="firstLevelType"||k==="secondLevelType") return;
    const v=d[k]; if(v==null||v===""||v==="0") return;
    pairs.push([FIELDS[k],v]);
  });
  $("modalBody").innerHTML='<div class="detail-grid">'+pairs.map(p=>{
    const long=LONG_KEYS[p[0]]||String(p[1]).length>60;
    return `<div class="detail-item ${long?"full":""}"><div class="detail-key">${esc(p[0])}</div>`+
      `<div class="detail-val ${long?"long":""}">${esc(p[1])}</div></div>`;
  }).join("")+"</div>";
  $("modalMask").classList.add("show");
}
$("modalClose").addEventListener("click",()=>$("modalMask").classList.remove("show"));
$("modalMask").addEventListener("click",e=>{ if(e.target===$("modalMask")) $("modalMask").classList.remove("show"); });
document.addEventListener("keydown",e=>{ if(e.key==="Escape") $("modalMask").classList.remove("show"); });
