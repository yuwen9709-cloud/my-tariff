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

function $(id){ return document.getElementById(id); }
function fmt(n){ return (n==null?0:Number(n)).toLocaleString("zh-CN"); }
function esc(s){ return String(s==null?"":s).replace(/[&<>"]/g,function(c){
  return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]; }); }
/* 数据层时间统一按 UTC 字符串存放（含排序、未读、30 天过滤），仅显示层换算为北京时间。
   用 Date.UTC 构造，结果与访问者本机时区无关。 */
function bjTime(s){
  if(!s) return "—";
  var m=/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s));
  if(!m) return String(s);
  var d=new Date(Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5],+(m[6]||0)));
  d.setTime(d.getTime()+8*3600*1000);
  function p(n){ return (n<10?"0":"")+n; }
  return d.getUTCFullYear()+"-"+p(d.getUTCMonth()+1)+"-"+p(d.getUTCDate())+
         " "+p(d.getUTCHours())+":"+p(d.getUTCMinutes())+(m[6]?":"+p(d.getUTCSeconds()):"");
}

/* ---------- 收藏（localStorage，仅本地） ----------
   只存 id -> {t:收藏时间, n:标题, f:资费}；标题/资费仅用于业务下架后仍能显示名称，
   业务状态一律以 jiangxi.json 最新数据为准，不缓存整条记录。 */
var FAV_KEY="tf_favorites";
function favLoad(){
  try{
    var o=JSON.parse(localStorage.getItem(FAV_KEY)||"{}");
    return (o&&typeof o==="object"&&!Array.isArray(o))?o:{};
  }catch(e){ return {}; }
}
function favSave(o){
  try{ localStorage.setItem(FAV_KEY,JSON.stringify(o)); return true; }
  catch(e){ toast("浏览器禁止保存收藏","err"); return false; }
}
function favHas(id){ return Object.prototype.hasOwnProperty.call(favLoad(),String(id)); }
function toggleFav(id){
  id=String(id);
  var o=favLoad(), on=false;
  if(o[id]) delete o[id];
  else{
    var it=ALL.find(function(a){return String(a.id)===id;});
    o[id]={t:Date.now(), n:it?(it.title||""):"", f:it?(it.fee||""):""};
    on=true;
  }
  favSave(o);
  return on;
}
// 变动历史里出现过的 id（六类明细，历史保留 30 天）
function favChangedMap(){
  var m={};
  (HISTORY||[]).forEach(function(r){
    ALL_KINDS.forEach(function(k){
      (r[k]||[]).forEach(function(x){ if(x&&x.id) m[String(x.id)]=1; });
    });
  });
  return m;
}
function updateFavTab(){
  var n=Object.keys(favLoad()).length, em=$("favTabCount");
  if(!em) return;
  em.textContent=fmt(n);
  em.hidden=!n;
}
// 全量同步页面上的星标 / 详情按钮（列表、收藏页、弹窗可能同时存在）
function syncAllFav(){
  var favs=favLoad();
  Array.prototype.forEach.call(document.querySelectorAll(".fav-btn,.fav-action"),function(b){
    var on=Object.prototype.hasOwnProperty.call(favs,String(b.getAttribute("data-fav")));
    var act=b.classList.contains("fav-action");
    b.classList.toggle("on",on);
    b.textContent=act?(on?"★ 已收藏":"☆ 收藏"):(on?"★":"☆");
    if(!act) b.title=on?"取消收藏":"收藏";
  });
}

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
    $("updateTime").textContent="数据更新 "+bjTime(l.updated);
    renderStats(l);
    return loadJson("jiangxi.json");
  }).then(function(d){
    ALL=d.items||[];
    initFilters();
    applyFilter();
    renderChange();
    updateFavTab();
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
  // 模糊 / 精确 文字切换
  Array.prototype.forEach.call(document.querySelectorAll("#segMode .tm-item"),function(b){
    b.addEventListener("click",function(){ setSearchMode(b.getAttribute("data-mode")); });
  });
  syncModeUI(); // 恢复上次的搜索模式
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
    setSearchMode("fuzzy"); // 重置搜索模式为模糊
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

/* ---------- 搜索模式：模糊 / 精确 ---------- */
var SEARCH_MODE="fuzzy"; // fuzzy | exact，从 localStorage 恢复
function setSearchMode(mode){
  SEARCH_MODE=mode;
  try{ localStorage.setItem("tf_search_mode",mode); }catch(e){}
  syncModeUI();
  PAGE=1; applyFilter();
}
function syncModeUI(){
  try{ SEARCH_MODE=localStorage.getItem("tf_search_mode")||"fuzzy"; }catch(e){}
  var btns=document.querySelectorAll("#segMode .tm-item");
  Array.prototype.forEach.call(btns,function(b){
    b.classList.toggle("active",b.getAttribute("data-mode")===SEARCH_MODE);
  });
  $("toolGroup").classList.toggle("is-exact",SEARCH_MODE==="exact");
}

// 精确模式：按空格把查询切成多个词，每个词都必须在内容里出现（AND），全部命中才算。
// 普通词用子串匹配（不误伤「5G宽视界」这类中文/数字相邻）；「数字+元」金额词额外做左边界判断，
// 避免搜「0元」命中「10元/20元/100元」：金额词前紧跟数字或小数点时视为更长金额的一部分，不算命中。
function parseExactQuery(kw){
  // 兼容中英文空格、多个空格；过滤空词
  return kw.split(/[\s\u3000]+/).filter(function(w){return w;});
}
// 金额词：形如 0元 / 10元 / 0.5元
var MONEY_WORD_RE=/^\d+(?:\.\d+)?元$/;
// 金额词命中：找出所有出现位置，只要有一个位置左侧不是数字/小数点即算命中
function matchMoneyWord(hay,w){
  var pos=hay.indexOf(w);
  while(pos>=0){
    if(pos===0 || !/[\d.]/.test(hay.charAt(pos-1))) return true;
    pos=hay.indexOf(w,pos+1);
  }
  return false;
}
function matchExactOne(words,x,nameOnly){
  if(!words.length) return true;
  var hay=nameOnly ? (x.title||"") : ((x.title||"")+" "+JSON.stringify(x.detail||{}));
  hay=String(hay).toLowerCase();
  for(var i=0;i<words.length;i++){
    var w=words[i];
    var ok=MONEY_WORD_RE.test(w) ? matchMoneyWord(hay,w) : (hay.indexOf(w)>=0);
    if(!ok) return false;
  }
  return true;
}

function applyFilter(){
  var kw=($("fSearch").value||"").trim().toLowerCase();
  var zero=$("fZero").checked;
  var nameOnly=$("fNameOnly").checked;
  var hideStopped=$("fHideStopped").checked;
  var l1=$("fLevel1").value, l2=$("fLevel2").value;
  var sort=$("fSort").value;
  var eq=SEARCH_MODE==="exact" ? parseExactQuery(kw) : null; // 精确模式下预解析查询

  VIEW=ALL.filter(function(x){
    if(kw){
      if(SEARCH_MODE==="exact"){
        // 精确模式：金额比 feeNum，其余词按完整词匹配
        if(!matchExactOne(eq,x,nameOnly)) return false;
      }else{
        // 模糊模式：子串匹配，标题 + 详情全文（或仅标题）
        var hay = nameOnly ? (x.title||"") : ((x.title||"")+" "+JSON.stringify(x.detail||{}));
        if(hay.toLowerCase().indexOf(kw)<0) return false;
      }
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
  grid.innerHTML=slice.map(function(x){ return tariffRowHtml(x); }).join("");
  bindRowEvents(grid);
}

// 三段式行统一生成：列表页直接调用，收藏页通过 o 传入额外胶囊/日期/灰态
function tariffRowHtml(x,o){
  o=o||{};
  var isZero=x.feeNum===0;
  var feeTxt=(x.fee&&String(x.fee).trim())?x.fee:(isZero?"0元":"—");
  var nameTags="";
  if(isNew(x.firstSeen)) nameTags+='<span class="tag new">NEW</span>';
  if(isZero) nameTags+='<span class="tag zero">0元</span>';
  var d=x.detail||{};
  var scope=String(d.useScope||"").replace(/\s+/g," ").trim();
  // 摘要服务内容：跟在胶囊后面的一行描述
  var svc=String(d.serviceContent||"").replace(/\s+/g," ").trim();
  // 方案A：一二级分类合并为一个胶囊，中间「·」分隔
  var cat="";
  if(x.firstLevel && x.secondLevel) cat=x.firstLevel+" · "+x.secondLevel;
  else cat=x.firstLevel||x.secondLevel||"";
  // 属性胶囊：分类（合并） + 流量/语音/短信；数值为 0 的不显示
  var pills=o.extraPills||"";
  if(cat) pills+='<span class="pill l1">'+esc(cat)+'</span>';
  if(d.commonData && !isZeroVal(d.commonData)) pills+='<span class="pill attr">流量 '+esc(String(d.commonData).trim()+(d.dataUnit||""))+'</span>';
  if(d.minute && !isZeroVal(d.minute)) pills+='<span class="pill attr">语音 '+esc(d.minute)+'</span>';
  if(d.sms && !isZeroVal(d.sms)) pills+='<span class="pill attr">短信 '+esc(d.sms)+'</span>';
  var head=(nameTags||"")+esc(x.title||"未命名业务");
  var fav=favHas(x.id);
  return '<div class="tariff-row'+(o.dim?" is-off":"")+'" data-id="'+esc(x.id)+'">'+
    '<div class="tr-head">'+
      '<div class="tr-head-title">'+head+'</div>'+
      '<div class="tr-head-right"><span class="tr-fee'+(isZero?" zero":"")+'">'+esc(feeTxt)+'</span>'+
      '<button class="fav-btn'+(fav?" on":"")+'" data-fav="'+esc(x.id)+'" title="'+(fav?"取消收藏":"收藏")+'">'+(fav?"★":"☆")+'</button>'+
      '<span class="tr-go">›</span></div>'+
    '</div>'+
    '<div class="tr-body">'+
      '<div class="tr-body-main">'+
        '<div class="tr-pills">'+(pills||'<span class="pill">基础业务</span>')+'</div>'+
        (svc?'<span class="tr-desc" title="'+esc(svc)+'">'+esc(svc)+'</span>':'')+
      '</div>'+
      '<div class="tr-date">'+(o.dateLabel||("上架 "+(x.firstSeen||"—")))+'</div>'+
    '</div>'+
    (scope?'<div class="tr-foot" title="'+esc(scope)+'"><span class="foot-label">使用范围</span>'+esc(scope)+'</div>':'')+
    '</div>';
}
// 行点击开详情；星标点击只切收藏，必须阻止冒泡
function bindRowEvents(grid){
  Array.prototype.forEach.call(grid.querySelectorAll(".tariff-row"),function(el){
    el.addEventListener("click",function(){ openModal(el.getAttribute("data-id")); });
  });
  Array.prototype.forEach.call(grid.querySelectorAll(".fav-btn"),function(b){
    b.addEventListener("click",function(e){
      e.stopPropagation(); e.preventDefault();
      var id=b.getAttribute("data-fav");
      var on=toggleFav(id);
      syncAllFav(); updateFavTab();
      if(!$("viewFav").hidden) renderFavView();
      toast(on?"已加入收藏":"已取消收藏","ok",1800);
    });
  });
}

/* ---------- 详情弹窗 ---------- */
var FIELD_LABELS={
  name:"业务名称",reportNo:"备案编号",codeType:"业务类型",feesStandard:"资费标准",
  feeUnit:"计费单位",minute:"语音",commonData:"流量",dataUnit:"流量单位",sms:"短信",
  orientTraffic:"定向流量",iptv:"IPTV",broadBand:"宽带",extraFees:"其他费用",
  serviceContent:"服务内容",useScope:"使用范围",validPeriod:"有效期",onlinePeriod:"办理期限",
  saleChnl:"销售渠道",onDate:"上架日期",offDate:"下架日期",unsubscribe:"退订方式",
  responsibility:"合约责任",otherNotes:"其他说明"
};
// 这些字段顶部胶囊已有，或只是无意义数字代码，详情里不再重复展示
var SKIP_FIELDS=["name","firstLevelType","secondLevelType"];
// 数值字段 + 其单位字段合并显示：主字段有值（非0）才显示，单位并入主字段后单位字段本身跳过
// 方案B：数值为 0 时整项隐藏
var MERGE_UNITS={feesStandard:"feeUnit", commonData:"dataUnit"};
var UNIT_FIELDS=["feeUnit","dataUnit"]; // 单位字段已被并入，不再单独显示
// 长文本字段：用小标签 + 段落的紧凑排版；其余作为关键参数放一行
var LONG_FIELDS=["serviceContent","useScope","validPeriod","onlinePeriod",
                 "responsibility","otherNotes","unsubscribe","saleChnl"];
// 判断是否为「空/无意义」值：空串、0、无、-、无限制 等
function isEmptyDetail(v){
  if(v==null) return true;
  var s=String(v).trim();
  if(!s) return true;
  if(/^(0|0\.0*|无|无限制|-|——?|不限|暂无|N\/A|null)$/i.test(s)) return true;
  return false;
}
function openModal(id){
  var x=ALL.find(function(a){return String(a.id)===String(id);});
  if(!x){ toast("该业务已从最新数据中移除，仅保留收藏记录","err"); return; }
  $("modalTitle").textContent=x.title||"业务详情";
  var fav=favHas(id);
  $("modalMeta").innerHTML='<span class="tag">'+(x.firstLevel||"—")+'</span>'+
    (x.secondLevel?'<span class="tag">'+esc(x.secondLevel)+'</span>':'')+
    '<span class="tag l1">'+(x.fee&&String(x.fee).trim()?esc(x.fee):"—")+'</span>'+
    '<button class="fav-action'+(fav?" on":"")+'" data-fav="'+esc(id)+'">'+(fav?"★ 已收藏":"☆ 收藏")+'</button>';
  var d=x.detail||{}, quick=[], longs=[];
  Object.keys(FIELD_LABELS).forEach(function(k){
    if(SKIP_FIELDS.indexOf(k)>=0) return;   // 跳过标题/分类代码等重复字段
    if(UNIT_FIELDS.indexOf(k)>=0) return;   // 单位字段已并入主字段，不单独显示
    var raw=d[k];
    if(isEmptyDetail(raw)) return;          // 隐藏 0/无 值字段（方案B：0 值整项隐藏）
    var val=String(raw).replace(/\s+/g," ").trim();
    // 合并单位：主字段有值时，把对应单位拼在数值后面
    if(MERGE_UNITS[k]){
      var unit=d[MERGE_UNITS[k]];
      if(unit && String(unit).trim() && !isEmptyDetail(unit)){
        val=val+" "+String(unit).replace(/\s+/g," ").trim();
      }
    }
    if(LONG_FIELDS.indexOf(k)>=0) longs.push({k:k,val:val});
    else quick.push({k:k,val:val});
  });
  var html="";
  // 关键参数：一行多个，紧凑排列
  if(quick.length){
    html+='<div class="dm-quick">'+quick.map(function(o){
      return '<span class="dm-q">'+esc(FIELD_LABELS[o.k])+'<b>'+esc(o.val)+'</b></span>';
    }).join("")+'</div>';
  }
  // 长文本：小标签 + 段落
  longs.forEach(function(o){
    html+='<div class="dm-sec"><span class="dm-lb">'+esc(FIELD_LABELS[o.k])+'</span>'+
          '<div class="dm-txt">'+esc(o.val)+'</div></div>';
  });
  if(!html) html='<div style="color:var(--txt-dim)">暂无详情信息</div>';
  // 底部：上架时间 + 提示
  html+='<div class="dm-foot"><span>上架 '+(x.firstSeen||"—")+' · 首次发现</span><span>点按空白处关闭</span></div>';
  $("modalBody").innerHTML=html;
  $("modalMask").hidden=false;
}

/* ---------- 我的收藏视图 ---------- */
function favDateLabel(t){
  var d=new Date(t);
  if(isNaN(d)) return "收藏 —";
  function p(n){ return (n<10?"0":"")+n; }
  return "收藏 "+p(d.getMonth()+1)+"-"+p(d.getDate());
}
function renderFavView(){
  var grid=$("favGrid"), favs=favLoad(), ids=Object.keys(favs);
  var sort=$("favSort").value||"time";
  var byId={};
  ALL.forEach(function(x){ byId[String(x.id)]=x; });
  var chg=favChangedMap();
  var items=ids.map(function(id){
    var meta=favs[id]||{}, x=byId[id], missing=!x;
    if(!x) x={id:id,title:meta.n||"已下架业务",fee:meta.f||"",feeNum:null,
              firstSeen:"",firstLevel:"",secondLevel:"",detail:{}};
    return {x:x,meta:meta,missing:missing};
  });
  items.sort(function(a,b){
    if(sort==="title") return (a.x.title||"").localeCompare(b.x.title||"","zh-CN");
    if(sort==="feeAsc") return (a.x.feeNum==null?1e9:a.x.feeNum)-(b.x.feeNum==null?1e9:b.x.feeNum);
    if(sort==="feeDesc") return (b.x.feeNum==null?-1:b.x.feeNum)-(a.x.feeNum==null?-1:a.x.feeNum);
    return (b.meta.t||0)-(a.meta.t||0);
  });
  $("favCount").textContent="共 "+fmt(items.length)+" 个业务"+(sort==="time"?" · 按收藏时间排序":"");
  var chgCount=items.filter(function(o){ return chg[String(o.x.id)]; }).length;
  var alert=$("favAlert");
  if(chgCount){ alert.hidden=false; alert.textContent="★ 你收藏的 "+chgCount+" 个业务近 30 天有变动"; }
  else alert.hidden=true;
  if(!items.length){
    grid.innerHTML='<div class="fav-empty"><div class="fe-ico">☆</div><b>还没有收藏任何业务</b>'+
      '<p>在资费列表或业务详情里点击 ☆，就能把常看的业务收进这里</p>'+
      '<button type="button" id="favGoList">去逛资费列表</button></div>';
    $("favGoList").addEventListener("click",function(){
      var t=document.querySelector('#viewTabs .vt-item[data-view="list"]');
      if(t) t.click();
    });
    return;
  }
  grid.innerHTML=items.map(function(o){
    var x=o.x, id=String(x.id), extra="", dim=false;
    if(chg[id]) extra+='<span class="pill chg">近期有变动</span>';
    if(o.missing){ extra+='<span class="pill off">已下架</span>'; dim=true; }
    else if((x.firstLevel||"").indexOf("停售")>=0){ extra+='<span class="pill off">已停售</span>'; dim=true; }
    return tariffRowHtml(x,{extraPills:extra,dim:dim,dateLabel:favDateLabel(o.meta.t)});
  }).join("");
  bindRowEvents(grid);
}

/* ---------- 变动横幅：按「上次查看时间」聚合未读变动（停售类已合并进单横幅） ---------- */
var SEEN_KEY="tf_changes_seen";
function seenTime(){ try{ return localStorage.getItem(SEEN_KEY)||""; }catch(e){ return ""; } }
function markSeen(t){ try{ localStorage.setItem(SEEN_KEY,t||new Date().toISOString()); }catch(e){} }

// 单横幅涵盖全部六类；停售两类不再独立弹窗，用统一已读时间
var ALL_KINDS=["added","removed","changed","modified","toStop","fromStop"];
function hasAny(r){ var s=r.summary||{}; return ALL_KINDS.some(function(k){ return (s[k]||0)>0; }); }

var HISTORY=[];   // 完整变动历史（供「变动记录」页使用，不做未读过滤）

/* 停售/恢复优先：出现在 toStop/fromStop 的业务，其余类别一律忽略。
   兼容脚本修复前写下的历史脏数据；同步修正 summary，保证概览数字与明细条数一致。
   ids 可由 sanitizeHistory 跨记录传入，实现全局去重（与横幅 aggregate 同规则）。 */
function dedupeStopRec(rec, ids){
  var stopIds=ids||{};
  if(!ids) (rec.toStop||[]).concat(rec.fromStop||[]).forEach(function(x){ if(x&&x.id) stopIds[x.id]=1; });
  if(!Object.keys(stopIds).length) return rec;
  var drop=function(arr){ return (arr||[]).filter(function(x){ return !(x&&stopIds[x.id]); }); };
  var c=drop(rec.changed), m=drop(rec.modified);
  var dc=(rec.changed||[]).length-c.length, dm=(rec.modified||[]).length-m.length;
  if(!dc&&!dm) return rec;
  var s={}; Object.keys(rec.summary||{}).forEach(function(k){ s[k]=rec.summary[k]; });
  s.changed=Math.max(0,(s.changed||0)-dc);
  s.modified=Math.max(0,(s.modified||0)-dm);
  return {updated:rec.updated,from:rec.from,summary:s,
          added:rec.added||[],removed:rec.removed||[],changed:c,modified:m,
          toStop:rec.toStop||[],fromStop:rec.fromStop||[]};
}
function sanitizeHistory(hist){
  hist=hist||[];
  var ids={};
  hist.forEach(function(r){
    (r.toStop||[]).concat(r.fromStop||[]).forEach(function(x){ if(x&&x.id) ids[x.id]=1; });
  });
  return hist.map(function(r){ return dedupeStopRec(r, ids); });
}

function renderChange(){
  // 优先读变动历史；历史文件不存在时回退到本次 changes.json（兼容旧数据）
  loadJson("changes_history.json").then(function(hist){
    if(Array.isArray(hist) && hist.length){
      hist=sanitizeHistory(hist);
      HISTORY=hist;
      renderFromHistory(hist);
    } else {
      HISTORY=[];
      renderFromSingle(cache["changes.json"]);
    }
    renderChangesPage();
    updateFavTab();
    if(!$("viewFav").hidden) renderFavView();
  }).catch(function(){
    renderFromSingle(cache["changes.json"]); renderChangesPage();
    updateFavTab();
    if(!$("viewFav").hidden) renderFavView();
  });
}

// 按 seen 时间与判定条件聚合待提醒记录；首次访问取最近一条「符合条件」的记录
function pendingRecords(hist, seen, hasFn){
  return seen
    ? hist.filter(function(r){ return (r.updated||"")>seen && hasFn(r); })
    : hist.filter(hasFn).slice(0,1);
}
// 把多条记录按 KINDS 聚合计数 + 明细（按 id 去重、限量）
function aggregate(histRecords, KINDS){
  // 停售/恢复优先：跨记录收集这些 id，其余类别里出现同一业务一律忽略
  var stopIds={}, seq=0;
  histRecords.forEach(function(r){
    (r.toStop||[]).concat(r.fromStop||[]).forEach(function(it){ if(it&&it.id) stopIds[it.id]=1; });
  });
  var agg={}, lists={};
  KINDS.forEach(function(k){ agg[k]=0; lists[k]=[]; });
  histRecords.forEach(function(r){
    KINDS.forEach(function(k){
      (r[k]||[]).forEach(function(it){
        if((k==="changed"||k==="modified") && it && stopIds[it.id]) return;
        lists[k].push(it);
      });
    });
  });
  KINDS.forEach(function(k){
    var m={}; lists[k].forEach(function(it){ m[(it&&it.id)?it.id:("_n"+(++seq))]=it; });
    lists[k]=Object.keys(m).map(function(id){return m[id];}).slice(0,500);
    agg[k]=lists[k].length;   // 按去重后明细计数，与下方渲染条数严格一致
  });
  return {agg:agg,lists:lists};
}

function renderFromHistory(hist){
  var latest=hist[0].updated||"";
  // 单一横幅：停售两类与普通变动一起聚合、共用未读时间
  var p=pendingRecords(hist, seenTime(), hasAny);
  var a=aggregate(p, ALL_KINDS);
  showBanner(a.agg, a.lists, latest, p.length, hist.length);
}

function renderFromSingle(d){
  if(!d){ loadJson("changes.json").then(renderFromSingle).catch(function(){}); return; }
  d=dedupeStopRec(d);   // 回退到单条 changes.json 时同样做停售优先去重（幂等）
  var s=d.summary||{};
  showBanner(s,{added:d.added||[],removed:d.removed||[],changed:d.changed||[],
                modified:d.modified||[],toStop:d.toStop||[],fromStop:d.fromStop||[]},
             d.updated||"",1,1);
}

function showBanner(s,lists,latest,count,total){
  var chg=(s.changed||0)+(s.modified||0); // 改价 + 描述变更 合并为「变更」
  var toStop=s.toStop||0, fromStop=s.fromStop||0;
  var n=(s.added||0)+(s.removed||0)+chg+toStop+fromStop;  // 只有停售变动也会弹
  if(!n){ $("changeBanner").hidden=true; return; }
  $("changeBanner").hidden=false;
  $("bannerFrom").textContent="最近 "+count+" 次抓取 · 共 "+total+" 次记录";
  // 胶囊与明细列：只显示本次有变动（>0）的类别，0 项不占位
  var bs=[];
  if(s.added>0)   bs.push('<span class="bs-item bs-add">+'+fmt(s.added)+' 新增</span>');
  if(chg>0)       bs.push('<span class="bs-item bs-change">±'+fmt(chg)+' 变更</span>');
  if(s.removed>0) bs.push('<span class="bs-item bs-remove">−'+fmt(s.removed)+' 下架</span>');
  if(toStop>0)    bs.push('<span class="bs-item bs-in">⛔'+fmt(toStop)+' 业务停售</span>');
  if(fromStop>0)  bs.push('<span class="bs-item bs-out">✅'+fmt(fromStop)+' 恢复订购</span>');
  $("bannerSummary").innerHTML=bs.join("");
  var colCounts={added:s.added||0,changed:chg,removed:s.removed||0,toStop:toStop,fromStop:fromStop};
  Array.prototype.forEach.call($("bannerBody").querySelectorAll(".change-col"),function(col){
    col.hidden=!(colCounts[col.getAttribute("data-kind")]>0);
  });
  $("cntAdd").textContent=fmt(s.added);
  $("cntChange").textContent=fmt(chg);
  $("cntRemove").textContent=fmt(s.removed);
  $("cntToStop").textContent=fmt(toStop);
  $("cntFromStop").textContent=fmt(fromStop);
  fillChangeList("listAdd",lists.added||[],function(x){return '<b>'+esc(x.title)+'</b><span>'+esc(x.fee||"")+'</span>';});
  // 变更列：价格变更 + 描述变更，按 id 合并展示
  var chgItems=(lists.changed||[]).map(function(x){return {id:x.id,title:x.title,type:"fee",x:x};})
    .concat((lists.modified||[]).map(function(x){return {id:x.id,title:x.title,type:"desc",x:x};}));
  fillChangeList("listChange",chgItems,function(o){
    if(o.type==="fee"){
      return '<b>'+esc(o.title)+'</b><span><span class="fee-old">'+esc(o.x.oldFee)+'</span> → <span class="fee-new">'+esc(o.x.newFee)+'</span></span>';
    }
    var x=o.x, fields=(x.fields||[]);
    var rows=fields.map(function(f){
      return '<tr><td class="ct-k">'+esc(f)+'</td>'+
             '<td class="ct-old">'+esc((x.old||{})[f]||"—")+'</td>'+
             '<td class="ct-new">'+esc((x.new||{})[f]||"—")+'</td></tr>';
    }).join("") || '<tr><td class="ct-k" colspan="3">（无字段详情）</td></tr>';
    // 资费信息条 + 三列表格作为数据载体放进 template，点击整行时弹出详情弹窗
    return {cls:"desc-one",html:
      '<div class="cm-head"><b>'+esc(o.title)+'</b>'+
        // 单项变更直接显示字段名，多项才显示数量
        '<span class="cm-sum">'+(fields.length===1?esc(fields[0]):fields.length+' 项变更')+'</span>'+
        '<em class="cm-fee"></em></div>'+
      '<template class="cd-tpl">'+
        '<div class="cd-price"><span>资费</span><b>'+esc(x.fee||"—")+'</b></div>'+
        '<table class="cm-table"><thead><tr>'+
        '<th>字段</th><th>变更前</th><th>变更后</th></tr></thead>'+
      '<tbody>'+rows+'</tbody></table></template>'};
  });
  fillChangeList("listRemove",lists.removed||[],function(x){return '<b>'+esc(x.title)+'</b><span>'+esc(x.fee||"")+'</span>';});
  // 停售两类：区域本身已表明分类变化，只静态展示「套餐名 + 资费」，不再展开
  function catRow(x){ return '<b>'+esc(x.title)+'</b><span>'+esc(x.fee||"")+'</span>'; }
  fillChangeList("listToStop",lists.toStop||[],catRow);
  fillChangeList("listFromStop",lists.fromStop||[],catRow);
  // 记住本次横幅对应的最新时间，供「知道了」标记已读
  $("changeBanner").setAttribute("data-latest",latest);
}

function ackChanges(){
  markSeen($("changeBanner").getAttribute("data-latest")||"");
  $("changeBanner").hidden=true;
  toast("已标记已读，有新变动会再提醒","ok");
}
function fillChangeList(id,arr,fn,liCls){
  var el=$(id);
  // fn 可返回字符串，或 {cls, html} 以便逐条指定 li 的 class（横幅变更列混排价格/描述两类）
  el.innerHTML=arr.length?arr.map(function(x){
    var r=fn(x), obj=(r&&typeof r==="object"&&"html" in r)?r:null;
    var cls=obj?(obj.cls||""):(liCls||"");
    return '<li'+(cls?' class="'+cls+'"':'')+'>'+(obj?r.html:r)+'</li>';
  }).join(""):"<li style='color:var(--txt-mute)'>无</li>";
}

/* ---------- 变动记录页：展示近 30 天完整历史（不做未读过滤） ---------- */
var CP_KIND="all";        // 当前类型筛选
var CP_QUERY="";          // 当前套餐名搜索
var CP_META={
  toStop:{label:"业务停售",cls:"stop"},
  fromStop:{label:"恢复订购",cls:"resume"},
  added:{label:"新增",cls:"add"},
  removed:{label:"下架",cls:"remove"},
  changed:{label:"改价",cls:"change"},
  modified:{label:"描述变更",cls:"change"}
};
function cpKindsOf(filter){
  if(filter==="all") return ["toStop","fromStop","added","removed","changed","modified"];
  if(filter==="changed") return ["changed","modified"];  // 改价/描述合并筛选
  return [filter];
}
function renderChangesPage(){
  // 概览：聚合全部历史
  var total={}; ["toStop","fromStop","added","removed","changed","modified"].forEach(function(k){total[k]=0;});
  HISTORY.forEach(function(r){ var s=r.summary||{}; Object.keys(total).forEach(function(k){ total[k]+=(s[k]||0); }); });
  var ov=document.createDocumentFragment();
  [
    ["toStop","业务停售"],["fromStop","恢复订购"],["added","新增"],
    ["removed","下架"],["changed","改价/描述"]
  ].forEach(function(p){
    var d=document.createElement("div");
    d.className="cp-ov "+(CP_META[p[0]]?CP_META[p[0]].cls:"");
    var n=p[0]==="changed" ? total.changed+total.modified : total[p[0]];
    d.innerHTML='<div class="cp-ov-n">'+fmt(n)+'</div><div class="cp-ov-l">'+p[1]+'</div>';
    ov.appendChild(d);
  });
  $("cpOverview").innerHTML=""; $("cpOverview").appendChild(ov);
  $("cpUpdated").textContent = HISTORY.length ? ("最近更新 "+bjTime(HISTORY[0].updated)) : "暂无记录";
  renderCpTimeline();
}
var CP_PAGE_SIZE=30;   // 每组默认展示条数，其余折叠
function renderCpTimeline(){
  var box=$("cpTimeline");
  var kinds=cpKindsOf(CP_KIND);
  var q=CP_QUERY.toLowerCase();
  var html="";
  HISTORY.forEach(function(rec){
    var groups="";
    kinds.forEach(function(k){
      var arr=(rec[k]||[]).filter(function(x){ return !q || String(x.title||"").toLowerCase().indexOf(q)>=0; });
      if(!arr.length) return;
      var meta=CP_META[k];
      // 描述变更：收起态一行摘要，点击整行展开「字段/变更前/变更后」三列表格
      function rowHtml(x){
        if(k==="modified"){
          var fs=x.fields||[], ov=x.old||{}, nv=x.new||{};
          var rows=fs.map(function(f){
            return '<tr><td class="ct-k">'+esc(f)+'</td>'+
                   '<td class="ct-old">'+esc(ov[f]||"—")+'</td>'+
                   '<td class="ct-new">'+esc(nv[f]||"—")+'</td></tr>';
          }).join("") || '<tr><td class="ct-k" colspan="3">（无字段详情）</td></tr>';
          // 收起态一行摘要；点击展开为「字段 / 变更前 / 变更后」三列表格
          return '<li class="cp-mod">'+
                 '<div class="cm-head"><b class="cm-name">'+esc(x.title)+'</b>'+
                   '<span class="cm-sum">'+fs.length+' 项变更</span>'+
                   '<em class="cm-fee">'+esc(x.fee||"")+'</em></div>'+
                 '<table class="cm-table"><thead><tr>'+
                   '<th>字段</th><th>变更前</th><th>变更后</th></tr></thead>'+
                 '<tbody>'+rows+'</tbody></table></li>';
        }
        var right="", fee="";
        if(k==="toStop"||k==="fromStop"){ right=esc(x.oldCat||"—")+' → '+esc(x.newCat||"—"); fee=esc(x.fee||""); }
        else if(k==="changed"){ right=esc(x.oldFee||"—")+' → '+esc(x.newFee||"—"); }  // 改价：价格变化即资费，不再重复
        else { fee=esc(x.fee||""); }   // 新增/下架：仅末尾显示一次资费
        return '<li><b>'+esc(x.title)+'</b><span class="cp-row-r">'+right+'</span><em>'+fee+'</em></li>';
      }
      var headHtml=arr.slice(0,CP_PAGE_SIZE).map(rowHtml).join("");
      var restHtml="", moreHtml="";
      if(arr.length>CP_PAGE_SIZE){
        restHtml='<ul class="cp-rest" hidden>'+arr.slice(CP_PAGE_SIZE).map(rowHtml).join("")+'</ul>';
        moreHtml='<button type="button" class="cp-more" data-total="'+arr.length+'">展开全部 '+arr.length+' 条 ▾</button>';
      }
      groups+='<div class="cp-group"><div class="cp-g-head"><span class="cp-tag '+meta.cls+'">'+meta.label+'</span><span>'+arr.length+' 条</span></div>'+
              '<ul>'+headHtml+'</ul>'+restHtml+moreHtml+'</div>';
    });
    if(groups) html+='<div class="cp-day"><div class="cp-day-h"><span>'+esc(bjTime(rec.updated))+'</span></div>'+groups+'</div>';
  });
  box.innerHTML = html || '<div class="cp-empty">没有匹配的变动记录</div>';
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
  $("cfgToken").value=c.token;
  $("settingsMask").hidden=false;
}

/* ---------- 真刷新：触发 Actions + 轮询等待 ---------- */
function triggerFetch(){
  var c=loadCfg();
  if(!c.token){ toast("请先在 ⚙ 设置里填写 GitHub Token","err"); openSettings(); return; }
  var b=$("refreshBtn"); b.disabled=true; b.classList.add("is-busy"); $("liveDot").classList.add("busy");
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
    b.disabled=false; b.classList.remove("is-busy");
    $("liveDot").classList.remove("busy");
    $("refreshBtn .btn-label") && ($("refreshBtn .btn-label").textContent="刷新数据");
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
        Promise.all([loadJson("jiangxi.json",true),loadJson("changes.json",true),loadJson("changes_history.json",true)]).then(function(res){
          ALL=res[0].items||[]; LATEST=l; cache["changes.json"]=res[1]; cache["changes_history.json"]=res[2];
          $("updateTime").textContent="数据更新 "+bjTime(l.updated);
          renderStats(l); applyFilter(); renderChange(); resetBtn(btn);
          updateFavTab(); if(!$("viewFav").hidden) renderFavView();
          var s=(l.changes)||{};
          toast("✓ 抓取完成！新增 "+fmt(s.added)+" / 改价 "+fmt(s.changed)+" / 下架 "+fmt(s.removed)+
                " / 业务停售 "+fmt(s.toStop||0)+" / 恢复订购 "+fmt(s.fromStop||0),"ok",6000);
        }).catch(function(){ resetBtn(btn); });
      } else {
        if(ticks%2===0) toast("抓取中… 已等待 "+mins+" 分钟","wait",INTERVAL-1000);
      }
    }).catch(function(){ /* 网络抖动，继续轮询 */ });
  }, INTERVAL);
}
function resetBtn(btn){
  btn.disabled=false; btn.classList.remove("is-busy");
  $("liveDot").classList.remove("busy");
  var lb=$("refreshBtn .btn-label"); if(lb) lb.textContent="刷新数据";
}

/* 变更详情弹窗：资费信息条 + 三列表格；桌面贴点击条目弹出，窄屏回退居中；点空白处关闭 */
var CD_ANCHOR_BREAKPOINT=760;   // ≤ 此宽度回退居中（与 style.css 媒体查询断点一致）
var cdAnchor=null;
function centerChangeDetail(){
  var card=$("cdCard");
  card.classList.add("cd-centered");            // 交回 CSS 的 flex 居中
  card.style.left=""; card.style.top="";
}
function placeChangeDetail(anchor){
  var card=$("cdCard");
  if(!anchor || window.innerWidth<=CD_ANCHOR_BREAKPOINT){ centerChangeDetail(); return; }
  var r=anchor.getBoundingClientRect();
  var cw=card.offsetWidth, ch=card.offsetHeight;
  var vw=window.innerWidth, vh=window.innerHeight;
  // 四个方向的可放置性：某轴两侧都放不下时，钳制会盖住点击条目，直接回退居中更合理
  var fitR=r.left+cw<=vw-8, fitL=r.right-cw>=8;
  var fitB=r.bottom+8+ch<=vh-8, fitA=r.top-8-ch>=8;
  if(!(fitR||fitL) || !(fitB||fitA)){ centerChangeDetail(); return; }
  card.classList.remove("cd-centered");
  var left=r.left, top=r.bottom+8;
  if(!fitR) left=r.right-cw;                    // 右侧放不下 → 右对齐翻转
  if(!fitB) top=r.top-ch-8;                    // 下方放不下 → 翻到上方
  left=Math.max(8,Math.min(left,vw-cw-8));
  top=Math.max(8,Math.min(top,vh-ch-8));
  card.style.left=left+"px"; card.style.top=top+"px";
}
function openChangeDetail(html,anchor){
  var m=$("cdMask"); if(!m) return;
  $("cdCard").innerHTML=html;
  m.hidden=false;
  document.body.style.overflow="hidden";
  cdAnchor=anchor||null;
  placeChangeDetail(cdAnchor);
}
function closeChangeDetail(){
  var m=$("cdMask"); if(!m) return;
  m.hidden=true;
  $("cdCard").innerHTML="";
  $("cdCard").style.left=""; $("cdCard").style.top="";
  $("cdCard").classList.remove("cd-centered");
  cdAnchor=null;
  document.body.style.overflow="";
}
$("cdMask").addEventListener("click",function(e){
  if(e.target===$("cdMask")) closeChangeDetail();   // 只点空白处关闭，点表格内部不关
});
window.addEventListener("resize",function(){
  if(!$("cdMask").hidden && cdAnchor) placeChangeDetail(cdAnchor);
});

/* ---------- 事件绑定 ---------- */
$("bannerAck").addEventListener("click",function(e){ e.stopPropagation(); ackChanges(); });
$("bannerHead").addEventListener("click",function(){
  var body=$("bannerBody");
  body.hidden=!body.hidden;
  $("bannerToggle").classList.toggle("open",!body.hidden);
});

/* 详情展开：横幅变更条目弹窗 + 变动记录页描述变更条目点击展开（无悬停气泡） */
(function(){
  // 横幅：变更对比条目 —— 点击整行弹出「资费 + 三列表格」的详情弹窗（贴点击处）
  var banner=$("changeBanner");
  if(banner){
    banner.addEventListener("click",function(e){
      var t=e.target;
      var dl=t.closest?t.closest(".desc-one"):null;
      if(dl){
        var tpl=dl.querySelector(".cd-tpl");
        if(tpl) openChangeDetail(tpl.innerHTML,dl);
        e.stopPropagation();
      }
    });
  }
  // 变动记录页：描述变更条目 —— 点击整行 toggle .open（详情由 CSS 控制展开为完整多行）
  var cp=$("cpTimeline");
  if(cp){
    cp.addEventListener("click",function(e){
      if(e.target.closest&&e.target.closest(".cp-more")) return; // 展开全部按钮不处理
      var li=e.target.closest?e.target.closest(".cp-mod"):null;
      if(!li) return;
      li.classList.toggle("open");
    });
  }
})();

/* 变动记录页：每组「展开全部 N 条」按钮 */
$("cpTimeline").addEventListener("click",function(e){
  var btn=e.target.closest?e.target.closest(".cp-more"):null;
  if(!btn) return;
  var grp=btn.parentNode;
  var rest=grp.querySelector(".cp-rest");
  if(!rest) return;
  var opening=rest.hidden;
  rest.hidden=!opening;
  btn.textContent = opening ? "收起 ▴" : ("展开全部 "+btn.getAttribute("data-total")+" 条 ▾");
});

// 视图切换
(function(){
  var tabs=document.querySelectorAll("#viewTabs .vt-item");
  Array.prototype.forEach.call(tabs,function(btn){
    btn.addEventListener("click",function(){
      Array.prototype.forEach.call(tabs,function(b){ b.classList.remove("active"); });
      btn.classList.add("active");
      var v=btn.getAttribute("data-view");
      $("viewList").hidden=(v!=="list");
      $("viewChanges").hidden=(v!=="changes");
      $("viewFav").hidden=(v!=="fav");
      if(v==="fav") renderFavView();
    });
  });
})();
// 收藏页：排序、清空（二次点击确认）、详情页收藏按钮
$("favSort").addEventListener("change",renderFavView);
var favClearArmed=false, favClearTimer=null;
$("favClear").addEventListener("click",function(){
  var b=this;
  var reset=function(){ favClearArmed=false; b.textContent="清空"; b.classList.remove("armed"); };
  if(!favClearArmed){
    favClearArmed=true; b.textContent="再点一次确认"; b.classList.add("armed");
    clearTimeout(favClearTimer);
    favClearTimer=setTimeout(reset,3000);
    return;
  }
  clearTimeout(favClearTimer); reset();
  favSave({}); syncAllFav(); updateFavTab(); renderFavView();
  toast("已清空收藏","ok");
});
$("modalMeta").addEventListener("click",function(e){
  var b=e.target.closest?e.target.closest(".fav-action"):null;
  if(!b) return;
  var id=b.getAttribute("data-fav"), on=toggleFav(id);
  syncAllFav(); updateFavTab();
  if(!$("viewFav").hidden) renderFavView();
  toast(on?"已加入收藏":"已取消收藏","ok",1800);
});
// 变动记录页：类型筛选
(function(){
  var btns=document.querySelectorAll("#cpFilters .cpf");
  Array.prototype.forEach.call(btns,function(b){
    b.addEventListener("click",function(){
      Array.prototype.forEach.call(btns,function(x){ x.classList.remove("active"); });
      b.classList.add("active");
      CP_KIND=b.getAttribute("data-kind")||"all";
      renderCpTimeline();
    });
  });
})();
// 变动记录页：套餐名搜索
$("cpSearch").addEventListener("input",function(){
  CP_QUERY=(this.value||"").trim();
  renderCpTimeline();
});
$("refreshBtn").addEventListener("click",triggerFetch);
$("settingsBtn").addEventListener("click",openSettings);
$("settingsClose").addEventListener("click",function(){$("settingsMask").hidden=true;});
$("settingsSave").addEventListener("click",function(){
  try{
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
