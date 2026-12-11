/* ============ 江西联通资费观测站 · 交互逻辑（零依赖） ============ */
(function(){
"use strict";

// 数据源策略：优先 GitHub Pages 原站（pages build 后实时生效，?t= 绕缓存有效），
// CDN 作为兜底（原站慢/失败时自动切换）。
// 关键：jsDelivr 多节点缓存不同步，同一个 URL 可能返回新旧混杂的数据，
//       会导致「data 更新了但页面显示旧时间」，因此原站优先。
var IS_LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
function sources(){
  if(IS_LOCAL) return ["./data/"];
  var c = loadCfg();
  var owner = c.owner||"yuwen9709-cloud", repo = c.repo||"my-tariff";
  return [
    "https://"+owner+".github.io/"+repo+"/data/",                       // 原站：实时
    "https://cdn.jsdelivr.net/gh/"+owner+"/"+repo+"@main/data/"          // CDN：兜底
  ];
}

var ALL = [];        // 当前板块全部条目
var VIEW = [];       // 筛选排序后的条目
var PAGE = 1, PAGE_SIZE = 24;
var LATEST = null;
var cache = {};
var VIEW_MODE = localStorage.getItem("tariff_view") || "list"; // list | card

function $(id){ return document.getElementById(id); }
function fmt(n){ return (n==null?0:Number(n)).toLocaleString("zh-CN"); }
function esc(s){ return String(s==null?"":s).replace(/[&<>"]/g,function(c){
  return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]; }); }

var toastTimer=null;
function toast(msg,type,ms){
  var t=$("toastBox"); t.className="show "+(type||""); t.textContent=msg;
  clearTimeout(toastTimer); toastTimer=setTimeout(function(){ t.className=""; }, ms||3200);
}

function loadJson(file, noCache){
  if(cache[file] && !noCache) return Promise.resolve(cache[file]);
  var bust = noCache ? ("?t="+Date.now()) : "";
  var srcs = sources();
  return trySources(file, bust, srcs, 0, null);
}
// 依次尝试数据源：原站成功就用原站；失败/超时才回退 CDN
function trySources(file, bust, srcs, idx, lastErr){
  if(idx>=srcs.length) return Promise.reject(lastErr||new Error(file+" 读取失败"));
  var ctrl=new AbortController();
  var timer=setTimeout(function(){ctrl.abort();}, 60000);
  var url = srcs[idx] + file + bust;
  return fetch(url,{cache:"no-store",signal:ctrl.signal})
    .then(function(r){ if(!r.ok) throw new Error("HTTP "+r.status); return r.json(); })
    .then(function(j){ cache[file]=j; return j; })
    .catch(function(e){
      if(idx<srcs.length-1) console.warn("[数据源] "+srcs[idx]+" 失败("+e.message+")，切换备用源");
      return trySources(file, bust, srcs, idx+1, e);
    })
    .finally(function(){ clearTimeout(timer); });
}

/* ---------- 首屏加载 ---------- */
function boot(){
  loadJson("latest.json",true).then(function(l){
    LATEST=l;
    $("updateTime").textContent="更新 "+(l.updated||"—");
    renderStats(l);
    return loadJson("jiangxi.json");
  }).then(function(d){
    ALL=d.items||[];
    initFilters();
    applyFilter();
    renderChange();
  }).catch(function(e){
    $("loadingBox").innerHTML='<div style="color:var(--red)">数据加载失败：'+esc(e.message)+
      '<br><small style="color:var(--txt-mute)">请确认 data 文件夹已上传，或稍后重试</small></div>';
    toast("数据加载失败："+e.message,"err",5000);
  });
}

function renderStats(l){
  $("stTotal").textContent=fmt(l.total);
  $("stOnsale").textContent=fmt(l.onsale);
  $("stZero").textContent=fmt(l.zero);
  // 最近上架：取 latest 里可选字段，没有则显示"实时"
  $("stRecent").textContent=l.recentDate||"实时";
}

/* ---------- 筛选器初始化 ---------- */
function initFilters(){
  var l1set={},l2set={};
  ALL.forEach(function(x){
    if(x.firstLevel) l1set[x.firstLevel]=1;
    if(x.secondLevel) l2set[x.secondLevel]=1;
  });
  fillSelect("fLevel1",Object.keys(l1set).sort());
  fillSelect("fLevel2",Object.keys(l2set).sort());

  $("fSearch").addEventListener("input",function(){PAGE=1;applyFilter();});
  $("fZero").addEventListener("change",function(){PAGE=1;applyFilter();});
  $("fNameOnly").addEventListener("change",function(){PAGE=1;applyFilter();});
  $("fHideStopped").addEventListener("change",function(){PAGE=1;applyFilter();});
  $("fLevel1").addEventListener("change",function(){PAGE=1;applyFilter();});
  $("fLevel2").addEventListener("change",function(){PAGE=1;applyFilter();});
  $("fSort").addEventListener("change",function(){PAGE=1;applyFilter();});
  $("clearSearch").addEventListener("click",function(){
    $("fSearch").value="";PAGE=1;applyFilter();
  });
  $("resetBtn").addEventListener("click",function(){
    $("fSearch").value="";$("fZero").checked=false;
    $("fNameOnly").checked=false;$("fHideStopped").checked=false;
    $("fLevel1").value="";$("fLevel2").value="";$("fSort").value="recent";
    PAGE=1;applyFilter();
  });
  function gotoPage(p){
    if(p<1||p>Math.ceil(VIEW.length/PAGE_SIZE)) return;
    PAGE=p; renderCards();
    // 翻页后滚到卡片区顶部，避免停留在上一页底部看不到新内容
    var grid=$("cardGrid");
    if(grid && grid.scrollIntoView) grid.scrollIntoView({behavior:"smooth",block:"start"});
  }
  $("prevPage").addEventListener("click",function(){gotoPage(PAGE-1);});
  $("nextPage").addEventListener("click",function(){gotoPage(PAGE+1);});
  $("prevPageBottom").addEventListener("click",function(){gotoPage(PAGE-1);});
  $("nextPageBottom").addEventListener("click",function(){gotoPage(PAGE+1);});
  // 视图切换
  $("viewCard").addEventListener("click",function(){setViewMode("card");});
  $("viewList").addEventListener("click",function(){setViewMode("list");});
  applyViewMode();
}
function setViewMode(mode){
  VIEW_MODE=mode;
  localStorage.setItem("tariff_view",mode);
  applyViewMode();
  renderCards();
}
function applyViewMode(){
  var isList=VIEW_MODE==="list";
  $("viewList").classList.toggle("active",isList);
  $("viewCard").classList.toggle("active",!isList);
  $("cardGrid").classList.toggle("list-mode",isList);
  $("listHead").hidden=true; // 三段式卡片自带分段，无需顶部表头
}
function fillSelect(id,arr){
  var sel=$(id), keep=sel.value;
  arr.forEach(function(v){
    var o=document.createElement("option");o.value=v;o.textContent=v;sel.appendChild(o);
  });
  sel.value=keep;
}

/* ---------- 筛选 + 排序 ---------- */
var NEW_DAYS=7; // 7 天内首次发现标记为 NEW
function isNew(fs){
  if(!fs) return false;
  var d=new Date(fs+"T00:00:00"); if(isNaN(d)) return false;
  return (Date.now()-d.getTime())/86400000 <= NEW_DAYS;
}
function applyFilter(){
  var kw=($("fSearch").value||"").trim().toLowerCase();
  var zero=$("fZero").checked;
  var nameOnly=$("fNameOnly").checked;
  var hideStopped=$("fHideStopped").checked;
  var l1=$("fLevel1").value, l2=$("fLevel2").value;
  var sort=$("fSort").value;

  VIEW=ALL.filter(function(x){
    if(kw){
      // 只搜套餐名：仅匹配 title；否则标题 + 详情全文都搜
      var hay = nameOnly ? (x.title||"") : ((x.title||"")+" "+JSON.stringify(x.detail||{}));
      if(hay.toLowerCase().indexOf(kw)<0) return false;
    }
    if(zero && !(x.feeNum===0)) return false;
    if(hideStopped && (x.firstLevel||"").indexOf("停售")>=0) return false;
    if(l1 && x.firstLevel!==l1) return false;
    if(l2 && x.secondLevel!==l2) return false;
    return true;
  });

  VIEW.sort(function(a,b){
    if(sort==="feeAsc") return (a.feeNum==null?1e9:a.feeNum)-(b.feeNum==null?1e9:b.feeNum);
    if(sort==="feeDesc") return (b.feeNum==null?-1:b.feeNum)-(a.feeNum==null?-1:a.feeNum);
    if(sort==="title") return (a.title||"").localeCompare(b.title||"","zh-CN");
    // recent：首次发现日期倒序，日期相同按 id 稳定
    var af=a.firstSeen||"", bf=b.firstSeen||"";
    if(af!==bf) return af<bf?1:-1;
    return String(a.id).localeCompare(String(b.id));
  });

  renderCards();
}

/* ---------- 卡片列表 ---------- */
// 判断属性是否为空值（0 / 0GB / 0MB / 0条 等），这类胶囊不展示
function isZeroVal(v){
  if(v==null) return true;
  var s=String(v).trim();
  if(!s) return true;
  return /^0(?:\.0+)?\s*[A-Za-z\u4e00-\u9fa5]*$/.test(s);
}
function summaryOf(x, withValid){
  var d=x.detail||{}, parts=[];
  if(d.commonData) parts.push("流量 "+d.commonData+(d.dataUnit||""));
  if(d.minute) parts.push("语音 "+d.minute);
  if(withValid!==false && d.validPeriod) parts.push("有效期 "+d.validPeriod);
  if(d.serviceContent) parts.push(String(d.serviceContent).replace(/\s+/g," ").slice(0,40));
  return parts.join(" · ");
}
function renderCards(){
  var total=VIEW.length, pages=Math.max(1,Math.ceil(total/PAGE_SIZE));
  if(PAGE>pages) PAGE=pages;
  $("resultCount").textContent="共 "+fmt(total)+" 条资费";
  $("pageInfo").textContent=PAGE+" / "+pages;
  $("prevPage").disabled=(PAGE<=1);
  $("nextPage").disabled=(PAGE>=pages);
  // 底部翻页同步（多页时才显示）
  $("pageInfoBottom").textContent=PAGE+" / "+pages;
  $("prevPageBottom").disabled=(PAGE<=1);
  $("nextPageBottom").disabled=(PAGE>=pages);
  $("bottomPager").hidden=(total<=PAGE_SIZE);

  var grid=$("cardGrid");
  if(!total){ grid.innerHTML='<div class="empty glass">没有符合条件的资费，试试调整筛选条件</div>'; return; }
  var start=(PAGE-1)*PAGE_SIZE, slice=VIEW.slice(start,start+PAGE_SIZE);
  var isList=VIEW_MODE==="list";
  grid.innerHTML=slice.map(function(x){
    var isZero=x.feeNum===0;
    var feeTxt=(x.fee&&String(x.fee).trim())?x.fee:(isZero?"0元":"—");
    var nameTags="",catTags="";
    if(isNew(x.firstSeen)) nameTags+='<span class="tag new">NEW</span>';
    if(isZero) nameTags+='<span class="tag zero">0元</span>';
    if(x.firstLevel) catTags+='<span class="tag l1">'+esc(x.firstLevel)+'</span>';
    if(x.secondLevel) catTags+='<span class="tag">'+esc(x.secondLevel)+'</span>';
    if(isList){
      var d=x.detail||{};
      var scope=String(d.useScope||"").replace(/\s+/g," ").trim();
      // 摘要服务内容：方案B 中跟在胶囊后面的一行描述
      var svc=String(d.serviceContent||"").replace(/\s+/g," ").trim();
      // 属性胶囊：分类 + 流量/语音/短信；数值为 0 的不显示
      var pills="";
      if(x.firstLevel) pills+='<span class="pill l1">'+esc(x.firstLevel)+'</span>';
      if(x.secondLevel) pills+='<span class="pill">'+esc(x.secondLevel)+'</span>';
      if(d.commonData && !isZeroVal(d.commonData)) pills+='<span class="pill attr">流量 '+esc(String(d.commonData).trim()+(d.dataUnit||""))+'</span>';
      if(d.minute && !isZeroVal(d.minute)) pills+='<span class="pill attr">语音 '+esc(d.minute)+'</span>';
      if(d.sms && !isZeroVal(d.sms)) pills+='<span class="pill attr">短信 '+esc(d.sms)+'</span>';
      var head=(nameTags||"")+esc(x.title||"未命名业务");
      return '<div class="tariff-row" data-id="'+esc(x.id)+'">'+
        '<div class="tr-head">'+
          '<div class="tr-head-title">'+head+'</div>'+
          '<div class="tr-head-right"><span class="tr-fee'+(isZero?" zero":"")+'">'+esc(feeTxt)+'</span>'+
          '<span class="tr-go">›</span></div>'+
        '</div>'+
        '<div class="tr-body">'+
          '<div class="tr-body-main">'+
            '<div class="tr-pills">'+(pills||'<span class="pill">基础业务</span>')+'</div>'+
            (svc?'<span class="tr-desc" title="'+esc(svc)+'">'+esc(svc)+'</span>':'')+
          '</div>'+
          '<div class="tr-date">上架 '+(x.firstSeen||"—")+'</div>'+
        '</div>'+
        (scope?'<div class="tr-foot" title="'+esc(scope)+'"><span class="foot-label">使用范围</span>'+esc(scope)+'</div>':'')+
        '</div>';
    }
    var tags=nameTags+catTags;
    return '<div class="tariff-card glass" data-id="'+esc(x.id)+'">'+
      '<div class="tc-top"><div class="tc-title">'+esc(x.title||"未命名业务")+'</div>'+
      '<div class="tc-fee'+(isZero?" zero":"")+'">'+esc(feeTxt)+'</div></div>'+
      (tags?'<div class="tc-tags">'+tags+'</div>':'')+
      '<div class="tc-summary">'+esc(summaryOf(x)||"点击查看详情")+'</div>'+
      '<div class="tc-foot"><span>上架 '+(x.firstSeen||"—")+'</span><span>查看详情 →</span></div>'+
      '</div>';
  }).join("");
  Array.prototype.forEach.call(grid.querySelectorAll(isList?".tariff-row":".tariff-card"),function(el){
    el.addEventListener("click",function(){ openModal(el.getAttribute("data-id")); });
  });
}

/* ---------- 详情弹窗 ---------- */
var FIELD_LABELS={
  name:"业务名称",reportNo:"备案编号",codeType:"业务类型",feesStandard:"资费标准",
  feeUnit:"计费单位",minute:"语音",commonData:"流量",dataUnit:"流量单位",sms:"短信",
  orientTraffic:"定向流量",iptv:"IPTV",broadBand:"宽带",extraFees:"其他费用",
  serviceContent:"服务内容",useScope:"使用范围",validPeriod:"有效期",onlinePeriod:"办理期限",
  saleChnl:"销售渠道",onDate:"上架日期",offDate:"下架日期",unsubscribe:"退订方式",
  responsibility:"合约责任",otherNotes:"其他说明",firstLevelType:"一级分类",secondLevelType:"二级分类"
};
function openModal(id){
  var x=ALL.find(function(a){return String(a.id)===String(id);}); if(!x) return;
  $("modalTitle").textContent=x.title||"业务详情";
  $("modalMeta").innerHTML='<span class="tag">'+(x.firstLevel||"—")+'</span>'+
    (x.secondLevel?'<span class="tag">'+esc(x.secondLevel)+'</span>':'')+
    '<span class="tag l1">'+(x.fee&&String(x.fee).trim()?esc(x.fee):"—")+'</span>';
  var d=x.detail||{}, html="";
  Object.keys(FIELD_LABELS).forEach(function(k){
    if(d[k]!=null && String(d[k]).trim()!==""){
      html+='<div class="detail-item"><div class="dk">'+FIELD_LABELS[k]+'</div>'+
            '<div class="dv">'+esc(d[k])+'</div></div>';
    }
  });
  if(!html) html='<div style="color:var(--txt-dim)">暂无详情信息</div>';
  $("modalBody").innerHTML=html;
  $("modalMask").hidden=false;
}

/* ---------- 变动横幅 ---------- */
function renderChange(){
  var d=cache["changes.json"];
  if(!d){ loadJson("changes.json").then(renderChange).catch(function(){}); return; }
  var s=d.summary||{};
  var n=(s.added||0)+(s.removed||0)+(s.changed||0);
  if(!n){ $("changeBanner").hidden=true; return; }
  $("changeBanner").hidden=false;
  $("bannerFrom").textContent="对比 "+(d.from||"上次抓取");
  $("bannerSummary").innerHTML=
    '<span class="bs-item bs-add">+'+fmt(s.added)+' 新增</span>'+
    '<span class="bs-item bs-change">±'+fmt(s.changed)+' 改价</span>'+
    '<span class="bs-item bs-remove">−'+fmt(s.removed)+' 下架</span>';
  $("cntAdd").textContent=fmt(s.added);
  $("cntChange").textContent=fmt(s.changed);
  $("cntRemove").textContent=fmt(s.removed);
  fillChangeList("listAdd",d.added||[],function(x){return '<b>'+esc(x.title)+'</b><span>'+esc(x.fee||"")+'</span>';});
  fillChangeList("listChange",d.changed||[],function(x){
    return '<b>'+esc(x.title)+'</b><span><span class="fee-old">'+esc(x.oldFee)+'</span> → <span class="fee-new">'+esc(x.newFee)+'</span></span>';
  });
  fillChangeList("listRemove",d.removed||[],function(x){return '<b>'+esc(x.title)+'</b><span>'+esc(x.fee||"")+'</span>';});
}
function fillChangeList(id,arr,fn){
  var el=$(id);
  el.innerHTML=arr.length?arr.map(function(x){return "<li>"+fn(x)+"</li>";}).join(""):"<li style='color:var(--txt-mute)'>无</li>";
}

/* ---------- 设置面板 ---------- */
function loadCfg(){
  try{
    return {
      owner:localStorage.getItem("tf_owner")||"yuwen9709-cloud",
      repo:localStorage.getItem("tf_repo")||"my-tariff",
      token:localStorage.getItem("tf_token")||""
    };
  }catch(e){ return {owner:"yuwen9709-cloud",repo:"my-tariff",token:""}; }
}
function openSettings(){
  var c=loadCfg();
  $("cfgOwner").value=c.owner; $("cfgRepo").value=c.repo; $("cfgToken").value=c.token;
  $("settingsMask").hidden=false;
}

/* ---------- 真刷新：触发 Actions + 轮询等待 ---------- */
function triggerFetch(){
  var c=loadCfg();
  if(!c.token){ toast("请先在 ⚙ 设置里填写 GitHub Token","err"); openSettings(); return; }
  var b=$("refreshBtn"); b.disabled=true; b.classList.add("loading");
  $("refreshBtn .btn-label") && ($("refreshBtn .btn-label").textContent="触发中…");
  toast("正在触发 GitHub 抓取任务…","wait");

  var url="https://api.github.com/repos/"+encodeURIComponent(c.owner)+"/"+encodeURIComponent(c.repo)+
          "/actions/workflows/fetch.yml/dispatches";
  fetch(url,{
    method:"POST",
    headers:{
      "Authorization":"token "+c.token,
      "Accept":"application/vnd.github+json",
      "Content-Type":"application/json"
    },
    body:JSON.stringify({ref:"main"})
  }).then(function(r){
    if(r.status===204||r.ok) return true;
    if(r.status===401) throw new Error("Token 无效或已过期");
    if(r.status===403) throw new Error("Token 权限不足（需 workflow/repo 权限）");
    if(r.status===404) throw new Error("仓库或 fetch.yml 不存在，请检查设置");
    return r.text().then(function(t){throw new Error("触发失败("+r.status+"): "+t.slice(0,80));});
  }).then(function(){
    toast("已触发抓取！GitHub 正在重新抓数据，约 3-5 分钟…","wait",6000);
    var before=(LATEST&&LATEST.updated)||"";
    pollForUpdate(before,b);
  }).catch(function(e){
    b.disabled=false; b.classList.remove("loading");
    $("refreshBtn .btn-label") && ($("refreshBtn .btn-label").textContent="抓取最新数据");
    toast("触发失败："+e.message,"err",6000);
  });
}

function pollForUpdate(before,btn){
  var start=Date.now(), MAX=15*60*1000, INTERVAL=15000, ticks=0;
  toast("等待抓取完成… 已等待 0 分钟（可继续使用页面）","wait",INTERVAL-1000);
  var timer=setInterval(function(){
    ticks++;
    var mins=Math.floor((Date.now()-start)/60000);
    if(Date.now()-start>MAX){
      clearInterval(timer); resetBtn(btn);
      toast("抓取仍在后台进行，请稍后点「检查更新」或手动刷新页面","err",6000);
      return;
    }
    loadJson("latest.json",true).then(function(l){
      if(l.updated && l.updated!==before){
        clearInterval(timer);
        // 抓取完成，重新加载数据
        Promise.all([loadJson("jiangxi.json",true),loadJson("changes.json",true)]).then(function(res){
          ALL=res[0].items||[]; LATEST=l; cache["changes.json"]=res[1];
          $("updateTime").textContent="更新 "+(l.updated||"—");
          renderStats(l); applyFilter(); renderChange(); resetBtn(btn);
          var s=(l.changes)||{};
          toast("✓ 抓取完成！新增 "+fmt(s.added)+" / 改价 "+fmt(s.changed)+" / 下架 "+fmt(s.removed),"ok",6000);
        }).catch(function(){ resetBtn(btn); });
      } else {
        if(ticks%2===0) toast("抓取中… 已等待 "+mins+" 分钟","wait",INTERVAL-1000);
      }
    }).catch(function(){ /* 网络抖动，继续轮询 */ });
  }, INTERVAL);
}
function resetBtn(btn){
  btn.disabled=false; btn.classList.remove("loading");
  var lb=$("refreshBtn .btn-label"); if(lb) lb.textContent="抓取最新数据";
}

/* ---------- 事件绑定 ---------- */
$("refreshBtn").addEventListener("click",triggerFetch);
$("settingsBtn").addEventListener("click",openSettings);
$("settingsClose").addEventListener("click",function(){$("settingsMask").hidden=true;});
$("settingsSave").addEventListener("click",function(){
  try{
    localStorage.setItem("tf_owner",$("cfgOwner").value.trim()||"yuwen9709-cloud");
    localStorage.setItem("tf_repo",$("cfgRepo").value.trim()||"my-tariff");
    localStorage.setItem("tf_token",$("cfgToken").value.trim());
    $("settingsMask").hidden=true;
    toast("设置已保存到本地","ok");
  }catch(e){ toast("浏览器禁止保存设置","err"); }
});
$("settingsClear").addEventListener("click",function(){
  $("cfgToken").value="";
  try{ localStorage.removeItem("tf_token"); }catch(e){}
  toast("Token 已清除","ok");
});
$("modalClose").addEventListener("click",function(){$("modalMask").hidden=true;});
$("modalMask").addEventListener("click",function(e){
  if(e.target===$("modalMask")) $("modalMask").hidden=true;
});
$("settingsMask").addEventListener("click",function(e){
  if(e.target===$("settingsMask")) $("settingsMask").hidden=true;
});
document.addEventListener("keydown",function(e){
  if(e.key==="Escape"){ $("modalMask").hidden=true; $("settingsMask").hidden=true; }
});

boot();
})();
