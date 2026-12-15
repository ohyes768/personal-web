# 实施计划

0. 前置确认：10-12 独立价格详情页与共享曲线组件已合入；未合入则本任务排在其后
1. 读法拍、价格质量、租金相关规范；检查共享文件（SecondHandOverview.tsx、CommunityDetailTabs.tsx、globals.css）最新 diff
2. 测量数据量：法拍成交记录数、有同月签约分母的比例；租金 runs 数量与扫描耗时，决定是否需要进程内缓存
3. 测试先行：`auction_discount.signed_price_as_of` / `discount_stats`（时点配对、去重、脏数据、分母缺失、评估价独立）；`yield-history` 的 run 遍历、售价回溯、降级点、404/503、空态
4. 实现 `auction_discount.py` 与 auction-history 响应扩展；法拍前端折价率徽标 + 小区/市场汇总说明区
5. 抽共享 Sparkline（`src/lib/trend-chart.tsx`），SecondHandOverview 改引用保持原导出；实现 yield-history 端点与前端租售比曲线卡（双序列切换、窗口切换、降级标记）
6. 浏览器验收：真实数据核对 3 条折价率算式、曲线点数 ≤ run 数、空态/加载/失败/窄屏/键盘
7. 回归：backend/housing-map pytest（basetemp 在项目内）、frontend node 测试、pnpm lint、tsc --noEmit、pnpm build
8. 更新规范与验证记录；提交仅含本任务改动

当前仅创建规划文档，不修改业务代码、不提交推送。
