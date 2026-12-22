---
name: line-vectorizer-agent
description: Drive line-vectorizer (the line-art vectorizer web page) through its local lv-bridge MCP tools — inspect the canvas visually, pick endpoints, add guided lines along ink, fix topology, convert to Bézier, set widths, and export SVG/LVC. Use when the user asks to auto-vectorize / trace / 描线 / 勾线 line art with AI, when working on line-vectorizer, or when lv_* tools (lv_render, lv_add_line, lv_guide, ...) are available.
---

# line-vectorizer AI 操作 Skill

通过本机桥接（`lv-bridge`）驱动 line-vectorizer 页面。**页面是手和眼，你只负责决定“从哪里到哪里”，沿墨线走线的几何交给程序的寻路算法。**

MCP 工具名在 Claude Code 里可能带前缀（如 `mcp__line-vectorizer__lv_render`），下文统称 `lv_*`。

## 0. 操作前检查

1. 先调用 `lv_guide`（完整手册）与 `lv_get_state`。若工具不存在或报 “no page connected”：
   - 请用户打开 line-vectorizer 页面 → 点侧栏「AI 协作」→ 下载并解压桥接包（`line-vectorizer-agent.zip`）→ 运行 `node lv-bridge.mjs`（Windows 可双击 `start-lv-bridge.bat`）→ 把终端打印的配对码粘贴进弹窗并点「启用并连接」。
   - MCP 配置：`{"command":"node","args":["<解压目录>/lv-mcp.mjs"]}`（`lv-bridge.mjs` 启动时也会打印该 JSON）。`lv-mcp` 在 daemon 未运行时会自动拉起它。
2. 看 `lv_get_state`：`hasImage`、`prepared`、`image{width,height}`、`graph{edges}`、`history`、`dpi`。
   - `prepared=false` 且无底图（仅 SVG 恢复）时不能 `lv_add_line`，只能编辑已有图/导出。刚导入底图后等 `prepared=true`。

## 1. 核心原则

- **AI 只给端点/岔点/拐点**：`lv_add_line` 调用程序内置的 SE(2) A* 沿墨线寻路并落为一条边。不要把密集折线坐标直接塞给程序。
- **先看再动**：每次落线前用 `lv_render` 看局部（1:1），端点先用 `lv_probe` 吸附到中心线再提交。
- **每步可验证**：提交后用 `lv_render {highlight:[edgeId], edgeLabels:true}` 或 `lv_get_graph` 核对，跑偏就 `lv_history {action:"undo"}`。
- **一个任务一条撤销**：任务开始 `lv_tx {action:"begin", label:"AI: ..."}`，结束 `lv_tx {action:"commit"}`；用户一次 Ctrl+Z 即可回退你整段工作。
- 破坏性操作（`clear_all`、`delete_*`、覆盖已有文件）先和用户确认。

## 2. 坐标系与视觉标定

- 世界坐标 = **图像像素**：原点左上，x 向右，y 向下，范围 `[0,image.width] × [0,image.height]`。
- `lv_render` / `lv_image` 返回：`bbox:[x0,y0,x1,y1]`、`widthPx`、`heightPx`、`scaleX`、`scaleY`。图上看到像素 `(pxX,pyY)` 换算成世界坐标：
  - `worldX = bbox[0] + pxX / scaleX`
  - `worldY = bbox[1] + pxY / scaleY`
- 渲染参数：
  - 默认整幅、长边 ≤1024；`scale:1` 表示世界 1:1（受 `maxSide` 上限，默认 1024，可调到 2400）。
  - 大图要分块看：`lv_render {bbox:[x0,y0,x1,y1], scale:1}`。
  - 图层 `layers:{base,edges,nodes,labels,grid}`：默认 base+edges+nodes+labels 开；grid 打开会在图顶/左侧标出世界刻度；`edgeLabels:true` 在边中点标边 id。
  - 覆盖层颜色：已描矢量线橙色；`highlight` 中的边青蓝粗线；节点绿=ENDPOINT、红=JUNCTION、紫=SPLIT。
  - 纯墨线不带覆盖层用 `lv_image`。

## 3. 标准工作流程

```
lv_get_state
lv_render {}                                  → 看全图布局与已有矢量线
lv_render {bbox:[...], scale:1, grid:true}    → 局部 1:1 细节
lv_probe {point:{x,y}, radius:20}             → 吸附端点：用返回 snapped；确认 onInk=true、widthPx
lv_add_line {start:{x,y}, end:{x,y}}          → 返回 edgeId / startNodeId / endNodeId / lengthPx
```

- **连续描线**：把上一段的 `endNodeId` 作为下一段的 `startNodeId`：`lv_add_line {startNodeId, end}`，不会新建多余端点。
- **连接到已有端点/节点**：`startNodeId`/`endNodeId` 引用 `lv_get_graph` 里的节点 id（`mn*` 等）。
- **批量提交**：`lv_batch {ops:[{method:"line.add", params:{...}}, ...]}` 一次往返。
- **急弯/分叉**：拆成多段，或调 `stiffness`（0.2≈更爱直行，默认 1，3≈允许急转）。
- **闭环**：两端吸附后相距 ≤2.5px 会自动 `isClosed=true`。
- **核对**：`lv_render {highlight:[ids], edgeLabels:true}` 或 `lv_get_graph {detail:"summary", bbox:[...]}`。

## 4. 修正与编辑

- 引导寻路走错支路：`lv_history {action:"undo"}` 后换略偏移的端点重试（寻路会贴最近中心线）。
- 拆分/删除/合并等（均通过 `lv_edit`）：
  - `split {edgeId, at:{x,y}}`（最近采样点处拆成两条）→ 得到新的 `edgeIds`
  - `delete_edges {ids:[...]}`、`delete_nodes {ids:[...]}`、`clear_all`
  - `merge_lines {edgeIds:[...]}`（≥2 条共享端点的边合并）
  - `merge_endpoints {a, b}`（两个 ENDPOINT 节点合并；同边首尾合并成环）
  - `dissolve {id}`、`smart_crosses`
- 贝塞尔（`lv_bezier`）：
  - `convert {edgeIds?}`（默认全图未转换边）、`refit {edgeIds?}`
  - `get_anchors {edgeId}` → 锚点 `{index,pos,handleMode}`
  - `add_anchor {edgeId, segIndex?, t?}`、`remove_anchor {edgeId, anchorIndex, breakLine?}`
  - `move_anchor {edgeId, anchorIndex, to, snap?}`、`move_handle {edgeId, segIndex, which:"c1"|"c2", to}`、`set_handle_align {edgeId, anchorIndex, aligned}`
- 宽度（`lv_width`）：`get {edgeId}`、`uniform {edgeId, px|mm}`、`set_handles {edgeId, updates:[{index, px|mm}]}`、`scale {factor}`、`auto {edgeIds?}`（按墨线实测，需已转贝塞尔且有 width handles）。
- 历史：`lv_history {action:"get"|"undo"|"redo"|"jump"|"clear", steps?, index?}`。

## 5. 收尾与导出

```
lv_tx {action:"begin", label:"AI: 描出主轮廓"}
... lv_add_line / lv_edit ...
lv_tx {action:"commit"}

lv_bezier {action:"convert"}        # 全图转贝塞尔
lv_bezier {action:"refit"}          # 可选：贴合优化
lv_width {action:"auto"}            # 自动测宽（或 width.uniform 统一宽度）
lv_edit {action:"smart_crosses"}    # 可选：整理十字交叉
lv_file {action:"save", kind:"lvc", path:"result.lvc"}   # 工程（含底图与历史）
lv_file {action:"save", kind:"svg", path:"result.svg"}   # 导出 SVG（mm 物理尺寸+data-topo）
```

## 6. 文件与视图

- `lv_file`：`save {kind:"svg"|"lvc", path}`、`open {path}`（`.lvc` 工程 / `.svg` 拓扑 / 图片）、`export_svg`（直接拿 SVG 文本）。
  - 路径相对桥接工作目录（`--workdir`，默认启动目录；bat 脚本默认为 `%USERPROFILE%\lv-agent`），越界会被拒绝。
- `lv_view {center?/bbox?, scale?}`：把用户视图移到你正在处理的区域，方便用户围观。
- `lv_batch {ops:[{method, params}], stopOnError?}`：顺序执行多条原始方法（`line.add`、`edges.delete`、`probe`…），一次往返。

## 7. 注意事项

- 坐标必须是 `{x,y}` 数值；`lv_add_line` 至少提供 `start` 或 `startNodeId`，以及 `end` 或 `endNodeId`。
- `line.add` 寻路需要 `prepared=true`；失败会抛错（如 “no path found”），换端点/调 stiffness 再试。
- `lv_render` 返回的 `image` 是 data URL（PNG）；每次视觉判断都以它的 `bbox/scaleX/scaleY` 为准。
- 历史栈上限 100 条；AI 大任务务必用 `lv_tx` 合并，避免把用户的历史挤掉。
- 常规节点/边 id 前缀：人工与引导线 `mn*`/`me*`；自动提取为其它前缀。不要假设 id 连续。
- 拿不准现有图内容时先 `lv_get_graph {detail:"summary"}`，不要在没看全图的情况下 `clear_all`。

## 8. 完整示例

```jsonc
// 任务：把图中直线段描出来，转贝塞尔并导出
lv_tx { "action": "begin", "label": "AI: 描直线段" }
lv_render { "maxSide": 1024 }                                  // 看全图，换算端点
lv_render { "bbox": [0, 40, 320, 90], "scale": 1, "grid": true } // 1:1 细节 + 刻度
lv_probe { "point": { "x": 44, "y": 60 }, "radius": 20 }        // snapped=(44,60) onInk=true widthPx≈8
lv_probe { "point": { "x": 296, "y": 60 }, "radius": 20 }
lv_add_line { "start": { "x": 44, "y": 60 }, "end": { "x": 296, "y": 60 } }
// → { edgeId:"me20", endNodeId:"mn19", lengthPx:252 }
lv_tx { "action": "commit" }
lv_bezier { "action": "convert" }
lv_width { "action": "auto" }
lv_file { "action": "save", "kind": "svg", "path": "result.svg" }
```
