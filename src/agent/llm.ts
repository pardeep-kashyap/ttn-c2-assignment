import Anthropic from "@anthropic-ai/sdk";
import { getSettings, type Settings } from "../settings.js";

export type ChatMessage = { role: "system" | "user"; content: string };

const THINK_RE = /<think>[\s\S]*?<\/think>/gi;

export interface LlmReply {
  content: string;
}

export interface ChatModel {
  invoke(messages: ChatMessage[]): Promise<LlmReply>;
}

/** Bad key or no access: trying other models or retrying won't help, so stop at once. */
class FatalLlmError extends Error {}

class OpenRouterChat implements ChatModel {
  private readonly models: string[];
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;

  constructor(apiKey: string, model: string, baseUrl: string, timeoutMs = 90_000) {
    this.models = model
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    this.url = `${baseUrl.replace(/\/$/, "")}/chat/completions`;
    this.headers = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "X-Title": "Secure Knowledge Assistant",
    };
    this.timeoutMs = timeoutMs;
  }

  async invoke(messages: ChatMessage[]): Promise<LlmReply> {
    const errors: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt === 1) await new Promise((r) => setTimeout(r, 3000));
      for (const model of this.models) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
          const resp = await fetch(this.url, {
            method: "POST",
            headers: this.headers,
            body: JSON.stringify({
              model,
              temperature: 0,
              messages,
            }),
            signal: controller.signal,
          });
          if (resp.status === 401 || resp.status === 402 || resp.status === 403) {
            const body = await resp.text();
            throw new FatalLlmError(`OpenRouter HTTP ${resp.status}: ${body.slice(0, 200)}`);
          }
          if (!resp.ok) {
            errors.push(`${model}: HTTP ${resp.status}`);
            continue;
          }
          const data = (await resp.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const content = data.choices?.[0]?.message?.content?.trim() ?? "";
          return { content: content.replace(THINK_RE, "").trim() };
        } catch (err) {
          if (err instanceof FatalLlmError) throw err;
          errors.push(`${model}: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          clearTimeout(timer);
        }
      }
    }
    throw new Error(`OpenRouter failed: ${errors.join("; ")}`);
  }
}

class AnthropicChat implements ChatModel {
  private readonly client: Anthropic;
  private readonly model: string;

  constructor(apiKey: string, model: string) {
    this.client = new Anthropic({ apiKey });
    this.model = model;
  }

  async invoke(messages: ChatMessage[]): Promise<LlmReply> {
    const system = messages.find((m) => m.role === "system")?.content;
    const userMessages = messages.filter((m) => m.role === "user");
    const resp = await this.client.messages.create({
      model: this.model,
      max_tokens: 2048,
      temperature: 0,
      system,
      messages: userMessages.map((m) => ({ role: "user", content: m.content })),
    });
    const block = resp.content.find((b) => b.type === "text");
    const content = block && block.type === "text" ? block.text : "";
    return { content: content.replace(THINK_RE, "").trim() };
  }
}

export function getLlm(settings: Settings = getSettings()): ChatModel {
  if (settings.llmProvider === "openrouter") {
    if (!settings.openrouterApiKey) throw new Error("OPENROUTER_API_KEY missing");
    return new OpenRouterChat(
      settings.openrouterApiKey,
      settings.openrouterModel,
      settings.openrouterBaseUrl,
    );
  }
  if (!settings.anthropicApiKey) throw new Error("ANTHROPIC_API_KEY missing");
  return new AnthropicChat(settings.anthropicApiKey, settings.anthropicModel);
}