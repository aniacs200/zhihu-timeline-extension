(() => {
  'use strict';

  const btn = document.getElementById('open');
  const tip = document.getElementById('tip');

  btn.addEventListener('click', async () => {
    tip.textContent = '';
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab || !tab.id) {
        tip.textContent = '没有找到当前标签页。';
        return;
      }
      if (!/^https:\/\/(www\.)?zhihu\.com\/people\//.test(tab.url || '')) {
        tip.textContent = '当前标签页不是知乎答主主页，请先打开 https://www.zhihu.com/people/用户名';
        return;
      }
      await chrome.tabs.sendMessage(tab.id, { type: 'ZHTL_OPEN_PANEL' });
      window.close();
    } catch (e) {
      tip.textContent = '无法连接页面中的插件脚本，请刷新该知乎页面后重试。';
    }
  });
})();
