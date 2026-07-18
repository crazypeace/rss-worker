# rss-worker
Cloudflare Worker 运行 RSS feed for 喷嚏网「浮世汇」.

# KV缓存
worker 绑定环境变量 RSS_KV

# 设置定时触发
Worker → Settings → Triggers   
`0 16 * * *`  // 北京时间 00:00

# 手动触发 
/?rebuild=1
