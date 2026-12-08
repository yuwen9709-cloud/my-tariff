# -*- coding: utf-8 -*-
"""
联通资费「全量」抓取器（独立版，尽量抓全）

背景
----
联通官方资费接口 TariffMenuDataRetrieval 有三个坑，导致常规分页脚本只能抓到
约 1/4 的数据：
  1. pageSize 硬上限 500，再多也被截断；
  2. pageNum 分页失效（第 1 页与第 3 页返回完全相同的随机子集）；
  3. firstLevel/secondLevel 分类参数被服务端忽略，传什么都返回混杂全集。

本脚本用「多维切分 + 累积去重」绕过上述限制，实测单省可从 500 条提升到
7000+ 条：
  - 维度一：name 关键词（实测过滤生效，不同关键词返回不同子集）
  - 维度二：startFee/endFee 费用区间（实测分段返回不同子集）
  - 对仍返回满 500 条的组合递归二分费用段，直到单段 < 500
  - 自适应：从已抓到的标题里提取新汉字加入字典，迭代到无新字/无新增
  - 所有结果按业务 id 去重累积，支持断点续抓

输出与原项目 amxysw/carrier-tariff-site 完全兼容：
  <out-dir>/<scope>.json  = {"scope":..., "items":[{id,title,fee,firstLevel,
                             secondLevel,detail}], "timestamp":...}
  <out-dir>/latest.json   = 各板块汇总

用法
----
  # 先单省验证（江西），确认能抓全
  python3 unicom_full_fetch.py --scopes jiangxi --out-dir ./data

  # 抓全国 + 指定省
  python3 unicom_full_fetch.py --scopes quanguo,jiangxi,guangdong --out-dir ./data

  # 全量 32 板块（耗时较长，建议后台/定时任务运行）
  python3 unicom_full_fetch.py --out-dir ./data --workers 4

  # 只看清单不抓详情（快速摸底）
  python3 unicom_full_fetch.py --scopes jiangxi --no-detail

  完整参数见 --help
"""
import argparse
import http.cookiejar
import json
import os
import random
import re
import sys
import threading
import time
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

# 省份表（拼音 -> 中文）；接口参数由 indexData 动态获取，这里是兜底
NAME = {
    "quanguo": "全网(全国)",
    "beijing": "北京", "tianjin": "天津", "hebei": "河北", "shanxi": "山西",
    "neimenggu": "内蒙古", "liaoning": "辽宁", "jilin": "吉林",
    "heilongjiang": "黑龙江", "shanghai": "上海", "jiangsu": "江苏",
    "zhejiang": "浙江", "anhui": "安徽", "fujian": "福建", "jiangxi": "江西",
    "shandong": "山东", "henan": "河南", "hubei": "湖北", "hunan": "湖南",
    "guangdong": "广东", "guangxi": "广西", "hainan": "海南", "chongqing": "重庆",
    "sichuan": "四川", "guizhou": "贵州", "yunnan": "云南", "xizang": "西藏",
    "shaanxi": "陕西", "gansu": "甘肃", "qinghai": "青海", "ningxia": "宁夏",
    "xinjiang": "新疆",
}
CN2CODE = {v: k for k, v in NAME.items() if k != "quanguo"}

# 费用分段：覆盖 0~999999，实测比「0-999999 单段」多拿 800+ 条
FEE_SEGMENTS = [(0, 30), (30, 60), (60, 100), (100, 150), (150, 200),
                (200, 300), (300, 500), (500, 999999)]

# 种子关键词字典：高频实词字 + 数字 + 大写字母。
# 脚本会自动从抓到的标题里提取新字扩充，这里只需给出「启动种子」。
SEED_CHARS = list("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ") + list(
    "套餐流量卡元月年包宽带融合权益视频定向语音短信王冰激凌畅享智家沃"
    "5G4G校园政企全国省内新惠优免加装促销合约会员活动赠送升级无限量"
    "全家小孩副卡主卡光猫路由副宽带IPTV副卡共享结转语音不限量"
)

# 从标题提取新字时过滤的虚词/无区分度字（避免无效请求）
STOP_CHARS = set("的了和在是有为不也都与及或我你他她它们这那之其上下中")

# 每个线程独立的 opener，避免 cookiejar 竞争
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
        """批量抓详情，返回 {id: detail}。"""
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
                # 批量失败则逐个兜底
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
    """详情字段，与原项目 _extract 保持一致。"""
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
    """列表条目 -> 统一结构。"""
    return {
        "id": x.get("id"),
        "title": x.get("title", ""),
        "fee": x.get("fee", ""),
        "firstLevel": x.get("firstLevel", ""),
        "secondLevel": x.get("secondLevel", ""),
        "detail": {},
    }


def _title_chars(seen):
    """从已抓标题里提取新汉字（去重），作为下一轮关键词。"""
    chars = set()
    for it in seen.values():
        for ch in re.findall(r"[\u4e00-\u9fa5]", it.get("title", "")):
            if ch not in STOP_CHARS:
                chars.add(ch)
    return chars


def build_jobs(fetcher):
    """动态获取省份表：quanguo + 各省 (prov, city, attr)。"""
    d = fetcher._get("indexData")
    jobs = {"quanguo": ("", "", "1")}
    for p in (d.get("data") or {}).get("provinceList") or []:
        code = CN2CODE.get(p.get("provName"))
        if code and code not in jobs:
            jobs[code] = (p["provCode"], p["cityCode"], "2")
    return jobs


def sweep_fee_segments(fetcher, prov, city, attr, name, seen, max_depth):
    """对给定关键词，遍历预设费用段；满 500 的段递归二分。"""
    def collect(lo, hi, depth):
        lst = fetcher.query(prov, city, attr, name=name, lo=lo, hi=hi)
        added = 0
        for x in lst:
            k = x.get("id")
            if k and k not in seen:
                seen[k] = _norm(x)
                added += 1
        # 满页说明该段可能仍被截断 -> 二分
        if len(lst) >= PAGE_SIZE and lo < hi and depth < max_depth:
            mid = (lo + hi) // 2
            collect(lo, mid, depth + 1)
            collect(mid + 1, hi, depth + 1)
        return added

    total = 0
    for lo, hi in FEE_SEGMENTS:
        total += collect(lo, hi, 0)
    return total


def fetch_char(fetcher, prov, city, attr, ch, max_depth):
    """抓单个关键词：先看全费用段，满 500 再用费用段细分。"""
    lst = fetcher.query(prov, city, attr, name=ch)
    out = {}
    for x in lst:
        k = x.get("id")
        if k:
            out[k] = _norm(x)
    if len(lst) >= PAGE_SIZE:
        sub_seen = {}
        sweep_fee_segments(fetcher, prov, city, attr, ch, sub_seen, max_depth)
        out.update(sub_seen)
    return out


def fetch_scope(code, prov, city, attr, args):
    """抓单个板块的全部资费。"""
    fetcher = Fetcher(delay=args.delay, timeout=args.timeout, retries=args.retries)
    seen = {}
    t0 = time.time()

    # 阶段一：空关键词费用段全扫（建立基础池）
    n0 = sweep_fee_segments(fetcher, prov, city, attr, "", seen, args.max_depth)
    print(f"  [{code}] 空关键词费用段扫描: +{n0}, 累计 {len(seen)}", flush=True)

    # 阶段二：自适应关键词字典 × 费用段
    # 种子字一开始不标记为已测，确保它们会被主动抓一遍（高频字覆盖最广）
    tested = set()
    round_no = 0
    zero_rounds = 0  # 连续无新增轮数，用于提前收敛
    while round_no < args.max_rounds:
        # 种子字优先，其次从已有标题提取的新字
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
                    print(f"    [{code}] 关键词'{ch}'失败: {e}", flush=True)
                    continue
                for k, it in items.items():
                    if k not in seen:
                        seen[k] = it
                        added_round += 1
        print(f"  [{code}] 第{round_no+1}轮 测{len(batch)}字 "
              f"({''.join(batch)[:30]}...): +{added_round}, 累计 {len(seen)}, "
              f"请求{fetcher.requests}", flush=True)

        # 收敛：连续 2 轮无新增即停（标题里总有低价值生僻字，不必全测）
        if added_round == 0:
            zero_rounds += 1
            if zero_rounds >= 2:
                print(f"  [{code}] 连续 {zero_rounds} 轮无新增，提前收敛", flush=True)
                break
        else:
            zero_rounds = 0
        round_no += 1

    # 阶段三：补详情
    if not args.no_detail and seen:
        ids = list(seen.keys())
        print(f"  [{code}] 补详情 {len(ids)} 条...", flush=True)
        with ThreadPoolExecutor(max_workers=args.workers) as ex:
            futs = {ex.submit(fetcher.details, ids[i:i + args.detail_batch], args.detail_batch): i
                    for i in range(0, len(ids), args.detail_batch)}
            for fut in as_completed(futs):
                try:
                    det = fut.result()
                    for k, d in det.items():
                        if k in seen:
                            seen[k]["detail"] = d
                            if d.get("feesStandard") and not seen[k]["fee"]:
                                seen[k]["fee"] = d["feesStandard"]
                except Exception as e:  # noqa: BLE001
                    print(f"    [{code}] 详情批次失败: {e}", flush=True)

    items = [it for it in seen.values() if it.get("id")]
    spent = time.time() - t0
    print(f"  [{code}] 完成: {len(items)} 条, 请求 {fetcher.requests} 次, "
          f"耗时 {spent:.0f}s", flush=True)
    return items, fetcher.requests


def save_json(path, obj):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def main():
    ap = argparse.ArgumentParser(
        description="联通资费全量抓取器（多维切分 + 自适应字典，尽量抓全）",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    ap.add_argument("--scopes", default="", help="板块拼音逗号分隔，留空=全部32板块")
    ap.add_argument("--out-dir", default="./unicom_full_data", help="输出目录")
    ap.add_argument("--workers", type=int, default=2, help="并发线程数（过大可能被限流）")
    ap.add_argument("--delay", type=float, default=0.1, help="每次请求后基础间隔秒")
    ap.add_argument("--timeout", type=int, default=20, help="单次请求超时秒")
    ap.add_argument("--retries", type=int, default=4, help="请求重试次数")
    ap.add_argument("--max-depth", type=int, default=6, help="费用段递归二分最大深度")
    ap.add_argument("--max-rounds", type=int, default=12, help="自适应字典最大轮数")
    ap.add_argument("--chars-per-round", type=int, default=40, help="每轮测试关键词数")
    ap.add_argument("--detail-batch", type=int, default=10, help="详情批量大小")
    ap.add_argument("--no-detail", action="store_true", help="跳过详情抓取（快速摸底）")
    args = ap.parse_args()

    probe = Fetcher(delay=args.delay, timeout=args.timeout, retries=args.retries)
    jobs = build_jobs(probe)
    if args.scopes:
        wanted = [s.strip() for s in args.scopes.split(",") if s.strip()]
        bad = [s for s in wanted if s not in jobs]
        if bad:
            print("忽略未知板块:", bad)
        scopes = [s for s in wanted if s in jobs]
        if not scopes:
            print("!! 指定板块全部无效，退回全量")
            scopes = list(jobs)
    else:
        scopes = list(jobs)

    print(f"== 任务数 {len(scopes)}: {', '.join(scopes)} ==", flush=True)
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    sections = []
    grand = 0
    for sc in scopes:
        prov, city, attr = jobs[sc]
        try:
            items, reqs = fetch_scope(sc, prov, city, attr, args)
        except Exception as e:  # noqa: BLE001
            print(f"  [{sc}] 抓取失败: {e}", flush=True)
            continue
        if not items:
            continue
        save_json(os.path.join(args.out_dir, sc + ".json"),
                  {"scope": sc, "items": items, "timestamp": now})
        sections.append({"section": sc, "name": NAME.get(sc, sc),
                         "total": len(items), "updated": now})
        grand += len(items)

    save_json(os.path.join(args.out_dir, "latest.json"),
              {"sections": sections, "total": grand, "updated": now})
    print(f"\n== 全部完成: {len(sections)} 板块, 合计 {grand} 条 ==", flush=True)
    for s in sections:
        print(f"  {s['section']:14} {s['name']:10} {s['total']:>6} 条", flush=True)
    print(f"\n输出目录: {os.path.abspath(args.out_dir)}", flush=True)
    print("提示: 用 --scopes 可单省验证；详情字段与原项目兼容，可直接替换 unicom/data/<scope>.json", flush=True)


if __name__ == "__main__":
    main()
