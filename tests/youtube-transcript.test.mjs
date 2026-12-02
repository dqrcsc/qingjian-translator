import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const helperSrc = fs.readFileSync(new URL('../shared/youtube-transcript.js', import.meta.url), 'utf8');
const contentSrc = fs.readFileSync(new URL('../content/content-main.js', import.meta.url), 'utf8');

function loadTranscriptHelper() {
  const ctx = vm.createContext({ globalThis: {} });
  ctx.globalThis = ctx;
  vm.runInContext(helperSrc, ctx);
  return ctx.QingJianYoutubeTranscript;
}

function section(a, b) {
  const i = contentSrc.indexOf(a);
  const j = contentSrc.indexOf(b, i + a.length);
  assert.ok(i >= 0 && j > i, `missing section ${a} .. ${b}`);
  return contentSrc.slice(i, j);
}

test('selectYoutubePrefetchBatch prioritizes urgent cues, expands lookahead while paused, and wraps around in full mode', () => {
  const yt = loadTranscriptHelper();
  const cues = [
    { id: 1, start: 0, end: 4, text: 'Intro sentence one.', translation: '' },
    { id: 2, start: 5, end: 9, text: 'Intro sentence two.', translation: '' },
    { id: 3, start: 100, end: 105, text: 'Mid playback cue.', translation: '' },
    { id: 4, start: 220, end: 225, text: 'Beyond playing 180s window but inside paused 600s.', translation: '' },
    { id: 5, start: 520, end: 525, text: 'Still inside paused 600s window.', translation: '' },
    { id: 6, start: 720, end: 725, text: 'Beyond paused 600s window.', translation: '' }
  ];

  // Urgent cues within +15s take top priority
  const urgent = yt.selectYoutubePrefetchBatch(cues, { currentTime: 0, paused: false });
  assert.equal(urgent.priority, 'urgent');
  assert.deepEqual(Array.from(urgent.batch, c => c.id), [1, 2]);

  // Mark urgent cues translated; playing window (+180s) picks cue 3 only, NOT cue 4 (220s)
  cues[0].translation = '开场一。';
  cues[1].translation = '开场二。';
  const playing = yt.selectYoutubePrefetchBatch(cues, { currentTime: 0, paused: false });
  assert.equal(playing.priority, 'lookahead');
  assert.deepEqual(Array.from(playing.batch, c => c.id), [3]);

  // Mark cue 3 translated; playing window now empty, paused window (+600s) picks cues 4 and 5, NOT cue 6 (720s)
  cues[2].translation = '中段。';
  assert.equal(yt.selectYoutubePrefetchBatch(cues, { currentTime: 0, paused: false }), null);
  const paused = yt.selectYoutubePrefetchBatch(cues, { currentTime: 0, paused: true });
  assert.equal(paused.priority, 'paused-lookahead');
  assert.deepEqual(Array.from(paused.batch, c => c.id), [4, 5]);

  // Mark 4 & 5 translated; fullPrefetch reaches cue 6 beyond 600s
  cues[3].translation = '暂停预译一。';
  cues[4].translation = '暂停预译二。';
  assert.equal(yt.selectYoutubePrefetchBatch(cues, { currentTime: 0, paused: true }), null);
  const fullForward = yt.selectYoutubePrefetchBatch(cues, { currentTime: 0, paused: false, fullPrefetch: true });
  assert.equal(fullForward.priority, 'full');
  assert.deepEqual(Array.from(fullForward.batch, c => c.id), [6]);

  // Full prefetch wraps back around to missed earlier cues when ahead cues are done
  cues[0].translation = '';
  cues[5].translation = '尾段。';
  const fullWrap = yt.selectYoutubePrefetchBatch(cues, { currentTime: 300, paused: false, fullPrefetch: true });
  assert.equal(fullWrap.priority, 'full');
  assert.deepEqual(Array.from(fullWrap.batch, c => c.id), [1]);
});

test('selectYoutubePrefetchBatch respects inFlightIds and sentence boundaries without overlapping batches', () => {
  const yt = loadTranscriptHelper();
  const cues = Array.from({ length: 20 }, (_, i) => ({
    id: i + 1,
    start: 20 + i * 3,
    end: 22.5 + i * 3,
    text: i === 9 ? 'Sentence segment 10 ends cleanly.' : `Sentence segment ${i + 1}, more words here`,
    translation: ''
  }));

  const inFlight = new Set();
  const first = yt.selectYoutubePrefetchBatch(cues, { currentTime: 0, paused: false, inFlightIds: inFlight });
  assert.equal(first.batch.length, 10, 'splits cleanly at sentence-ending punctuation after >= 6 cues');
  first.batch.forEach(c => inFlight.add(c.id));

  const second = yt.selectYoutubePrefetchBatch(cues, { currentTime: 0, paused: false, inFlightIds: inFlight });
  assert.ok(second.batch.length > 0);
  assert.ok(second.batch.every(c => !inFlight.has(c.id)), 'second concurrent batch never overlaps in-flight cues');
});

test('computeYoutubeBufferedUntil tracks continuous translated horizon ahead of currentTime', () => {
  const yt = loadTranscriptHelper();
  const cues = [
    { id: 1, start: 0, end: 10, text: 'a', translation: '甲' },
    { id: 2, start: 10, end: 120, text: 'b', translation: '乙' },
    { id: 3, start: 120, end: 140, text: 'c', translation: '' },
    { id: 4, start: 140, end: 300, text: 'd', translation: '丁' }
  ];
  const info = yt.computeYoutubeBufferedUntil(cues, 15);
  assert.equal(info.bufferedUntilSec, 120);
  assert.equal(info.aheadSeconds, 105);
  assert.equal(info.translatedCount, 3);
  assert.equal(info.totalCount, 4);
});

test('groupCuesIntoParagraphs merges short spoken fragments and breaks on pauses, sentence limits, and CJK spacing', () => {
  const yt = loadTranscriptHelper();
  const cues = [
    { id: 1, start: 0, end: 2, text: 'Welcome everyone', translation: '欢迎大家' },
    { id: 2, start: 2.2, end: 4.5, text: 'to our architecture talk.', translation: '来到我们的架构分享。' },
    // 4.5s pause triggers paragraph break
    { id: 3, start: 9.0, end: 12, text: 'Let us examine latency.', translation: '我们来看延迟问题。' }
  ];
  const paragraphs = yt.groupCuesIntoParagraphs(cues);
  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].originalText, 'Welcome everyone to our architecture talk.');
  assert.equal(paragraphs[0].translationText, '欢迎大家来到我们的架构分享。');
  assert.equal(paragraphs[0].start, 0);
  assert.equal(paragraphs[1].start, 9);
});

test('buildYoutubeMarkdownDocument renders valid YAML frontmatter, clickable timestamps, and all 3 modes', () => {
  const yt = loadTranscriptHelper();
  const cues = [
    { id: 1, start: 5, end: 8, text: 'Hello "world".', translation: '你好“世界”。' },
    { id: 2, start: 15, end: 18, text: 'Second paragraph untranslated.', translation: '' }
  ];
  const meta = {
    title: 'AI "Agents": Deep Dive\n2026 - YouTube',
    videoId: 'abc123XYZ',
    channel: 'Tech: Lab',
    durationSeconds: 3725,
    sourceLanguage: 'en',
    targetLanguage: 'zh-CN',
    exportedAt: '2026-12-02'
  };

  const bilingual = yt.buildYoutubeMarkdownDocument(meta, cues, { mode: 'bilingual' });
  assert.match(bilingual, /^---\n/);
  assert.match(bilingual, /title: "AI \\"Agents\\": Deep Dive 2026"/);
  assert.match(bilingual, /source: "https:\/\/www\.youtube\.com\/watch\?v=abc123XYZ"/);
  assert.match(bilingual, /channel: "Tech: Lab"/);
  assert.match(bilingual, /duration: "01:02:05"/);
  assert.match(bilingual, /coverage: "1\/2 \(50%\)"/);
  assert.match(bilingual, /### \[00:05\]\(https:\/\/www\.youtube\.com\/watch\?v=abc123XYZ&t=5s\)/);
  assert.match(bilingual, /你好“世界”。\n\n> Hello "world"\./);
  assert.match(bilingual, /\*\[本段尚未翻译\]\*\n\n> Second paragraph untranslated\./);

  const transOnly = yt.buildYoutubeMarkdownDocument(meta, cues, { mode: 'translation' });
  assert.match(transOnly, /mode: "translation"/);
  assert.match(transOnly, /你好“世界”。/);
  assert.match(transOnly, /> \*\[尚未翻译，保留原文\]\* Second paragraph untranslated\./);

  const origOnly = yt.buildYoutubeMarkdownDocument(meta, cues, { mode: 'original' });
  assert.match(origOnly, /mode: "original"/);
  assert.doesNotMatch(origOnly, /你好“世界”。/);
  assert.match(origOnly, /Second paragraph untranslated\./);
});

test('slow-start YouTube concurrency stays at 1 until first batch succeeds and drops back to 1 on failure', () => {
  const ctx = vm.createContext({
    settings: { maxConcurrency: 3 },
    subtitleRequests: { cancel() {} },
    stopYoutubeAudioListen() {},
    renderYoutubeTimelineList() {},
    Date,
    document: {
      body: { appendChild() {} },
      querySelector: () => null,
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, remove() {}, addEventListener() {} })
    },
    window: { location: { reload() {} } }
  });
  vm.runInContext(section('  let ytCues =', '\n  function getCurrentYoutubeVideoId('), ctx);
  assert.equal(ctx.maxYoutubeParallelBatches(), 1, 'cold start stays at 1');
  vm.runInContext('ytSessionWarmedUp = true;', ctx);
  assert.equal(ctx.maxYoutubeParallelBatches(), 2, 'warmed-up healthy session caps at 2 parallel batches');
  ctx.recordYoutubeTranslationFailure('HTTP 503');
  assert.equal(ctx.maxYoutubeParallelBatches(), 1, 'transient failure drops concurrency back to 1 during backoff');
  ctx.resetYoutubeTranslationSession();
  assert.equal(ctx.maxYoutubeParallelBatches(), 1, 'session reset returns to slow-start');
});
