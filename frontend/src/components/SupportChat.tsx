import { useState, type FormEvent } from "react";
import type { Client, SupportAnswer } from "../api";

interface Message {
  from: "you" | "support";
  text: string;
  meta?: SupportAnswer;
}

const QUICK = ["Where is my order?", "Why is it late?", "When will it arrive?"];

const FALLBACK: Record<string, string> = {
  AI_NOT_CONFIGURED: "no AI key is set",
  AI_UNAVAILABLE: "the AI did not answer in time",
  EMPTY_ANSWER: "the AI gave no answer",
  ORDER_NOT_CHECKED: "the AI answered without reading the order",
  UNKNOWN_ORDER_ID: "the AI named an order it had not read",
  UNSUPPORTED_STATUS_CLAIM: "the AI's status did not match the data",
  UNSUPPORTED_LATENESS_CLAIM: "the AI's lateness did not match the data",
};

function Meta({ answer }: { answer: SupportAnswer }) {
  const looked = [...new Set(answer.tool_calls.map((call) => call.name))].join(", ");
  return (
    <p className="chat-meta">
      {answer.answered_by === "groq" ? `AI answer (${answer.model}), checked against the order data` : "Answered from the order data"}
      {answer.fallback_reason ? `, because ${FALLBACK[answer.fallback_reason] ?? answer.fallback_reason}` : ""}
      {looked ? `. Looked up: ${looked}` : ""}
    </p>
  );
}

/** Ask support about one order. Answers come from tool calls over the real order data. */
export function SupportChat({ api, orderId }: { api: Client; orderId?: string }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);

  async function ask(text: string) {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setMessages((list) => [...list, { from: "you", text: trimmed }]);
    setQuestion("");
    setBusy(true);
    try {
      const answer = await api.post<SupportAnswer>("/api/support/ask", {
        question: trimmed,
        ...(orderId ? { order_id: orderId } : {}),
      });
      setMessages((list) => [...list, { from: "support", text: answer.answer, meta: answer }]);
    } catch (failure) {
      setMessages((list) => [...list, { from: "support", text: (failure as Error).message }]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card chat" aria-labelledby="support-title">
      <h3 id="support-title">Ask support</h3>
      <div className="chat-log" aria-live="polite">
        {messages.length === 0 && <p className="muted small">Answers are read from your order, never guessed.</p>}
        {messages.map((message, index) => (
          <div key={index} className={`bubble ${message.from}`}>
            <p>{message.text}</p>
            {message.meta && <Meta answer={message.meta} />}
          </div>
        ))}
        {busy && <p className="muted small">Checking your order…</p>}
      </div>
      <div className="quick">
        {QUICK.map((text) => (
          <button key={text} type="button" className="chip-button" onClick={() => ask(text)} disabled={busy}>
            {text}
          </button>
        ))}
      </div>
      <form
        className="chat-form"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void ask(question);
        }}
      >
        <input
          aria-label="Your question"
          placeholder="Type a question"
          value={question}
          maxLength={500}
          onChange={(e) => setQuestion(e.target.value)}
        />
        <button className="primary" disabled={busy || !question.trim()}>
          Send
        </button>
      </form>
    </section>
  );
}
