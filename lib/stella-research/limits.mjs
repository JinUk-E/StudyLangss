/** Every tunable number of the research engine and the insight output in one place (spec §9). */
export const LIMITS = Object.freeze({
  topicName: 40, topicDirection: 300, topicExclude: 10, topicText: 200,
  bareMax: 3, openReviews: 5, redrafts: 2,
  jobMs: 90 * 60000, deferrals: 3, approvalMs: 48 * 3600000, retentionMs: 30 * 86400000,
  queries: 6, queryChars: 100, resultsPerQuery: 8, candidates: 24, perDomain: 2, sources: 8, minOriginals: 2,
  pageChars: 3000, packChars: 24000, packBytes: 200 * 1024, pageBytes: 1024 * 1024,
  stageMs: { queries: 3 * 60000, outline: 10 * 60000, draft: 25 * 60000, fix: 25 * 60000, spot: 8 * 60000, reviewParagraph: 2 * 60000, review: 15 * 60000, suggest: 2 * 60000, fetchAll: 2 * 60000, fetchPage: 10000 },
  schedule: { maxDays: 7, maxTimes: 3, minGapMin: 90, graceMs: 3 * 3600000, defaultDays: [0, 1, 2, 3, 4, 5, 6], defaultTimes: ['09:00', '14:00', '20:00'], perDayMax: 3, topicTries: 3 },
  spot: { rewrites: 1, prunes: 2, maxPrunedShare: 0.25, minParagraphs: 3, numPredict: 2048, match: 0.5, sentenceChars: 300, growth: 1.5, minChars: 60, paragraphMin: 40 },
  freshness: { minNew: 3, minDated: 1, crossDays: 7 },
  model: { numCtx: 40960, numPredict: 8192 },
  suggest: { perDay: 2, perWeek: 10, openMax: 3, activeTopicsMax: 20, expiresMs: 7 * 86400000, recentDays: 90, numPredict: 400, similarity: 0.6, dailyTime: '07:30', dailyWindowMs: 60 * 60000, materialDays: 3 },
  news: { perDay: 16, jobMs: 15 * 60000, graceMs: 4 * 3600000, defaultTime: '06:00', queries: 4, queryChars: 100, resultsPerQuery: 8, candidates: 24, perDomain: 2, sources: 6, officialMax: 2, pageChars: 2600, packChars: 16000, packBytes: 200 * 1024, items: 5, itemChars: 400, bodyMax: 1500, title: 80, titles: 5, titleChars: 800, sinceDays: 7, pastDays: 60, retentionMs: 30 * 86400000, retries: 2, stageMs: { queries: 2 * 60000, write: 6 * 60000, review: 4 * 60000, fetchAll: 2 * 60000 }, model: { numCtx: 24576, numPredict: 2048 } },
  layout: { headingsMin: 2, headingsMax: 4, headingsHardMax: 6, headingChars: 40, sentencesMax: 4, longParagraphs: 2 },
  body: { min: 1200, max: 5000, targetMin: 2500, targetMax: 3500, title: 80, summary: 300, stored: 10000 }
});
