"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, AlertTriangle, RotateCcw, CheckCircle2 } from "lucide-react";
import { SetupForm } from "./components/SetupForm";
import { InterviewPrep } from "./components/InterviewPrep";
import { CallRoom } from "./components/CallRoom";
import { FeedbackDashboard } from "./components/FeedbackDashboard";
import { ApiRequestError, interviewApi } from "./api/interviewApi";
import { prefetchStart } from "./api/startInterview";
import { breadcrumb } from "./lib/debugLog";
import type { InterviewView, TranscriptTurn } from "./types";

// Planning and the report are prepared by a background worker and saved on the
// server against this browser's anonymous cookie. The page only ever shows what
// the server has saved, so closing the tab at any point loses nothing: the next
// visit asks the server for "my latest interview" and continues from its state.

/** Screens the person chose themselves; everything else follows the saved interview's state. */
type Local = "auto" | "setup" | "call";

interface UnsavedEnd {
  transcript: TranscriptTurn[];
  message: string;
}

const POLL_FIRST_MS = 3_000;
const POLL_MAX_MS = 15_000;

export default function App() {
  const [iv, setIv] = useState<InterviewView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [local, setLocal] = useState<Local>("auto");
  const [savingEnd, setSavingEnd] = useState(false);
  const [unsavedEnd, setUnsavedEnd] = useState<UnsavedEnd | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const show = useCallback((interview: InterviewView | null, next: Local = "auto") => {
    breadcrumb(`interview: ${interview ? `plan ${interview.plan.state}, evaluation ${interview.evaluation?.state ?? "none"}` : "none"}`);
    setIv(interview);
    setLocal(next);
  }, []);

  // Returning visit: pick up this browser's latest saved interview. Aborted by a successful start-again, so a
  // slow resume response cannot send the person back to the report they just left.
  const resumeAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    resumeAbort.current = ctl;
    interviewApi
      .currentInterview(ctl.signal)
      .then(({ interview }) => !ctl.signal.aborted && setIv(interview))
      .catch(() => undefined) // offline or server down: start with the setup form
      .finally(() => !ctl.signal.aborted && setLoaded(true));
    return () => ctl.abort();
  }, []);

  const planPending = iv?.plan.state === "pending";
  const evaluationPending = iv?.evaluation?.state === "pending";
  const editing = Boolean(iv?.editing);
  const waiting = loaded && local !== "setup" && !editing && !savingEnd && (planPending || evaluationPending);
  const interviewId = iv?.interviewId;

  // Poll the saved state while the worker is busy. It stops by itself: the server reports "failed" once a job
  // runs out of attempts or time, so "pending" cannot last forever.
  useEffect(() => {
    if (!waiting || !interviewId) return;
    let cancelled = false;
    let delay = POLL_FIRST_MS;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const { interview } = await interviewApi.getInterview(interviewId);
        if (!cancelled && interview) setIv(interview);
      } catch {
        // transient: try again on the next tick
      }
      delay = Math.min(Math.round(delay * 1.4), POLL_MAX_MS);
      if (!cancelled) timer = setTimeout(tick, delay);
    };
    timer = setTimeout(tick, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [waiting, interviewId, planPending, evaluationPending]);

  // The first question only depends on the plan, so it is requested as soon as the prep screen shows.
  const analysis = iv?.analysis;
  const evaluating = Boolean(iv?.evaluation);
  useEffect(() => {
    if (analysis && !evaluating && local === "auto" && !editing) prefetchStart(analysis);
  }, [analysis, evaluating, local, editing]);

  const finishingRef = useRef(false);
  const saveEnd = async (transcript: TranscriptTurn[]) => {
    if (finishingRef.current || !iv) return;
    finishingRef.current = true;
    setSavingEnd(true);
    setUnsavedEnd(null);
    try {
      const { interview } = await interviewApi.finishInterview(iv.interviewId, transcript);
      show(interview);
    } catch (err) {
      const message = err instanceof ApiRequestError ? err.message : "Could not save your interview.";
      setUnsavedEnd({ transcript, message });
      setLocal("auto");
    } finally {
      finishingRef.current = false;
      setSavingEnd(false);
    }
  };

  const retry = async (job: "plan" | "evaluation") => {
    if (!iv) return;
    setActionError(null);
    try {
      const { interview } = await interviewApi.retryInterview(iv.interviewId, job);
      if (interview) show(interview);
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : "Could not retry.");
    }
  };

  const startOver = () => show(iv, "setup");

  // "Edit inputs": the choice is saved first, so a refresh reopens the populated form instead of the failure/prep
  // screen. The screen only changes once the server confirms; a failure is shown and can be retried.
  const [editBusy, setEditBusy] = useState(false);
  const editInputs = async () => {
    if (!iv || editBusy) return;
    setEditBusy(true);
    setActionError(null);
    try {
      const { interview } = await interviewApi.editInterview(iv.interviewId);
      resumeAbort.current?.abort(); // an older resume response must not overwrite this decision
      setLoaded(true);
      show(interview, interview?.editing ? "setup" : "auto");
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : "Could not open your inputs. Check your connection and try again.");
    } finally {
      setEditBusy(false);
    }
  };

  // "Start another interview" on the report: clear the server's "latest" first, so a refresh stays on fresh setup.
  // Only after the server confirms does the screen change; a failure is shown on the report instead.
  const [restarting, setRestarting] = useState(false);
  const startAgain = async () => {
    if (!iv || restarting) return;
    setRestarting(true);
    setActionError(null);
    try {
      await interviewApi.resetInterview(iv.interviewId);
      resumeAbort.current?.abort();
      setLoaded(true);
      show(null);
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : "Could not start a new interview. Check your connection and try again.");
    } finally {
      setRestarting(false);
    }
  };

  // ---- which screen -------------------------------------------------------
  let screen: React.ReactNode;

  if (!loaded) {
    screen = <Centered title="One moment." detail={<Spinner>Looking for your saved interview.</Spinner>} />;
  } else if (savingEnd) {
    screen = <Centered title="Saving your interview." detail={<Spinner>Keeping your transcript safe.</Spinner>} />;
  } else if (unsavedEnd) {
    screen = (
      <Centered
        icon={<AlertTriangle className="mb-6 h-10 w-10 text-red-500" />}
        title="That didn't save."
        detail={
          <>
            <p className="mt-6 max-w-xl text-xl text-mute">{unsavedEnd.message}</p>
            <p className="mt-2 text-[15px] text-mute">Your transcript is still in this tab. Keep it open and try again.</p>
          </>
        }
        actions={
          <button onClick={() => void saveEnd(unsavedEnd.transcript)} className="btn-primary">
            <RotateCcw className="h-4 w-4" /> Try saving again
          </button>
        }
      />
    );
  } else if (local === "setup" || editing || !iv) {
    screen = <SetupForm initial={iv?.setup} onSaved={(interview) => show(interview)} />;
  } else if (local === "call" && iv.analysis) {
    screen = <CallRoom analysis={iv.analysis} onEnd={(_sessionId, transcript) => void saveEnd(transcript)} />;
  } else if (iv.evaluation) {
    if (iv.evaluation.state === "ready" && iv.report) {
      screen = <FeedbackDashboard report={iv.report} onRestart={() => void startAgain()} restarting={restarting} error={actionError} />;
    } else if (iv.evaluation.state === "failed") {
      screen = (
        <FailedScreen
          title="The report didn't work."
          message={iv.evaluation.message}
          note="Your transcript is saved — retrying won't lose it."
          canRetry={iv.evaluation.retryable !== false}
          error={actionError}
          onRetry={() => void retry("evaluation")}
          onStartOver={startOver}
        />
      );
    } else {
      screen = (
        <Centered
          icon={<CheckCircle2 className="mb-6 h-10 w-10 text-accent" />}
          title="Writing your report."
          detail={
            <>
              <p className="mt-6 flex items-center gap-2 text-xl text-mute">
                <Loader2 className="h-5 w-5 animate-spin" /> Grounded in what you actually said.
              </p>
              <p className="mt-3 max-w-xl text-[15px] text-mute">
                Your interview is saved. You can close this tab — open this page again in this browser and the report will be here.
              </p>
            </>
          }
        />
      );
    }
  } else if (iv.plan.state === "failed") {
    screen = (
      <FailedScreen
        title="Planning didn't work."
        message={iv.plan.message}
        note="Your setup is saved."
        canRetry={iv.plan.retryable !== false}
        error={actionError}
        onRetry={() => void retry("plan")}
        onStartOver={() => void editInputs()}
        startOverLabel="Edit inputs"
      />
    );
  } else if (iv.plan.state === "pending" || !iv.analysis) {
    screen = (
      <Centered
        icon={<CheckCircle2 className="mb-6 h-10 w-10 text-accent" />}
        title="Saved. Planning your interview."
        detail={
          <>
            <p className="mt-6 flex items-center gap-2 text-xl text-mute">
              <Loader2 className="h-5 w-5 animate-spin" /> Tailored to the role. Usually a minute or two.
            </p>
            <p className="mt-3 max-w-xl text-[15px] text-mute">
              Your setup is saved. You can close this tab — open this page again in this browser and your plan will be here.
            </p>
            {actionError && (
              <p role="alert" className="mt-4 text-[15px] text-red-600">
                {actionError}
              </p>
            )}
          </>
        }
        actions={
          <button onClick={() => void editInputs()} disabled={editBusy} className="btn-quiet !px-8 !py-4 !text-[17px]">
            Edit inputs
          </button>
        }
      />
    );
  } else {
    screen = <InterviewPrep analysis={iv.analysis} onBack={() => void editInputs()} error={actionError} onStart={() => setLocal("call")} />;
  }

  return <main className="min-h-dvh">{screen}</main>;
}

function Spinner({ children }: { children: React.ReactNode }) {
  return (
    <p className="mt-6 flex items-center gap-2 text-xl text-mute">
      <Loader2 className="h-5 w-5 animate-spin" /> {children}
    </p>
  );
}

function Centered({
  icon,
  title,
  detail,
  actions,
}: {
  icon?: React.ReactNode;
  title: string;
  detail?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center px-6 text-center">
      {icon}
      <h1 className="display animate-rise !text-[clamp(2.5rem,7vw,6rem)]">{title}</h1>
      {detail}
      {actions && <div className="mt-10 flex gap-3">{actions}</div>}
    </div>
  );
}

function FailedScreen({
  title,
  message,
  note,
  canRetry,
  error,
  onRetry,
  onStartOver,
  startOverLabel = "Start over",
}: {
  title: string;
  message?: string;
  note: string;
  canRetry: boolean;
  error: string | null;
  onRetry: () => void;
  onStartOver: () => void;
  startOverLabel?: string;
}) {
  return (
    <Centered
      icon={<AlertTriangle className="mb-6 h-10 w-10 text-red-500" />}
      title={title}
      detail={
        <>
          {message && <p className="mt-6 max-w-xl text-xl text-mute">{message}</p>}
          <p className="mt-2 text-[15px] text-mute">{note}</p>
          {error && (
            <p role="alert" className="mt-4 text-[15px] text-red-600">
              {error}
            </p>
          )}
        </>
      }
      actions={
        <>
          {canRetry && (
            <button onClick={onRetry} className="btn-primary">
              <RotateCcw className="h-4 w-4" /> Retry
            </button>
          )}
          <button onClick={onStartOver} className="btn-quiet !px-8 !py-4 !text-[17px]">
            {startOverLabel}
          </button>
        </>
      }
    />
  );
}
