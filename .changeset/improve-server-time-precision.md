---
'@okkkde/use-server-time': patch
---

移除 syncByAxiosResponse，改用 Axios 或微信请求绑定可优先读取响应头或正文中的毫秒值、复用同源 Date 样本，并跳过已知缓存和超时样本。
