# 沪深300线性回归通道：实现说明

版本：研究结果说明 v1，2026-10-29。

## 1. 图要表达什么

先用过去一段时间的月收盘价算出一条趋势中线，再向上、向下各平移相同距离，形成通道。
这张图描述的是指数相对其历史价格趋势的位置，不是估值模型，也不是买卖指令。

本次比较过 Linear Regression Channel、trendln、ZigZag筛点后分别拟合。用户认可线性回归通道更符合“观察长期波动范围”的目标，因此后续服务以它为主方法。
trendln 和 ZigZag 仅保留为研究记录，不作为首版服务依赖。

## 2. 固定口径

| 项目 | 当前设置 |
|---|---|
| 标的 | 沪深300价格指数，000300 / sh000300 |
| 坐标 | 普通价格坐标，不取对数 |
| 图形 | 月K线，叠加上轨、中线、下轨 |
| 拟合输入 | 每月收盘价；K线最高最低价只用于展示和核对 |
| 窗口 | 120个月，约10年 |
| 步进 | 36个月，即3年 |
| 通道宽度参数 | 2 |
| 后续观察 | 拟合后保持模型固定，展示后续最多36个月 |
| 未完成月份 | 不参与拟合 |
| 历史范围 | 2005-04起，首月为正式发布后的部分月份 |

沪深300于2005-04-08正式发布，基日为2004-12-31，基值1000点。当前月K样本从发布所在月开始；不将发布前回溯数据拼接进本轮拟合。
[中证指数官方资料](https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/indices/detail/files/zh_CN/000300factsheet.pdf)

## 3. 数据获取与整理

### 主数据：腾讯财经月K

请求地址：

```text
https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sh000300,month,,,1000,qfq
```

当前实际使用返回结果的 `data.sh000300.month`。
每条记录的前6项为：日期、开盘、收盘、最高、最低、成交量。
特别注意收盘在最高/最低之前，不要照常见 OHLC 顺序直接解包。

接口请求沿用 `qfq` 参数格式，但本次返回键为 `month`，使用的是指数点位，不是ETF前复权净值。
这个公开接口不应被当作有稳定性承诺的商业API：部署时需要超时、重试、缓存及数据检查。

原始快照保存在：

```text
F:/personal-projects/study/outputs/csi300-channel/tencent_monthly_raw.json
```

### 核对数据：新浪日线

本次通过 AKShare 获取：

```python
ak.stock_zh_index_daily(symbol="sh000300")
```

日线原始结果保存在 `outputs/csi300-rolling/sina_daily.csv`。
供应商也返回发布前回溯数据，本次只使用2005-04-08以后的日线。
按月聚合为：首日开盘、最高价最大值、最低价最小值、末日收盘。

将新浪聚合结果与腾讯258个月的最高、最低、收盘逐月比较，差异约在0.005点以内；现有脚本断言容差为0.011点，反映显示精度差异。
不能把这个很小的容差直接套用于所有未来供应商差异；超出容差时应记录并核查来源。

日期归一化为自然月标识 `YYYY-MM`；月末实际交易日不一定是自然月最后一天。
截至本次快照，2026-10未结束，拟合只取至2026-09。

## 4. 通道公式

对一个窗口取120个收盘价 `y[0] ... y[119]`，令月序号 `x=0 ... 119`。
每个月等间距，不按自然日数量或交易日数量加权。

### 中线

```text
b = Σ((x - mean(x)) × (y - mean(y))) / Σ((x - mean(x))²)
a = mean(y) - b × mean(x)
mid(x) = a + b × x
```

其中 `b` 为每个月的点数斜率，`a` 为窗口第一个月的拟合值。

### 当前版本的通道宽度

本图复用 LonesomeTheBlue 的 Linear Regression Channel 核心思路，并参照公开的继承示例移植至Python。
[原指标](https://www.tradingview.com/script/efXI515C-Linear-Regression-Channel/)
、[公开展示核心计算的继承示例](https://www.tradingview.com/script/go0gMpJm-Linear-Regression-Channel-Screener-Daveatt/)

当前移植版本保留了公开公式中的一个实现细节：计算偏离量时，基线前移一根K线。

```text
deviation = sqrt(mean((y[x] - (a + b × (x + 1)))²))
upper(x) = mid(x) + 2 × deviation
lower(x) = mid(x) - 2 × deviation
```

它与教科书常见的残差均方根 `sqrt(mean((y-mid(x))²))` 略有区别。
建议算法版本记为 `lrc-ltb-port-v1`；服务首版沿用当前公式，保证与现有图一致。
若以后改用标准残差均方根，应另升版本并重算对照，不能悄悄替换后继续宣称同一条通道。
这不是价格本身的标准差，也不应称为“95%置信区间”。

### 最小计算示例

```python
import numpy as np

def fit_channel(closes, extra_months=36, multiplier=2.0):
    y = np.asarray(closes, dtype=float)
    if len(y) != 120 or not np.isfinite(y).all() or (y <= 0).any():
        raise ValueError("需要120个有效、连续月份的正收盘价")
    x = np.arange(120, dtype=float)
    slope, intercept = np.polyfit(x, y, 1)
    deviation = np.sqrt(np.mean((y - (intercept + slope * (x + 1))) ** 2))
    display_x = np.arange(120 + extra_months, dtype=float)
    mid = intercept + slope * display_x
    return {
        "slope": float(slope), "intercept": float(intercept),
        "deviation": float(deviation), "mid": mid,
        "upper": mid + multiplier * deviation,
        "lower": mid - multiplier * deviation,
    }
```

该示例只负责数值计算。月份连续性、交易日检查、数据落盘和图形样式在外层处理。
在拟合期结束后，`a`、`b`、`deviation`全部固定，仅让`x`向后增加。

## 5. 时间窗口如何生成

```text
window_months = 120
step_months = 36
start_indices = range(0, total_months - 120 + 1, 36)
window_count = floor((total_months - 120) / 36) + 1
```

样本不足120个月时窗口数为0，应直接返回“数据不足”，而不是生成负窗口数。
本次258个月得到4组：

| 组 | 拟合区间 | 后续只观察、不重算 |
|---|---|---|
| 1 | 2005-04至2015-03 | 2015-04至2018-03 |
| 2 | 2008-04至2018-03 | 2018-04至2021-03 |
| 3 | 2011-04至2021-03 | 2021-04至2024-03 |
| 4 | 2014-04至2024-03 | 2024-04至2026-09，现有30个月 |

下一固定窗口为2017-04至2027-03，尚未完成，不提前采用。
相邻拟合窗口重叠7年，因此不是4个独立样本。

## 6. 绘图规范

- 以真实月K展示价格，普通纵轴；红涨绿跌。
- 上下轨用实线，中线用虚线。
- 拟合截止处画竖线；右侧后续观察区加底色，通道延伸改为虚线。
- 明示拟合起止、窗口120个月、步进36个月、宽度2、数据截至时间。
- 同一批沪深300图统一纵轴，不为个别窗口放大效果而调整范围。
- 保留越轨、负拟合值和失效结果，不平移线条使图更漂亮。

当前数据和方法下，第4组示例：

![第4组线性回归通道](../../outputs/csi300-rolling/window_4/linear.png)

## 7. 当前实现文件与复现

现有研究脚本：

```text
F:/personal-projects/study/outputs/csi300-rolling/draw_windows.py
```

运行：

```powershell
python 'F:\personal-projects\study\outputs\csi300-rolling\draw_windows.py'
```

这个脚本仍同时生成此前三种算法的比较图；最终采用的线性回归图位于：

```text
outputs/csi300-rolling/window_1/linear.png
outputs/csi300-rolling/window_2/linear.png
outputs/csi300-rolling/window_3/linear.png
outputs/csi300-rolling/window_4/linear.png
```

每组的 `parameters_and_pivots.json` 中，读取 `methods.linear.coefficients` 可获得斜率、截距和偏离量。
现有脚本依赖临时研究目录中的Python包和比较模块，并硬编码了2026-09截止时间及4个窗口断言；不能原样当成持续运行的服务。
服务化时应提取独立纯计算模块、正式声明NumPy/Pandas/绘图依赖，并将截止月份、缓存和窗口生成参数化。线性回归本身不需要trendln或ZigZag依赖。

## 8. 验证与评价

已经运行的检查包括：月份连续、日线日期有序唯一、OHLC无空值且逻辑正确、双来源月度价格核对、回归系数独立最小二乘交叉验证，以及每组恰好120个月。
所有观察区价格均不参加拟合。

固定通道后，四组后续月收盘落在通道内的比例分别约100%、86.1%、69.4%、100%。只统计月收盘，不表示盘中始终在通道内；通道越宽也更容易覆盖价格。
因此可以说“这几组图能较直观地概括沪深300的历史波动范围”，不能据此认定10年是最优窗口、覆盖率就是交易胜率，或未来一定回到通道内。

下一步服务如何选择当前模型、判断位置、每周通知，见[服务设计草案](./service-design.md)。
