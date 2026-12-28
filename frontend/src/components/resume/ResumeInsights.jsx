import { useEffect, useMemo, useRef, useState } from 'react'
import { Sparkles, AlertCircle, RefreshCcw } from 'lucide-react'

/**
 * Resume insights.
 *
 * NEVER BLOCKS
 * ------------
 * Every request here is best-effort. The panel renders its own state - idle, loading, done,
 * unavailable - and the interview starts regardless of which one it is in. That is why the
 * fetch has no `await` in any parent: Home does not know this component exists until it
 * chooses to show it.
 *
 * WHY THE TAG CLOUD IS DETERMINISTIC
 * ----------------------------------
 * The skill tags come from a fixed vocabulary matched server-side, not from the model. The
 * model is asked only for a match score and a one-line summary - judgement, not extraction.
 * A model asked "list the skills in this resume" will confidently produce Python and Docker
 * for a JavaScript developer's CV, and a user who notices that once stops trusting the
 * whole panel.
 */

const API = () => import.meta.env.VITE_API_URL || 'http://localhost:8000'

/** Skips a token when it is mostly punctuation - tag clouds get ugly fast. */
function niceSkill(s) {
  return /[a-z]/i.test(s) && s.length <= 22
}

/**
 * Relative size from the tag's position, not from any value the backend reports.
 *
 * A "cloud" where every tag is the same size is just a list, and a cloud where size encodes
 * an invented number is decoration pretending to be data. This uses rank instead: the most
 * common skills are simply listed first, and the visual weight comes from how confident we
 * are a skill is relevant at all.
 */
function sizeFor(index, total) {
  if (total <= 4) return 'text-[13px]'
  if (index < total * 0.25) return 'text-[15px] font-semibold'
  if (index < total * 0.6) return 'text-[13px] font-medium'
  return 'text-[12px] font-normal opacity-80'
}

export default function ResumeInsights({ sessionId, jobRole, resumeText, enabled }) {
  const [state, setState] = useState('idle');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  // Guards against a slow response landing after the user cleared the resume and moved on.
  const runId = useRef(0);

  const run = async () => {
    if (!enabled) return;
    const id = ++runId.current;
    setState('loading');
    setError(null);

    try {
      const res = await fetch(`${API()}/api/resume-insights/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: sessionId ?? null,
          resume_text: resumeText ?? null,
          job_role: jobRole || null,
        }),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (id !== runId.current) return;

      setData(json);
      setState(json.available ? 'done' : 'partial');
    } catch (e) {
      if (id !== runId.current) return;
      setError(e?.message || 'request failed');
      setState('unavailable');
    }
  };

  useEffect(() => {
    if (!enabled) {
      // Reset rather than keep stale tags for a resume that is no longer attached.
      runId.current += 1;
      setState('idle');
      setData(null);
      setError(null);
      return;
    }
    run();
    // Only re-run when the trigger flips or the target role changes; re-running on every
    // keystroke in the role field would burn an API call per character.
  }, [enabled, jobRole]); // eslint-disable-line react-hooks/exhaustive-deps

  const skills = useMemo(
    () => (data?.skills || []).filter(niceSkill),
    [data],
  );

  if (!enabled || state === 'idle') return null;

  return (
    <section className="glass lift mt-3 p-[var(--sp-card)]">
      <header className="mb-4 flex items-center justify-between gap-3">
        <h3 className="eyebrow flex items-center gap-2">
          <Sparkles size={12} className="text-[rgb(var(--c-neon-cyan))]" />
          Resume insights
        </h3>

        {state === 'loading' ? (
          <span className="h-3 w-3 animate-spin rounded-full border-2 border-[rgb(var(--c-primary))]/30 border-t-[rgb(var(--c-primary))]" />
        ) : (
          <button
            type="button"
            onClick={run}
            aria-label="Re-analyse resume"
            className="rounded p-1 text-[rgb(var(--c-text-muted))] transition-colors hover:text-[rgb(var(--c-text-primary))]"
          >
            <RefreshCcw size={12} />
          </button>
        )}
      </header>

      {state === 'loading' && (
        <div className="flex flex-wrap gap-2">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <span key={i} className="skeleton h-6 w-20 rounded-full" />
          ))}
        </div>
      )}

      {state === 'unavailable' && (
        <p className="flex items-start gap-2 text-[12px] leading-relaxed text-[rgb(var(--c-text-muted))]">
          <AlertCircle size={13} className="mt-0.5 shrink-0" />
          Resume analysis is unavailable ({error}). Your interview is unaffected.
        </p>
      )}

      {(state === 'done' || state === 'partial') && (
        <>
          {data?.reason === 'no_api_key' && (
            <p className="mb-3 text-[11.5px] leading-relaxed text-[rgb(var(--c-text-muted))]">
              Skills below are extracted locally. The written summary needs an AI provider key
              configured in Settings.
            </p>
          )}

          {/* Match score: a ring, not a number, so it reads at a glance next to the tags. */}
          {data?.match_score != null && (
            <div className="mb-4 flex items-center gap-3.5">
              <div
                className="relative grid h-14 w-14 shrink-0 place-items-center rounded-full"
                style={{
                  background: `conic-gradient(rgb(var(--c-primary)) ${data.match_score * 3.6}deg, rgb(var(--c-border)) / 0.16 0deg)`,
                }}
              >
                <div className="grid h-[46px] w-[46px] place-items-center rounded-full bg-[rgb(var(--c-bg-elevated))]">
                  <span className="figure text-[15px] font-semibold text-[rgb(var(--c-text-primary))]">
                    {Math.round(data.match_score)}
                  </span>
                </div>
              </div>
              <div className="min-w-0">
                <p className="text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">
                  Role match
                </p>
                <p className="mt-0.5 text-[11.5px] leading-snug text-[rgb(var(--c-text-muted))]">
                  {jobRole ? `against "${jobRole}"` : 'set a role for a sharper match'}
                </p>
              </div>
            </div>
          )}

          {data?.summary && (
            <p className="mb-4 text-[13px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
              {data.summary}
            </p>
          )}

          {skills.length > 0 && (
            <div className="mb-4">
              <p className="eyebrow mb-2">Skills detected</p>
              <ul className="flex flex-wrap gap-1.5">
                {skills.map((s, i) => (
                  <li
                    key={s}
                    className={`rounded-full border border-[rgb(var(--c-primary))]/28 bg-[rgb(var(--c-primary))]/[0.10] px-2.5 py-1 text-[rgb(var(--c-primary))] ${sizeFor(i, skills.length)}`}
                  >
                    {s}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data?.missing?.length > 0 && (
            <div>
              <p className="eyebrow mb-2">Common for this role</p>
              <ul className="flex flex-wrap gap-1.5">
                {data.missing.map((s) => (
                  <li
                    key={s}
                    className="rounded-full border border-dashed border-[rgb(var(--c-border))]/30 px-2.5 py-1 text-[12px] text-[rgb(var(--c-text-muted))]"
                  >
                    {s}
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-[11px] leading-relaxed text-[rgb(var(--c-text-muted))]/85">
                Dashed = not found in your resume. Only add what you can actually discuss.
              </p>
            </div>
          )}

          {skills.length === 0 && data?.resume_chars > 0 && (
            <p className="text-[12px] text-[rgb(var(--c-text-muted))]">
              No known technical skills matched. That usually means the PDF text extraction
              produced nothing readable - try pasting the text instead.
            </p>
          )}
        </>
      )}
    </section>
  );
}