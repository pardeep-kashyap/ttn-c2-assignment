"""Chat-model factory for the agent.

Two providers, chosen with LLM_PROVIDER in .env:
- "anthropic":  Claude through langchain-anthropic (ANTHROPIC_API_KEY, ANTHROPIC_MODEL).
- "openrouter": any OpenAI-compatible model on OpenRouter, including free ones
                (OPENROUTER_API_KEY, OPENROUTER_MODEL). Uses httpx, so no extra dependency.

Both return an object with .invoke(messages) -> object with .content (str), which is all the
graph needs.
"""
from __future__ import annotations

import re
import time
from dataclasses import dataclass

import httpx
from langchain_core.messages import BaseMessage, SystemMessage

from ska.settings import Settings, get_settings

_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)


@dataclass
class _Reply:
    content: str


class OpenRouterChat:
    """Minimal OpenAI-compatible chat client (temperature 0, retries on rate limits)."""

    def __init__(self, api_key: str, model: str, base_url: str, timeout: float = 90.0) -> None:
        # OPENROUTER_MODEL may list several models separated by commas: they are tried in
        # order, so a rate-limited free model falls through to the next one.
        self.models = [m.strip() for m in model.split(",") if m.strip()]
        self.model = self.models[0]
        self.url = base_url.rstrip("/") + "/chat/completions"
        self.headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "X-Title": "Secure Knowledge Assistant",
        }
        self.timeout = timeout

    @staticmethod
    def _role(msg: BaseMessage) -> str:
        return "system" if isinstance(msg, SystemMessage) else "user"

    def invoke(self, messages: list[BaseMessage]) -> _Reply:
        chat = [{"role": self._role(m), "content": str(m.content)} for m in messages]
        errors: list[str] = []
        # Two passes over the model list; a short pause before the second pass.
        for attempt in range(2):
            for model in self.models:
                payload = {"model": model, "temperature": 0, "messages": chat}
                try:
                    resp = httpx.post(self.url, json=payload, headers=self.headers, timeout=self.timeout)
                except httpx.HTTPError as exc:
                    errors.append(f"{model}: {type(exc).__name__}")
                    continue
                if resp.status_code in (401, 402, 403):
                    # Bad key or no access: trying other models won't help.
                    raise RuntimeError(f"OpenRouter HTTP {resp.status_code}: {resp.text[:200]}")
                if resp.status_code >= 400:
                    errors.append(f"{model}: HTTP {resp.status_code}")
                    continue
                data = resp.json()
                choices = data.get("choices") or []
                if "error" in data or not choices:
                    errors.append(f"{model}: {str(data.get('error', 'no choices'))[:80]}")
                    continue
                text = choices[0].get("message", {}).get("content") or ""
                return _Reply(content=_THINK_RE.sub("", text).strip())
            if attempt == 0:
                time.sleep(3)
        raise RuntimeError("OpenRouter: every model failed (" + "; ".join(errors[-4:]) + ")")


def get_llm(settings: Settings | None = None):
    settings = settings or get_settings()
    if not settings.llm_enabled:
        raise RuntimeError(f"No API key configured for LLM provider '{settings.llm_provider}'")
    if settings.llm_provider == "openrouter":
        return OpenRouterChat(
            api_key=settings.openrouter_api_key or "",
            model=settings.openrouter_model,
            base_url=settings.openrouter_base_url,
        )
    from langchain_anthropic import ChatAnthropic

    return ChatAnthropic(
        model=settings.anthropic_model,
        api_key=settings.anthropic_api_key,
        temperature=0,
    )
