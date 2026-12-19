import React, { useEffect, useState } from "react";
import { RecordingState, formatMsShort } from "@lectra/schema";
import { EMPTY_METER_LEVELS, desktopApi } from "../api/client";
import { LiveWaveform } from "./LiveWaveform";

interface RecordingElapsedClockProps {
  recordingState: RecordingState;
  elapsedBaseMs: number;
  startedAtMs: number | null;
  className?: string;
}

/**
 * Self-contained recording clock so 250ms ticks re-render only this leaf node,
 * never the root App tree.
 */
export const RecordingElapsedClock: React.FC<RecordingElapsedClockProps> = React.memo(
  ({ recordingState, elapsedBaseMs, startedAtMs, className }) => {
    const compute = () => {
      if (recordingState === "idle") return 0;
      if (recordingState === "recording" && startedAtMs !== null) {
        return elapsedBaseMs + Math.max(0, Date.now() - startedAtMs);
      }
      return elapsedBaseMs;
    };

    const [displayMs, setDisplayMs] = useState<number>(compute);

    useEffect(() => {
      setDisplayMs(compute());
      if (recordingState !== "recording" || startedAtMs === null) return;
      const id = window.setInterval(() => {
        setDisplayMs(elapsedBaseMs + Math.max(0, Date.now() - startedAtMs));
      }, 250);
      return () => window.clearInterval(id);
    }, [recordingState, elapsedBaseMs, startedAtMs]);

    return <span className={className}>{formatMsShort(displayMs)}</span>;
  }
);

interface RecordingLiveWaveformProps {
  recordingState: RecordingState;
  className?: string;
}

/**
 * Self-contained live audio meter so 80ms (12.5fps) polling re-renders only the waveform canvas,
 * never the root App or surrounding HomePage cards.
 */
export const RecordingLiveWaveform: React.FC<RecordingLiveWaveformProps> = React.memo(
  ({ recordingState, className }) => {
    const [levels, setLevels] = useState<number[]>(EMPTY_METER_LEVELS);
    const isRecording = recordingState === "recording";
    const isPaused = recordingState === "paused";

    useEffect(() => {
      if (!isRecording) {
        if (recordingState === "idle") {
          setLevels(EMPTY_METER_LEVELS);
        }
        return;
      }
      let alive = true;
      const id = window.setInterval(() => {
        void desktopApi.getAudioLevels().then((next) => {
          if (alive) setLevels(next);
        });
      }, 80);
      return () => {
        alive = false;
        window.clearInterval(id);
      };
    }, [isRecording, recordingState]);

    return (
      <LiveWaveform
        levels={recordingState === "idle" ? EMPTY_METER_LEVELS : levels}
        active={isRecording}
        paused={isPaused}
        className={className}
      />
    );
  }
);
