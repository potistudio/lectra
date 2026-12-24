import { useEffect, useRef, useState } from "react";
import { desktopApi, GenerationProgress, LiveAnswer, onLiveAnswerProgress } from "../api/client";

export interface LiveTurn {
  id: string;
  question: string;
  result?: LiveAnswer;
  error?: string;
  cancelled?: boolean;
}

/** Questions about the recording in progress. Kept in memory only, and only for that recording. */
export function useLiveAsk(sessionId: string | null, locale: string) {
  const [state, setState] = useState<{ sessionId: string | null; turns: LiveTurn[] }>({ sessionId, turns: [] });
  const [progress, setProgress] = useState<GenerationProgress | null>(null);
  const [asking, setAsking] = useState(false);
  const pending = useRef<string | null>(null);
  const turns = state.sessionId === sessionId ? state.turns : [];

  useEffect(() => {
    const unlisten = onLiveAnswerProgress((requestId, data) => {
      if (requestId === pending.current) setProgress(data);
    });
    return () => void unlisten.then((stop) => stop());
  }, []);

  // A question belongs to its recording: stop it when that changes, so it cannot block the next one.
  useEffect(() => () => {
    const id = pending.current;
    if (!id) return;
    pending.current = null;
    setAsking(false);
    setProgress(null);
    void desktopApi.cancelChatStream(id);
  }, [sessionId]);

  const ask = async (question: string) => {
    if (!sessionId || pending.current) return;
    const id = crypto.randomUUID();
    pending.current = id;
    setAsking(true);
    setProgress(null);
    const history = turns.flatMap((turn) => turn.result
      ? [{ role: "user", content: turn.question }, { role: "assistant", content: turn.result.answer }]
      : []);
    setState({ sessionId, turns: [...turns, { id, question }] });
    let end: Partial<LiveTurn>;
    try {
      end = { result: await desktopApi.askLiveRecording(id, sessionId, question, history, locale) };
    } catch (err) {
      const message = String(err);
      end = message.toLowerCase().includes("cancel") ? { cancelled: true } : { error: message };
    }
    if (pending.current !== id) return;
    pending.current = null;
    setAsking(false);
    setState((prev) => ({ ...prev, turns: prev.turns.map((turn) => (turn.id === id ? { ...turn, ...end } : turn)) }));
  };

  const cancel = () => {
    if (pending.current) void desktopApi.cancelChatStream(pending.current);
  };

  return { turns, progress, asking, ask, cancel };
}
