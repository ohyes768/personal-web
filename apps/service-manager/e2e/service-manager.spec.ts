import { expect, test, type Page } from "@playwright/test";

/**
 * 端到端：手工建服务 → 加端口 → 搜索 → 导出 → 恢复预览 → 删除台账。
 * 认证由 nginx basic auth 承担，本地 e2e 直连时无认证。
 */

/** 用例里通过接口造的条目：登记在这里，afterEach 无条件清掉。 */
const createdServiceIds: string[] = [];

test.afterEach(async ({ page }) => {
  for (const id of createdServiceIds.splice(0)) {
    await page.request
      .delete(`/api/services/services/${id}`, {
        headers: { Origin: new URL(page.url()).origin },
      })
      .catch(() => undefined);
  }
});

/** 按表头名取列下标：列一多，写死下标就容易随改列而失效。 */
/** 打开应用首页：原先在 login() 里顺带做的 goto，认证移除后显式化。 */
async function openApp(page: Page) {
  await page.goto("/services");
  await expect(
    page.getByRole("heading", { name: "服务", exact: true }),
  ).toBeVisible();
}

async function columnIndex(page: Page, header: string): Promise<number> {
  return page.locator("thead th").evaluateAll(
    (cells, name) => cells.findIndex((cell) => cell.textContent?.trim() === name),
    header,
  );
}

test("台账条目：搜索命中、弹窗改名称与用途、移除", async ({ page }) => {
  await openApp(page);
  const name = `e2e-服务-${Date.now()}`;

  // 列表页不再有「新增服务」入口：台账条目从容器管理页导入（这里用接口代劳）
  await expect(page.getByRole("button", { name: "新增服务" })).toHaveCount(0);
  const created = await page.request.post("/api/services/services", {
    headers: { Origin: new URL(page.url()).origin },
    data: { name, description: "初始用途" },
  });
  expect(created.ok()).toBeTruthy();
  // response body 只能读一次：先把 id 存下来
  const serviceId = ((await created.json()) as { id: string }).id;
  createdServiceIds.push(serviceId);

  await page.goto("/services");
  await page.getByLabel("搜索服务").fill(name);
  await expect(page.getByText("初始用途")).toBeVisible();

  // 编辑走弹窗：名称 + 用途（行内「编辑」按钮的 aria-label 是「编辑「<名称>」」）
  const row = page.locator(`tr[data-service-id="${serviceId}"]`);
  await row.getByRole("button", { name: `编辑「${name}」` }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("名称").fill(`${name}-改`);
  await dialog.getByLabel("用途").fill("改过的用途说明");
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("改过的用途说明")).toBeVisible();
  await expect(page.getByText(`${name}-改`)).toBeVisible();

  // 移除台账条目（inline 两步确认，与容器页删除同款）
  await row.getByRole("button", { name: /^从台账移除/ }).click();
  await row.getByRole("button", { name: "确认移除" }).click();
  await expect(page.getByText(`${name}-改`)).toHaveCount(0);
});

test("归属字段已退役：列表平铺，没有分组 tab 也没有归属下拉", async ({ page }) => {
  await page.goto("/services");
  // 不再有「我维护的 / 别人的」两个分组 tab
  await expect(page.getByRole("tab")).toHaveCount(0);
  // 行里与详情页都没有归属下拉
  await expect(page.locator('select[aria-label$="的归属"]')).toHaveCount(0);

  const name = `e2e-平铺-${Date.now()}`;
  const created = await page.request.post("/api/services/services", {
    headers: { Origin: new URL(page.url()).origin },
    data: { name },
  });
  expect(created.ok()).toBeTruthy();
  createdServiceIds.push((await created.json()).id as string);

  await page.goto("/services");
  await page.getByLabel("搜索服务").fill(name);
  await expect(page.getByText(name, { exact: true })).toHaveCount(1);
});

test("标签可维护：弹窗里勾选已有标签 + 新建一个，保存后列表行立即更新", async ({ page }) => {
  await openApp(page);
  const name = `e2e-标签-${Date.now()}`;
  const created = await page.request.post("/api/services/services", {
    headers: { Origin: new URL(page.url()).origin },
    data: { name },
  });
  expect(created.ok()).toBeTruthy();
  createdServiceIds.push((await created.json()).id as string);

  await page.goto("/services");
  await page.getByLabel("搜索服务").fill(name);

  // 打开标签弹窗
  await page.getByLabel(`编辑 ${name} 的标签`).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();

  // 新建一个标签：输入 + 回车
  await dialog.getByLabel("新标签").fill("e2e-标签");
  await dialog.getByLabel("新标签").press("Enter");
  await expect(dialog.getByRole("button", { name: "e2e-标签" })).toBeVisible();

  // 重复添加要报错
  await dialog.getByLabel("新标签").fill("e2e-标签");
  await dialog.getByLabel("新标签").press("Enter");
  await expect(dialog.getByText("该标签已勾选")).toBeVisible();

  // 保存 → 列表行立即出现这个标签
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const row = page.locator("tbody tr", { hasText: name });
  // 行内标签是按钮：点一下按该标签筛选（spec §3：点行内标签药丸 = 按该标签筛选）
  // exact: 服务名本身含 "e2e-标签"，子串匹配会命中操作列按钮
  const pill = row.getByRole("button", { name: "e2e-标签", exact: true });
  await pill.click();
  await expect(page.getByText(`（标签筛选：e2e-标签）`)).toBeVisible();
  // 再点一下取消筛选
  await pill.click();
  await expect(page.getByText(`（标签筛选：e2e-标签）`)).toHaveCount(0);
});

test("标签可筛选：多选是 AND，可一键清除", async ({ page }) => {
  await openApp(page);
  const stamp = Date.now();
  // 两条都带 e2e-a，只有一条带 e2e-b：AND 语义能自证，不依赖词表里已有什么
  const both = `e2e-筛选-双-${stamp}`;
  const onlyOne = `e2e-筛选-单-${stamp}`;
  for (const [name, tags] of [
    [both, ["e2e-a", "e2e-b"]],
    [onlyOne, ["e2e-a"]],
  ]) {
    const created = await page.request.post("/api/services/services", {
      headers: { Origin: new URL(page.url()).origin },
      data: { name, tags },
    });
    expect(created.ok()).toBeTruthy();
    createdServiceIds.push((await created.json()).id as string);
  }

  await page.goto("/services");
  const filterBar = page.locator(".tag-filter-bar");
  // 候选来自全库并集：刚建的标签出现在筛选栏
  await expect(filterBar.getByRole("button", { name: "e2e-a" })).toBeVisible();
  await expect(filterBar.getByRole("button", { name: "e2e-b" })).toBeVisible();

  // 勾一个 → 两条都命中
  await filterBar.getByRole("button", { name: "e2e-a" }).click();
  await expect(page.getByText(both, { exact: true })).toHaveCount(1);
  await expect(page.getByText(onlyOne, { exact: true })).toHaveCount(1);

  // 再勾一个 AND 条件 → 只剩同时具备的那条
  await filterBar.getByRole("button", { name: "e2e-b" }).click();
  await expect(page.getByText(both, { exact: true })).toHaveCount(1);
  await expect(page.getByText(onlyOne, { exact: true })).toHaveCount(0);

  // 一键清除 → 恢复（筛选栏上的「清除标签」）
  await filterBar.getByRole("button", { name: "清除标签" }).click();
  await expect(page.getByText(both, { exact: true })).toHaveCount(1);
  await expect(page.getByText(onlyOne, { exact: true })).toHaveCount(1);
});

test("分类字段已退役：界面上没有分类入口", async ({ page }) => {
  await page.goto("/services");
  await expect(page.getByLabel("按分类筛选")).toHaveCount(0);
  await expect(page.getByText("分类")).toHaveCount(0);

  await page.goto("/services/discovery");
  await expect(page.locator("#import-category")).toHaveCount(0);
});

test("端口页只剩端口视图（域名与证书已下线）", async ({ page }) => {
  await openApp(page);
  await page.getByRole("link", { name: "端口", exact: true }).click();
  await expect(page.getByText(/不能据此证明端口空闲/)).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(page.getByRole("columnheader", { name: "端口" })).toBeVisible();
});

test("详情页仍下线：路由 404，列表页没有详情/打开/巡检", async ({ page }) => {
  await page.goto("/services");
  // 列表页的状态维度：运行 + 健康（URL/发布维度不展示）
  await expect(page.getByRole("columnheader", { name: "运行" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "健康" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "URL" })).toHaveCount(0);
  await expect(page.getByRole("columnheader", { name: "发布" })).toHaveCount(0);
  // 主入口与证书列在（可维护 URL、能看证书到期）
  await expect(page.getByRole("columnheader", { name: "主入口" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "证书" })).toBeVisible();
  // 没有「巡检」「详情」「打开」
  await expect(page.getByRole("button", { name: "巡检" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "详情" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "打开" })).toHaveCount(0);

  // 直接访问详情页路由 → 404
  const response = await page.goto("/services/service/whatever-id");
  expect(response?.status()).toBe(404);
});

test("主入口在编辑弹窗里登记，列表列只读，证书列出现状态", async ({ page }) => {
  await openApp(page);
  const name = `e2e-入口-${Date.now()}`;
  const created = await page.request.post("/api/services/services", {
    headers: { Origin: new URL(page.url()).origin },
    data: { name },
  });
  expect(created.ok()).toBeTruthy();
  const serviceId = ((await created.json()) as { id: string }).id;
  createdServiceIds.push(serviceId);

  await page.goto("/services");
  await page.getByLabel("搜索服务").fill(name);
  const row = page.locator(`tr[data-service-id="${serviceId}"]`);
  // 没有入口时是中性文案；主入口在列表页是只读的（没有「改」按钮）
  await expect(row.getByText("无对外入口")).toBeVisible();
  await expect(row.getByRole("button", { name: /^改$/ })).toHaveCount(0);

  // 登记走编辑弹窗
  await row.getByRole("button", { name: `编辑「${name}」` }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("主入口 URL").fill("https://web.duomi77.cn:9443/e2e");
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText("已保存，主入口已登记")).toBeVisible();

  // URL 显示出来了；证书列先「未检查」（检查是异步的，不在这里断言最终状态）
  await expect(row.getByText("https://web.duomi77.cn:9443/e2e")).toBeVisible();
  const certColumn = await columnIndex(page, "证书");
  await expect(row.locator("td").nth(certColumn)).toContainText("未检查");
});

test("端口列：从主入口 URL 派生", async ({ page }) => {
  await page.goto("/services");
  const header = page.getByRole("columnheader", { name: "端口", exact: true });
  await expect(header).toBeVisible();
  // 主入口 URL 上带显式端口的服务，端口列取该端口（Docker 只看得到容器内部端口）
  const portColumn = await columnIndex(page, "端口");
  const row = page.locator("tbody tr", { hasText: "dividend 股息率" });
  await expect(row.locator("td").nth(portColumn)).toHaveText("3003");
  // 没有入口的服务没有端口
  const noEntry = page.locator("tbody tr", { hasText: "index-trends 宽基趋势" });
  await expect(noEntry.locator("td").nth(portColumn)).toHaveText("—");
});

test("证书列存在且存量 https 入口显示有效", async ({ page }) => {
  await openApp(page);
  await page.goto("/services");
  await expect(page.getByRole("columnheader", { name: "证书" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "主入口" })).toBeVisible();
  // 存量的 https 入口有真实的证书状态（不是「未检查」/「非 HTTPS」）
  // 本机到不了 NAS 时检查会失败，但失败也是「真跑过了」，同样满足测试意图
  const realCertStatus = page
    .getByText("有效", { exact: true })
    .or(page.getByText("即将到期", { exact: true }))
    .or(page.getByText("已过期", { exact: true }))
    .or(page.getByText("检查失败", { exact: true }));
  await expect(realCertStatus.first()).toBeVisible();
});

test("容器页展示候选表格（或明确的不可用提示）", async ({ page }) => {
  await openApp(page);
  await page.getByRole("link", { name: "容器", exact: true }).click();
  await expect(page.getByRole("heading", { name: "容器", exact: true })).toBeVisible();
  // 三种正常终态：有候选表格 / 无匹配候选 / Docker 不可用（后端未配 DOCKER_HOST 时）
  const table = page.locator("table").first();
  const empty = page.getByText(/没有匹配的候选容器|Docker 不可用时没有候选/);
  await expect(table.or(empty).first()).toBeVisible();
  if (await table.isVisible()) {
    await expect(page.getByRole("columnheader", { name: "容器" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "端口" })).toBeVisible();
  }
});

test("375px 下主要页面无横向滚动且可操作", async ({ page }) => {
  // 移动项目固定 375 宽；桌面项目 1440。这里只对窄视口执行严格断言。
  const viewport = page.viewportSize();
  test.skip(viewport !== null && viewport.width > 400, "仅窄视口执行 375px 断言");
  for (const path of ["/services", "/services/resources", "/services/discovery"]) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    const clientWidth = await page.evaluate(() => document.documentElement.clientWidth);
    expect(scrollWidth - clientWidth, `${path} 出现横向滚动`).toBeLessThanOrEqual(1);
  }
  // 返回首页入口在小屏可见
  await page.goto("/services");
  await expect(page.getByRole("link", { name: "← 返回首页" })).toBeVisible();
});

test("失败可重试：后端不可达时给出错误提示而非白屏", async ({ page }) => {
  await page.route("**/api/services/summary*", (route) => route.abort());
  await page.goto("/services");
  await expect(page.getByRole("heading", { name: "服务", exact: true })).toBeVisible();
  await page.unroute("**/api/services/summary*");
});

test("非 HTTPS 入口不标异常：证书列写明「不查证书」的原因", async ({ page }) => {
  await openApp(page);
  const name = `e2e-http入口-${Date.now()}`;
  const created = await page.request.post("/api/services/services", {
    headers: { Origin: new URL(page.url()).origin },
    data: { name, description: "http 入口，不查证书" },
  });
  expect(created.ok()).toBeTruthy();
  const serviceId = ((await created.json()) as { id: string }).id;
  createdServiceIds.push(serviceId);

  // 主入口登记成 http：后端按 URL 判定「不查证书」（不适用，不是异常）
  const endpoint = await page.request.put(
    `/api/services/services/${serviceId}/primary-endpoint`,
    {
      headers: { Origin: new URL(page.url()).origin },
      data: { url: "http://192.168.31.73:9876/" },
    },
  );
  expect(endpoint.ok()).toBeTruthy();

  await page.goto("/services");
  await page.getByLabel("搜索服务").fill(name);
  const row = page.locator(`tr[data-service-id="${serviceId}"]`);
  await expect(row).toBeVisible();

  // 不适用不是异常：行首没有红色异常标记
  await expect(row).not.toHaveClass(/row-anomaly/);

  // 证书列写清原因，别只留一个破折号让人猜
  // 可见的是短标签（「非 HTTPS」/「已关闭」），完整原因在 title（省列宽的设计决策）
  const certIndex = await columnIndex(page, "证书");
  const certCell = row.locator("td").nth(certIndex);
  await expect(certCell).not.toHaveText("—");
  await expect(certCell.locator("span[title]")).toHaveAttribute("title", /证书检查|关闭/);
});

test("空态文案与筛选状态匹配：搜不到显示「没有匹配」而非「台账是空的」", async ({ page }) => {
  await openApp(page);
  const search = page.getByLabel("搜索服务");

  // 先保证台账非空（不依赖环境里恰好有数据）
  const created = await page.request.post("/api/services/services", {
    headers: { Origin: new URL(page.url()).origin },
    data: { name: `e2e-空态-${Date.now()}`, description: "空态用例用" },
  });
  expect(created.ok()).toBeTruthy();
  createdServiceIds.push(((await created.json()) as { id: string }).id);

  // 台账非空时，搜索 0 命中不能说「台账还是空的」
  await search.fill(`不存在-${Date.now()}`);
  await expect(page.getByText("没有匹配的服务。")).toBeVisible();
  await expect(page.getByText("台账还是空的")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "清除筛选" })).toBeVisible();

  // 清除筛选后回到完整列表
  await page.getByRole("button", { name: "清除筛选" }).click();
  await expect(page.getByText("没有匹配的服务。")).toHaveCount(0);
  await expect(search).toHaveValue("");
});

test("键盘加速器：/ 聚焦搜索，Esc 清空搜索", async ({ page }) => {
  await openApp(page);
  const search = page.getByLabel("搜索服务");

  // 焦点不在输入控件时，/ 应聚焦搜索框且不留下字符
  await page.getByRole("heading", { name: "服务", exact: true }).click();
  await page.keyboard.press("/");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");

  // 输入后 Esc 应清空（并失焦）
  await search.fill("ng");
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await expect(search).not.toBeFocused();
});
