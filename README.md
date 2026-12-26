# Loulan-prompt

ComfyUI 的批量提示词节点。把 `Loulan-prompt` 的字符串输出接到工作流的提示词输入，然后用 ComfyUI 的运行按钮提交。支持中文和英文界面。

A paginated prompt library for ComfyUI. Connect the node’s STRING output to a prompt input in your workflow and use the standard Run button.

## 0.3.1 更新说明 · Release notes

修复部分新版前端点击运行后首条提示词无法提交的问题。提示词所在的输出分支校验失败时，该条会保留在下次可选列表里。暂停期间丢失提交回执时，无法核实的任务不会被重复提交。首条被拒后重试仍沿用原种子。导入带有 `prompts` 或 `rows` 字段的结构化提示词时会保留完整内容。[完整更新说明与示例下载](https://github.com/update-loulan/comfyui-prompt-batch-writer/releases/tag/v0.3.1)

Version 0.3.1 restores batch submission on newer frontends, keeps rejected prompts eligible, guards against duplicate submissions after a lost receipt and preserves the original seed on retry. Structured captions retain nested prompt and row data. [Release notes and examples](https://github.com/update-loulan/comfyui-prompt-batch-writer/releases/tag/v0.3.1)

### 0.3.0

修复部分 ComfyUI 前端点运行后一直显示 0 条已提交的问题。新版本支持按批次查进度、刷新后恢复、单独停止本批、跳过成功记录和导出所选提示词。新增结构化 JSON、JSONL 和 GBK 文件支持。[完整更新说明](https://github.com/update-loulan/comfyui-prompt-batch-writer/releases/tag/v0.3.0)

Version 0.3.0 fixes queue submission on newer frontends. Track and stop individual batches, recover after a reload, skip completed prompts and export your selection. Structured JSON, JSONL and GBK imports are supported. [Full release notes](https://github.com/update-loulan/comfyui-prompt-batch-writer/releases/tag/v0.3.0)

### 0.2.0

取消了 100 条提示词上限。可以搜索整份词库，按范围、手选或随机抽取来跑；带引号的多行 CSV 提示词会完整保留。提交前可查看任务总数，运行中可暂停和继续，已确认失败的任务可按原提示词和种子单独重试。[完整更新说明](https://github.com/update-loulan/comfyui-prompt-batch-writer/releases/tag/v0.2.0)

Version 0.2.0 removes the 100-prompt limit and adds library search, seeded sampling, pause and resume, and individual retries. [Full release notes](https://github.com/update-loulan/comfyui-prompt-batch-writer/releases/tag/v0.2.0)

## 导入和选择 · Import and select

- **导入**支持 TXT、CSV、JSON 和 JSONL，可选文件、文件夹或粘贴文本。先预览条数和解析错误，再决定追加或替换。文件支持 UTF-8、带 BOM 的 UTF-16 以及 GBK / GB18030。
- **TXT 和 CSV** 中，TXT 默认整份为一条提示词，可切换为每行一条。CSV 识别 `prompt`、`text`、`提示词` 等列名，缺少可识别的表头时取第一列。引号前允许空格或制表符，带引号的逗号和多行文本保留在同一条。
- **JSON 和 JSONL** 支持单个对象、JSON 数组及含 `prompts` 或 `rows` 数组的 JSON 对象。JSONL 每行一条字符串或对象。普通记录提取提示词列。含 `high_level_description`、`style_description` 或 `compositional_deconstruction` 的结构化提示词保留完整对象。
- **浏览**每页显示 25 条，可搜索整份图库。搜索影响浏览结果，运行范围由选择模式决定。
- **选择**支持全部、按原始序号选范围、手动勾选以及随机抽 N 条。空白和禁用行会跳过。范围包含起止两端，随机抽取不会重复选择同一行。
- **打乱顺序**单独控制执行次序。默认按图库顺序提交。使用同一份图库和抽取种子可重现抽样，改变排序种子可打乱同一组结果。采样器种子仍由工作流控制。
- **跳过已生成和重复项** 开启后，在选中范围内按包含触发词的完整文本去重，并跳过该节点已有成功记录的提示词。更换模型、LoRA 或种子不会清除这些记录。想用相同的词做对比时，请关闭此选项。批次数仍然生效。
- **导出所选** 按当前顺序保存 JSONL，包含全局触发词，不按批次数展开。再次导入时注意避免重复添加触发词。
- **运行**前查看任务数，即有效行数乘以 ComfyUI 的批次数。全局触发词会加在每条正文前。工作流保存完整图库。批次生成的 PNG 在启用工作流元数据时仅保留该项提示词，拖回画布可复现单项。

Import TXT, CSV, JSON or JSONL, preview the results, then append or replace. Browse and search the whole library. Choose all eligible rows, an inclusive range, a manual selection or a seeded sample without replacement. Optional shuffling uses a separate seed. The preview shows the selected row count multiplied by the ComfyUI batch count.

## 队列与重试 · Queue and retry

运行时会固定本批的选词和工作流，每批最多同时保留 6 个已提交且尚未结束的任务。可在节点上切换批次，分别查看等待、运行、完成、失败和取消数量。

- **暂停提交** 保留未发出的任务，点击「继续提交」接着跑。**停止后续提交** 放弃未提交部分。两种操作都让已入队的任务继续执行。
- **停止本批** 停止提交，并按任务 ID 移除本批排队项、中断本批运行项。旧后端若不支持按 ID 中断，则仅移除等待项，避免影响其他任务。
- **刷新恢复** 请先保存工作流。关页后浏览器停止补充任务，已入队部分照常执行。用同一浏览器、站点和用户打开相同工作流与节点，等待核对后再点「继续提交」。如果出现「待核对」，先检查 ComfyUI 队列和历史，避免重复生成。新工作流 ID 或新节点 ID 不共享记录。
- **重试** 对已确认失败的任务沿用原提示词和种子。批次进度保存在浏览器本地，未结束和可重试批次包含工作流快照和所选词。结束后删除快照，保留状态与去重摘要。**清理记录** 删除本节点已结束批次（包括失败批次）及对应去重记录，生成的图片会保留。禁用浏览器存储或清除站点数据会影响恢复。

直接调用后端 API 时，每次提交执行一个 `prompt` 值。

使用需要账号验证的合作伙伴节点时，提交期间请保持原工作流处于选中状态。本地工作流支持 ComfyUI 内置的固定、递增、递减和随机种子模式。依赖第三方扩展在每次入队时动态改写其他参数的工作流，应先用小批量核对参数。

The browser keeps up to six outstanding jobs per batch. Pause or stop feeding to leave accepted jobs in the queue. Stop batch targets only that batch’s IDs. Older servers may leave the running job active. After reloading the same workflow in the same browser, wait for reconciliation and resume manually. Retry uses the original prompt and seed. Local browser storage retains the workflow snapshot and selected prompts while a batch is unfinished or retryable. Clearing history removes finished records and their deduplication data.

## 示例 · Examples

两个示例都使用 ComfyUI 内置的「预览为文本」，无需下载模型。首次运行请把批次数设为 1。

| 工作流 | 运行结果 |
| --- | --- |
| [基础批量预览](example_workflows/batch-prompt-preview.json) | 按顺序预览两条提示词，第二条的换行会保留。可在「导入」页替换词库。 |
| [结构化 JSON 与去重](example_workflows/batch-json-dedup.json) | 第 1、3 行是同一条 JSON，第 2 行为多行文本。首次只提交 2 条，成功后再次运行会跳过这两条。关闭「跳过已生成和重复项」即可提交全部 3 行。 |

Try [basic preview](example_workflows/batch-prompt-preview.json) or [structured JSON and deduplication](example_workflows/batch-json-dedup.json) with a batch count of one. Both examples run without a model. The second example submits two unique prompts from three rows and skips successful prompts on the next run.

CSV 中的第一条提示词跨两行。导入下例会得到两条提示词。

```csv
prompt,style
"A white cat
sitting beside a window",photo
A small wooden boat,illustration
```

JSON 可以直接写成字符串数组。

```json
["A white cat beside a window", "A small wooden boat"]
```

## 安装与兼容 · Installation and compatibility

将此目录放入 ComfyUI 的 `custom_nodes`，重启服务并刷新前端，在节点搜索里输入 `Loulan-prompt`。已有 0.1.1 工作流会迁移到图库界面。旧预设仍可读取，应用预设会还原它保存的全局触发词。

Install under `ComfyUI/custom_nodes`, restart ComfyUI and refresh the frontend. Existing 0.1.1 workflows and presets are supported. Batch selection runs in the browser. Direct API submissions execute one value of the node’s `prompt` input per queue item.

## License / 许可证

[MIT](LICENSE)
