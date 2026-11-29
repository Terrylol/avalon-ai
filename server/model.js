export function chatEndpoint(value) {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("接口地址须为不带凭据、查询或片段的 HTTP(S) 地址。");
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname.endsWith("/chat/completions"))
    url.pathname += "/chat/completions";
  return url.href;
}

export async function completeChat(
  input,
  { request = fetch, signal = AbortSignal.timeout(180_000) } = {},
) {
  try {
    const endpoint = chatEndpoint(input.baseUrl);
    const apiKey = input.apiKey;
    if (
      typeof apiKey !== "string" ||
      !apiKey.trim() ||
      typeof input.model !== "string" ||
      !input.model.trim()
    )
      throw new Error("缺少 API Key 或模型名。");
    if (
      !Array.isArray(input.messages) ||
      !input.messages.length ||
      input.messages.some(
        (m) =>
          !["system", "user", "assistant"].includes(m.role) ||
          typeof m.content !== "string",
      )
    )
      throw new Error("无效的消息列表。");
    const response = await request(endpoint, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: input.model.trim(),
        messages: input.messages,
        temperature: 0.7,
        max_tokens: 8192,
        stream: false,
        ...(input.jsonMode ? { response_format: { type: "json_object" } } : {}),
      }),
    });
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(
        `上游返回非 JSON（HTTP ${response.status}）。检查地址是否为模型 API。`,
      );
    }
    if (!response.ok) {
      const detail =
        typeof data.error === "string" ? data.error : data.error?.message;
      throw new Error(
        `模型接口 HTTP ${response.status}：${detail || response.statusText}`,
      );
    }
    if (data.choices?.[0]?.finish_reason === "length")
      throw new Error(
        "模型输出达到长度上限，JSON 可能不完整。请使用能在较短输出内完成决策的模型。",
      );
    const raw = data.choices?.[0]?.message?.content;
    const content = Array.isArray(raw)
      ? raw.map((b) => b.text || "").join("")
      : raw;
    if (typeof content !== "string" || !content.trim())
      throw new Error(
        "模型未返回正文。请检查所选模型和接口是否支持 chat/completions。",
      );
    return { content, usage: data.usage || null };
  } catch (error) {
    let message = signal.aborted
      ? "请求已中断或超过 180 秒，请重试或调整模型配置。"
      : error.message;
    if (input.apiKey)
      message = message.replaceAll(input.apiKey, "[已隐藏 Key]");
    throw new Error(message.slice(0, 1500));
  }
}
