import assert from 'node:assert/strict';

const groups = {
  '清单': '任务', '助理': '任务', '关系图': '任务',
  '快照': '版本', '变更': '版本', '工作树': '版本',
  '公告': '协作', '共享文档': '协作', '记忆': '协作',
};

// Exercise the actual first-level route, then click a fixed child if requested.
export async function openRoomInfo(info, name) {
  const group = groups[name];
  const primary = group || name;
  const slot = info.locator('.room-slots').getByRole('button', { name: primary, exact: true });
  if (await slot.count()) {
    await slot.click();
    assert.equal(await slot.getAttribute('aria-pressed'), 'true');
  } else {
    const more = info.getByLabel('更多栏目');
    await more.click();
    const menu = info.locator('.room-catalog');
    await menu.getByRole('button', { name: primary, exact: true }).click();
    await menu.waitFor({ state: 'detached' });
    assert.equal(await more.getAttribute('aria-pressed'), 'true');
  }
  if (group) {
    const tab = info.locator('.room-secondary').getByRole('button', { name, exact: true });
    await tab.click();
    assert.equal(await tab.getAttribute('aria-pressed'), 'true');
  } else if (['文件', '画面', '工作流设置', '目录归档'].includes(name)) {
    assert.equal(await info.locator('.room-secondary').count(), 0);
  }
}
