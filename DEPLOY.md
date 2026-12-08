# 联通资费监控前端 · 部署说明

纯静态页面（原生 HTML/CSS/JS，零依赖），托管到 GitHub Pages 即可在线访问。

## 目录结构

```
carrier-tariff-frontend/
├── index.html          # 页面骨架（4 个 Tab：总览/检索/可视化/关于）
├── style.css           # 样式（联通红白主题 + 深色模式 + 响应式）
├── app.js              # 全部前端逻辑
├── data/
│   ├── latest.json     # 板块索引 + 统计（必需）
│   ├── quanguo.json    # 全网资费 {items:[...]}
│   ├── beijing.json    # 各省资费（拼音命名）
│   └── ...
└── DEPLOY.md
```

## 数据格式

`latest.json`：

```json
{
  "sections": [
    {"section":"quanguo","name":"全网","total":7648,"onsale":4169,"updated":"2026-12-08 15:00:00"},
    {"section":"jiangxi","name":"江西","total":8509,"onsale":4500,"updated":"2026-12-08 15:00:00"}
  ],
  "default": "quanguo",
  "updated": "2026-12-08 15:00:00"
}
```

`<scope>.json`（与全量抓取脚本输出完全兼容）：

```json
{
  "scope": "jiangxi",
  "items": [
    {
      "id": "8a298a...",
      "title": "腾讯王卡5G版",
      "fee": "129",
      "firstLevel": "套餐",
      "secondLevel": "移网",
      "detail": {"feesStandard":"129元/月", "commonData":"30GB", "...":"..."}
    }
  ],
  "timestamp": "2026-12-08 15:00:00"
}
```

## 用全量抓取脚本更新数据

```bash
# 抓单个省
python3 unicom_full_fetch.py --scopes jiangxi --out-dir ./data

# 抓全国 + 指定省（正式用）
python3 unicom_full_fetch.py --scopes quanguo,jiangxi,guangdong --out-dir ./data --workers 4

# 全量 32 板块
python3 unicom_full_fetch.py --out-dir ./data --workers 4
```

脚本输出的 `{scope}.json` 和 `latest.json` 直接落到 `data/` 即可，字段名已对齐。

> 注意：脚本输出的 `latest.json` 里 `default` 字段目前是江西，如需改默认全网，可手动调整或用 `sed`。

## 部署到 GitHub Pages

### 方式一：手动发布（简单）

1. 新建 GitHub 仓库（如 `my-tariff`）。
2. 把本目录所有文件推到 `main` 分支。
3. 仓库 **Settings → Pages → Build and deployment**：
   - Source 选 **Deploy from a branch**
   - Branch 选 **main / root**
   - Save
4. 访问 `https://<用户名>.github.io/my-tariff/`。

> 仓库根目录放一个空的 `.nojekyll` 文件，避免 Jekyll 处理（可选，但推荐）。

### 方式二：GitHub Actions 定时抓取 + 自动发布（推荐）

在仓库建 `.github/workflows/fetch.yml`：

```yaml
name: 资费抓取与发布
on:
  schedule:
    - cron: "37 1,13 * * *"   # 每天北京 09:37 / 21:37
  workflow_dispatch:          # 支持手动触发

jobs:
  fetch:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: "3.11"
      - name: 抓取全量资费
        run: python3 unicom_full_fetch.py --out-dir ./data --workers 3
      - name: 提交数据
        run: |
          git config user.name "bot"
          git config user.email "bot@users.noreply.github.com"
          git add -A
          git commit -m "auto fetch $(date -u +%FT%TZ)" || echo "no changes"
          git push
```

把抓取脚本 `unicom_full_fetch.py` 也放进仓库根目录。Pages 配成 main/root 后，每次 push 数据会自动重新发布。

### 本地预览

```bash
cd carrier-tariff-frontend
python3 -m http.server 8848
# 浏览器打开 http://localhost:8848/
```

> 不能直接双击 `index.html` 打开，因为 `fetch` 本地文件会被浏览器 CORS 拦截，必须用 HTTP 服务。

## 页面功能

- **数据总览**：全网/31省/在售/总条目统计、省份排行（点击直达）、六大类环形图
- **资费检索**：按板块/关键词/一级分类/二级分类/价格筛选，支持排序、仅看在售、分页
- **可视化**：一级分类占比、价格区间分布、二级分类 TOP15
- **详情弹窗**：点击卡片查看全部 25 个详情字段
- **深色模式**：右上角按钮切换，localStorage 记忆
- **响应式**：手机/平板/桌面自适应

## 常见问题

**Q: 页面显示"数据加载失败"？**  
检查 `data/latest.json` 是否存在、JSON 是否合法，以及是否通过 HTTP 服务访问。

**Q: 数据刷新后还是旧的？**  
前端已用 `cache:"no-store"`，点击右上角"↻ 刷新"会强制重新拉取。

**Q: 想换主题色？**  
编辑 `style.css` 顶部的 `:root` 变量（`--lt` 等）即可全局换色。

**Q: 缓存问题？**  
`index.html` 里 CSS/JS 引用带了 `?v=1`，改动后把版本号递增即可强制浏览器更新。
