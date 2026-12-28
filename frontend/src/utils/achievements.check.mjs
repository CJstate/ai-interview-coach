/**
 * Self-check for the achievement gating. Run from `frontend/`:
 *
 *   node src/utils/achievements.check.mjs
 *
 * The property this file exists to defend: ONE ANSWER UNLOCKS NOTHING. The rest is the
 * machinery that keeps that true - progress numbers, the reconcile guard, drill-XP
 * idempotency - because a threshold is only as hard as the stat behind it.
 *
 * Plain node, no test runner: the repo has no test framework, and these are assertions about
 * pure functions plus a localStorage shim.
 */
import assert from 'node:assert/strict'

/*
  localStorage shim, installed before the first call into the module. achievements.js reads
  `window.localStorage` lazily (inside functions), so importing it without a window is safe;
  calling it is not. The drill log and the acknowledgement store both live here.
*/
const store = new Map()
globalThis.window = {
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  },
}

const {
  ACHIEVEMENTS,
  ACHIEVEMENT_UNITS,
  XP,
  awardDrillXp,
  deriveStats,
  evaluateAchievements,
  readDrillXp,
  reconcileStore,
  unacknowledged,
} = await import('./achievements.js')

const DAY = 86_400_000
const daysAgo = (n) => new Date(Date.now() - n * DAY).toISOString()

/** One history row in the shape `/api/interviews/?limit=200` returns. */
const session = (over = {}) => ({
  status: 'completed',
  overall_score: 0,
  eye_contact_score: 0,
  content_quality_score: 0,
  answer_count: 10,
  total_questions: 10,
  created_at: daysAgo(0),
  ...over,
})

const ids = (stats) => evaluateAchievements(stats).map((a) => a.id)
const names = (stats) => ids(stats).join(', ') || '(none)'
const check = (label, fn) => {
  fn()
  console.log(`  ok   ${label}`)
}

console.log('achievement gating')

check('empty history unlocks nothing', () => {
  assert.deepEqual(ids(deriveStats([])), [])
})

check('a single answered question unlocks nothing', () => {
  // Even a perfect score on the one question. `answer_count` is 1 here, as a session with a
  // single submitted answer would be if the ten boot stubs did not exist.
  const stats = deriveStats([
    session({ answer_count: 1, overall_score: 100, eye_contact_score: 100, content_quality_score: 100 }),
  ])
  assert.deepEqual(ids(stats), [], `unlocked: ${names(stats)}`)
})

check('one session with the backend\'s ten stub rows unlocks nothing', () => {
  // The adversarial case: the API reports ten answer rows for a session in which one question
  // was answered and End was pressed, and the rollup scored it 100.
  const stats = deriveStats([
    session({ overall_score: 100, eye_contact_score: 100, content_quality_score: 100 }),
  ])
  assert.deepEqual(ids(stats), [], `unlocked: ${names(stats)}`)
  assert.equal(stats.completedInterviews, 1)
})

check('one drill answer unlocks nothing', () => {
  store.set('drill_history', JSON.stringify([{ id: 'd1', score: { quality_score: 95 } }]))
  const stats = deriveStats([])
  assert.equal(stats.totalAnswered, 1)
  assert.deepEqual(ids(stats), [], `unlocked: ${names(stats)}`)
  store.delete('drill_history')
})

check('every threshold is at least three units of work', () => {
  for (const a of ACHIEVEMENTS) {
    const p = a.progress({})
    assert.ok(a.progress, `${a.id} has no progress reader`)
    assert.ok(ACHIEVEMENT_UNITS[p.unit], `${a.id} has an unknown unit ${p.unit}`)
    assert.ok(Number.isFinite(p.current) && Number.isFinite(p.target), `${a.id} progress is not numeric`)
    assert.ok(p.target >= 3, `${a.id} target ${p.target} is reachable in one action`)
    assert.ok(a.test({}) === null, `${a.id} fires on empty stats`)
  }
})

check('three full interviews is the entry rung, on its own', () => {
  const stats = deriveStats([session(), session(), session()])
  assert.equal(stats.completedInterviews, 3)
  assert.ok(ids(stats).includes('three-full'), `earned: ${names(stats)}`)
  // No score was recorded, so nothing score-shaped may fire off these three sessions.
  assert.ok(!ids(stats).includes('score-80'), `earned: ${names(stats)}`)
  assert.ok(!ids(stats).includes('content-80'), `earned: ${names(stats)}`)
})

check('score badges wait for the interview floor before showing points', () => {
  const oneInterview = deriveStats([session({ overall_score: 95 })])
  assert.ok(!ids(oneInterview).includes('score-86'), `earned: ${names(oneInterview)}`)
  const progress = ACHIEVEMENTS.find((a) => a.id === 'score-86').progress(oneInterview)
  // The gap is ONE INTERVIEW, not 86 points: the bar must point at the binding constraint.
  assert.deepEqual(progress, { current: 1, target: 3, unit: 'interviews' })

  const three = deriveStats([session(), session(), session({ overall_score: 95 })])
  assert.ok(ids(three).includes('score-86'), `earned: ${names(three)}`)
  assert.deepEqual(ACHIEVEMENTS.find((a) => a.id === 'score-86').progress(three), {
    current: 95,
    target: 86,
    unit: 'points',
  })
})

check('answers-20 counts interview answers plus drill answers', () => {
  const oneInterview = deriveStats([session()])
  assert.equal(oneInterview.totalAnswered, 10)
  assert.deepEqual(ACHIEVEMENTS.find((a) => a.id === 'answers-20').progress(oneInterview), {
    current: 10,
    target: 20,
    unit: 'answers',
  })
  store.set(
    'drill_history',
    JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ id: `d${i}`, score: { quality_score: 80 } }))),
  )
  const withDrills = deriveStats([session()])
  assert.equal(withDrills.totalAnswered, 20)
  assert.ok(ids(withDrills).includes('answers-20'), `earned: ${names(withDrills)}`)
  // ...but the interview floor still gates the score badges.
  assert.ok(!ids(withDrills).includes('score-80'), `earned: ${names(withDrills)}`)
  store.delete('drill_history')
})

check('eye-contact badge needs five qualifying interviews', () => {
  const four = deriveStats(Array.from({ length: 4 }, () => session({ eye_contact_score: 95 })))
  assert.equal(four.eyeFocusInterviews, 4)
  assert.ok(!ids(four).includes('eye-90-x5'), `earned: ${names(four)}`)
  const five = deriveStats(Array.from({ length: 5 }, () => session({ eye_contact_score: 95 })))
  assert.ok(ids(five).includes('eye-90-x5'), `earned: ${names(five)}`)
})

check('streak badge needs three consecutive days', () => {
  const twoDays = deriveStats([session({ created_at: daysAgo(0) }), session({ created_at: daysAgo(1) })])
  assert.equal(twoDays.streak, 2)
  assert.ok(!ids(twoDays).includes('streak-3'), `earned: ${names(twoDays)}`)
  const threeDays = deriveStats([
    session({ created_at: daysAgo(0) }),
    session({ created_at: daysAgo(1) }),
    session({ created_at: daysAgo(2) }),
  ])
  assert.equal(threeDays.streak, 3)
  assert.ok(ids(threeDays).includes('streak-3'), `earned: ${names(threeDays)}`)
})

check('the API field names are the ones actually read', () => {
  // Regression guard: the readers once looked for `score`/`eye_contact`/`content_score`, which
  // the endpoint never sends, so no score achievement could ever unlock.
  const stats = deriveStats([
    session({ overall_score: 88, eye_contact_score: 91, content_quality_score: 84 }),
  ])
  assert.equal(stats.maxOverallScore, 88)
  assert.equal(stats.maxEyeContact, 91)
  assert.equal(stats.maxContentScore, 84)
})

check('a store claiming achievements with no progress is discarded', () => {
  store.clear()
  store.set('aic.gamification.v1', JSON.stringify({ acknowledged: ['three-full'], unlockedAt: {} }))
  const changed = reconcileStore(deriveStats([]))
  assert.equal(changed, true)
  assert.deepEqual(JSON.parse(store.get('aic.gamification.v1')).acknowledged, [])
})

check('a re-mount neither re-toasts nor re-farms XP', () => {
  store.clear()
  const stats = deriveStats([session(), session(), session()])
  reconcileStore(stats) // first load: everything already earned is history, not news
  assert.deepEqual(unacknowledged(stats), [], 'earned achievements toasted on a later mount')

  awardDrillXp('record-1')
  awardDrillXp('record-1')
  assert.equal(readDrillXp(), XP.DRILL_ANSWER, 'the same drill answer was credited twice')
})

console.log(`\nall checks passed (${ACHIEVEMENTS.length} achievements)`)
