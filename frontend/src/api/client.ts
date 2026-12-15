export class ApiClientError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (response.status === 204) return undefined as T;
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json")
    ? await response.json()
    : await response.text();
  if (!response.ok) {
    const body = typeof payload === "object" && payload ? payload : {};
    const detail =
      typeof body.detail === "string"
        ? body.detail
        : typeof payload === "string" && payload.trim()
          ? payload.trim().slice(0, 140)
          : "";
    const fallback = detail
      ? `请求失败（HTTP ${response.status}：${detail}）`
      : `请求失败（HTTP ${response.status}）`;
    throw new ApiClientError(body.message || body.error || fallback, response.status, body.code);
  }
  return payload as T;
}

export async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onBlock: (eventName: string, data: Record<string, unknown>) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  function dispatchBlock(rawBlock: string) {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const rawLine of rawBlock.split(/\r?\n/)) {
      if (rawLine.startsWith("event:")) eventName = rawLine.slice(6).trim();
      else if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice(5).trim());
    }
    if (!dataLines.length) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
    } catch {
      return;
    }
    onBlock(eventName, parsed);
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match = buffer.match(/\r?\n\r?\n/);
      while (match && match.index !== undefined) {
        dispatchBlock(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
        match = buffer.match(/\r?\n\r?\n/);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) dispatchBlock(buffer.trim());
  } finally {
    reader.releaseLock();
  }
}
