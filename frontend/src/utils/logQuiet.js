/*
  全局日志降噪。

  WHY
  ---
  面试进行中控制台会涌入上百条 [tts]/[drill]/[telemetry]/[interview] 的 console.log，
  真正的错误被淹没。这里统一收紧：生产构建只放行 console.error —— 核心异常的
  最后通道。log/info/debug 全部静默。

  console.warn 一并静默：本项目里 warn 大多是"已自动降级/已重试"的中间态提示
  （Edge 不可用改走 Kokoro、prefetch 失败按需重取），它们对用户不可操作，
  在生产里只是噪音；排查问题时用开发模式（dev 保留全部输出）或看后端日志。

  必须在 main.jsx 最先导入，才能在任何业务模块打日志之前完成安装。

  HOW
  ---
  - import.meta.env.PROD 为 true 时（vite build），替换 log/info/debug/warn 为空函数。
  - 开发环境不动它们：调试时把 VITE_LOG_LEVEL=debug 写进 .env 也没有必要，
    dev 模式本身已经保留全部输出。
*/

const isProd = typeof import.meta !== 'undefined' && import.meta.env?.PROD

if (isProd) {
  const noop = () => {}
  console.log = noop
  console.info = noop
  console.debug = noop
  console.warn = noop
  // 只有 console.error 保留 —— 核心业务异常（所有引擎不可用、无法恢复的失败）。
}

export {}
