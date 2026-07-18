# rss-worker
Cloudflare Worker 运行 RSS feed for 喷嚏网「浮世汇」.

# 面向Agent开发
Hermes 对接 grok-4.5  
自然语言开发故事 https://zelikk.blogspot.com/2026/07/cloudflare-worker-rss.html

# KV缓存
worker 绑定环境变量 RSS_KV

# 设置定时触发
Worker → Settings → Triggers   
`0 16 * * *`  // 北京时间 00:00

# 手动触发 
/?rebuild=1
