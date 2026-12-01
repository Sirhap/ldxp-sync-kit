# 店铺本地同步工具

从本机采集已收录的联动、云猫、16688 和 KA123 店铺商品，并推送快照到目标站。目标站支持记录每次同步时间时，未变化的店铺也会上报。支持请求间隔配置、源站风控跳过、固定分片和中断续跑。

当前工具包含分类规则快照版本 11，与目标站分类规则配套；规则或版本更新后应更新工具再同步，避免不必要的重复推送。

需要 Node.js 22 或更高版本。克隆后配置目标地址和密钥：

```bash
git clone https://github.com/Sirhap/ldxp-sync-kit.git
cd ldxp-sync-kit
cp local-sync/config.example.env local-sync/config.env
```

编辑 `local-sync/config.env`，填写 `API_BASE` 和目标服务的 `INGEST_SECRET`。默认每次请求随机间隔 1～2 秒。配置文件不会提交到 Git，请勿公开密钥。

```bash
npm run --silent sync:local -- --shop=King                 # 预览
npm run --silent sync:local -- --shop=King --apply         # 同步
npm run --silent sync:local -- --apply --shard=1/3         # 分片同步
npm run --silent sync:local -- --apply --shard=1/3 --resume # 续跑
```

终端显示启动、完成和日志路径。长任务可从日志查看进度。

更多选项、删除行为和安全边界见 [同步说明](local-sync/README.md)。可供兼容 Agent 使用的 Skill 位于 [.agents/skills/ldxp-local-sync](.agents/skills/ldxp-local-sync/SKILL.md)。仓库不包含真实密钥或运行数据。

## 执行前查看数据流

运行 `npm run --silent sync:local -- --explain` 可离线查看请求方向、同步与删除条件。店铺状态由店铺源站返回，写入和删除请求发送到配置的目标站。

`--apply` 可能删除确认不存在、被封禁或完整采集后无可收录商品的店铺，并同时移除报价和历史快照。打烊须观察满 7 天并再次确认。16688 默认执行打烊删除，其他平台还需加 `--delete-unavailable`。定时运行的执行环境需固定代码版本并管理密钥，工具不会自动创建定时任务。
