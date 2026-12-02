// Classic content script + Node-testable helpers for YouTube subtitle prefetching & Markdown export.
// Keep this file free of ES module syntax so manifest.json content_scripts can load it directly.
(() => {
  if (globalThis.QingJianYoutubeTranscript) return;

  const URGENT_LOOKAHEAD_SEC = 15;
  const PLAYING_LOOKAHEAD_SEC = 180;
  const PAUSED_LOOKAHEAD_SEC = 600;
  const URGENT_BATCH_MAX_ITEMS = 4;
  const URGENT_BATCH_MAX_CHARS = 700;
  const LOOKAHEAD_BATCH_MAX_ITEMS = 14;
  const LOOKAHEAD_BATCH_MAX_CHARS = 1800;
  const SENTENCE_END_RE = /[.?!。？！…"”'’）)\]]\s*$/;
  const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

  function formatTimestamp(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function isPendingCue(cue, inFlightIds) {
    if (!cue || typeof cue.text !== 'string' || !cue.text.trim()) return false;
    if (cue.translation && String(cue.translation).trim()) return false;
    if (inFlightIds && typeof inFlightIds.has === 'function' && inFlightIds.has(cue.id)) return false;
    return true;
  }

  function packCuesIntoBatch(candidates, maxItems, maxChars, preferSentenceBoundary = true) {
    const batch = [];
    let chars = 0;
    for (let i = 0; i < candidates.length && batch.length < maxItems; i++) {
      const cue = candidates[i];
      const len = String(cue.text || '').length;
      if (batch.length > 0 && chars + len > maxChars) break;
      if (batch.length >= 3) {
        const prev = batch[batch.length - 1];
        if (Number(cue.start) - Number(prev.end) > 30) break;
      }
      batch.push(cue);
      chars += len;
      if (
        preferSentenceBoundary &&
        batch.length >= 6 &&
        SENTENCE_END_RE.test(String(cue.text || '')) &&
        (batch.length >= 10 || chars >= Math.floor(maxChars * 0.65))
      ) {
        break;
      }
    }
    return batch;
  }

  /**
   * Select the next YouTube subtitle batch to translate using tiered lookahead:
   * - Urgent window: [currentTime - 1.5s, currentTime + 15s] -> small fast micro-batch (up to 4 cues)
   * - Playing window: [currentTime - 1.5s, currentTime + 180s] -> up to 14 cues / 1800 chars
   * - Paused window: [currentTime - 1.5s, currentTime + 600s] -> up to 14 cues / 1800 chars
   * - Full prefetch: currentTime -> end of video, then wrap around 0 -> currentTime
   */
  function selectYoutubePrefetchBatch(cues, options = {}) {
    if (!Array.isArray(cues) || cues.length === 0) return null;
    const currentTime = Number.isFinite(Number(options.currentTime)) ? Number(options.currentTime) : 0;
    const paused = Boolean(options.paused);
    const fullPrefetch = Boolean(options.fullPrefetch);
    const urgentOnly = Boolean(options.urgentOnly);
    const inFlightIds = options.inFlightIds || null;

    const urgentCandidates = cues.filter(
      (c) =>
        isPendingCue(c, inFlightIds) &&
        Number(c.end) >= currentTime - 1.5 &&
        Number(c.start) <= currentTime + URGENT_LOOKAHEAD_SEC
    );
    if (urgentCandidates.length > 0) {
      return {
        batch: packCuesIntoBatch(urgentCandidates, URGENT_BATCH_MAX_ITEMS, URGENT_BATCH_MAX_CHARS, false),
        priority: 'urgent',
        windowSec: URGENT_LOOKAHEAD_SEC
      };
    }

    if (urgentOnly) return null;

    const lookaheadSec = fullPrefetch
      ? Infinity
      : (paused ? PAUSED_LOOKAHEAD_SEC : PLAYING_LOOKAHEAD_SEC);

    let candidates = cues.filter(
      (c) =>
        isPendingCue(c, inFlightIds) &&
        Number(c.end) >= currentTime - 1.5 &&
        Number(c.start) <= currentTime + lookaheadSec
    );

    if (candidates.length === 0 && fullPrefetch) {
      candidates = cues.filter(
        (c) => isPendingCue(c, inFlightIds) && Number(c.end) < currentTime - 1.5
      );
    }

    if (candidates.length === 0) return null;

    return {
      batch: packCuesIntoBatch(candidates, LOOKAHEAD_BATCH_MAX_ITEMS, LOOKAHEAD_BATCH_MAX_CHARS, true),
      priority: fullPrefetch ? 'full' : (paused ? 'paused-lookahead' : 'lookahead'),
      windowSec: lookaheadSec
    };
  }

  /**
   * Compute continuous translated coverage ahead of currentTime.
   */
  function computeYoutubeBufferedUntil(cues, currentTime = 0) {
    if (!Array.isArray(cues) || cues.length === 0) {
      return { bufferedUntilSec: null, aheadSeconds: 0, translatedCount: 0, totalCount: 0 };
    }
    const t = Number.isFinite(Number(currentTime)) ? Number(currentTime) : 0;
    let totalCount = 0;
    let translatedCount = 0;
    let bufferedUntilSec = null;
    let gapFound = false;

    for (const cue of cues) {
      if (!cue || typeof cue.text !== 'string' || !cue.text.trim()) continue;
      totalCount++;
      const hasTrans = Boolean(cue.translation && String(cue.translation).trim());
      if (hasTrans) translatedCount++;
      if (!gapFound && Number(cue.end) >= t - 1.5) {
        if (hasTrans) {
          bufferedUntilSec = Math.max(bufferedUntilSec ?? 0, Number(cue.end) || 0);
        } else {
          gapFound = true;
        }
      }
    }

    const aheadSeconds = bufferedUntilSec !== null ? Math.max(0, bufferedUntilSec - t) : 0;
    return { bufferedUntilSec, aheadSeconds, translatedCount, totalCount };
  }

  function joinCueTexts(parts) {
    let out = '';
    for (const raw of parts) {
      const text = String(raw || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (!out) {
        out = text;
        continue;
      }
      const prevChar = out[out.length - 1];
      const nextChar = text[0];
      const glue = CJK_CHAR_RE.test(prevChar) && CJK_CHAR_RE.test(nextChar) ? '' : ' ';
      out += glue + text;
    }
    return out;
  }

  function groupCuesIntoParagraphs(cues, options = {}) {
    if (!Array.isArray(cues) || cues.length === 0) return [];
    const gapThresholdSec = Number.isFinite(Number(options.gapThresholdSec)) ? Number(options.gapThresholdSec) : 2.5;
    const softMaxChars = Number.isFinite(Number(options.softMaxChars)) ? Number(options.softMaxChars) : 260;
    const hardMaxChars = Number.isFinite(Number(options.hardMaxChars)) ? Number(options.hardMaxChars) : 480;
    const softMaxCues = Number.isFinite(Number(options.softMaxCues)) ? Number(options.softMaxCues) : 6;
    const hardMaxCues = Number.isFinite(Number(options.hardMaxCues)) ? Number(options.hardMaxCues) : 12;

    const paragraphs = [];
    let current = [];
    let origChars = 0;

    const flush = () => {
      if (current.length === 0) return;
      const origParts = [];
      const transParts = [];
      let translatedCueCount = 0;
      for (const item of current) {
        origParts.push(item.text);
        if (item.translation && String(item.translation).trim()) {
          transParts.push(item.translation);
          translatedCueCount++;
        }
      }
      paragraphs.push({
        start: Number(current[0].start) || 0,
        end: Number(current[current.length - 1].end) || 0,
        cueCount: current.length,
        translatedCueCount,
        originalText: joinCueTexts(origParts),
        translationText: joinCueTexts(transParts),
        isFullyTranslated: translatedCueCount === current.length,
        hasAnyTranslation: translatedCueCount > 0
      });
      current = [];
      origChars = 0;
    };

    for (const cue of cues) {
      if (!cue || typeof cue.text !== 'string' || !cue.text.trim()) continue;
      if (current.length > 0) {
        const prev = current[current.length - 1];
        const gap = (Number(cue.start) || 0) - (Number(prev.end) || 0);
        const hitGap = gap > gapThresholdSec;
        const hitHard = current.length >= hardMaxCues || origChars >= hardMaxChars;
        const hitSoftSentence =
          (current.length >= softMaxCues || origChars >= softMaxChars) &&
          SENTENCE_END_RE.test(String(prev.text || ''));
        if (hitGap || hitHard || hitSoftSentence) {
          flush();
        }
      }
      current.push(cue);
      origChars += cue.text.trim().length;
    }
    flush();
    return paragraphs;
  }

  function escapeYamlString(value) {
    const str = String(value ?? '')
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r/g, '')
      .replace(/\n/g, ' ')
      .replace(/\t/g, ' ')
      .trim();
    return `"${str}"`;
  }

  function buildYoutubeWatchUrl(videoId, fallbackUrl = '') {
    if (videoId) {
      return `https://www.youtube.com/watch?v=${encodeURIComponent(String(videoId))}`;
    }
    return String(fallbackUrl || '').trim();
  }

  function buildYoutubeTimestampUrl(videoId, seconds, fallbackUrl = '') {
    const sec = Math.max(0, Math.floor(Number(seconds) || 0));
    if (videoId) {
      return `https://www.youtube.com/watch?v=${encodeURIComponent(String(videoId))}&t=${sec}s`;
    }
    return String(fallbackUrl || '').trim();
  }

  function buildYoutubeMarkdownDocument(meta = {}, cues = [], options = {}) {
    const mode = ['bilingual', 'translation', 'original'].includes(options.mode)
      ? options.mode
      : 'bilingual';
    const validCues = Array.isArray(cues)
      ? cues.filter((c) => c && typeof c.text === 'string' && c.text.trim())
      : [];
    const totalCount = validCues.length;
    const translatedCount = validCues.filter((c) => c.translation && String(c.translation).trim()).length;
    const pct = totalCount > 0 ? Math.round((translatedCount / totalCount) * 100) : 0;

    const title = String(meta.title || 'YouTube Transcript')
      .replace(/^\(\d+\)\s*/g, '')
      .replace(/\s*-\s*YouTube$/i, '')
      .trim() || 'YouTube Transcript';
    const videoId = String(meta.videoId || '').trim();
    const watchUrl = buildYoutubeWatchUrl(videoId, meta.sourceUrl);
    const channel = String(meta.channel || '').trim();
    const durationSeconds = Number(meta.durationSeconds);
    const durationText = Number.isFinite(durationSeconds) && durationSeconds > 0
      ? formatTimestamp(durationSeconds)
      : (validCues.length > 0 ? formatTimestamp(validCues[validCues.length - 1].end) : '');
    const sourceLang = String(meta.sourceLanguage || 'auto').trim();
    const targetLang = String(meta.targetLanguage || 'zh-CN').trim();
    const exportedAt = String(meta.exportedAt || new Date().toISOString().slice(0, 10));
    const isPartial = Boolean(meta.isPartial);
    const partialReason = String(meta.partialReason || '').trim();

    const modeLabel = mode === 'bilingual' ? '双语对照' : mode === 'translation' ? '仅译文' : '仅原文';
    const coverageSummary = `${translatedCount}/${totalCount} (${pct}%)`;

    const frontmatter = [
      '---',
      `title: ${escapeYamlString(title)}`,
      ...(watchUrl ? [`source: ${escapeYamlString(watchUrl)}`] : []),
      ...(videoId ? [`video_id: ${escapeYamlString(videoId)}`] : []),
      ...(channel ? [`channel: ${escapeYamlString(channel)}`] : []),
      ...(durationText ? [`duration: ${escapeYamlString(durationText)}`] : []),
      `language: ${escapeYamlString(mode === 'original' ? sourceLang : `${sourceLang} -> ${targetLang}`)}`,
      `mode: ${escapeYamlString(mode)}`,
      `coverage: ${escapeYamlString(coverageSummary)}`,
      ...(isPartial ? ['partial: true'] : []),
      `exported_at: ${escapeYamlString(exportedAt)}`,
      'tags:',
      '  - youtube',
      '  - transcript',
      '---'
    ].join('\n');

    const summaryParts = [];
    if (watchUrl) summaryParts.push(`原视频：[观看链接](${watchUrl})`);
    if (channel) summaryParts.push(`频道：${channel}`);
    if (durationText) summaryParts.push(`时长：${durationText}`);
    summaryParts.push(`导出模式：${modeLabel}`);
    summaryParts.push(`译文覆盖：${coverageSummary}`);

    const lines = [
      frontmatter,
      '',
      `# ${title}`,
      '',
      `> ${summaryParts.join(' · ')}`
    ];

    if (isPartial) {
      lines.push(`> 注意：${partialReason || '当前导出仅包含已观察或已听译的片段，并非完整视频字幕轨道。'}`);
    } else if (mode !== 'original' && translatedCount < totalCount) {
      lines.push(`> 提示：仍有 ${totalCount - translatedCount} 条字幕尚未翻译，未译片段已保留原文标注。`);
    }

    lines.push('', '## 正文文稿', '');

    const paragraphs = groupCuesIntoParagraphs(validCues, options);
    for (const para of paragraphs) {
      const ts = formatTimestamp(para.start);
      const tsUrl = buildYoutubeTimestampUrl(videoId, para.start, watchUrl);
      const heading = tsUrl ? `### [${ts}](${tsUrl})` : `### [${ts}]`;
      lines.push(heading, '');

      if (mode === 'original') {
        lines.push(para.originalText, '');
      } else if (mode === 'translation') {
        if (para.hasAnyTranslation) {
          if (!para.isFullyTranslated) {
            lines.push(`*[本段部分译出 ${para.translatedCueCount}/${para.cueCount} 句]*`, '');
          }
          lines.push(para.translationText, '');
        } else {
          lines.push(`> *[尚未翻译，保留原文]* ${para.originalText}`, '');
        }
      } else {
        if (para.hasAnyTranslation) {
          if (!para.isFullyTranslated) {
            lines.push(`*[本段部分译出 ${para.translatedCueCount}/${para.cueCount} 句]*`, '');
          }
          lines.push(para.translationText, '');
        } else {
          lines.push('*[本段尚未翻译]*', '');
        }
        lines.push(`> ${para.originalText}`, '');
      }
    }

    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }

  globalThis.QingJianYoutubeTranscript = {
    URGENT_LOOKAHEAD_SEC,
    PLAYING_LOOKAHEAD_SEC,
    PAUSED_LOOKAHEAD_SEC,
    URGENT_BATCH_MAX_ITEMS,
    LOOKAHEAD_BATCH_MAX_ITEMS,
    LOOKAHEAD_BATCH_MAX_CHARS,
    formatTimestamp,
    selectYoutubePrefetchBatch,
    computeYoutubeBufferedUntil,
    joinCueTexts,
    groupCuesIntoParagraphs,
    escapeYamlString,
    buildYoutubeWatchUrl,
    buildYoutubeTimestampUrl,
    buildYoutubeMarkdownDocument
  };
})();
