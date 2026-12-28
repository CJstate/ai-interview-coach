/**
 * Gamification: levels, achievements, streaks.
 *
 * WHY LOCALSTORAGE AND NOT THE DATABASE
 * -------------------------------------
 * The achievements here are all derivable from data the app already has: the History list
 * and the report. Deriving them means they can never drift out of sync with reality - there
 * is no second source of truth to reconcile, and deleting an interview correctly lowers
 * your level with no write to a server.
 *
 * The trade is honest: progress lives in this browser. Clearing site data resets it. That
 * is acceptable for a practice tool and is stated in the UI rather than hidden.
 *
 * WHY UNLOCKS ARE STORED AT ALL
 * -----------------------------
 * The achievement SET is derived (recomputed every time). What is persisted is only
 * *which ones the user has already been shown a toast for*. Without that, every render
 * would re-toast every earned achievement. Persisting the acknowledged set - not the
 * achievement state - keeps the two concerns separate and means an achievement that
 * becomes un-earned (a deleted session) can be re-earned later.
 */

const STORE_KEY = 'aic.gamification.v1';
/** Whether the acknowledge-the-backlog pass has run. Separate from the store's contents. */
const BOOTSTRAP_KEY = 'aic.gamification.bootstrapped';

/* ---- XP and levels -------------------------------------------------------
   WHY XP AND NOT "COMPLETED SESSIONS"
   ----------------------------------
   The old ladder awarded Bronze at 0 sessions, so a brand-new user opened the app to be told
   they had achieved something. That is the specific thing the user called out: a badge that
   greets you before you have done anything is decoration pretending to be progress.

   XP fixes it structurally:
     - The entry rung starts at 0 XP and is called **Unranked**. There is deliberately no tier
       below it. Doing nothing earns nothing, and nothing is displayed as a rank.
     - Bronze is not reachable until 200 XP, which is two completed interviews. A rank now
       always means "you have actually done the thing".

   EARNING XP
   -----------
     interview completed ................ +100
     that interview scored >= 60 ........ +50 extra
     that interview scored >= 80 ........ +100 extra (not +150: the tiers are alternatives)
     drill answer with a real score .... +20

   Interview XP is DERIVED from the session list, so deleting an interview lowers the rank with
   no write - same property the old ladder had, and the reason it is kept. Drill XP has no
   server-side source, so it is persisted separately (see `drill_xp` below); a user clearing
   site data loses only the drill contribution.

   A score band is additive-but-exclusive: >=80 grants the 100 tier, not 100+50. */
export const XP = {
  INTERVIEW_COMPLETED: 100,
  INTERVIEW_SCORE_60: 50,
  INTERVIEW_SCORE_80: 100,
  DRILL_ANSWER: 20,
  DRILL_KEY: 'drill_xp',
};

const DRILL_XP_KEY = XP.DRILL_KEY;

export function readDrillXp() {
  try {
    const n = Number(window.localStorage.getItem(DRILL_XP_KEY));
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  } catch {
    return 0;
  }
}

/**
 * Credit one scored drill answer. Idempotent per record id, so a re-render or a re-mount
 * cannot farm XP by scoring the same answer twice.
 */
export function awardDrillXp(recordId) {
  if (!recordId) return readDrillXp();
  try {
    const seen = JSON.parse(window.localStorage.getItem('drill_xp_awarded') || '[]');
    if (Array.isArray(seen) && seen.includes(recordId)) return readDrillXp();
    const next = [...(Array.isArray(seen) ? seen : []), recordId].slice(-500);
    window.localStorage.setItem('drill_xp_awarded', JSON.stringify(next));
    const total = readDrillXp() + XP.DRILL_ANSWER;
    window.localStorage.setItem(DRILL_XP_KEY, String(total));
    return total;
  } catch {
    return readDrillXp();
  }
}

/**
 * Read a numeric field. `0` is a real measurement (a scored zero), so only a missing value
 * becomes 0 - it must not be treated as "fall through to the next field".
 */
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/*
  THE HISTORY ENDPOINT'S FIELD NAMES
  ----------------------------------
  `/api/interviews/` returns `overall_score`, `eye_contact_score` and `content_quality_score`.
  These readers used to look for `score` / `eye_contact` / `content_score`, which the API never
  sends, so every score-based achievement read 0 and could never unlock. The short aliases are
  still accepted for older fixtures; the API names win when both are present.
*/
const overallOf = (s = {}) => num(s.overall_score ?? s.score);
const eyeContactOf = (s = {}) => num(s.eye_contact_score ?? s.eye_contact);
const contentOf = (s = {}) => num(s.content_quality_score ?? s.content_score);

/**
 * Scored answers logged by the Drill page. The log is the only per-answer record the client
 * has (interview rows expose session rollups), so it is what "questions answered" counts for
 * practice. Read straight from the key Drill.jsx writes rather than importing that page:
 * importing a page module would pull React and the whole drill screen into this util.
 */
const DRILL_HISTORY_KEY = 'drill_history';

function readDrillAnswers() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(DRILL_HISTORY_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((r) => r && typeof r === 'object').length : 0;
  } catch {
    return 0;
  }
}

/** XP earned by completed interviews, from the session rows themselves. */
export function interviewXp(sessions = []) {
  let xp = 0;
  for (const s of sessions) {
    if (String(s.status || '').toLowerCase() !== 'completed') continue;
    xp += XP.INTERVIEW_COMPLETED;
    const score = overallOf(s);
    if (score >= 80) xp += XP.INTERVIEW_SCORE_80;
    else if (score >= 60) xp += XP.INTERVIEW_SCORE_60;
  }
  return xp;
}

export function totalXp(sessions = []) {
  return interviewXp(sessions) + readDrillXp();
}

/*
  The ladder. `Unranked` is a real rung at 0, not a placeholder - it is the state a new user
  is in, and displaying it honestly is the point.

  Each rank carries TWO colours. `color` is the dark-theme value; `colorLight` is the same hue
  carried down to 3:1 against a white panel. Silver (#b8c0d4, 1.82:1), Gold (#fbbf24, 1.67:1)
  and Platinum (#00f0ff, 1.41:1) are light neons that were invisible on the light theme - which
  is the reported "it also disappears in daylight". Both values were solved by moving lightness
  only, so a rank still reads as silver/gold/platinum rather than collapsing to grey.
*/
export const LEVELS = [
  { id: 'unranked', name: 'Unranked', min: 0, color: '#8b8aa0', colorLight: '#8b8aa0' },
  { id: 'bronze', name: 'Bronze', min: 200, color: '#c2703c', colorLight: '#c2703c' },
  { id: 'silver', name: 'Silver', min: 500, color: '#b8c0d4', colorLight: '#8694b6' },
  { id: 'gold', name: 'Gold', min: 1000, color: '#fbbf24', colorLight: '#c08b04' },
  { id: 'platinum', name: 'Platinum', min: 2000, color: '#00f0ff', colorLight: '#00a4ae' },
  { id: 'diamond', name: 'Diamond', min: 5000, color: '#ff2fb9', colorLight: '#ff2fb9' },
];

/** The colour for a rank on the given surface. `isDark` comes from `useTheme`. */
export function rankColor(level, isDark) {
  return isDark ? level.color : level.colorLight || level.color;
}

/**
 * The full ladder INCLUDING the one past the top, so a level has an upper bound to draw a
 * progress bar against. Without it there is no way to say "380 of 500 toward Silver", which is
 * the only reason to have a progress bar at all.
 */
const LADDER = [...LEVELS, { id: 'max', name: 'Max', min: 8000, color: '#ff2fb9', colorLight: '#ff2fb9' }];

export function levelFor(xp) {
  const n = Math.max(0, xp | 0);
  let index = 0;
  for (let i = 0; i < LEVELS.length; i += 1) {
    if (n >= LEVELS[i].min) index = i;
  }
  return { ...LEVELS[index], index };
}

/**
 * Progress toward the NEXT level, in XP.
 * @returns {{ to: object|null, current: number, needed: number, ratio: number }}
 *   `ratio` is 0..1. `to` is null at the top of the ladder.
 */
export function levelProgress(xp) {
  const current = levelFor(xp);
  const next = LADDER[current.index + 1] || null;
  if (!next || next.id === 'max') {
    return { to: null, current: current.min, needed: 0, ratio: 1 };
  }

  const span = next.min - current.min;
  const done = Math.max(0, (xp | 0) - current.min);
  return { to: next, current: done, needed: span, ratio: Math.min(1, done / span) };
}

/* ---- achievements ---------------------------------------------------- */

/**
 * Questions in one interview. A session shorter than this is a short session, not a full one,
 * so it cannot satisfy any achievement that claims otherwise.
 */
const QUESTIONS_PER_INTERVIEW = 10;

/*
  WHY EVERY THRESHOLD STARTS AT THREE SESSIONS
  --------------------------------------------
  No achievement may be reachable from a single answer. The old list began with "complete one
  interview", and the history endpoint cannot prove how many questions a session actually
  answered: it creates ten answer rows when the session boots, and the client's End button can
  mark a session complete early. `answer_count` therefore reports 10 for a session in which
  one question was answered.

  Accumulation is the signal that survives all of that. A badge that needs three completed
  interviews, twenty answers, or a three-day streak cannot be reached by answering one
  question - not even if that one session is recorded as complete. That is why the entry rung
  is three interviews, not one, and why the score badges also require the three-interview floor.
*/
const FULL_INTERVIEW_FLOOR = 3;
const ANSWERS_TARGET = 20;
const STREAK_TARGET = 3;
const SOLID_SCORE = 80;
/** "Above 85" - scores are discrete to one decimal, and 86 is the first whole passing value. */
const SHARP_SCORE = 86;
const CONTENT_SCORE = 80;
const EYE_FOCUS_MIN = 90;
const EYE_FOCUS_INTERVIEWS = 5;

/** Consecutive practice days, from whichever alias the stats object carries. */
const streakOf = (s = {}) => num(s.consecutiveDays ?? s.streak);

/**
 * Progress for a score badge. Until the three-interview floor is met, the missing thing is
 * SESSIONS, so that is what the bar must show - "0 / 80 points" would point the user at the
 * wrong gap. Once the floor is met it reports the real best score against the real threshold.
 */
function scoreProgress(stats, readScore, target) {
  const done = num(stats?.completedInterviews);
  if (done < FULL_INTERVIEW_FLOOR) {
    return { current: done, target: FULL_INTERVIEW_FLOOR, unit: 'interviews' };
  }
  return { current: readScore(stats), target, unit: 'points' };
}

/*
  Unit labels for progress. Exported so the panel and the toast translate the same strings;
  the achievement objects stay free of React and of any translation dependency, which keeps
  this module importable by the node self-check.
*/
export const ACHIEVEMENT_UNITS = {
  interviews: 'full interviews',
  answers: 'answers',
  points: 'points',
  days: 'days',
};

/** "{n} more X" templates, translated at the call site after `{n}` is substituted. */
export const ACHIEVEMENT_GAPS = {
  interviews: '{n} more full interviews',
  answers: '{n} more answers',
  points: '{n} more points',
  days: '{n} more days',
};

/**
 * Every achievement is a pure predicate over the derived stats, plus a progress reader.
 *
 * `test` returns a short PROOF string ("Overall 91"), not a boolean - the toast then says what
 * actually earned it. `progress` returns `{ current, target, unit }` for the LOCKED state, and
 * is what the panel renders as a bar and "3 / 5" label. Both are pure functions of stats so
 * the UI never stores a second copy of the progress.
 */
export const ACHIEVEMENTS = [
  {
    id: 'three-full',
    name: 'Regular',
    hint: 'Complete 3 full interviews (all 10 questions)',
    test: (s) =>
      num(s.completedInterviews) >= FULL_INTERVIEW_FLOOR
        ? `${num(s.completedInterviews)} full interviews`
        : null,
    progress: (s) => ({
      current: num(s.completedInterviews),
      target: FULL_INTERVIEW_FLOOR,
      unit: 'interviews',
    }),
  },
  {
    id: 'five-full',
    name: 'Committed',
    hint: 'Complete 5 full interviews',
    test: (s) => (num(s.completedInterviews) >= 5 ? `${num(s.completedInterviews)} full interviews` : null),
    progress: (s) => ({ current: num(s.completedInterviews), target: 5, unit: 'interviews' }),
  },
  {
    id: 'ten-full',
    name: 'Veteran',
    hint: 'Complete 10 full interviews',
    test: (s) => (num(s.completedInterviews) >= 10 ? `${num(s.completedInterviews)} full interviews` : null),
    progress: (s) => ({ current: num(s.completedInterviews), target: 10, unit: 'interviews' }),
  },
  {
    id: 'answers-20',
    name: 'Prolific',
    hint: 'Answer 20 questions in total (interviews and drills)',
    /*
      Interview answers come from the completed session rows; drill answers from the drill log.
      Both are cumulative and neither can be satisfied by one answer.
    */
    test: (s) => (num(s.totalAnswered) >= ANSWERS_TARGET ? `${num(s.totalAnswered)} answers` : null),
    progress: (s) => ({ current: num(s.totalAnswered), target: ANSWERS_TARGET, unit: 'answers' }),
  },
  {
    id: 'score-80',
    name: 'Solid',
    hint: 'Score 80 or above in one full interview',
    test: (s) =>
      num(s.completedInterviews) >= FULL_INTERVIEW_FLOOR && num(s.maxOverallScore) >= SOLID_SCORE
        ? `Overall ${Math.round(num(s.maxOverallScore))}`
        : null,
    progress: (s) => scoreProgress(s, (x) => num(x.maxOverallScore), SOLID_SCORE),
  },
  {
    id: 'score-86',
    name: 'Sharp',
    hint: 'Score above 85 in one full interview',
    test: (s) =>
      num(s.completedInterviews) >= FULL_INTERVIEW_FLOOR && num(s.maxOverallScore) >= SHARP_SCORE
        ? `Overall ${Math.round(num(s.maxOverallScore))}`
        : null,
    progress: (s) => scoreProgress(s, (x) => num(x.maxOverallScore), SHARP_SCORE),
  },
  {
    id: 'content-80',
    name: 'Substance',
    hint: 'Score 80 or above on content in one full interview',
    test: (s) =>
      num(s.completedInterviews) >= FULL_INTERVIEW_FLOOR && num(s.maxContentScore) >= CONTENT_SCORE
        ? `Content ${Math.round(num(s.maxContentScore))}`
        : null,
    progress: (s) => scoreProgress(s, (x) => num(x.maxContentScore), CONTENT_SCORE),
  },
  {
    id: 'eye-90-x5',
    name: 'Locked On',
    hint: 'Hold 90%+ eye contact in 5 full interviews',
    /*
      The report has per-question vision scores, but the history list only carries the session
      rollup - deriving "five consecutive questions" would mean one detail request per session
      on the Home page. Counted across five full interviews instead: same 90% bar, cumulative,
      and impossible to reach from one session.
    */
    test: (s) =>
      num(s.eyeFocusInterviews) >= EYE_FOCUS_INTERVIEWS
        ? `${num(s.eyeFocusInterviews)} interviews at 90%+`
        : null,
    progress: (s) => ({
      current: num(s.eyeFocusInterviews),
      target: EYE_FOCUS_INTERVIEWS,
      unit: 'interviews',
    }),
  },
  {
    id: 'streak-3',
    name: 'On a Run',
    hint: 'Practise three days in a row',
    test: (s) => (streakOf(s) >= STREAK_TARGET ? `${streakOf(s)}-day streak` : null),
    progress: (s) => ({ current: streakOf(s), target: STREAK_TARGET, unit: 'days' }),
  },
];

/* ---- streak --------------------------------------------------------- */

/**
 * Consecutive DAYS with at least one completed session, counting back from today.
 *
 * Day boundaries are LOCAL, not UTC. A user in UTC+8 who practises at 09:00 local has
 * created a timestamp that is still "yesterday" in UTC; using UTC here would break their
 * streak every morning and is the single most common way to get this wrong.
 *
 * Yesterday also counts as an unbroken streak - if you practised yesterday and not yet
 * today, the streak is alive, it just has not been extended. Breaking it at midnight
 * before the user has had a chance to practise is the other common mistake.
 */
export function currentStreak(dates) {
  if (!dates || !dates.length) return 0;

  const DAY = 86_400_000;
  const startOfDay = (ms) => {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };

  const days = new Set(dates.map((d) => startOfDay(new Date(d).getTime())));
  const today = startOfDay(Date.now());

  // If nothing today, start counting from yesterday.
  let cursor = days.has(today) ? today : today - DAY;
  if (!days.has(cursor)) return 0;

  let streak = 0;
  while (days.has(cursor)) {
    streak += 1;
    cursor -= DAY;
  }
  return streak;
}

/* ---- derive --------------------------------------------------------- */

/**
 * Fold a session list into the stats every achievement is defined against.
 *
 * @param {Array} sessions History rows. Only completed ones contribute; an in-progress
 *   session is not evidence of anything.
 */
export function deriveStats(sessions = []) {
  const completed = sessions.filter(
    (s) => String(s.status || '').toLowerCase() === 'completed',
  );

  let bestEyeContact = 0;
  let bestContent = 0;
  let bestOverall = 0;
  /*
    A FULL interview is ten answered questions in a completed session. `answer_count` is the
    only per-session count the history endpoint exposes, and it counts answer ROWS - the app
    creates ten of them when a session boots - so the count alone cannot prove ten answers.
    Keeping `full` as a separate filter still excludes genuinely short sessions and every
    session that never reached the completed state.

    No achievement is allowed to unlock off one session (see FULL_INTERVIEW_FLOOR above), so
    the stub-row inflation cannot turn a single answer into a badge.
  */
  let completedFull = 0;
  let maxAnswered = 0;
  let totalAnswered = 0;
  let eyeFocusInterviews = 0;

  for (const s of completed) {
    const answered = num(s.answer_count);
    const total = num(s.total_questions);
    maxAnswered = Math.max(maxAnswered, answered);

    // 10 is the session length, not `total`: a session configured for 4 questions was not a
    // full interview, it was a short one.
    const isFull =
      answered >= QUESTIONS_PER_INTERVIEW ||
      (total >= QUESTIONS_PER_INTERVIEW && answered >= total);
    if (!isFull) continue;

    completedFull += 1;
    totalAnswered += answered;

    /*
      Scores are read from the API's names, not the old aliases. Metrics are optional on rows
      produced before the report pipeline ran, and stay 0 when absent - which is exactly why
      the score badges require three sessions of evidence rather than one number.
    */
    bestOverall = Math.max(bestOverall, overallOf(s));
    bestEyeContact = Math.max(bestEyeContact, eyeContactOf(s));
    bestContent = Math.max(bestContent, contentOf(s));
    if (eyeContactOf(s) >= EYE_FOCUS_MIN) eyeFocusInterviews += 1;
  }

  // Drill answers are real answered questions and have no server-side row; the drill log is
  // the record. A missing or corrupt log contributes 0 rather than failing the whole derive.
  totalAnswered += readDrillAnswers();

  const streak = currentStreak(completed.map((s) => s.created_at).filter(Boolean));

  return {
    total: sessions.length,
    /** Sessions that reached the end state, however briefly. NEVER used by an achievement. */
    completed: completed.length,
    /** Sessions that reached the completed state with a full answer set. */
    completedInterviews: completedFull,
    maxAnsweredInSession: maxAnswered,
    /** Completed-interview answers plus drill answers. Cumulative. */
    totalAnswered,
    /** Full interviews whose eye-contact rollup was at or above the focus bar. */
    eyeFocusInterviews,
    // Newest first, as the history endpoint returns them.
    lastInterviewAnswered: completed.length ? num(completed[0].answer_count) : 0,
    bestEyeContact,
    bestContent,
    bestOverall,
    maxEyeContact: bestEyeContact,
    maxContentScore: bestContent,
    maxOverallScore: bestOverall,
    fullyAnswered: completedFull,
    streak,
    consecutiveDays: streak,
    previousOverall: overallOf(sessions[1]),
    // XP drives the rank, not the raw session count. Interview XP is recomputed here from the
    // rows; drill XP comes from localStorage because a drill run has no server-side record.
    xp: interviewXp(sessions),
    drillXp: readDrillXp(),
    totalXp: totalXp(sessions),
  };
}

/** Evaluate every achievement against the stats. Returns only the earned ones, each carrying
 *  the proof string and its own `progress` reader (used by the UI for the locked ones). */
export function evaluateAchievements(stats) {
  return ACHIEVEMENTS.map((a) => {
    let proof = null;
    try {
      proof = a.test(stats);
    } catch {
      proof = null; // a predicate must never break the achievements panel
    }
    return { ...a, earned: Boolean(proof), proof };
  }).filter((a) => a.earned);
}

/* ---- acknowledgement ------------------------------------------------ */

const EMPTY_STORE = { acknowledged: [], unlockedAt: {} };

function readStore() {
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (!raw) return { ...EMPTY_STORE };
    const parsed = JSON.parse(raw);
    return {
      acknowledged: Array.isArray(parsed.acknowledged) ? parsed.acknowledged : [],
      // Absent on stores written before timestamps existed; treated as "no times recorded"
      // rather than as an error, so an upgrade does not lose the acknowledgement list.
      unlockedAt: parsed.unlockedAt && typeof parsed.unlockedAt === 'object' ? parsed.unlockedAt : {},
    };
  } catch {
    // Private mode, quota exceeded, or corrupt JSON. A missing acknowledgement list only
    // means a toast may reappear - never worth failing a render over.
    return { ...EMPTY_STORE };
  }
}

function writeStore(state) {
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch {
    /* best-effort */
  }
}

export function getAcknowledged() {
  return new Set(readStore().acknowledged);
}

/** When each achievement was first earned, `{ id: ISOString }`. Empty for older installs. */
export function getUnlockedAt() {
  return readStore().unlockedAt;
}

/**
 * TRUE when the stats cannot justify ANY achievement.
 *
 * Every achievement now needs at least three completed interviews, twenty answers or a
 * three-day streak exercised through completed interviews, so zero completed interviews means
 * an empty earned set. A weaker version also accepted `maxAnsweredInSession > 0`, which a user
 * passes by opening one interview and closing it.
 */
function statsShowNoProgress(stats) {
  return num(stats?.completedInterviews) === 0;
}

/**
 * Make the stored state agree with reality, once per mount, before any toast is queued.
 *
 * Two jobs:
 *
 *   1. INTEGRITY. If the stats show no progress at all but the store claims achievements, the
 *      store is discarded. This is the reported bug: awards appeared for a user who had never
 *      run an interview.
 *
 *   2. NO RETROACTIVE TOASTS. On a first-ever load the user may legitimately have earned
 *      things in a previous session. `unacknowledged()` is what feeds the toast queue, so
 *      without this it would fire "Regular - 3 full interviews" the instant the app opened -
 *      an award for something the user did not just do, which reads as a gift for logging in.
 *      Everything already earned is acknowledged up front, so only achievements earned from
 *      here on can toast.
 *
 * @returns {boolean} true if the store was changed
 */
export function reconcileStore(stats) {
  const state = readStore();
  const earned = evaluateAchievements(stats);
  const earnedIds = earned.map((a) => a.id);

  // Job 1: the store describes an impossible state.
  if (state.acknowledged.length > 0 && statsShowNoProgress(stats)) {
    writeStore({ ...EMPTY_STORE });
    return true;
  }

  // Job 2: first load - anything already earned is history, not news.
  if (!hasBootstrapped() && earnedIds.length) {
    writeStore({
      acknowledged: [...new Set([...state.acknowledged, ...earnedIds])],
      unlockedAt: {
        ...state.unlockedAt,
        ...Object.fromEntries(earnedIds.map((id) => [id, state.unlockedAt[id] || new Date().toISOString()])),
      },
    });
    markBootstrapped();
    return true;
  }

  markBootstrapped();
  return false;
}

/**
 * A separate flag from the store, because "we have acknowledged the current backlog" is a
 * different fact from "the store happens to contain these ids". A user who resets their
 * progress keeps an empty acknowledged list; that must not look like a first run.
 */
function hasBootstrapped() {
  try {
    return window.localStorage.getItem(BOOTSTRAP_KEY) === '1';
  } catch {
    return false;
  }
}

function markBootstrapped() {
  try {
    window.localStorage.setItem(BOOTSTRAP_KEY, '1');
  } catch {
    /* best-effort */
  }
}

/**
 * Which achievements have never been shown to the user.
 * @returns {Array} newly-earned achievements
 */
export function unacknowledged(stats) {
  const earned = evaluateAchievements(stats);
  const seen = getAcknowledged();
  const now = new Date().toISOString();
  const state = readStore();

  const fresh = earned.filter((a) => !seen.has(a.id));
  if (!fresh.length) return fresh;

  // Stamp the moment of earning so the panel can show WHEN, not just that it happened.
  const unlockedAt = { ...state.unlockedAt };
  for (const a of fresh) if (!unlockedAt[a.id]) unlockedAt[a.id] = now;

  writeStore({ acknowledged: state.acknowledged, unlockedAt });
  return fresh;
}

export function acknowledge(ids = []) {
  const state = readStore();
  const next = new Set([...state.acknowledged, ...ids]);
  writeStore({ acknowledged: [...next], unlockedAt: state.unlockedAt });
}

export function resetProgress() {
  writeStore({ ...EMPTY_STORE });
}