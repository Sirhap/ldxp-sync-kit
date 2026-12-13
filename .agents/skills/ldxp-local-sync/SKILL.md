---
name: ldxp-local-sync
description: 用 ldxp-sync-kit 从本机预览、正式同步或续跑已收录店铺和商品。
---

# 本地同步

在现有 `ldxp-sync-kit` 根目录执行。缺少工具时从 [Sirhap/ldxp-sync-kit](https://github.com/Sirhap/ldxp-sync-kit) 获取。已有配置直接用。首次配置复制 `local-sync/config.example.env` 到 `local-sync/config.env`，填写目标 `API_BASE` 和该站的 `INGEST_SECRET`。密钥留在本机配置，不输出到对话或日志。

```bash
npm run --silent sync:local -- --shop=S123456
npm run --silent sync:local -- --shop=S123456 --apply
npm run --silent sync:local -- --shop=S123456 --apply --resume
```

- 按用户授权选择预览或 `--apply`。仅授权同步全部店铺时省略 `--shop`。`--apply` 可能移除报价、店铺及历史。整店报价复核即使在预览中也需要密钥。
- 续跑沿用原命令和配置，加 `--resume`。上一轮显式指定 `--checkpoint` 时，续跑沿用该路径。默认单并发、随机间隔 1～2 秒；正式推送默认按 5 家店合并成一次请求，`--batch=1` 退回逐店推送。`--fast` 沿用配置的 1～2 秒随机间隔，采集和提交分别限速，全程不提速。推送期间可以继续采集，目标站写入串行执行。单店遇到源站风控时跳过该店，继续下一家，不重试、不删除、不记完成断点。目标站返回 401、403 或 429 时停止发送，未确认成功的店铺不记入完成断点。分片、打烊删除和 16688 专项见 `local-sync/README.md` 的对应段落。普通执行直接运行，参数有疑问时才看 `--explain` 或相关文档。
- 用 `sync-start` 给出的路径读本轮日志，运行中可用 `tail -n 12` 看进度。持续等待原任务，出现 `sync-finish` 后读汇总。旧版直接输出明细时，以进程退出和末尾的「结果」为准。退出码 1 有汇总表示存在失败，`riskSkipped` 已计入 `failed`。报告汇总、日志和断点路径。源站风控跳店，目标鉴权失败或限流后先查原因。
