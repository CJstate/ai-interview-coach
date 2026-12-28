import { createContext, useContext, useState, useCallback, useEffect, useMemo } from 'react'

/**
 * Application language.
 *
 * Problem 4: questions were only ever generated in English, so a Chinese-language job
 * description still produced English interview questions and an English TTS voice.
 *
 * The language is deliberately a plain app-level setting rather than something derived
 * from the OS, because the report and the spoken questions must agree with what the user
 * explicitly picked. It is persisted to localStorage so a reload keeps the choice.
 */
const LanguageContext = createContext(null)

/**
 * Languages offered for the INTERFACE (menu text, labels, captions).
 *
 * `zh-TW` is NOT in this list and is not offered anywhere in the UI. It is still honoured
 * everywhere it is READ (`LANGUAGES[...]`, `speechLocale`, the TTS voice resolver), because a
 * user who had it stored from an earlier build will keep it in localStorage and must not end
 * up with a broken lookup the first time they open the app after upgrading.
 */
export const LANGUAGES = {
  en: { code: 'en', label: 'English', short: 'EN', speech: 'en-US', flag: 'EN', interface: true },
  zh: { code: 'zh', label: '中文', short: '简体中文', speech: 'zh-CN', flag: '中', interface: true },
  'zh-TW': {
    code: 'zh-TW',
    label: '中文（繁體）',
    short: '繁體中文',
    speech: 'zh-TW',
    flag: '臺',
    interface: false,
  },
}

/** Languages the interface itself is translated into. */
export const INTERFACE_LANGUAGES = Object.values(LANGUAGES).filter((l) => l.interface)

/**
 * Languages the user can actually pick for SPEECH.
 *
 * `zh-TW` is deliberately excluded: it existed for one build and was never used. It stays in
 * `LANGUAGES` (so stored values still resolve) but is filtered out of every picker, so it
 * cannot be selected again.
 */
export const SPEECH_LANGUAGES = Object.values(LANGUAGES).filter((l) => l.code !== 'zh-TW')

const STORAGE_KEY = 'aip_lang'
/** Speech language lives in its own key so it is genuinely independent of the page UI. */
const SPEECH_STORAGE_KEY = 'speech_language'

function readStored() {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY)
    return value && LANGUAGES[value] ? value : 'en'
  } catch {
    // Private mode / disabled storage: fall back to English rather than crashing.
    return 'en'
  }
}

/**
 * Read the speech-language preference.
 *
 * Separate storage key from the page language on purpose: the user asked for the spoken
 * language and the interface language to be independently controllable. Default is English.
 */
function readSpeechStored() {
  try {
    const value = window.localStorage.getItem(SPEECH_STORAGE_KEY)
    return value && LANGUAGES[value] ? value : 'en'
  } catch {
    return 'en'
  }
}

export function LanguageProvider({ children }) {
  const [lang, setLangState] = useState(readStored)
  // Speech language: what the interviewer speaks AND in which language questions are
  // generated. Deliberately NOT derived from `lang`.
  const [speechLang, setSpeechLangState] = useState(readSpeechStored)

  const setLang = useCallback((next) => {
    if (!LANGUAGES[next]) return
    setLangState(next)
    try {
      window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      /* persistence is best-effort */
    }
    // Keep the spoken language in step with the UI language so the questions, subtitles and
    // interviewer voice always speak the same language (users switching UI to Chinese expect
    // Chinese questions spoken in Chinese, not English text read by a Chinese voice).
    setSpeechLangState(next)
    try {
      window.localStorage.setItem(SPEECH_STORAGE_KEY, next)
    } catch {
      /* persistence is best-effort */
    }
    // Keep the document language in sync. The CJK fonts are not in the loaded webfont set,
    // so this also lets the browser pick a sensible system fallback for Chinese text.
    document.documentElement.lang = next
  }, [])

  /**
   * Change the spoken language.
   *
   * Setting the interface language deliberately does NOT touch this, and vice versa: a user
   * can read a Chinese interface while the interviewer speaks English, or the reverse.
   */
  const changeSpeechLang = useCallback((next) => {
    if (!LANGUAGES[next]) return
    setSpeechLangState(next)
    try {
      window.localStorage.setItem(SPEECH_STORAGE_KEY, next)
    } catch {
      /* persistence is best-effort */
    }
  }, [])

  // Apply the stored preference to <html lang> on first render.
  useEffect(() => {
    document.documentElement.lang = lang
  }, [lang])

  const value = useMemo(
    () => ({
      lang,
      setLang,
      isZh: lang === 'zh',
      language: LANGUAGES[lang],
      t: (key) => translate(key, lang),

      // --- Speech language: independent of the interface language -------------------
      /** 'en' | 'zh'. What the TTS speaks and what language questions are generated in. */
      speechLang,
      changeSpeechLang,
      isSpeechZh: speechLang === 'zh',
      /**
       * BCP-47 tag for the Web Speech APIs.
       *
       * `SpeechRecognition` and `SpeechSynthesisUtterance` expect a full locale such as
       * `en-US`; handing them a bare `en` degrades voice selection on several platforms.
       */
      speechLocale: LANGUAGES[speechLang].speech,
    }),
    [lang, setLang, speechLang, changeSpeechLang],
  )

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>
}

export function useLanguage() {
  const ctx = useContext(LanguageContext)
  if (!ctx) {
    throw new Error('useLanguage must be used inside <LanguageProvider>')
  }
  return ctx
}

/**
 * Minimal UI dictionary.
 *
 * Intentionally a plain object rather than an i18n dependency: the product needs two
 * languages and a handful of report/status labels, and adding react-i18next would be more
 * machinery than the requirement justifies.
 *
 * `key` is the English text itself, so an untranslated string degrades to readable
 * English instead of rendering a raw key. Lookup is case-insensitive so existing call sites
 * can keep their current casing.
 *
 * Scope note: this covers the app CHROME (sidebar, top bar, buttons, report captions) so
 * switching the interface language visibly moves the whole page, which is what the user
 * asked for ("整个页面都进行变化才对，而不是单个部分进行变化"). Any key that is missing simply
 * stays English, so adding entries is safe and incremental.
 */
const DICT = {
  en: {},
  zh: {
    'Chinese': '中文',
    'Taiwan Mandarin': '台湾国语',
    'Cantonese': '粤语',
    'Offline voice': '离线音色',
    'Delivery & fluency': '表达与流利度',
    'Words per minute': '每分钟词数',
    'Content score': '内容得分',
    'Filler words': '填充词次数',
    'Words spoken': '总词数',
    'Composite vision score': '视觉综合得分',
    'STAR rating': 'STAR 结构',
    'Answered': '已作答',
    'Weight split': '权重分配',
    'Full interview transcript': '完整问答记录',
    'No questions were recorded for this session.': '本次面试没有记录的题目。',
    'Generating your interview report…': '正在生成面试复盘报告…',
    'Analysis usually takes 30–90 seconds. Please keep this tab open.': '分析通常需要 30–90 秒，请保持当前页面打开。',
    'Vision': '视觉表现',
    'Audio': '语音节奏',

    // --- chrome: sidebar ---
    'Home': '首页',
    'History': '历史记录',
    'Settings': '设置',
    'Workspace': '工作区',
    'Interview': '面试',
    'Expand sidebar': '展开侧边栏',
    'Collapse sidebar': '收起侧边栏',
    'Primary navigation': '主导航',
    // --- chrome: top bar ---
    'AI provider settings': 'AI 提供商设置',
    'Source code': '源代码',
    'Toggle fullscreen': '切换全屏',
    // --- language settings ---
    'Interface': '界面',
    'Speech': '语音',
    'Language': '语言',
    'Controls every menu, button, label and report caption on screen.':
      '控制页面上所有菜单、按钮、标签和报告标题的显示语言。',
    'Controls the language the AI interviewer speaks (TTS) and generates questions in.':
      '控制 AI 面试官朗读（TTS）和生成问题所使用的语言。',
    // --- home / setup ---
    'Interview History': '面试历史',
    'Start New Interview': '开始新的面试',
    'No interviews yet. Start your first one.': '还没有面试记录，开始第一场吧。',
    'Interview Language': '面试语言',
    'Interface Language': '界面语言',
    'Spoken Language': '语音语言',
    'Menu text, labels and captions on this page.': '本页的菜单、按钮与字幕文字。',
    'The voice you hear, and the language your questions are written in.':
      '你听到的声音，以及问题被生成时使用的语言。',
    'Talk to me in': '面试语言',
    'Ask me questions in': '提问语言',
    'System Ready': '系统就绪',
    'Setup': '配置',
    'Session': '面试',
    // --- interview session ---
    'Ready': '准备就绪',
    'Recording': '录制中',
    'Complete': '完成',
    'Leave': '离开',
    'Leave interview?': '离开面试？',
    'Stay': '留下',
    'Progress will be saved.': '进度会被保存。',
    'Saving your progress… (leaves within 2s anyway)': '正在保存进度…（最多 2 秒后无论如何都会离开）',
    'Submit Answer': '提交回答',
    'Cancel': '取消',
    // --- history ---
    'Loading history': '加载历史记录…',
    'Retry': '重试',
    'Save Entry': '保存',
    'Delete': '删除',
    'Clear All': '全部清空',
    'View Report': '查看报告',
    'Retake': '重新面试',
    'Search': '搜索',
    'Delete Permanently': '永久删除',
    'Delete Everything': '全部删除',
    'Deleting...': '删除中…',
    'Delete all N interviews? This cannot be undone.': '删除全部面试记录？此操作不可撤销。',
    'Every report, answer transcript and recorded clip is removed permanently.':
      '所有报告、回答转录和录像片段都会被永久删除。',
    'Delete this session?': '删除这场面试？',
    // --- report: vision not measured (actionable, not a verdict) ---
    'Vision not measured': '视觉未测量',
    'Body-language scoring needs your face in the recording. It is scored from the video clips, not live.':
      '肢体语言评分需要在录像中看到你的面部。它基于上传的视频片段计算，不是实时评分。',
    'Your face was not visible in most frames — sit facing the camera, in even light.':
      '大部分画面中看不到你的面部 —— 请正对镜头，保持光线均匀。',
    'The camera may not have started — check for a camera error when the session began.':
      '摄像头可能未启动 —— 请检查面试开始时是否出现摄像头错误。',
    'The clip may have been too short, or the recording failed to decode.':
      '录像片段可能过短，或录制文件解码失败。',
    'Everything else in this report — content, speech and pacing — is unaffected.':
      '报告的其余部分 —— 内容、语音和语速 —— 不受影响。',
    'Face detected in': '在采样帧中检测到人脸的比例：',
    'of sampled frames': '',
    'This interview': '这场面试',
    'Interview deleted': '面试记录已删除',
    'All deleted': '已全部删除',
    'Delete failed': '删除失败',
    'Clear all failed': '全部删除失败',
    'This page failed to render': '此页面渲染失败',
    // --- generic ---
    'Backend Connected': '后端已连接',
    'Disconnected': '未连接',
    'Checking…': '检查中…',
    'Reconnecting…': '重连中…',
    'Connection unstable — reconnecting…': '连接不稳定，正在重连…',
    // --- report ---
    'Interview Report': '面试报告',
    'Total Score': '总分',
    'Performance Tier': '表现等级',
    'Eye Contact': '眼神接触',
    'Head Stability': '头部稳定度',
    'Facial Engagement': '面部活跃度',
    'Composure': '沉稳度',
    'Analysis Complete': '分析完成',
    'Running AI analysis…': '正在进行 AI 分析…',
    'Analysis Unavailable': '分析不可用',
    'No Answers Recorded': '未记录回答',
    'No Session Selected': '未选择会话',
    'Full Interview Transcript': '完整面试转录',
    'Answer Timeline': '回答时间轴',
    'Per-Answer Content Score': '单题内容得分',
    'Vision Logic': '视觉逻辑',
    'Audio Prosody': '语音韵律',
    'Content Score': '内容得分',
    'Filler Words': '口头禅',
    'Words Spoken': '说话词数',
    'Words / Min': '词 / 分钟',
    'Duration': '时长',
    'Speech Rate': '语速',
    'Head Orientation': '头部朝向',
    'Body Language': '肢体语言',
    'Not measured': '未测量',
    // --- 深度分析：五维雷达 + 优势/改进卡片 ---
    'Capability radar': '能力雷达',
    'Your strengths': '您的优势',
    'Improvements': '改进建议',
    'Not measured this session': '本次未测量',
    'Each axis is scored 0-100. An axis with no measurement is left blank rather than scored zero.':
      '每个维度按 0-100 计分；没有测量到的维度留空显示，而不是计为 0 分。',
    // 未测量维度的具体原因——雷达图下方的补全说明。
    'No content score was produced for this session.': '本次没有生成内容得分。',
    'No visual signal was measured (camera unavailable or no face in frame).':
      '未检测到视觉信号（摄像头不可用或画面中没有面部）。',
    'No speech-timing data was captured, so fluency could not be scored.':
      '没有采集到语音时长数据，因此无法计算流畅度。',
    'STAR structure was not assessed for this session.': '本次没有评估 STAR 结构。',
    'There was not enough delivery data to estimate confidence.': '表达数据不足，无法估计自信度。',
    'This analysis did not return any strengths. If the answers were very short, there may be too little material to judge.':
      '本次分析未返回优势项。如果回答过短，可评估的素材可能不足。',
    'No specific improvement was returned for this session.': '本次分析未返回具体改进建议。',
    // 空回车拦截提示。
    '尚未检测到您的回答，请作答或点击跳过': 'No answer detected yet. Please answer, or click Skip.',
    // 报告页深度分析加载态。
    'AI 正在深度复盘您的表现，生成多维度报告…':
      'AI is reviewing your performance and building your multi-dimensional report…',
    '分析通常需要几十秒，请保持页面打开。':
      'This usually takes under a minute — please keep this page open.',
    // 语音表现解读（报告页 Audio Prosody 卡片）。
    'No speech was detected, so pacing could not be assessed.':
      '未检测到语音，无法评估语速。',
    'slower than the ideal 100–160 conversational band.':
      '偏慢，理想语速区间为 100–160 WPM。',
    'faster than the ideal 100–160 conversational band.':
      '偏快，理想语速区间为 100–160 WPM。',
    'comfortably inside the ideal 100–160 conversational band.':
      '处于理想的 100–160 WPM 语速区间。',
    'No filler words detected.': '未检测到口头禅。',
    'filler words detected — replace them with a short pause.':
      '处口头禅，建议用短暂停顿代替。',
    // 视觉未测量的紧凑说明（报告页 Vision Logic 卡片）。
    'Body-language scoring needs your face in the clip — it cannot be scored live.':
      '肢体语言评分需要录像中有清晰的面部，无法实时打分。',
    'Face not visible in most frames — sit facing the camera, in even light.':
      '多数画面未检测到面部——请正面朝向镜头，并保证光线均匀。',
    'The camera may not have started — check for a camera error at session start.':
      '摄像头可能未启动——请在面试开始时确认没有摄像头报错。',
    'The clip may have been too short, or it failed to decode.':
      '录像可能过短，或解码失败。',
    'Content, speech and pacing are unaffected.': '内容、语音与语速评分不受影响。',
    // 雷达图五轴。'Content' / 'Confidence' 等词在别处可能另有含义，这里单独取词更准确。
    'Content': '内容表现',
    'Delivery': '视觉表现',
    'Speech fluency': '语音流畅度',
    'STAR structure': 'STAR 结构',
    'Confidence': '自信度',
    'No speech was transcribed for this answer.': '该回答没有转录文本。',
    // --- drill: resume-driven practice (self-contained, no camera needed) ---
    'Practice': '练习',
    'Drill': '专项练习',
    'Resume': '简历',
    'Used to write the questions. Never stored.': '用于生成题目。不会被存储。',
    'Parsing…': '解析中…',
    'Drop your resume, or click to browse': '拖入简历，或点击选择文件',
    'Remove resume': '移除简历',
    'Parsed': '已解析',
    'characters': '个字符',
    'Reading the file…': '正在读取文件…',
    'Target role': '目标职位',
    'Questions are also written against this.': '题目也会结合该职位生成。',
    'e.g. Senior Backend Engineer': '例如：高级后端工程师',
    'Interview type': '面试类型',
    'Behavioural': '行为面试',
    'Technical': '技术面试',
    'Start drilling': '开始练习',
    'No resume? Questions will be generic.': '没有简历？题目将较为通用。',
    'Resume-driven drill': '简历驱动练习',
    'General practice': '综合练习',
    'answered': '已作答',
    'avg': '平均',
    // 转写改走后端 faster-whisper（浏览器不再做语音识别），所以门槛从"有没有
    // webkitSpeechRecognition"变成"能不能录音"。文案跟着这个事实改写。
    'This browser cannot record audio (MediaRecorder is unavailable). Please use a current version of Chrome, Edge, Firefox or Safari.':
      '当前浏览器无法录音（不支持 MediaRecorder）。请使用较新版本的 Chrome、Edge、Firefox 或 Safari。',
    'from your resume': '来自你的简历',
    'generic - no AI key': '通用题 · 未配置 AI 密钥',
    'Your answer': '你的回答',
    'Scoring': '评分中',
    // The button no longer submits. It stops the recording and leaves the answer pending for
    // Enter, matching the interview screen exactly. The old label promised the opposite.
    'Stop': '停止',
    'Stop and score': '结束并评分',
    'Record answer': '录制回答',
    'Skip': '跳过',
    'No question available.': '暂无题目。',
    'Live transcript': '实时转录',
    'Question language': '提问语言',
    'Follow Settings': '跟随设置',
    'follow settings': '跟随设置',
    'Questions and narration will be in English.': '题目与语音均为英文。',
    'Questions and narration will be in Chinese.': '题目与语音均为中文。',
    'submit the answer': '提交回答',
    'stop recording only': '仅停止录音',
    'discard': '丢弃',
    'to submit': '提交',
    'The question generator did not respond in time. Check your connection or AI key, then try again.':
      '出题服务响应超时，请检查网络或 AI Key 后重试。',
    'generating': '生成中',
    'preparing your question': '正在准备题目',
    'Writing a question for you. It will be read aloud automatically.': '正在为你出题，题目会自动朗读。',
    'Try again': '重试',
    'content only - no vision or audio': '仅内容评分 · 不含视觉与语音',
    'Connect an AI provider in Settings to score answers. The metrics below still work.':
      '在设置中连接 AI 服务后即可获得评分，下方的指标仍然可用。',
    'Scoring is unavailable right now. The metrics below still work.':
      '评分暂时不可用，下方的指标仍然可用。',
    'Words': '词数',
    'Fillers': '口头禅',
    'WPM': '每分钟词数',
    'Signposts': '结构词',
    'Worked': '做得好',
    'Next time': '下次改进',
    'Next question': '下一题',
    'Record an answer and the score appears here within a few seconds.': '录制回答后，几秒内即可在此看到评分。',
    'This session': '本次练习',
    'Upload your resume and every question is written against what is actually on it. One question, one answer, one score - no camera, about two minutes.':
      '上传简历后，每道题目都会针对简历中的真实经历生成。一问一答一评分 —— 无需摄像头，约两分钟。',
    // --- drill: narration, keyboard, score shape, history ---
    'Questions and narration follow the Speech Language set in Settings.':
      '提问与朗读均使用「设置」中选择的语音语言。',
    'Chinese is always spoken by Microsoft Edge TTS, which has proper Mandarin voices and needs no local model. Pick one in the Microsoft Edge tab above.':
      '中文始终由 Microsoft Edge TTS 朗读，其普通话音色自然且无需本地模型。请在上方「Microsoft Edge」标签中选择。',
    'Preview failed:': '试听失败：',
    'Could not play this preview. The voice may not be installed.': '无法播放该试听，音色可能未安装。',
    'Chinese is spoken by Microsoft Edge TTS by default. Pick a voice in the Microsoft Edge tab above.':
      '中文默认由微软 Edge TTS 朗读，请在上方「Microsoft Edge」标签中挑选音色。',
    'Runs locally. No network needed.': '本地运行，无需联网。',
    'Question unavailable — please retry this question.': '题目不可用，请重试本题。',
    'Preview timed out after 10 seconds. The other engine was tried too.':
      '试听超过 10 秒未响应，已自动尝试另一个引擎。',
    'Parsing took longer than 15 seconds. Try a smaller or text-based file.':
      '解析超过 15 秒。请尝试更小的文件或文本格式的文件。',
    'Narration': '朗读',
    'Muted': '已静音',
    'Mute question narration': '静音朗读题目',
    'Unmute question narration': '取消静音',
    'Replay': '重听',
    'Reading aloud': '朗读中',
    'remaining': '剩余',
    'paused': '已暂停',
    'Pause': '暂停',
    // 'Resume' alone already means 简历 (the CV), so the resume-the-timer button needs its own
    // key rather than a second meaning for the same word.
    'Resume timer': '继续计时',
    'PAUSED': '已暂停',
    'Listening': '正在聆听',
    'Theme': '主题',
    'Rank': '等级',
    'Listening — your words will appear here as you speak.': '正在聆听 —— 你说的话会实时显示在这里。',
    // 录音中的提示语。后端转写只看完整音频，所以不能再说"边说边显示"。
    'Recording — the answer will be transcribed when you stop.': '正在录音 —— 停止后会自动转写你的回答。',
    'Recording — your answer will be transcribed when you finish.': '正在录音 —— 结束后会自动转写你的回答。',
    'Transcribing your answer…': '正在转写你的回答…',
    'No audio was captured. Check that your microphone is connected and try again.': '没有录到声音。请确认麦克风已连接，然后重试。',
    'Nothing was transcribed. Move closer to the microphone and try again.': '没有听清回答。请靠近麦克风，再说一遍。',
    'The transcription service is unreachable. Check that the backend is running and try again.': '无法连接转写服务。请确认后端已启动，然后重试。',
    'Transcription failed:': '转写失败：',
    'Microphone permission was denied. Allow microphone access for this page and try again.': '麦克风权限被拒绝。请允许本页使用麦克风后重试。',
    'submit': '提交',
    'cancel': '取消',
    'STAR': '评级',
    'Suggestions': '改进建议',
    'None': '无',
    'Close': '关闭',
    'View': '查看',
    'Delete all drill history? This cannot be undone.': '删除全部练习历史？此操作不可撤销。',
    'Back to practice': '返回练习',
    'Drill History': '练习历史',
    'No drill history yet. Start drilling': '还没有练习记录。开始练习',
    '· average': '· 平均分',
    'Unsupported file. Use PDF, TXT or DOCX - got': '不支持的文件类型。请使用 PDF、TXT 或 DOCX —— 当前为',
    'You can still drill without a resume.': '不上传简历也可以继续练习。',
    'Could not load a question:': '题目加载失败：',
    'Microphone error:': '麦克风错误：',
    'Could not start the microphone:': '无法启动麦克风：',
    // --- states behind a spinner (skeleton / thinking ring) ---
    'Scoring your answer': '正在评分',
    'Reading for relevance, structure and delivery.': '正在评估相关性、结构与表达。',
    'Too short to score. Speak for at least a full sentence.': '回答太短，无法评分。请至少说完整的一句话。',
    'Scoring failed:': '评分失败：',
    "Behavioral": "行为面试",
    "Friendly Coach": "亲切教练",
    "Tech Lead": "技术负责人",
    "Strict Panel": "严格考官",
    "Voice ready": "语音就绪",
    "Voice offline": "语音离线",
    "Browser voice": "浏览器语音",
    "Click to unlock audio": "点击解锁声音",
    "Voice…": "语音检查中…",
    "Mock interview": "模拟面试",
    "Eye contact": "眼神专注",
    "Looking away": "视线偏离",
    "No face in frame": "未检测到人脸",
    "Vision unavailable": "视觉不可用",
    "No face in frame — sit facing the camera in good light.": "画面中未检测到人脸，请正对摄像头并保持光线充足。",
    "Waiting for camera. Allow camera access in your browser.": "正在等待摄像头，请在浏览器中允许摄像头权限。",
    "Not ready to record yet.": "暂时无法开始作答。",
    "Start recording your answer": "开始录音作答",
    "End session": "结束面试",
    "Skip this question (recorded as unanswered)": "跳过本题（记为未作答）",
    "Self introduction": "自我介绍",
    "Answer saved": "答案已保存",
    "Saving answer…": "正在保存答案…",
    "Stop & Submit": "结束并提交",
    "Question generation timed out": "模型响应超时",
    "The model took too long to respond. Retry to keep going.": "题目生成超时，点击重试继续面试",
    "Model unavailable for upcoming questions. You can still answer this one, or retry now.": "模型服务异常，后续题目生成失败。当前题仍可作答，也可以立即重试。",
    "Retry generation": "重试生成",
    "Suggested structure: constraints first, then trade-offs, then your design and how you would validate it.": "建议结构：先讲约束条件，再讲权衡取舍，最后给出方案与验证。",
    "Use STAR: Situation, Task, Action, Result.": "建议用 STAR 法组织：情境 (Situation) · 任务 (Task) · 行动 (Action) · 结果 (Result)。",
    "Read again": "重读题目",
    "Unmute": "取消静音",
    "Mute": "静音",
    "Speaking…": "AI 朗读中…",
    "Ready to answer": "可以作答",
    "Starting…": "启动中",
    "Enter submits · Esc discards": "按 Enter 提交 · Esc 丢弃本次录音",
    "Click or press Enter to submit · Esc to cancel": "点击按钮或按 Enter 结束并提交 · Esc 取消录音",
    "Not specified": "未指定岗位",
    "Read this question again": "重读本题",
    "Mute or unmute AI voice": "静音 / 取消静音 AI 朗读",
    "The next question is still being written.": "下一题正在生成中",
    "Stop recording and submit this answer (Esc discards)": "结束录音并提交本题（按 Esc 丢弃）",
    "questions": "道题",
    "Unspecified role": "未指定岗位",
    "No Hire": "暂不推荐",
    "How this score is weighted": "得分权重构成",
    "Weights adapt to the interview format. Unmeasured dimensions do not reduce content scoring.": "权重随面试类型调整；未采集的维度不影响内容得分。",
    "friendly": "亲切教练",
    "AI Mock Interview": "AI 模拟面试",
    "Font size": "字体大小",
    "Adjust overall interface scale": "调整整个界面的缩放比例",
    "Compact": "紧凑",
    "Standard": "标准",
    "Large": "较大",
    "Extra large": "特大",
    "Interface language": "界面语言",
    "Custom": "自定义",
    "Expand voice options": "展开音色设置",
    "Audition voices before choosing. Chinese and English each remember their own interviewer voice.": "先试听再选择。中文与英文各自记忆一个音色，可分别指定不同的面试官。",
    "Edge · Cloud · Natural voices": "Edge · 云端 · 音色更自然",
    "Kokoro · Local · Offline": "Kokoro · 本地 · 离线",
    "Edge runs in the cloud with more natural voices and requires internet. Engine changes apply from the next question.": "Edge 为云端语音，音质更自然但需要联网。切换引擎从下一题开始生效。",
    "Kokoro runs offline on your machine (English only). Chinese always uses Edge cloud voices. Changes apply from the next question.": "Kokoro 为本地离线语音，仅支持英语；中文一律使用 Edge 云端语音。切换引擎从下一题开始生效。",
    "Chinese is spoken by Microsoft Edge cloud voices (Mandarin / Taiwan / Cantonese). Kokoro is for offline English only.": "中文由 Microsoft Edge 云端语音朗读（普通话 / 台湾 / 粤语）。Kokoro 仅用于英语离线语音。",
    "Show fewer voices": "收起其他语音",
    "Show more voices": "展开更多语音",
    "Chinese voices (Edge · cloud)": "中文语音（Edge，云端）",
    "Taiwan / Cantonese (Edge)": "台湾 / 粤语 (Edge)",
    "English voices (Kokoro · offline)": "英语语音（Kokoro，本地离线）",
    "offline": "离线",
    "Loading voices…": "正在加载语音列表…",
    "Cannot reach the backend — showing the built-in voice list. Make sure the backend is running.": "无法连接后端，正在显示内置语音列表。请确认后端服务已启动。",
    "Edge cloud voices are unavailable (edge-tts not installed). Run pip install edge-tts in your backend environment; local Kokoro voices still work.": "Edge 云端语音不可用（未安装 edge-tts）。在后端环境运行 pip install edge-tts 即可启用；本地 Kokoro 语音不受影响。",
    "No Edge voices for this language.": "该语言暂无 Edge 语音。",
    "No voices reported by the backend.": "后端未报告可用语音。",
    "Could not play this preview. Try another voice.": "无法播放该预览音频，请换一个语音。",
    "Could not reach the voice service on port 8000. Check that the backend is running and retry.": "无法连接语音服务。请确认后端已启动（端口 8000），再试一次。",
    "Preview failed: this voice is unavailable. Try another voice or engine.": "预览失败：该语音暂不可用，请换一个语音或引擎。",
    "Preview timed out (10s). Check that the backend is running or switch engines.": "预览超时（10 秒）。请确认后端已启动，或换用另一个引擎。",
    "Current interviewer voices": "当前面试官音色",
    "中文": "中文",
    "Edge neural voices": "Edge 云端神经音色",
    "Recommended for Chinese & English, natural online voice": "中英文推荐，发音自然清晰",
    "Switch to Edge": "切换到 Edge",
    "Mandarin (Chinese)": "普通话（中国大陆）",
    "Taiwan Mandarin": "台湾国语",
    "Cantonese": "粤语",
    "English voices": "英语音色",
    "Kokoro local voices (offline, English only)": "Kokoro 本地音色（离线，仅英语）",
    "Switch to Kokoro for English": "英语切换到 Kokoro",
    "Cloud voice timed out — played with your system voice instead.": "云端语音超时，已改用系统本地语音朗读。",
    "Voice service did not respond. Check that the backend is running.": "语音服务未响应，请确认后端服务已启动。",
    "Voice service is unreachable. Start the backend on port 8000 to load interviewer voices.": "无法连接语音服务，请启动 8000 端口的后端服务以加载面试官音色。",
    "Click a name to select it; use Preview to audition. Chinese and English remember their own voice. Engine changes apply from the next question.": "点击音色名称即可选用，点击「试听」可预览效果。中英文音色分别记忆，引擎切换从下一题开始生效。",
    "Time left": "剩余",
    "Recording…": "正在录音",
    "Timer paused. Resume when you are ready to continue.": "计时已暂停，准备好后继续作答。",
    "Speak your answer clearly. Stopping will transcribe it for review.": "请清晰作答，停止录音后会自动转写为文字供你确认。",
    "Resume recording": "继续录音",
    "Stop & transcribe": "结束并转写",
    "Tip: press": "提示：录音后按",
    "to submit after recording": "提交答案",
    "Answer feedback": "回答评分与反馈",
    "Score & rubric": "多维度评分",
    "STAR answer structure": "STAR 答题结构建议",
    "Situation": "情境 Situation",
    "Context & background": "交代背景与环境",
    "Task": "任务 Task",
    "Your goal": "明确你的职责与目标",
    "Action": "行动 Action",
    "What you did": "说明你采取的关键行动",
    "Result": "结果 Result",
    "Outcome & numbers": "用数据展示成果",
    "Offline synthesis runs on CPU and takes 8–12s per clip; Edge is much faster for interviews.": "本地离线语音在 CPU 上合成较慢（每段约 8–12 秒），面试朗读推荐使用更快的 Edge。",
    "Show all": "展开全部",
    "Preview": "试听",
    "English": "英语",
    "Paused": "已暂停",
    "New Interview": "新建面试",
    "Difficulty": "难度",
    "Models, providers and voice": "模型、供应商与语音",
    "Progress and score trends": "进度与得分趋势",
    "Single-question practice without camera": "无需摄像头的单题练习",
    "New mock interview session": "开启一场新的模拟面试",
    "Dashboard": "数据舱",
    "Models & Settings": "模型与设置",
    "Open Source": "开源架构",
    "Model & Provider Settings": "模型与供应商配置",
    "Pick a provider on the left, configure credentials and models on the right.": "左侧选择供应商，右侧配置密钥、接口地址和模型。",
    "Edit active provider →": "编辑当前供应商 →",
    "Filter providers…": "搜索供应商…",
    "No providers match.": "没有匹配的供应商。",
    "Select a provider from the list to configure it.": "请在左侧选择一个供应商进行配置。",
    "Interviewer voice & TTS engine": "面试官音色与语音引擎",
    "Menus, buttons and report labels": "菜单、按钮与报告文案",
    "Spoken interview": "面试口语",
    "Questions, TTS voice and transcript language": "出题、朗读与转写使用的语言",
    "Collapse": "收起",
    "Current": "当前使用",
    "Key optional": "免密钥",
    "local / key-optional": "本地 / 免密钥",
    "key configured": "已配置密钥",
    "no API key": "未配置密钥",
    "Clear key": "清除密钥",
    "Delete endpoint": "删除接口",
    "Save & apply": "保存并应用",
    "Save & set active": "保存并设为当前",
    "Save key only": "仅保存密钥",
    "Test connection": "测试连接",
    "Refresh list": "刷新列表",
    "Fetching models…": "正在拉取模型…",
    "Loading…": "加载中…",
    "(questions & grading)": "（出题与评分）",
    "(optional — local MediaPipe always runs)": "（可选，本地始终使用 MediaPipe 视觉）",
    "Follow text model (default)": "跟随文本模型（默认）",
    "Type or pick a model ID": "输入或选择模型 ID",
    "No list available — type the model ID above.": "暂无列表，请在上方手动输入模型 ID。",
    "No list available — type the model ID manually.": "暂无列表，请手动输入模型 ID。",
    "Get API key / Docs": "获取密钥 / 文档",
    "Base URL in use:": "当前接口地址：",
    "Optional for local endpoints": "本地接口可不填",
    "Paste your API key": "粘贴你的 API 密钥",
    "•••••••• stored — paste new key to replace": "•••••••• 已保存（粘贴新密钥可替换）",
    "Eye contact, head pose and facial metrics are computed on-device with MediaPipe. A multimodal model is only used if your provider flow calls one for visual question context.": "眼神交流、头部姿态与面部指标均在本地由 MediaPipe 计算。仅当供应商流程需要多模态理解画面时才调用视觉模型。",
    "This provider needs an API key before its models will respond.": "该供应商需要先配置 API 密钥才能正常调用模型。",
    "Select model": "选择模型",
    "Every recorded answer and its score is removed from this browser.": "所有已录制的回答及其评分都会从此浏览器中删除。",
    "Add custom endpoint": "添加自定义接口",
    "Visual delivery": "视觉表现",
    "Search models…": "搜索模型…",
    "Type or pick a vision model ID": "输入或选择视觉模型 ID",
    "No matching model — type a model ID above.": "没有匹配的模型，可在上方直接输入模型 ID。",
    "Available models": "可用模型",
    "Clear": "清除",
    "高频通用题": "高频通用题",
    "网上通用真题": "网上通用真题",
    "Skip to a fresh general / online question (S)": "跳过本题，换一道高频通用/网上真题（快捷键 S）",
    "换题失败，请再试一次。": "换题失败，请再试一次。",
    "Question": "题目",
    "End": "结束",
    "Start Answer": "开始作答",
    "Preparing question": "正在准备题目",
    "Preparing your question": "正在准备题目",
    "Loading question, please wait…": "题目加载中，请稍候…",
    "Retry loading question": "重新加载题目",
    "Asking question…": "提问朗读中…",
    "Question is being read aloud. Start answering after it finishes.": "面试官正在朗读题目，读完后再开始作答。",
    "Please wait until the question finishes playing.": "请等题目朗读完成后再开始作答。",
    "Key observations": "重点观察与提示",
    "What worked": "表现亮点",
    "What to work on": "待改进之处",
    "Notes": "补充说明",
    "Measured summary": "数据测量总结",
    "Practice again": "再来一次",
    "This session scored": "本次得分",
    "eye contact": "眼神交流",
    "words spoken": "词（口语表达）",
    "New session": "新建面试",
    "Compare in history": "在历史记录中对比",
    "Interviewer question": "面试官提问",
    "Resume grounded": "结合简历定制",
    "End session early and view report": "提前结束面试并查看报告",
    "Writing tailored questions from your resume. The next question will appear and play automatically.": "正在根据你的简历撰写专属题目，完成后会自动显示并朗读。",
    "Getting the next question ready. It will play aloud as soon as it arrives.": "下一题即将准备好，到达后会自动朗读。",
    "End this session?": "结束本次面试？",
    "Every answer already recorded is saved and this session stays in your history.": "已录制的回答都会保存，本次记录也会保留在历史记录中。",
    "Keep going": "继续面试",
    "End & Report": "结束并查看报告",
    "Finishing up. Any remaining video saves in the background.": "正在完成收尾，未上传完的视频会在后台继续保存。",
    "Situational": "情景模拟",
    "Project": "项目深挖",
    "Easy": "初级",
    "Medium": "中级",
    "Hard": "高级",
    "Finish": "完成",
    "Complete interview": "完成面试",
    "Complete the interview now": "结束本次面试并进入报告",
    "Interview Complete": "面试已完成",
    "Elapsed": "用时",
    "题目总数": "题目总数",
    "Back to History": "返回历史记录",
    "Analysis runs when you open the report": "打开报告时将自动生成分析",
    "请等题目朗读完成后再开始作答": "请等题目朗读完成后再开始作答",
    "题目朗读中…": "题目朗读中…",
    "简历定制题": "简历定制题",
    "点击“开始作答”或页面任意位置即可播放题目语音": "语音播放被浏览器拦截，点击页面后自动解锁；也可直接开始作答",
    "Voice service is busy — click Preview to retry.": "语音服务繁忙或超时，请点击试听重试（不会切换音色）",
    "Audio was blocked by the browser — click Preview again to play.": "浏览器拦截了自动播放，请再次点击试听播放",
    "Begin interview": "开始面试",
    "Creating session…": "正在创建面试…",
  },
}

/**
 * Translate a UI label.
 *
 * Lookup is case-insensitive so existing call sites can keep their current casing.
 * Unknown keys fall back to the English original.
 */
// English equivalents for UI strings that were historically authored in Chinese inside t().
const EXTRA_ZH_EN = {
  "不支持的文件格式，请使用 PDF、TXT 或 DOCX —— 收到": "Unsupported format — please use PDF, TXT or DOCX. Received",
  "解析超过 15 秒。请尝试更小的或纯文本格式的文件。": "Parsing took over 15s. Try a smaller or plain-text file.",
  "无法连接后端服务。请确认后端已启动（端口 8000），也可以不上传简历直接练习。": "Cannot reach the backend (port 8000). Check that it is running, or practice without a resume.",
  "也可以不上传简历直接练习。": "You can also practice directly without uploading a resume.",
  "模型服务异常，请检查 API 配置后重试。": "LLM service error. Check your API settings and try again.",
  "题目生成超时。请检查网络或 AI 密钥后重试。": "Question generation timed out. Check your network or API key and retry.",
  "无法连接题目生成服务。请确认后端已启动，然后重试。": "Cannot reach question service. Make sure the backend is running and retry.",
  "题目加载失败：": "Failed to load question: ",
  "题目生成超时，请点击换题重试。": "Question generation timed out. Click Next to try another question.",
  "换题失败，请再试一次。": "Could not skip question. Please try again.",
  "点击“开始作答”或页面任意位置即可播放题目语音": "Click Start Answer or anywhere on the page to hear the question",
  "请等题目朗读完成后再开始作答": "Please wait for the question to finish before answering",
  "无法启动麦克风：": "Could not start microphone: ",
  "回答太短，无法评分。请至少说出一个完整的句子。": "Answer too short to grade. Please speak at least one full sentence.",
  "评分服务暂时不可用，请稍后重试。": "Scoring service is temporarily unavailable. Try again shortly.",
  "评分失败：": "Scoring failed: ",
  "正在重新生成": "Regenerating",
  "次尝试": "attempts",
  "正在为你撰写问题，完成后将自动朗读。": "Writing your question — it will be read aloud when ready.",
  "简历定制题": "Resume-tailored",
  "高频通用题": "Frequent general",
  "网上通用真题": "Common interview",
  "题目朗读中…": "Reading question…",
  "暂无可用题目。": "No questions available right now.",
  "尚未检测到您的回答，请作答或点击跳过": "No answer detected yet — please speak or click Skip",
  "题目总数": "Questions",
  "晓伊": "Xiaoyi",
  "云健": "Yunjian",
  "云希": "Yunxi",
  "云扬": "Yunyang",
  "云夏": "Yunxia",
  "曉臻": "HsiaoChen",
  "曉雨": "HsiaoYu",
  "雲哲": "YunJhe",
  "曉佳": "HiuGaai",
  "曉曼": "HiuMaan",
  "雲龍": "WanLung",
  "第": "Attempt",
  "粤语": "Cantonese",
  "台湾国语": "Taiwan Mandarin",
  "普通话": "Mandarin",
  "离线音色": "Offline voice",
  "该面试已被删除，正在返回历史页面…": "This interview was deleted. Returning to history…",
  "题目生成较慢，正在自动重试…": "Question generation is taking a while. Retrying automatically…",
  "题目已生成。": "Questions generated.",
  "模型服务异常，请检查 API 配置后重新进入面试或稍后重试。": "LLM service error. Check your API configuration and re-enter the interview, or try again later.",
  "未检测到有效回答，请重新作答或点击跳过": "No valid answer detected. Please answer again or click Skip.",
  "题目仍在生成中，离开后本次生成的 AI 题目将作废。": "Questions are still being generated. Leaving now will discard the AI questions being generated."
}

const ZH_TO_EN = Object.create(null)
for (const table of Object.values(DICT)) {
  for (const [k, v] of Object.entries(table || {})) {
    if (k === '_extra') continue
    if (typeof v === 'string' && /[\u4e00-\u9fff]/.test(v) && !/[\u4e00-\u9fff]/.test(k) && !Object.prototype.hasOwnProperty.call(ZH_TO_EN, v)) {
      ZH_TO_EN[v] = k
    }
  }
}
Object.assign(ZH_TO_EN, EXTRA_ZH_EN)

export function translate(key, lang = 'en') {
  if (!key) return key
  const str = String(key)
  if (lang === 'en') {
    return ZH_TO_EN[str] || str
  }
  const table = DICT[lang]
  if (!table) return str
  if (table[str]) return table[str]
  if (lang === 'zh' && EXTRA_ZH_EN[str]) return str
  const lower = str.toLowerCase()
  for (const [k, v] of Object.entries(table)) {
    if (k.toLowerCase() === lower) return v
  }
  return str
}

export default LanguageContext
