"""
Language contract tests for question generation.

Covers the pieces that do NOT require a live model, so the language wiring stays
verifiable offline:

  * the prompt pins the output language in both directions
  * zh-TW / zh-CN / "Chinese" all normalise to zh, anything unknown falls back to en
  * the local fallback bank answers in the requested language
  * the endpoint schema accepts and echoes `language`
"""

import sys
from pathlib import Path

# Run from anywhere: make the backend package importable regardless of CWD.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend_app.services import ai_bridge  # noqa: E402
from backend_app.api.routes.interviews import (  # noqa: E402
    _local_question_bank,
    RemainingQuestionsRequest,
    RemainingQuestionsResponse,
)

results = []


def check(label, ok, detail=''):
    results.append((label, bool(ok)))
    print(f"  {'PASS' if ok else 'FAIL'}  {label}" + (f'  {detail}' if detail else ''))


print('== language normalisation ==')
for value, expected in [
    ('zh', 'zh'),
    ('zh-CN', 'zh'),
    ('zh_CN', 'zh'),
    ('zh-TW', 'zh'),
    ('Chinese', 'zh'),
    ('中文', 'zh'),
    ('en', 'en'),
    ('en-US', 'en'),
    ('', 'en'),
    (None, 'en'),
    ('klingon', 'en'),
]:
    got = ai_bridge.normalise_language(value)
    check(f'normalise_language({value!r}) -> {expected}', got == expected, f'got {got!r}')

print('\n== prompt pins the output language ==')
base = dict(target_role='Dev', self_intro='hi', interview_type='technical')
en_prompt = ai_bridge.build_remaining_questions_prompt(**base, language='en')
zh_prompt = ai_bridge.build_remaining_questions_prompt(**base, language='zh')
check('English prompt demands English output', 'WRITE EVERY QUESTION IN ENGLISH' in en_prompt)
check('English prompt does not demand Chinese', 'SIMPLIFIED CHINESE' not in en_prompt)
check('Chinese prompt demands Chinese output', 'SIMPLIFIED CHINESE' in zh_prompt)
check('Chinese prompt does not demand English', 'WRITE EVERY QUESTION IN ENGLISH' not in zh_prompt)
check('both keep the structural rules', 'Required structure' in en_prompt and 'Required structure' in zh_prompt)
check('both keep the JSON contract', 'Return ONLY a JSON array' in en_prompt and 'Return ONLY a JSON array' in zh_prompt)

print('\n== local fallback bank respects the language ==')
for mode in ('behavioral', 'technical', 'general'):
    en_bank = _local_question_bank('Dev', mode, 'I built a payment service', 'en')
    zh_bank = _local_question_bank('Dev', mode, '我做过一个支付服务', 'zh')
    wanted = ai_bridge.TOTAL_QUESTIONS - 1

    check(f'{mode}: en bank has {wanted} questions', len(en_bank) == wanted, f'got {len(en_bank)}')
    check(f'{mode}: zh bank has {wanted} questions', len(zh_bank) == wanted, f'got {len(zh_bank)}')

    def cjk_ratio(items):
        chars = sum(1 for it in items for ch in it['text'] if '\u4e00' <= ch <= '\u9fff')
        return chars / max(1, sum(len(it['text']) for it in items))

    check(f'{mode}: en bank is not Chinese', cjk_ratio(en_bank) < 0.02)
    check(f'{mode}: zh bank is Chinese', cjk_ratio(zh_bank) > 0.5)
    check(
        f'{mode}: every question is non-empty',
        all(it['text'].strip() for it in en_bank + zh_bank),
    )
    check(
        f'{mode}: categories/difficulties are valid',
        all(it['category'] in {'technical', 'behavioral', 'situational', 'project', 'general'} for it in en_bank + zh_bank)
        and all(it['difficulty'] in {'junior', 'mid', 'senior', 'easy', 'medium', 'hard'} for it in en_bank + zh_bank),
    )

print('\n== zh-TW gets Traditional characters ==')
tw = _local_question_bank('Dev', 'technical', '我做过一个支付服务', 'zh-TW')
if any('\u4f60\u6703' in it['text'] for it in tw):
    check('zh-TW bank uses Traditional forms', True)
else:
    check('zh-TW bank uses Traditional forms', False, 'no Traditional variant found')

print('\n== endpoint schema ==')
req = RemainingQuestionsRequest()
check('language defaults to en', req.language == 'en', f'got {req.language!r}')
req_zh = RemainingQuestionsRequest(language='zh')
check('language is accepted', req_zh.language == 'zh')
resp = RemainingQuestionsResponse(session_id=1, questions=[], language='zh')
check('response echoes language', resp.language == 'zh')

failed = sum(1 for _, ok in results if not ok)
print(f'\n{len(results) - failed}/{len(results)} checks passed')
raise SystemExit(1 if failed else 0)