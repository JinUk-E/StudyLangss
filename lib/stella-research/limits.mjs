/** Every tunable number of the research engine and the insight output in one place (spec §9). */
export const LIMITS = Object.freeze({
  topicName: 40, topicDirection: 300, topicExclude: 10, topicText: 200,
  perDay: 2, perWeek: 7, openReviews: 5, redrafts: 2,
  jobMs: 40 * 60000, deferrals: 3, approvalMs: 48 * 3600000, retentionMs: 30 * 86400000,
  queries: 6, queryChars: 100, resultsPerQuery: 8, candidates: 24, perDomain: 2, sources: 6, minOriginals: 2,
  pageChars: 6000, packChars: 24000, packBytes: 200 * 1024, pageBytes: 1024 * 1024,
  stageMs: { queries: 3 * 60000, outline: 8 * 60000, draft: 15 * 60000, fix: 15 * 60000, reviewParagraph: 2 * 60000, review: 10 * 60000, fetchAll: 2 * 60000, fetchPage: 10000 },
  schedule: { maxDays: 2, graceMs: 6 * 3600000, defaultDays: [1, 4], defaultTime: '03:30' },
  freshness: { minNew: 3, minDated: 1 },
  model: { numCtx: 32768, numPredict: 4096 },
  news: { perDay: 16, jobMs: 15 * 60000, graceMs: 4 * 3600000, defaultTime: '06:00', queries: 4, queryChars: 100, resultsPerQuery: 8, candidates: 24, perDomain: 2, sources: 6, officialMax: 2, pageChars: 2600, packChars: 16000, packBytes: 200 * 1024, items: 5, itemChars: 400, bodyMax: 1500, title: 80, titles: 5, titleChars: 800, sinceDays: 7, pastDays: 60, retentionMs: 30 * 86400000, retries: 2, stageMs: { queries: 2 * 60000, write: 6 * 60000, review: 4 * 60000, fetchAll: 2 * 60000 }, model: { numCtx: 24576, numPredict: 2048 } },
  body: { min: 1500, max: 2500, targetMin: 1800, targetMax: 2200, title: 80, summary: 300, stored: 10000 }
});
