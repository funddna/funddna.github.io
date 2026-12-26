// Bounded daily backfill and material-change scan. Completed analyses are never rewritten
// just because a day passed. Missing funds are filled gradually, within the free-tier cap.
const fs = require('fs'), path = require('path');
const { buildFund } = require('../lib/fund'); const { buildAnalysis } = require('../lib/analysis');
const { classifyError } = require('../lib/gemini');
const { signals, compare } = require('../lib/triggers');
const root = path.join(__dirname, '..', 'data'), universe = JSON.parse(fs.readFileSync(path.join(root, 'portfolio-universe.json')));
const featured = ['122639','118955','120166','118989','120503','119598'];
const codes = [...new Set([...featured, ...universe.funds.map(f => String(f.code))])];
const DAILY_CALLS = Math.min(12, Math.max(1, +(process.env.DAILY_GEMINI_CAP || 8)));
const SCAN_COUNT = Math.min(40, Math.max(DAILY_CALLS, +(process.env.DAILY_SCAN_COUNT || 20)));
const GAP = Math.max(60000, +(process.env.PREBUILD_GAP_MS || 90000));
// Stop the run once the provider has refused this many funds in a row: a busy Gemini does not
// recover inside one run, and the rest of the allowance is worth more tomorrow.
const MAX_CAPACITY_STOPS = 3;
const MAX_RUN_MS = 43 * 60e3, started = Date.now();
const file = c => path.join(root, 'analysis', `${c}.json`);
const signalFile = c => path.join(root, 'signals', `${c}.json`);
const stateFile = path.join(root, 'backfill-state.json');
const read = p => { try { return JSON.parse(fs.readFileSync(p)); } catch { return null; } };
const write = (p, x) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(x) + '\n'); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hasAnalysis = a => !!(a && a.holdings && a.holdings.length && a.portfolio);
const isQuota = e => classifyError(e) === 'quota';
(async () => {
  const prev = read(stateFile) || {}, cursor = (+prev.cursor || 0) % codes.length;
  // Split the bounded allowance between rotating retries and new funds. Migrate failures from the old
  // state format once, excluding quota stops (the cursor already resumes those).
  // The queue is persisted independently of the current run's failure report.
  const pending = [...new Set((prev.failedFunds || (prev.failures || []).filter(f => !isQuota(f.error)).map(f => f.code))
    .map(String).filter(c => codes.includes(c)))];
  let writes = 0, attempts = 0, checked = 0, failures = [], quota = false, lastCall = 0, cursorAdvance = 0;
  let capacity = 0, capacityStop = false;
  // Content failures go to the tail so one bad fund cannot monopolise later runs. A busy or
  // timed-out provider is not that fund's fault, so it keeps a place at the front and is
  // retried by the next run instead of waiting weeks behind the queue.
  const queueFailure = (c, atHead = false) => { const i = pending.indexOf(c); if (i >= 0) pending.splice(i, 1); if (atHead) pending.unshift(c); else pending.push(c); };
  const clearFailure = c => { const i = pending.indexOf(c); if (i >= 0) pending.splice(i, 1); };
  // Record one failed fund and say whether the run should stop here.
  const recordFailure = (c, err, retry) => {
    const kind = classifyError(err);
    failures.push({ code:c, error:String(err).slice(0, 180) });
    if (kind === 'quota') { if (retry) queueFailure(c); quota = true; return true; }
    if (kind === 'capacity') { queueFailure(c, true); checked++; if (!retry) cursorAdvance++; capacity++; if (capacity >= MAX_CAPACITY_STOPS) { capacityStop = true; return true; } return false; }
    capacity = 0; queueFailure(c); checked++; if (!retry) cursorAdvance++; return false;
  };
  const today = new Date().toISOString().slice(0,10);
  const used = prev.day === today ? (+prev.dayAttempts || 0) : 0;
  // At the normal eight-call cap: up to four retries, then four new funds.
  // No-change retries use no calls, leaving their unused allowance for new funds.
  const retryCodes = pending.slice(0, Math.min(SCAN_COUNT, Math.floor(Math.max(0, DAILY_CALLS - used) / 2)));
  for (let i = 0; i < SCAN_COUNT; i++) {
    if (Date.now() - started > MAX_RUN_MS - 120000) break;
    const retry = i < retryCodes.length;
    const c = retry ? retryCodes[i] : codes[(cursor + cursorAdvance) % codes.length];
    if (!retry && pending.includes(c)) { cursorAdvance++; continue; }
    const prior = read(file(c)), baseline = read(signalFile(c));
    try {
      const fund = await buildFund(c);
      const current = hasAnalysis(prior) ? await signals(fund, prior) : null;
      const reasons = current ? compare(current, baseline, prior) : ['missing analysis'];
      if (!reasons.length) {
        if (!baseline) write(signalFile(c), { ...current, analysisGeneratedAt: prior.generatedAt });
        clearFailure(c); checked++; if (!retry) cursorAdvance++; continue;
      }
      if (attempts + used >= DAILY_CALLS) break;
      if (lastCall) await sleep(Math.max(0, GAP - (Date.now() - lastCall)));
      lastCall = Date.now(); attempts++;
      console.log(c, reasons.join(' | '));
      const a = await buildAnalysis(fund);
      if (!hasAnalysis(a)) { if (recordFailure(c, a.error || 'incomplete analysis', retry)) break; continue; }
      // Successful research only: no partial overwrite and no baseline advance on failure.
      write(file(c), a);
      const snapshot = current || await signals(fund, a);
      write(signalFile(c), { ...snapshot, nav: fund.nav, analysisGeneratedAt:a.generatedAt });
      clearFailure(c); writes++; checked++; if (!retry) cursorAdvance++; capacity = 0;
      console.log(c, 'published', a.holdings.length, 'positions');
    } catch (e) {
      if (recordFailure(c, e.message || e, retry)) break;
    }
  }
  const next = (cursor + cursorAdvance) % codes.length;
  write(stateFile, { cursor:next, scanned:checked, attempts, day:today, dayAttempts:used+attempts, published:writes, quotaStopped:quota, capacityStopped:capacityStop,
    total:codes.length, completed:codes.filter(c=>hasAnalysis(read(file(c)))).length, failedFunds:pending,
    lastRun:new Date().toISOString(), failures:failures.slice(0,20) });
  console.log('Coverage', codes.filter(c=>hasAnalysis(read(file(c)))).length + '/' + codes.length,
    'attempts', attempts, 'new/updated', writes, 'scanned', checked, 'quota stopped', quota, 'capacity stopped', capacityStop, 'failures', failures);
  if (capacityStop) console.log(`::warning::stopped after ${MAX_CAPACITY_STOPS} provider failures in a row, ${attempts} of ${DAILY_CALLS} calls used`);
  if (writes === 0 && failures.length) console.log(`::warning::published nothing this run (${failures.length} failures, capacity stop ${capacityStop})`);
  // A busy provider is not a broken build, but a run that published nothing is not a success
  // either: it stays visible as a warning and fails only when a fund's own analysis broke.
  if (failures.some(f => classifyError(f.error) === 'other') || (writes === 0 && failures.length && !quota)) process.exitCode = 1;
})().catch(e => { console.error(e); process.exitCode = 1; });
