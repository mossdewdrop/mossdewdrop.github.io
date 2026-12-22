# line-vectorizer AI 操作指南

你是通过本机桥接（`lv-bridge`）操作 line-vectorizer 画布的 AI。页面是“手和眼”，你只负责决定**在哪里下点、连到哪里**，沿墨线走线的几何由程序完成。

## 前提

- 用户在浏览器打开了 line-vectorizer 页面并在「AI 协作」弹窗里粘贴了配对码（已连接）。
- 工作目录（`--workdir`）里的文件你可以用 `lv_file` 读写；其它路径会被拒绝。
- 所有写操作都可撤销：每次修改是一条 history 命令；用 `lv_tx begin/commit` 可把一个任务合并成一条撤销记录。
- 坐标系统一为**图像像素**（世界坐标）：原点左上，x 向右，y 向下，范围 `0..image.width × 0..image.height`。`lv_render` 返回的 `bbox / scaleX / scaleY` 给出了像素到世界的换算：
  `worldX = bbox[0] + pxX / scaleX`，`worldY = bbox[1] + pxY / scaleY`。

## 标准流程

1. **读状态**：`lv_get_state` → 看 `hasImage / prepared / image{width,height} / graph{edges} / history`。`prepared=false` 表示底图预处理还没完成（或当前是无底图模式），`lv_add_line` 需要 `prepared=true`。
2. **看全图**：`lv_render {}` 看整幅线稿 + 现有矢量线（橙色）。
   - 图层：`layers.edges/nodes/labels` 默认开。已描的线是橙色，节点是绿点(ENDPOINT)/红点(JUNCTION)/紫点(SPLIT)。
   - 需要坐标参考时加 `layers.grid=true`，标签上会显示刻度；`edgeLabels=true` 显示边的 id。
   - 需要高亮某条边用 `highlight:[edgeIds]`（青蓝粗线）。
3. **看细节**：对要描的区域取小块 1:1 渲染：`lv_render {bbox:[x0,y0,x1,y1], scale:1}`（默认长边上限 1024，可设 `maxSide`）。需要纯墨线不带覆盖层用 `lv_image {bbox}`。
4. **选端点**：目测墨线的起点/终点/岔点，先 `lv_probe {point, radius}` 吸附到中心线——返回 `snapped`（建议使用的世界坐标）、`widthPx`、`onInk`。端点落点应在墨线上（`onInk=true`）。
5. **连线**：`lv_add_line {start, end}`（世界坐标；程序会先吸附再沿墨线寻路）。返回 `edgeId / startNodeId / endNodeId / lengthPx`。
   - 连续描一条长线：把上一段的 `endNodeId` 作为下一段的 `startNodeId`，即 `lv_add_line {startNodeId, end}`，不会新建多余端点。
   - 需要急转弯的分叉可拆成多段，或调 `stiffness`（0.2≈更爱直行，3≈允许急转；默认 1）。
   - 两端吸附后重合（≤2.5px）会自动闭合成环（`isClosed=true`）。
   - 多条线一次提交用 `lv_batch {ops:[{method:"line.add", params:{...}}, ...]}`。
6. **核对**：用 `lv_render {highlight:[newEdgeIds], edgeLabels:true}` 或 `lv_get_graph` 检查新线与墨线是否贴合；跑偏就 `lv_history {action:"undo"}` 重来，或 `lv_edit {action:"split"}` / `delete_edges` 修正。
7. **收尾**：
   - 转贝塞尔：`lv_bezier {action:"convert"}`（全图）或 `{action:"convert", edgeIds:[...]}`；可用 `{action:"refit"}` 贴合优化。
   - 宽度：`lv_width {action:"auto"}` 按墨线实测，或 `{action:"uniform", edgeId, px|mm}`。
   - 整理交叉：`lv_edit {action:"smart_crosses"}`。
   - 导出：`lv_file {action:"save", kind:"svg", path:"out.svg"}`；存工程 `{action:"save", kind:"lvc", path:"out.lvc"}`。

## 工具速查

| 工具 | 作用 |
|---|---|
| `lv_guide` | 本指南 |
| `lv_get_state` | 画布状态、历史、设置 |
| `lv_get_graph {detail, bbox?, ids?}` | 节点/边。`summary` 含 id/端点/bbox/长度；`full` 含 rawPoints/beziers/widthHandles |
| `lv_render` / `lv_image` | 离屏渲染（视觉），返回图像 + 世界↔像素标定 |
| `lv_probe {point, radius?}` | 吸附到墨线中心线，返回吸附点与线宽 |
| `lv_add_line` | 引导寻路画线（可撤销） |
| `lv_batch {ops}` | 一次往返执行多条方法 |
| `lv_edit` | `split / delete_edges / delete_nodes / clear_all / merge_lines / merge_endpoints / dissolve / smart_crosses` |
| `lv_bezier` | `convert / refit / get_anchors / add_anchor / remove_anchor / move_anchor / move_handle / set_handle_align` |
| `lv_width` | `get / uniform / set_handles / scale / auto` |
| `lv_history` | `get / undo / redo / jump / clear` |
| `lv_tx {action, label?}` | 把一组编辑合并为一条撤销记录 |
| `lv_view {center?/bbox?, scale?}` | 移动用户视图（让用户看到你在做什么） |
| `lv_file {action, ...}` | 工作目录内读写 `.lvc/.svg/图片`，或 `export_svg` 取回 SVG 文本 |

原始 HTTP 方法名（`lv_batch` 里的 `method`）：`state.get`、`graph.get`、`view.render`、`image.get`、
`probe`、`line.add`、`edge.split`、`edges.delete`、`nodes.delete`、`lines.clear`、`lines.merge`、
`nodes.dissolve`、`nodes.mergeEndpoints`、`crosses.smart`、`bezier.convert`、`bezier.refit`、
`bezier.getAnchors`、`bezier.addAnchor`、`bezier.removeAnchor`、`bezier.moveAnchor`、`bezier.moveHandle`、
`bezier.setHandleAlign`、`width.get`、`width.uniform`、`width.setHandles`、`width.scale`、`width.auto`、
`history.get`、`history.undo`、`history.redo`、`history.jump`、`history.clear`、`tx.begin`、`tx.commit`、
`view.focus`、`export.svg`、`project.exportLvc`、`project.importLvc`、`image.import`、`svg.import`、`batch`。

## 常用例子

```jsonc
// 打开本地图片开始新任务（文件须在 bridge 工作目录内）
lv_file { "action": "open", "path": "lineart.png" }

// 把所有编辑合并成一次撤销
lv_tx { "action": "begin", "label": "AI: 描出外轮廓" }
lv_add_line { "start": {"x": 120, "y": 340}, "end": {"x": 520, "y": 360} }
lv_add_line { "startNodeId": "mn12", "end": {"x": 640, "y": 700} }
lv_tx { "action": "commit" }

// 批量描线
lv_batch { "ops": [
  { "method": "line.add", "params": { "start": {"x": 10, "y": 20}, "end": {"x": 300, "y": 25} } },
  { "method": "line.add", "params": { "start": {"x": 300, "y": 25}, "end": {"x": 310, "y": 200} } }
] }

// 导出
lv_bezier { "action": "convert" }
lv_width { "action": "auto" }
lv_file { "action": "save", "kind": "lvc", "path": "result.lvc" }
lv_file { "action": "save", "kind": "svg", "path": "result.svg" }
```

## 注意

- `lv_add_line` 的 `start/end` 必须是 `{x, y}` 数值世界坐标；也可以用 `startNodeId/endNodeId` 引用已有节点（端点连接用）。至少提供 start 或 startNodeId，以及 end 或 endNodeId。
- 寻路可能贴着最近的中心线走，不代表一定能按你想要的支路走；遇到交叉口分歧时换一个稍微偏移的端点再试。
- 节点命名：人工/引导线节点 `mn*`、边 `me*`；自动提取节点/边其它前缀。
- 无底图（仅 SVG 恢复）时 `prepared=false`，不能寻路画新线，只能做已有图的编辑/导出。
- 渲染图里的像素坐标换算务必用返回的 `bbox` 与 `scaleX/scaleY`，不要用屏幕坐标。
