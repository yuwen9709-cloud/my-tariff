#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
江西联通资费「全量」抓取器（单省版 + 变动对比）

在原 unicom_full_fetch.py 的多维切分抓取基础上，针对江西单省站做了三件事：
  1. 只抓江西（自动从官方 indexData 取江西 provCode/cityCode）；
  2. 每条业务记录 firstSeen（首次发现日期）：沿用旧快照、新业务写当天，
     优先采用官网 onDate，作为「最新上架」排序依据；
  3. 抓取前后做 diff，生成 changes.json（新增/下架/改价/描述变更/移进停售/移出停售），
     供前端顶部横幅与变动记录页提示；停售以一级分类全等「停售套餐」判定，
     移进/移出停售单独成类且优先：命中迁移的业务不再计入改价与描述变更，
     避免同一业务既在「业务停售/恢复订购」又在「变更」区重复展示；
     描述变更比对：服务内容/使用范围/有效期/一二级分类/流量/语音/短信，
     归一化去空格标点后取字段级指纹，避免误报；
     并把每次变动追加到 changes_history.json（滚动保留近 30 天），
     供前端按「上次查看时间」聚合未读变动，避免被后续无变动抓取覆盖丢失。

输出文件（均在 --out-dir 下）：
  jiangxi.json    {"scope","items":[{id,title,fee,firstSeen,feeNum,
                   firstLevel,secondLevel,detail}],"timestamp"}
  changes.json    {"updated","from","summary":{added,removed,changed,modified,toStop,fromStop},
                   "added":[],"removed":[],"changed":[],"modified":[],
                   "toStop":[],"fromStop":[]}   —— 本次瞬时变动
  changes_history.json  [{"updated","summary",added/removed/changed/modified/toStop/fromStop:[...]}, ...] —— 近30天变动历史
  latest.json     {"scope","name","total","onsale","updated","changes",...}
  jiangxi_snapshot.json  内部快照（id -> {title,fee,firstSeen,fp,tx,stop,fl}），勿删
                  fp=字段级描述指纹，tx=原文裁剪片段（用于变更对比展示）
                  stop=是否停售套餐，fl=一级分类名（用于停售迁移判定与展示）

用法：
  python3 jiangxi_fetch.py --out-dir ./data --workers 3
  python3 jiangxi_fetch.py --out-dir ./data --no-detail   # 快速摸底

零第三方依赖，Python 3.8+ 标准库即可运行。
"""
import argparse
import hashlib
import http.cookiejar
import json
import os
import random
import re
import sys
import threading
import time
import unicodedata
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

BASE_API = "https://m.client.10010.com/servicequerybusiness/queryTariffNew/"
HDRS = {
    "User-Agent": ("Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) "
                   "AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.47"),
    "Referer": "http://img.client.10010.com/zifeizhuanquwt/index.html",
    "Accept": "application/json, text/plain, */*",
}
PAGE_SIZE = 500
PROV_NAME = "江西"
FALLBACK = ("075", "750", "2")  # provCode, cityCode, tariffAttributes
HISTORY_DAYS = 30          # 变动历史保留天数
HISTORY_MAX_RECORDS = 120  # 变动历史最多条数（防止文件过大）
HISTORY_DETAIL_LIMIT = 100000  # 每条历史里各类变动明细上限：设得足够大=全量保留，保证明细条数与 summary 计数一致（前端「变动记录」页可看全）
CONVERGE_MAX_NEW = 2    # 单轮新增 ≤ 此值视为「低产出」（尾部长尾，继续跑也捞不到几条）
CONVERGE_ROUNDS = 2     # 连续 N 轮低产出即提前收敛，跳过后续空转轮次
MAX_FAILED_SEGMENTS = 5  # 费用段扫描允许跳过的超时子段数；超过则判定接口异常主动失败，避免写出「假下架」数据

FEE_SEGMENTS = [(0, 30), (30, 60), (60, 100), (100, 150), (150, 200),
                (200, 300), (300, 500), (500, 999999)]

SEED_CHARS = list("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ") + list(
    "套餐流量卡元月年包宽带融合权益视频定向语音短信王冰激凌畅享智家沃"
    "5G4G校园政企全国省内新惠优免加装促销合约会员活动赠送升级无限量"
    "全家小孩副卡主卡光猫路由IPTV共享结转不限量"
)
STOP_CHARS = set("的了和在是有为不也都与及或我你他她它们这那之其上下中")

_tls = threading.local()


def _opener():
    op = getattr(_tls, "op", None)
    if op is None:
        cj = http.cookiejar.CookieJar()
        op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
        _tls.op = op
    return op


class Fetcher:
    def __init__(self, delay=0.1, timeout=20, retries=4):
        self.delay = delay
        self.timeout = timeout
        self.retries = retries
        self.requests = 0
        self._lock = threading.Lock()

    def _get(self, path, q=""):
        url = BASE_API + path + ("?" + q if q else "")
        last = None
        for a in range(self.retries):
            try:
                req = urllib.request.Request(url, headers=HDRS)
                with _opener().open(req, timeout=self.timeout) as r:
                    d = json.loads(r.read().decode("utf-8"))
                with self._lock:
                    self.requests += 1
                if self.delay:
                    time.sleep(self.delay)
                return d
            except Exception as e:  # noqa: BLE001
                last = e
                time.sleep(0.8 * (a + 1) + random.random() * 0.3)
        raise last

    def query(self, prov, city, attr, name="", lo=0, hi=999999, fl="1", sl="1001"):
        q = urllib.parse.urlencode(dict(
            provinceId=prov, cityId=city, tariffAttributes=attr,
            firstLevel=fl, secondLevel=sl, name=name,
            startFee=lo, endFee=hi, pageNum=1, pageSize=PAGE_SIZE,
        ))
        d = self._get("TariffMenuDataRetrieval", q)
        return (d.get("data") or {}).get("tariffList") or []

    def details(self, ids, batch=10):
        out = {}
        for i in range(0, len(ids), batch):
            chunk = ids[i:i + batch]
            try:
                d = self._get("operateData/" + "_".join(chunk))
                data = d.get("data") or {}
                dlist = data.get("dataList") or []
                for idx, item in enumerate(dlist):
                    if not isinstance(item, dict):
                        continue
                    dl = (item.get("detailsList") or [{}])[0] or {}
                    key = chunk[idx] if idx < len(chunk) else item.get("reportNo")
                    if key:
                        out[key] = _extract(dl, item)
            except Exception:  # noqa: BLE001
                for cid in chunk:
                    try:
                        d2 = self._get("operateData/" + cid)
                        data = d2.get("data") or {}
                        dlist = data.get("dataList") or []
                        for item in dlist:
                            if isinstance(item, dict):
                                dl = (item.get("detailsList") or [{}])[0] or {}
                                out[cid] = _extract(dl, item)
                    except Exception:  # noqa: BLE001
                        pass
        return out


def _fmt_date(s):
    if not s:
        return ""
    t = str(s).strip()
    if len(t) >= 10 and t[4] == "-":
        return t[:10]
    if len(t) >= 8 and t[:8].isdigit():
        return "%s-%s-%s" % (t[:4], t[4:6], t[6:8])
    return t[:10]


def _extract(dl, item):
    """详情字段，与原项目保持一致；保存前会过滤空值以减小体积。"""
    return {
        "name": dl.get("name", item.get("name", "")),
        "reportNo": dl.get("reportNo", ""),
        "codeType": dl.get("codeType", ""),
        "feesStandard": dl.get("feesStandard", ""),
        "feeUnit": dl.get("feeUnit", ""),
        "minute": dl.get("minute", ""),
        "commonData": dl.get("commonData", ""),
        "dataUnit": dl.get("dataUnit", ""),
        "sms": dl.get("sms", ""),
        "orientTraffic": dl.get("orientTraffic", ""),
        "iptv": dl.get("iptv", ""),
        "broadBand": dl.get("broadBand", ""),
        "extraFees": dl.get("otherFees", ""),
        "serviceContent": dl.get("serviceContent", ""),
        "useScope": dl.get("useScope", ""),
        "validPeriod": dl.get("validPeriod", ""),
        "onlinePeriod": dl.get("onlinePeriod", ""),
        "saleChnl": dl.get("saleChnl", ""),
        "onDate": _fmt_date(dl.get("startDate")),
        "offDate": _fmt_date(dl.get("endDate")),
        "unsubscribe": dl.get("unsubscribe", ""),
        "responsibility": dl.get("contractDuty", ""),
        "otherNotes": dl.get("otherDesc", ""),
        "firstLevelType": item.get("firstLevelType", ""),
        "secondLevelType": item.get("secondLevelType", ""),
    }


def _norm(x):
    fee = str(x.get("fee", "") or "")
    return {
        "id": x.get("id"),
        "title": x.get("title", ""),
        "fee": fee,
        "feeNum": _fee_num(fee),
        "firstLevel": x.get("firstLevel", ""),
        "secondLevel": x.get("secondLevel", ""),
        "detail": {},
    }


def _fee_num(fee):
    """从费用文本里提取数字，用于 0 元筛选与排序；无法解析返回 None。"""
    if fee is None:
        return None
    s = str(fee).strip()
    if not s:
        return None
    m = re.search(r"\d+(?:\.\d+)?", s)
    return float(m.group()) if m else None


# ---- 描述内容指纹：用于识别「服务内容/使用范围/有效期/分类/流量/语音/短信」变更 ----
# 归一化后再比对，消除空格、标点、全半角、大小写等无效差异，避免误报。
_DESC_KEYS = [
    ("serviceContent", "服务内容"), ("useScope", "使用范围"),
    ("validPeriod", "有效期"), ("firstLevel", "一级分类"),
    ("secondLevel", "二级分类"),
]
_NUM_KEYS = [("commonData", "流量"), ("minute", "语音"), ("sms", "短信")]
_EMPTY_WORDS = {"", "-", "—", "无", "无限制", "暂无", "不限", "none", "null", "n/a"}

# 停售判定：一级分类全等「停售套餐」才算停售（口径严格，避免误伤其它分类）
STOP_CAT = "停售套餐"


def _is_stop(fl):
    """一级分类是否为停售套餐。"""
    return (fl or "") == STOP_CAT


def _norm_text(v):
    """文本归一化：全角转半角、去所有空白与标点、英文小写；0/无 等视为空。"""
    if v is None:
        return ""
    s = str(v).strip()
    if s.lower() in _EMPTY_WORDS or re.fullmatch(r"0+(?:\.0+)?", s):
        return ""
    s = unicodedata.normalize("NFKC", s).lower()
    # 仅保留中日韩文字、字母、数字；标点/空格/符号一律剔除
    s = re.sub(r"[^\w\u4e00-\u9fff]", "", s, flags=re.UNICODE)
    return s


def _norm_num(v):
    """数值归一化：抽取数字并去掉尾随的 0 与单位差异；0 视为空。"""
    if v is None:
        return ""
    m = re.search(r"\d+(?:\.\d+)?", unicodedata.normalize("NFKC", str(v)))
    if not m:
        return ""
    try:
        f = float(m.group())
    except ValueError:
        return ""
    if abs(f) < 0.0001:
        return ""
    return ("%g" % f)


def _desc_fingerprint(it):
    """生成字段级指纹 dict：{字段中文名: 8位哈希}。空字段不纳入，避免有/无值抖动。"""
    d = it.get("detail") or {}
    fp = {}
    for k, label in _DESC_KEYS:
        v = _norm_text(d.get(k) if k in ("serviceContent", "useScope", "validPeriod") else it.get(k))
        if v:
            fp[label] = hashlib.md5(v.encode("utf-8")).hexdigest()[:8]
    for k, label in _NUM_KEYS:
        v = _norm_num(d.get(k))
        if v:
            # 流量单位并入数值，GB/MB 变化也能识别
            extra = _norm_text(d.get("dataUnit")) if k == "commonData" else ""
            fp[label] = hashlib.md5((v + "|" + extra).encode("utf-8")).hexdigest()[:8]
    return fp


# 快照里保留的原文裁剪片段字段（用于变更时展示新旧对比）
_CLIP_KEYS = {
    "serviceContent": "服务内容", "useScope": "使用范围", "validPeriod": "有效期",
}
_CLIP_NUM_KEYS = {"commonData": "流量", "minute": "语音", "sms": "短信"}


def _desc_text_clips(it):
    """存原文片段用于变更时展示「旧 → 新」；上限 2000 字仅作防异常兜底，正常全文保留。"""
    d = it.get("detail") or {}
    clips = {}
    def _clip(v, n=2000):
        s = re.sub(r"\s+", " ", str(v or "")).strip()
        return s[:n]
    for k, label in _CLIP_KEYS.items():
        v = _clip(d.get(k))
        if v:
            clips[label] = v
    for k, label in _CLIP_NUM_KEYS.items():
        v = _norm_num(d.get(k))
        if v:
            extra = _norm_text(d.get("dataUnit")) if k == "commonData" else ""
            clips[label] = v + (extra and " " + extra or "")
    for k in ("firstLevel", "secondLevel"):
        v = _clip(it.get(k))
        if v:
            clips["一级分类" if k == "firstLevel" else "二级分类"] = v
    return clips


def _slim_detail(d):
    """过滤空值字段，显著减小 JSON 体积。"""
    return {k: v for k, v in d.items() if v not in ("", None, [], {})}


def _title_chars(seen):
    chars = set()
    for it in seen.values():
        for ch in re.findall(r"[\u4e00-\u9fa5]", it.get("title", "")):
            if ch not in STOP_CHARS:
                chars.add(ch)
    return chars


def find_jiangxi(fetcher):
    """从官方 indexData 动态取江西参数，失败则兜底。"""
    try:
        d = fetcher._get("indexData")
        for p in (d.get("data") or {}).get("provinceList") or []:
            if p.get("provName") == PROV_NAME:
                return (str(p["provCode"]), str(p["cityCode"]), "2")
    except Exception as e:  # noqa: BLE001
        print(f"  indexData 获取失败({e})，使用兜底参数 {FALLBACK}", flush=True)
    return FALLBACK


def sweep_fee_segments(fetcher, prov, city, attr, name, seen, max_depth):
    failed = [0]

    def collect(lo, hi, depth):
        # 单个子段超时重试耗尽不应让整轮抓取崩溃：降级为跳过该段
        try:
            lst = fetcher.query(prov, city, attr, name=name, lo=lo, hi=hi)
        except Exception as e:  # noqa: BLE001
            failed[0] += 1
            print(f"    费用段 [{lo},{hi}] 查询失败({e})，跳过该段", flush=True)
            return 0
        added = 0
        for x in lst:
            k = x.get("id")
            if k and k not in seen:
                seen[k] = _norm(x)
                added += 1
        if len(lst) >= PAGE_SIZE and lo < hi and depth < max_depth:
            mid = (lo + hi) // 2
            collect(lo, mid, depth + 1)
            collect(mid + 1, hi, depth + 1)
        return added

    total = sum(collect(lo, hi, 0) for lo, hi in FEE_SEGMENTS)
    if failed[0]:
        print(f"  费用段扫描: {failed[0]} 个子段超时被跳过", flush=True)
    # 大面积超时说明接口异常，此时若继续会少收大量业务并误报「下架」，主动失败更安全
    if failed[0] > MAX_FAILED_SEGMENTS:
        raise RuntimeError(
            f"费用段扫描超时子段过多({failed[0]}>{MAX_FAILED_SEGMENTS})，疑似接口异常，本次不写数据")
    return total


def fetch_char(fetcher, prov, city, attr, ch, max_depth):
    lst = fetcher.query(prov, city, attr, name=ch)
    out = {}
    for x in lst:
        k = x.get("id")
        if k:
            out[k] = _norm(x)
    if len(lst) >= PAGE_SIZE:
        sub_seen = {}
        try:
            sweep_fee_segments(fetcher, prov, city, attr, ch, sub_seen, max_depth)
        except Exception as e:  # noqa: BLE001
            # 保留该关键词已取到的结果，不因细分扫描失败让整个关键词作废
            print(f"    关键词'{ch}'费用段扫描失败({e})，保留已取结果", flush=True)
        out.update(sub_seen)
    return out


def fetch_jiangxi(prov, city, attr, args):
    fetcher = Fetcher(delay=args.delay, timeout=args.timeout, retries=args.retries)
    seen = {}
    t0 = time.time()

    n0 = sweep_fee_segments(fetcher, prov, city, attr, "", seen, args.max_depth)
    print(f"  空关键词费用段扫描: +{n0}, 累计 {len(seen)}", flush=True)

    tested = set()
    round_no = 0
    low_rounds = 0
    while round_no < args.max_rounds:
        new_chars = sorted(_title_chars(seen) - tested - STOP_CHARS - set(SEED_CHARS))
        pending = [c for c in SEED_CHARS if c not in tested]
        batch = (pending + new_chars)[:args.chars_per_round]
        if not batch:
            break

        added_round = 0
        with ThreadPoolExecutor(max_workers=args.workers) as ex:
            futs = {ex.submit(fetch_char, fetcher, prov, city, attr, ch, args.max_depth): ch
                    for ch in batch}
            for fut in as_completed(futs):
                ch = futs[fut]
                tested.add(ch)
                try:
                    items = fut.result()
                except Exception as e:  # noqa: BLE001
                    print(f"    关键词'{ch}'失败: {e}", flush=True)
                    continue
                for k, it in items.items():
                    if k not in seen:
                        seen[k] = it
                        added_round += 1
        print(f"  第{round_no+1}轮 测{len(batch)}字: +{added_round}, "
              f"累计 {len(seen)}, 请求{fetcher.requests}", flush=True)

        if added_round <= CONVERGE_MAX_NEW:
            low_rounds += 1
            if low_rounds >= CONVERGE_ROUNDS:
                print(f"  连续 {low_rounds} 轮新增≤{CONVERGE_MAX_NEW}，提前收敛", flush=True)
                break
        else:
            low_rounds = 0
        round_no += 1

    if not args.no_detail and seen:
        ids = list(seen.keys())
        print(f"  补详情 {len(ids)} 条...", flush=True)
        with ThreadPoolExecutor(max_workers=args.workers) as ex:
            futs = {ex.submit(fetcher.details, ids[i:i + args.detail_batch], args.detail_batch): i
                    for i in range(0, len(ids), args.detail_batch)}
            for fut in as_completed(futs):
                try:
                    det = fut.result()
                    for k, d in det.items():
                        if k in seen:
                            seen[k]["detail"] = _slim_detail(d)
                            if d.get("feesStandard") and not seen[k]["fee"]:
                                seen[k]["fee"] = d["feesStandard"]
                                seen[k]["feeNum"] = _fee_num(seen[k]["fee"])
                except Exception as e:  # noqa: BLE001
                    print(f"    详情批次失败: {e}", flush=True)

    items = [it for it in seen.values() if it.get("id")]
    spent = time.time() - t0
    print(f"  抓取完成: {len(items)} 条, 请求 {fetcher.requests} 次, 耗时 {spent:.0f}s", flush=True)
    return items, fetcher.requests


def save_json(path, obj):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:  # noqa: BLE001
        return default


def main():
    ap = argparse.ArgumentParser(
        description="江西联通资费全量抓取器（单省 + 变动对比）",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    ap.add_argument("--out-dir", default="./data", help="输出目录")
    ap.add_argument("--workers", type=int, default=3, help="并发线程数")
    ap.add_argument("--delay", type=float, default=0.08, help="每次请求后基础间隔秒")
    ap.add_argument("--timeout", type=int, default=20, help="单次请求超时秒")
    ap.add_argument("--retries", type=int, default=4, help="请求重试次数")
    ap.add_argument("--max-depth", type=int, default=6, help="费用段递归二分最大深度")
    ap.add_argument("--max-rounds", type=int, default=8, help="自适应字典最大轮数")
    ap.add_argument("--chars-per-round", type=int, default=40, help="每轮测试关键词数")
    ap.add_argument("--detail-batch", type=int, default=10, help="详情批量大小")
    ap.add_argument("--no-detail", action="store_true", help="跳过详情抓取（快速摸底）")
    ap.add_argument("--min-items", type=int, default=1000, help="抓取条数低于此值视为失败，不覆盖旧数据")
    args = ap.parse_args()

    out = os.path.abspath(args.out_dir)
    snap_path = os.path.join(out, "jiangxi_snapshot.json")
    old_snap = read_json(snap_path, {}) or {}
    old_ts = (read_json(os.path.join(out, "latest.json"), {}) or {}).get("updated", "")
    today = time.strftime("%Y-%m-%d")
    now = time.strftime("%Y-%m-%d %H:%M:%S")

    probe = Fetcher(delay=args.delay, timeout=args.timeout, retries=args.retries)
    prov, city, attr = find_jiangxi(probe)
    print(f"== 江西抓取参数 prov={prov} city={city} attr={attr} ==", flush=True)
    print(f"== 旧快照 {len(old_snap)} 条, 上次更新 {old_ts or '无'} ==", flush=True)

    items, reqs = fetch_jiangxi(prov, city, attr, args)

    # 安全闸：抓得太少视为异常，保留旧数据不覆盖
    if len(items) < args.min_items:
        print(f"!! 仅抓到 {len(items)} 条（<{args.min_items}），疑似异常，"
              f"本次不覆盖旧数据", file=sys.stderr, flush=True)
        sys.exit(2)

    # 计算 firstSeen + 新快照
    new_snap = {}
    for it in items:
        iid = str(it["id"])
        old = old_snap.get(iid)
        if old and old.get("firstSeen"):
            fs = old["firstSeen"]
        else:
            on = (it.get("detail") or {}).get("onDate", "")
            fs = on if re.match(r"^\d{4}-\d{2}-\d{2}$", on or "") else today
        it["firstSeen"] = fs
        fl = it.get("firstLevel", "")
        new_snap[iid] = {"title": it.get("title", ""), "fee": it.get("fee", ""),
                         "firstSeen": fs, "fp": _desc_fingerprint(it),
                         "tx": _desc_text_clips(it),
                         "stop": _is_stop(fl), "fl": fl}

    # diff：新增 / 下架 / 改价 / 描述变更 / 移进停售 / 移出停售
    added, removed, changed, modified = [], [], [], []
    to_stop, from_stop = [], []
    for it in items:
        iid = str(it["id"])
        if iid not in old_snap:
            added.append({"id": iid, "title": it.get("title", ""),
                          "fee": it.get("fee", ""), "firstSeen": it["firstSeen"]})
            continue
        # 停售/恢复迁移：仅当旧快照有 stop 字段（升级后的首轮只建基线，不报迁移）
        old_stop = old_snap[iid].get("stop")
        new_stop = new_snap[iid]["stop"]
        stop_moved = (old_stop is not None and old_stop != new_stop)
        if stop_moved:
            old_fl = old_snap[iid].get("fl") or (STOP_CAT if old_stop else "")
            new_fl = new_snap[iid]["fl"] or (STOP_CAT if new_stop else "")
            rec = {"id": iid, "title": it.get("title", ""),
                   "fee": it.get("fee", ""), "oldCat": old_fl, "newCat": new_fl}
            (to_stop if new_stop else from_stop).append(rec)
            # 停售/恢复已单独成类：同一业务不再计入改价与描述变更，避免两个区重复展示
            continue
        # 改价
        of = _fee_num(old_snap[iid].get("fee"))
        nf = it.get("feeNum")
        if of is not None and nf is not None and abs(of - nf) > 0.001:
            changed.append({"id": iid, "title": it.get("title", ""),
                            "oldFee": old_snap[iid].get("fee", ""),
                            "newFee": it.get("fee", "")})
        # 描述变更：仅当旧快照有 fp（升级后的首轮只建基线，不报变更）
        old_fp = old_snap[iid].get("fp")
        new_fp = new_snap[iid]["fp"]
        if old_fp is not None:
            diff_fields = []
            for label in set(list(old_fp.keys()) + list(new_fp.keys())):
                if old_fp.get(label) != new_fp.get(label):
                    diff_fields.append(label)
            if diff_fields:
                old_tx = old_snap[iid].get("tx") or {}
                new_tx = new_snap[iid]["tx"]
                modified.append({
                    "id": iid, "title": it.get("title", ""),
                    "fee": it.get("fee", ""),
                    "fields": sorted(diff_fields),
                    "old": {k: old_tx.get(k, "") for k in diff_fields},
                    "new": {k: new_tx.get(k, "") for k in diff_fields},
                })
    for iid, old in old_snap.items():
        if iid not in new_snap:
            removed.append({"id": iid, "title": old.get("title", ""),
                            "fee": old.get("fee", "")})

    # 按首次发现日期倒序，便于「最新上架」直接呈现
    items.sort(key=lambda x: (x.get("firstSeen") or "", x.get("feeNum") if x.get("feeNum") is not None else -1),
               reverse=True)

    save_json(os.path.join(out, "jiangxi.json"),
              {"scope": "jiangxi", "items": items, "timestamp": now})

    # 首次抓取（无旧快照）是建立基线，不算「变动」，避免弹出「新增8000+条」的误导横幅
    first_run = not old_snap
    changes = {
        "updated": now,
        "from": old_ts,
        "firstRun": first_run,
        "summary": ({"added": 0, "removed": 0, "changed": 0, "modified": 0,
                     "toStop": 0, "fromStop": 0} if first_run else
                    {"added": len(added), "removed": len(removed),
                     "changed": len(changed), "modified": len(modified),
                     "toStop": len(to_stop), "fromStop": len(from_stop)}),
        "added": [] if first_run else added[:500],
        "removed": [] if first_run else removed[:500],
        "changed": [] if first_run else changed[:500],
        "modified": [] if first_run else modified[:500],
        "toStop": [] if first_run else to_stop[:500],
        "fromStop": [] if first_run else from_stop[:500],
    }
    save_json(os.path.join(out, "changes.json"), changes)

    # ---- 变动历史：把每次抓取的变动追加成时间线，滚动保留近 30 天 ----
    # 前端按「上次查看时间」聚合未读变动，避免被后续无变动抓取覆盖丢失。
    hist_path = os.path.join(out, "changes_history.json")
    history = read_json(hist_path, []) or []
    if not isinstance(history, list):
        history = []
    history.append({
        "updated": now,
        "from": old_ts,
        "summary": changes["summary"],
        "added": added[:HISTORY_DETAIL_LIMIT],
        "removed": removed[:HISTORY_DETAIL_LIMIT],
        "changed": changed[:HISTORY_DETAIL_LIMIT],
        "modified": modified[:HISTORY_DETAIL_LIMIT],
        "toStop": to_stop[:HISTORY_DETAIL_LIMIT],
        "fromStop": from_stop[:HISTORY_DETAIL_LIMIT],
    })
    # 按时间倒序，保留近 HISTORY_DAYS 天、最多 HISTORY_MAX_RECORDS 条
    def _rec_time(r):
        try:
            return time.mktime(time.strptime(r.get("updated", ""), "%Y-%m-%d %H:%M:%S"))
        except Exception:
            return 0
    history.sort(key=_rec_time, reverse=True)
    cutoff = time.time() - HISTORY_DAYS * 86400
    history = [r for r in history if _rec_time(r) >= cutoff][:HISTORY_MAX_RECORDS]
    save_json(hist_path, history)

    onsale = sum(1 for x in items if x.get("firstLevel") != "停售套餐")
    zero = sum(1 for x in items if x.get("feeNum") == 0)
    latest = {
        "scope": "jiangxi", "name": "江西联通",
        "total": len(items), "onsale": onsale, "zero": zero,
        "updated": now, "changes": changes["summary"],
        "requests": reqs, "hasBaseline": bool(old_snap),
        "recentDate": max((it.get("firstSeen") or "" for it in items), default=""),
    }
    save_json(os.path.join(out, "latest.json"), latest)
    save_json(snap_path, new_snap)

    print(f"\n== 完成 == 共 {len(items)} 条（在售 {onsale}，0元 {zero}）", flush=True)
    print(f"变动: 新增 {len(added)} / 下架 {len(removed)} / 改价 {len(changed)} / 描述变更 {len(modified)} "
          f"/ 移进停售 {len(to_stop)} / 移出停售 {len(from_stop)}", flush=True)
    print(f"输出: {out}", flush=True)


if __name__ == "__main__":
    main()
