// AI 编辑的后端：只做两件事 —— 安全保存配置、代前端调用 OpenAI 兼容接口。
//
// 为什么放在 Rust：
// 1. API Key 不该进 WebView。存本地文件（Unix 下 0600），前端只拿得到「是否已配置 + 末四位」；
// 2. 浏览器的 fetch 会被 CORS 挡住（直连 api.deepseek.com 这类服务），Rust 侧没有这个限制；
// 3. 超时、错误信息可以统一成用户能看懂的话，而不是 "TypeError: Failed to fetch"。
//
// 只支持 OpenAI 兼容协议（/chat/completions + /models）：
// DeepSeek、OpenAI、Moonshot、智谱、SiliconFlow、Ollama、vLLM、LM Studio 都吃这一套。

mod chat;
mod client;
mod config;
mod embedding;
mod profiles;
mod rerank;
mod stream;
mod web_search;

#[cfg(test)]
mod tests;

pub use chat::*;
pub use client::clear_ai_caches;
pub use config::*;
pub use embedding::*;
pub use profiles::*;
pub use rerank::*;
pub use stream::*;
