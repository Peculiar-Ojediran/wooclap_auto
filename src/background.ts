import { SessionScheduler, SCHEDULE_ALARM_PREFIX, MAX_CONCURRENT_SESSIONS } from './scheduler';
import type { ScheduledSession } from './shared/schedules';
import { sourceForUrl } from './content/adapter';
import { BackgroundTab } from './background-tab';
import { CredentialVault } from './credentials';
import { DirectRequestGate } from './direct-request-gate';
import { createOpenAISolver, demoSolver } from './ai/solver';
import { createAnthropicSolver } from './ai/anthropic';
import { createNvidiaSolver } from './ai/nvidia';
import { createHostedSolver, hostedHealth } from './ai/hosted';
import { isSettingsUi } from './shared/urls';
import { fingerprint, normalizeSettings, QuestionLedger, validateAnswer, validateAnswerPayload } from './shared/core';
import { BRIDGE_URL, PROTOCOL_VERSION, PROVIDER_LABELS, DEFAULT_SETTINGS, INITIAL_SESSION, type Settings, type SessionState, type Observation, type PendingAnswer, type CaptureRect, type SolveResponse } from './shared/types';

let settings: Settings = DEFAULT_SETTINGS;
interface SessionRuntime {
  state: SessionState;
  ledger: QuestionLedger;
  answerCache: Record<string, PendingAnswer>;
  budgetDocument: string;
  runId: string | null;
  generation: number;
  work: AbortController | null;
  currentDocument: string;
  pendingKey: string;
  eventKey: string;
  submitting: boolean;
  starting: boolean;
  providerProtocol: boolean;
  persistence: Promise<void>;
  stopping: Promise<void>;
}
let sessions = new Map<number, SessionRuntime>();
let lastTabId: number | null = null;
let scheduleInterruption = 0;
let persistence: Promise<void> = Promise.resolve();
const backgroundTab = new BackgroundTab();
const credentials = new CredentialVault(chrome.storage.session, chrome.storage.local);
let credentialChanges = 0;
let credentialMutation: Promise<void> = Promise.resolve();
let directRequests = new DirectRequestGate();

function newRuntime(tabId: number, saved?: any): SessionRuntime {
  const state: SessionState = { ...INITIAL_SESSION, ...(saved?.state ?? saved?.session ?? {}), tabId,
    running: false, pending: null, log: [...((saved?.state ?? saved?.session)?.log ?? [])] };
  if (state.lastResponse) state.lastResponse.connectionMode ??= 'bridge';
  if (state.lastResponse && !state.lastResponse.demo && !state.lastResponse.provider) {
    state.lastResponse.provider = state.bridgeMode === 'anthropic' ? 'anthropic' : 'openai';
  }
  if ((saved?.state ?? saved?.session)?.running) {
    state.phase = 'paused';
    state.detail = 'The background service restarted. Press Start to resume; previous requests will not be repeated.';
  }
  const answerCache = saved?.answerCache && typeof saved.answerCache === 'object' ? saved.answerCache : {};
  for (const [key, pending] of Object.entries(answerCache) as [string, PendingAnswer][]) {
    try { if (validateAnswerPayload(pending.question, pending.answer)) delete answerCache[key]; }
    catch { delete answerCache[key]; }
  }
  return { state, ledger: new QuestionLedger(saved?.ledger || []), answerCache,
    budgetDocument: typeof saved?.budgetDocument === 'string' ? saved.budgetDocument : '',
    runId: null, generation: 0, work: null, currentDocument: '', pendingKey: '', eventKey: '',
    submitting: false, starting: false, providerProtocol: false, persistence: Promise.resolve(), stopping: Promise.resolve() };
}

function runtimeFor(tabId: number | null | undefined, create = false): SessionRuntime | undefined {
  if (!Number.isInteger(tabId)) return undefined;
  let runtime = sessions.get(tabId!);
  if (!runtime && create) { runtime = newRuntime(tabId!); sessions.set(tabId!, runtime); }
  return runtime;
}

function stateFor(tabId?: number): SessionState {
  if (Number.isInteger(tabId)) return sessions.get(tabId!)?.state ?? { ...INITIAL_SESSION, tabId: tabId!, log: [] };
  const runtime = runtimeFor(lastTabId);
  return runtime?.state ?? { ...INITIAL_SESSION, log: [] };
}

function activeRuntimeCount(manualOnly = false): number {
  return [...sessions.values()].filter(runtime => (runtime.starting || runtime.state.running)
    && (!manualOnly || !runtime.state.scheduleId)).length;
}

async function updateBadge(): Promise<void> {
  const active = [...sessions.values()].filter(runtime => runtime.state.running);
  const text = active.length === 0 ? '' : active.length === 1
    ? active[0].state.mode === 'auto' ? 'AUTO' : 'ON' : String(active.length);
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color: '#0f766e' });
  if (chrome.action.setTitle) await chrome.action.setTitle({ title: active.length > 1
    ? `Wooclap Auto - ${active.length} sessions running` : 'Wooclap Auto' });
}

const scheduler = new SessionScheduler({
  busy: () => Boolean(credentialChanges),
  activeCount: () => activeRuntimeCount(true),
  guard: () => {
    const expected = scheduleInterruption;
    return () => { if (scheduleInterruption !== expected) throw new Error('Scheduled startup was interrupted. Schedule again when ready.'); };
  },
  start: (tabId, job, guard) => start(tabId, job, guard),
  stop: async (tabId, detail) => {
    const runtime = runtimeFor(tabId);
    if (runtime && (runtime.state.running || runtime.starting)) await pause(runtime, detail);
  }
});
const backgroundEnabled = (runtime: SessionRuntime) => runtime.state.backgroundMode ?? settings.backgroundMode;

const initialized = (async () => {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  const saved = await chrome.storage.local.get('settings');
  if (saved.settings) { try { settings = normalizeSettings(saved.settings); } catch { /* Use defaults for invalid/old settings. */ } }
  const session = await chrome.storage.session.get(['sessions', 'activeTabId', 'session', 'ledger', 'answerCache', 'budgetDocument', 'directRequestTimes']) as {
    sessions?: Record<string, any>; activeTabId?: number; session?: SessionState; ledger?: string[];
    answerCache?: Record<string, PendingAnswer>; budgetDocument?: string; directRequestTimes?: number[] };
  directRequests = new DirectRequestGate(session.directRequestTimes);
  if (session.sessions && typeof session.sessions === 'object') {
    for (const [key, saved] of Object.entries(session.sessions)) {
      const tabId = Number(key);
      if (Number.isInteger(tabId) && tabId >= 0) sessions.set(tabId, newRuntime(tabId, saved));
    }
  } else if (session.session && typeof session.session.tabId === 'number' && Number.isInteger(session.session.tabId)) {
    const tabId = session.session.tabId;
    sessions.set(tabId, newRuntime(tabId, {
      state: session.session, ledger: session.ledger, answerCache: session.answerCache, budgetDocument: session.budgetDocument
    }));
  }
  lastTabId = Number.isInteger(session.activeTabId) && sessions.has(session.activeTabId!) ? session.activeTabId! : sessions.keys().next().value ?? null;
  // A browser/worker restart never silently resumes a submission. Clean up the
  // prior session's tab protection while retaining its request ledger.
  await backgroundTab.recover();
  await scheduler.initialize();
})();

function persist(): Promise<void> {
  const snapshots = Object.fromEntries([...sessions.entries()].map(([tabId, runtime]) => [tabId, {
    state: runtime.state, ledger: runtime.ledger.serialize(), answerCache: runtime.answerCache, budgetDocument: runtime.budgetDocument
  }]));
  const active = runtimeFor(lastTabId);
  const snapshot = structuredClone({ sessions: snapshots, activeTabId: lastTabId,
    ...(active ? { session: active.state, ledger: active.ledger.serialize(), answerCache: active.answerCache, budgetDocument: active.budgetDocument } : {}),
    directRequestTimes: directRequests.serialize() });
  persistence = persistence.catch(() => undefined).then(() => chrome.storage.session.set(snapshot));
  return persistence;
}

async function update(runtime: SessionRuntime, phase: SessionState['phase'], detail: string, extra: Partial<SessionState> = {}): Promise<void> {
  const state = runtime.state;
  const changed = state.phase !== phase || state.detail !== detail;
  runtime.state = { ...state, ...extra, phase, detail };
  if (changed) runtime.state.log = [{ time: Date.now(), message: detail }, ...state.log].slice(0, 20);
  await persist();
  await updateBadge();
}

function invalidate(runtime: SessionRuntime): void {
  runtime.generation += 1;
  runtime.work?.abort();
  runtime.work = null;
  runtime.state.pending = null;
  runtime.pendingKey = '';
}

async function pause(runtime: SessionRuntime, detail = 'Paused. Press Start when you are ready.'): Promise<void> {
  const tabId = runtime.state.tabId;
  void scheduler.stopped(tabId, detail).catch(() => undefined);
  invalidate(runtime);
  runtime.runId = null;
  runtime.state.running = false;
  runtime.stopping = Promise.all([
    update(runtime, 'paused', detail),
    tabId !== null ? chrome.tabs.sendMessage(tabId, { type: 'MONITOR_STOP' }).catch(() => undefined) : Promise.resolve(),
    tabId !== null ? backgroundTab.release(tabId) : Promise.resolve()
  ]).then(() => undefined);
  await runtime.stopping;
}

async function pauseAll(detail: string): Promise<void> {
  scheduleInterruption++;
  await Promise.all([...sessions.values()].filter(runtime => runtime.state.running || runtime.starting)
    .map(runtime => pause(runtime, detail)));
}

async function bridge(path: string, body?: object, signal?: AbortSignal): Promise<any> {
  if (!settings.bridgeToken) throw new Error('Add the local service pairing token in Settings first.');
  const timeout = AbortSignal.timeout(28_000);
  let response: Response;
  try {
    response = await fetch(BRIDGE_URL + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${settings.bridgeToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(timeout.aborted ? 'The AI request timed out. Check the page before trying again.' : 'Local service unavailable. Run npm start or npm run demo, then check Settings.');
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(typeof result?.error === 'string' ? result.error : typeof result?.error?.message === 'string' ? result.error.message : `Local service returned HTTP ${response.status}.`);
  return result;
}

async function bridgeHealth(): Promise<any> {
  const health = await bridge('/health');
  if (health.protocolVersion !== PROTOCOL_VERSION) throw new Error('The local bridge needs an update. Restart it with npm start, then reload the extension.');
  if (health.demo) return health;
  const stored = (await credentials.status())[settings.provider].configured;
  if ((stored || settings.provider !== 'openai') && (health.acceptsClientKeys !== true || !health.providers?.[settings.provider])) {
    throw new Error('Restart the updated local bridge with npm start to use this provider or API keys from Settings.');
  }
  return { ...health, provider: settings.provider,
    ready: stored || Boolean(health.providers?.[settings.provider]?.ready ?? (settings.provider === 'openai' && health.ready)) };
}

async function connectionHealth(): Promise<any> {
  if (settings.connectionMode === 'bridge') return { ...await bridgeHealth(), connectionMode: 'bridge' };
  if (settings.connectionMode === 'demo') return { ready: true, demo: true, model: 'local-demo', connectionMode: 'demo' };
  const stored = (await credentials.status())[settings.provider].configured;
  if (!stored) return hostedHealth();
  return { ready: true, demo: false, model: settings.model, provider: settings.provider, connectionMode: 'direct' };
}

async function monitoredTab(tabId: number, requireForeground = true): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || !sourceForUrl(tab.url)) throw new Error('Open a Wooclap participant question or the local practice page.');
  if (tab.discarded) throw new Error('The monitored page was unloaded. Return to it and press Start.');
  if (requireForeground && (!tab.active || (await chrome.windows.get(tab.windowId)).state === 'minimized')) {
    throw new Error('Keep the monitored tab visible, or enable background mode in Settings.');
  }
  return tab;
}

async function readCurrent(runtime: SessionRuntime): Promise<{ observation: Observation; occurrence: number; documentKey: string; runId: string }> {
  const tabId = runtime.state.tabId;
  if (tabId === null) throw new Error('No tab is selected.');
  await monitoredTab(tabId, !backgroundEnabled(runtime));
  if (backgroundEnabled(runtime) && !backgroundTab.owns(tabId)) throw new Error('The background connection ended. Press Start to reconnect.');
  const result = await chrome.tabs.sendMessage(tabId, { type: 'READ_CURRENT' });
  if (!result?.ok) throw new Error('Could not read the question. Refresh the page and press Start.');
  return result;
}

function isCurrent(runtime: SessionRuntime, expectedRun: string, expectedGeneration: number): boolean {
  return runtime.state.running && runtime.runId === expectedRun && runtime.generation === expectedGeneration
    && (runtime.state.endsAt === undefined || Date.now() < runtime.state.endsAt);
}

function bestGuess(runtime: SessionRuntime, question: NonNullable<Observation['question']>, answer: PendingAnswer['answer']): PendingAnswer['answer'] | null {
  if (runtime.state.mode !== 'auto' || !runtime.state.submitBestGuess || !answer.needsReview) return null;
  const candidate = { ...answer, needsReview: false };
  // Clear only the AI's review flag. Required fields, valid IDs, bounds,
  // cardinality, and all question-specific answer rules remain enforced.
  return validateAnswerPayload(question, candidate) ? null : candidate;
}

async function capture(runtime: SessionRuntime, rect: CaptureRect, tabId: number): Promise<string> {
  const captureRun = runtime.runId, captureGeneration = runtime.generation;
  const tab = await monitoredTab(tabId, !backgroundEnabled(runtime));
  if (!captureRun || !isCurrent(runtime, captureRun, captureGeneration)) throw new Error('Image capture was cancelled.');
  const { x, y, width, height, viewportWidth, viewportHeight } = rect;
  if (![x, y, width, height, viewportWidth, viewportHeight].every(Number.isFinite) || x < 0 || y < 0 || width < 1 || height < 1
    || x + width > viewportWidth + 1 || y + height > viewportHeight + 1) throw new Error('The entire question and its images must be visible. Adjust zoom or scroll, then restart.');
  let dataUrl: string;
  if (backgroundEnabled(runtime)) {
    try { dataUrl = await backgroundTab.capture(tabId); }
    catch (error) {
      // A timed-out CDP command cannot be canceled with Promise.race. Detach
      // before allowing another session, and never capture a different tab.
      if (captureRun && isCurrent(runtime, captureRun, captureGeneration)) await pause(runtime, error instanceof Error ? error.message : 'Background capture failed.');
      throw error;
    }
  } else dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  await monitoredTab(tabId, !backgroundEnabled(runtime));
  const encoded = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const pixelBytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([pixelBytes], { type: 'image/png' }));
  try {
    const sx = bitmap.width / viewportWidth, sy = bitmap.height / viewportHeight;
    const canvas = new OffscreenCanvas(Math.ceil(width * sx), Math.ceil(height * sy));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not crop the screenshot.');
    context.drawImage(bitmap, x * sx, y * sy, width * sx, height * sy, 0, 0, canvas.width, canvas.height);
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
    if (bytes.length > 4_000_000) throw new Error('Question screenshot is too large. Reduce the browser zoom.');
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    return 'data:image/png;base64,' + btoa(binary);
  } finally { bitmap.close(); }
}

async function start(tabId: number, scheduled?: ScheduledSession, scheduleGuard?: () => void): Promise<void> {
  if (credentialChanges) throw new Error('Wait for the API key change to finish before starting.');
  const runtime = runtimeFor(tabId, true)!;
  if (runtime.starting) throw new Error('A session is already starting on this tab.');
  if (runtime.state.running) throw new Error('This tab is already being monitored.');
  scheduleGuard?.();
  const occupied = scheduler.activeCount + activeRuntimeCount(true);
  if (scheduled ? occupied > MAX_CONCURRENT_SESSIONS : occupied >= MAX_CONCURRENT_SESSIONS) {
    throw new Error(`Up to ${MAX_CONCURRENT_SESSIONS} Wooclap sessions can run at once. Pause one session before starting another.`);
  }
  runtime.starting = true;
  runtime.state.tabId = tabId;
  runtime.state.scheduleId = scheduled?.id;
  lastTabId = tabId;
  const startGeneration = runtime.generation;
  const backgroundMode = scheduled ? true : settings.backgroundMode;
  try {
    await runtime.stopping;
    const stillStarting = () => { scheduleGuard?.(); if (runtime.generation !== startGeneration) throw new Error('Starting was cancelled. Press Start when ready.'); };
    stillStarting();
    const tab = await monitoredTab(tabId, !backgroundMode);
    const health = await connectionHealth();
    stillStarting();
    if (!health.ready) throw new Error(health.detail || `Add a ${PROVIDER_LABELS[settings.provider]} API key in Settings${settings.connectionMode === 'bridge' ? ' or configure it on the local bridge' : ''}.`);
    if (health.demo && sourceForUrl(tab.url!) !== 'practice') throw new Error('Demo mode only answers the practice page. Select Direct API and add a key to answer Wooclap questions.');
    const latestTab = await monitoredTab(tabId, !backgroundMode);
    stillStarting();
    if (latestTab.url !== tab.url) throw new Error('The page changed while starting. Press Start on the new page.');
    invalidate(runtime);
    runtime.runId = crypto.randomUUID();
    runtime.eventKey = '';
    runtime.currentDocument = '';
    runtime.providerProtocol = health.acceptsClientKeys === true;
    runtime.state = { ...runtime.state, running: true, tabId, mode: scheduled?.mode ?? settings.mode, pending: null,
      backgroundMode, scheduleId: scheduled?.id, endsAt: scheduled?.endsAt,
      submitBestGuess: settings.submitBestGuess,
      connectionMode: health.connectionMode, bridgeMode: health.demo ? 'demo' : health.provider ?? settings.provider,
      model: health.connectionMode === 'hosted' ? health.model : settings.model };
    const expectedRun = runtime.runId, startedGeneration = runtime.generation;
    const guard = () => { scheduleGuard?.(); if (!isCurrent(runtime, expectedRun!, startedGeneration)) throw new Error('Starting was cancelled. Press Start when ready.'); };
    if (backgroundMode) await backgroundTab.acquire(tabId, guard);
    guard();
    await update(runtime, 'waiting', backgroundMode ? 'Background mode is watching this session. You can switch tabs or minimize Edge.'
      : health.demo ? 'Practice mode. Waiting for a supported question.' : 'Watching this tab for a supported question.');
    guard();
    const message = { type: 'MONITOR_START', runId: runtime.runId, selectors: settings.selectors, backgroundMode, endsAt: scheduled?.endsAt };
    try { await chrome.tabs.sendMessage(tabId, message); }
    catch {
      guard();
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      guard();
      await chrome.tabs.sendMessage(tabId, message);
    }
    guard();
  } catch (error) {
    if (runtime.state.running) await pause(runtime, 'Could not start monitoring. Refresh the page and try again.');
    throw error;
  } finally {
    runtime.starting = false;
    await persist();
    await updateBadge();
  }
}

async function applyPending(runtime: SessionRuntime): Promise<void> {
  if (runtime.submitting) throw new Error('An answer is already being submitted for this session.');
  const pending = runtime.state.pending;
  const expectedRun = runtime.runId;
  const expectedGeneration = runtime.generation;
  const submittedKey = runtime.pendingKey;
  if (!pending || !expectedRun || !runtime.state.running) throw new Error('There is no current answer to submit.');
  if (pending.question.application === 'preview') throw new Error('This question currently supports answer previews. Apply the answer on the page.');
  runtime.submitting = true;
  try {
    const latest = await readCurrent(runtime);
    if (!isCurrent(runtime, expectedRun, expectedGeneration) || latest.runId !== expectedRun || latest.documentKey !== runtime.currentDocument
      || latest.occurrence !== pending.occurrence || !latest.observation.question || fingerprint(latest.observation.question) !== pending.fingerprint) {
      throw new Error('The question changed. The previous answer was discarded.');
    }
    const issue = validateAnswer(pending.question, pending.answer);
    if (issue) throw new Error(issue);
    if (pending.inputSignature !== undefined && latest.observation.inputSignature !== pending.inputSignature) {
      throw new Error('The page inputs changed while the answer was being prepared. Your entries were left unchanged.');
    }
    await update(runtime, 'submitting', 'Selecting the answer and submitting once.');
    if (!isCurrent(runtime, expectedRun, expectedGeneration)) return;
    // Consume the cached answer before any clicks. An uncertain submission must
    // never become a retry when the user pauses, reloads the worker, or resumes.
    delete runtime.answerCache[submittedKey];
    await persist();
    if (!isCurrent(runtime, expectedRun, expectedGeneration)) return;
    const result = await chrome.tabs.sendMessage(runtime.state.tabId!, { type: 'APPLY_ANSWER', runId: expectedRun, documentKey: runtime.currentDocument, pending });
    if (!isCurrent(runtime, expectedRun, expectedGeneration)) return;
    if (!result?.ok) throw new Error(result?.error || 'Could not submit the answer.');
    runtime.state.pending = null;
    if (result.confirmed) await update(runtime, 'submitted', result.detail);
    else await pause(runtime, result.detail);
  } catch (error) {
    if (isCurrent(runtime, expectedRun, expectedGeneration)) await pause(runtime, error instanceof Error ? error.message : 'Could not submit this answer.');
  } finally { runtime.submitting = false; }
}

async function solve(runtime: SessionRuntime, observation: Observation, occurrence: number, documentKey: string): Promise<void> {
  const question = observation.question;
  if (!question || !runtime.runId || runtime.state.tabId === null) return;
  const solvingTabId = runtime.state.tabId;
  if (runtime.eventKey && question.eventKey !== runtime.eventKey) { await pause(runtime, 'The event changed. Press Start to monitor the new event.'); return; }
  runtime.eventKey = question.eventKey;
  const fp = fingerprint(question);
  // Freeze the route chosen at Start; key/settings changes pause the session.
  const transport = runtime.state.connectionMode ?? settings.connectionMode;
  const provider = runtime.state.bridgeMode && runtime.state.bridgeMode !== 'demo' ? runtime.state.bridgeMode : settings.provider;
  const model = runtime.state.model ?? settings.model;
  // Preserve legacy bridge claims while isolating direct/demo answers.
  const key = JSON.stringify([...(transport === 'bridge' ? [] : [transport]), runtime.state.bridgeMode,
    runtime.state.bridgeMode === 'demo' ? 'local-demo' : model, documentKey, occurrence, fp]);
  runtime.currentDocument = documentKey;
  runtime.pendingKey = key;
  const expectedRun = runtime.runId;
  const expectedGeneration = runtime.generation;
  if (runtime.budgetDocument !== documentKey) {
    runtime.budgetDocument = documentKey;
    runtime.state.requestCount = 0;
  }
  if (runtime.ledger.has(key)) {
    const cached = runtime.answerCache[key];
    if (cached) {
      const guess = bestGuess(runtime, cached.question, cached.answer);
      const restored = guess ? { ...cached, answer: guess } : cached;
      if (guess) runtime.answerCache[key] = restored;
      await update(runtime, restored.answer.needsReview ? 'review' : 'suggestion', guess
        ? 'The AI requested review. Submitting its best complete answer because best-guess submission is enabled.'
        : 'Restored the answer for this question without another AI request.', { pending: restored });
      if (!restored.answer.needsReview && restored.question.application !== 'preview' && runtime.state.mode === 'auto' && isCurrent(runtime, expectedRun!, expectedGeneration)) await applyPending(runtime);
    } else await update(runtime, 'review', 'This question was already requested or submitted. Waiting for the next question to avoid a duplicate.');
    return;
  }
  const controller = new AbortController();
  runtime.work = controller;
  let releaseRequest: (() => void) | undefined;
  try {
    if (runtime.state.requestCount >= settings.requestLimit) { await pause(runtime, 'The request limit was reached. Increase it in Settings to continue.'); return; }
    await monitoredTab(solvingTabId, !backgroundEnabled(runtime));
    if (!isCurrent(runtime, expectedRun!, expectedGeneration)) return;
    if (backgroundEnabled(runtime) && !backgroundTab.owns(solvingTabId)) throw new Error('The background connection ended. Press Start to reconnect.');
    let screenshot: string | undefined;
    if (question.imageKeys.length && settings.connectionMode !== 'demo') {
      if (!settings.captureImages) throw new Error('This question needs its image. Enable image capture in Settings.');
      if (!observation.rect) throw new Error('Could not locate all question images. Review this question manually.');
      let expansion: { id?: string; rect?: CaptureRect } = {};
      try {
        expansion = await chrome.tabs.sendMessage(solvingTabId, { type: 'PREPARE_IMAGE_CAPTURE', runId: expectedRun,
          documentKey, occurrence, fingerprint: fp }).catch(() => ({}));
        const screenshotRect = expansion.rect ?? observation.rect;
        screenshot = await capture(runtime, screenshotRect, solvingTabId);
      } finally {
        if (expansion.id) await chrome.tabs.sendMessage(solvingTabId, { type: 'RESTORE_IMAGE_CAPTURE', id: expansion.id }).catch(() => undefined);
      }
    }
    const latest = await readCurrent(runtime);
    if (!isCurrent(runtime, expectedRun!, expectedGeneration) || latest.documentKey !== documentKey || latest.occurrence !== occurrence
      || !latest.observation.question || fingerprint(latest.observation.question) !== fp) return;
    if (screenshot && JSON.stringify(latest.observation.rect) !== JSON.stringify(observation.rect)) throw new Error('The question moved during image capture. Keep the entire question visible and restart.');
    const apiKey = runtime.state.bridgeMode === 'demo' || transport === 'hosted' ? undefined : await credentials.read(provider);
    if (!isCurrent(runtime, expectedRun!, expectedGeneration)) return;
    if (transport === 'direct' || transport === 'hosted') {
      if (transport === 'direct' && !apiKey) throw new Error(`Add a ${PROVIDER_LABELS[provider]} API key in Settings.`);
      releaseRequest = directRequests.claim();
    }
    if (!runtime.ledger.claim(key)) return;
    runtime.state.requestCount += 1;
    // Record the claim and budget before making a billable request.
    await update(runtime, 'solving', runtime.state.bridgeMode === 'demo' ? 'Preparing a local practice answer.' : `Asking ${PROVIDER_LABELS[provider]} (${model})${transport === 'hosted' ? ' through the shared service' : ''} for an answer.`);
    if (!isCurrent(runtime, expectedRun!, expectedGeneration)) return;
    const requestStarted = Date.now();
    const request = { protocolVersion: PROTOCOL_VERSION as typeof PROTOCOL_VERSION, question, model, ...(screenshot ? { screenshot } : {}) };
    let response: SolveResponse;
    if (transport === 'bridge') {
      response = await bridge('/solve', { ...request,
        ...(runtime.providerProtocol && runtime.state.bridgeMode !== 'demo' ? { provider } : {}), ...(apiKey ? { apiKey } : {}) }, controller.signal);
    } else if (transport === 'demo') response = await demoSolver(request, controller.signal);
    else if (transport === 'hosted') response = await createHostedSolver()({ ...request, provider }, controller.signal);
    else {
      const solver = provider === 'nvidia' ? createNvidiaSolver(apiKey!)
        : provider === 'anthropic' ? createAnthropicSolver(apiKey!, { allowBrowser: true }) : createOpenAISolver(apiKey!, { allowBrowser: true });
      response = await solver({ ...request, provider }, controller.signal);
    }
    if (!isCurrent(runtime, expectedRun!, expectedGeneration)) return;
    if (response.demo !== (runtime.state.bridgeMode === 'demo') || (response.provider && response.provider !== provider)) throw new Error('The service returned an answer from a different provider. Restart the session.');
    if (response.demo && question.source !== 'practice') throw new Error('A demo answer cannot be used on Wooclap.');
    runtime.state.lastResponse = { connectionMode: transport, provider: response.demo ? undefined : response.provider ?? provider, model: response.model, usage: response.usage, elapsedMs: Date.now() - requestStarted, demo: response.demo };
    const issue = validateAnswer(question, response.answer);
    let pending: PendingAnswer = { question, answer: response.answer, fingerprint: fp, occurrence, demo: response.demo,
      ...(observation.inputSignature !== undefined ? { inputSignature: observation.inputSignature } : {}) };
    if (issue) {
      const guess = bestGuess(runtime, question, response.answer);
      if (guess) {
        pending = { ...pending, answer: guess };
        runtime.answerCache[key] = pending;
        await update(runtime, 'suggestion', 'The AI requested review. Submitting its best complete answer because best-guess submission is enabled.', { pending });
        if (question.application !== 'preview' && isCurrent(runtime, expectedRun!, expectedGeneration)) await applyPending(runtime);
        return;
      }
      if (response.answer.needsReview) runtime.answerCache[key] = pending;
      await update(runtime, 'review', issue, { pending: response.answer.needsReview ? pending : null });
      return;
    }
    runtime.answerCache[key] = pending;
    await update(runtime, 'suggestion', question.application === 'preview' ? 'Answer preview ready. Apply it on the Wooclap page.'
      : response.demo ? 'Practice answer ready. Review it below.' : 'Answer ready. Review it below.', { pending });
    if (question.application !== 'preview' && runtime.state.mode === 'auto' && isCurrent(runtime, expectedRun!, expectedGeneration)) await applyPending(runtime);
  } catch (error) {
    if (isCurrent(runtime, expectedRun!, expectedGeneration)) await update(runtime, 'error', error instanceof Error ? error.message : 'The answer request failed.', { pending: null });
  } finally { releaseRequest?.(); if (runtime.work === controller) runtime.work = null; }
}

async function handleContent(message: any, sender: chrome.runtime.MessageSender): Promise<object> {
  const runtime = runtimeFor(sender.tab?.id);
  if (!runtime || !runtime.state.running || sender.tab?.id !== runtime.state.tabId || sender.frameId !== 0 || message.runId !== runtime.runId) return { ok: true, stop: true };
  if (runtime.state.endsAt !== undefined && Date.now() >= runtime.state.endsAt) { await pause(runtime, 'Scheduled duration ended.'); void scheduler.tick(); return { ok: true, stop: true }; }
  if (!sender.url || !sourceForUrl(sender.url)) return { ok: false, stop: true };
  if (message.type === 'PAGE_DEPARTED') { await pause(runtime, 'The monitored page was left. Press Start on the new page.'); return { ok: true }; }
  if (message.type === 'TAB_HIDDEN') {
    if (!backgroundEnabled(runtime)) await pause(runtime, 'The monitored tab became inactive. Return to it and press Start.');
    return { ok: true };
  }
  if (message.type === 'CONTENT_DIRTY') {
    if (!runtime.submitting) { invalidate(runtime); await update(runtime, 'waiting', 'The page changed. Waiting for the question to settle.'); }
    return { ok: true };
  }
  if (message.type !== 'OBSERVATION' || runtime.submitting) return { ok: true };
  const observation: Observation = message.observation;
  if (observation.state === 'question' && observation.question) {
    // Long work is intentionally detached so Pause and newer observations remain responsive.
    void solve(runtime, observation, message.occurrence, message.documentKey);
  } else {
    invalidate(runtime);
    await update(runtime, observation.state === 'submitted' ? 'submitted' : observation.state === 'unsupported' ? 'review' : 'waiting', observation.detail);
  }
  return { ok: true };
}

async function handle(message: any, sender: chrome.runtime.MessageSender): Promise<object> {
  await initialized;
  if (sender.id !== chrome.runtime.id) throw new Error('Unknown extension sender.');
  if (!isSettingsUi(sender.url) || (sender.frameId !== undefined && sender.frameId !== 0)) {
    if (sender.tab && ['OBSERVATION', 'CONTENT_DIRTY', 'PAGE_DEPARTED', 'TAB_HIDDEN'].includes(message.type)) return handleContent(message, sender);
    throw new Error('Only the extension can change settings.');
  }
  switch (message.type) {
    case 'GET_SCHEDULES': return { ok: true, schedules: scheduler.list() };
    case 'ADD_SCHEDULE': return { ok: true, schedules: await scheduler.add(message) };
    case 'CANCEL_SCHEDULE': return { ok: true, schedules: await scheduler.cancel(message.id) };
    case 'REMOVE_SCHEDULE': return { ok: true, schedules: await scheduler.remove(message.id) };
    case 'GET_STATE': return { ok: true, state: stateFor(message.tabId), settings, credentials: await credentials.status() };
    case 'CHECK_BRIDGE':
    case 'CHECK_CONNECTION': return { ok: true, health: await connectionHealth() };
    case 'SAVE_API_KEY':
    case 'CLEAR_API_KEY': {
      credentialChanges++;
      // Serialize the whole transition, including asynchronous tab cleanup.
      // Otherwise a slower earlier Save could run after a subsequent Forget.
      const mutation = credentialMutation.catch(() => undefined).then(async () => {
        await pauseAll('API key settings changed. Press Start to continue.');
        // Discard answers associated with previous credentials, but preserve
        // consumed ledger claims to avoid repeating uncertain submissions.
        for (const runtime of sessions.values()) runtime.answerCache = {};
        await persist();
        if (message.type === 'SAVE_API_KEY') await credentials.save(message.provider, message.apiKey, message.remember, message.consent);
        else await credentials.clear(message.provider);
      });
      credentialMutation = mutation;
      try {
        await mutation;
        return { ok: true, credentials: await credentials.status() };
      } finally { credentialChanges--; }
    }
    case 'SAVE_SETTINGS': {
      const next = normalizeSettings(message.settings);
      if (activeRuntimeCount() || scheduler.starting) await pauseAll('Settings changed. Press Start to apply them.');
      settings = next;
      for (const runtime of sessions.values()) runtime.state.mode = settings.mode;
      await chrome.storage.local.set({ settings });
      await persist();
      return { ok: true, state: stateFor(message.tabId), settings };
    }
    case 'START': await start(message.tabId); break;
    case 'PAUSE': {
      const runtime = runtimeFor(message.tabId ?? lastTabId);
      if (!runtime) throw new Error('There is no session on this tab to pause.');
      await pause(runtime); break;
    }
    case 'APPROVE': {
      const runtime = runtimeFor(message.tabId ?? lastTabId);
      if (!runtime) throw new Error('There is no session on this tab to approve.');
      if (message.answer !== undefined) {
        const pending = runtime.state.pending;
        if (!pending || runtime.state.phase !== 'suggestion' || pending.answer.needsReview
          || message.fingerprint !== pending.fingerprint || message.occurrence !== pending.occurrence) throw new Error('The suggestion changed. Review the current answer.');
        const issue = validateAnswer(pending.question, message.answer);
        if (issue) throw new Error(issue);
        runtime.state.pending = { ...pending, answer: message.answer };
      }
      await applyPending(runtime); break;
    }
    case 'SKIP': {
      const runtime = runtimeFor(message.tabId ?? lastTabId);
      if (!runtime) throw new Error('There is no session on this tab to skip.');
      delete runtime.answerCache[runtime.pendingKey];
      await update(runtime, 'waiting', 'Suggestion skipped. Waiting for the next question.', { pending: null }); break;
    }
    default: throw new Error('Unknown extension command.');
  }
  return { ok: true, state: stateFor(message.tabId), settings };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  void handle(message, sender).then(reply).catch(error => reply({ ok: false, error: error instanceof Error ? error.message : 'Extension request failed.' }));
  return true;
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name.startsWith(SCHEDULE_ALARM_PREFIX)) void initialized.then(() => scheduler.tick()).catch(() => undefined);
});
chrome.runtime.onStartup.addListener(() => { void initialized.then(() => scheduler.tick()).catch(() => undefined); });
chrome.tabs.onRemoved.addListener(tabId => { void initialized.then(async () => {
  void scheduler.removed(tabId);
  const runtime = runtimeFor(tabId);
  if (runtime && (runtime.state.running || runtime.starting)) await pause(runtime, 'The monitored tab was closed.');
  sessions.delete(tabId);
  if (lastTabId === tabId) lastTabId = [...sessions.keys()].at(-1) ?? null;
  await persist();
}); });
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'loading' || change.discarded) void initialized.then(() => {
    const runtime = runtimeFor(tabId);
    if (runtime && (runtime.state.running || runtime.starting)) return pause(runtime, 'The page navigated or was unloaded. Press Start on the new question page.');
  });
});
chrome.tabs.onActivated.addListener(info => {
  void initialized.then(async () => {
    for (const runtime of sessions.values()) {
      const tabId = runtime.state.tabId;
      if (!runtime.state.running || backgroundEnabled(runtime) || tabId === null || info.tabId === tabId) continue;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.windowId === info.windowId) await pause(runtime, 'The monitored tab became inactive. Return to it and press Start.');
    }
  });
});
chrome.debugger.onDetach.addListener(source => {
  if (source.tabId !== undefined && backgroundTab.handleDetach(source.tabId)) {
    // pause invalidates pending work synchronously, before any cleanup awaits.
    const runtime = runtimeFor(source.tabId);
    if (runtime) void pause(runtime, 'The background connection was closed. Close DevTools if needed, then press Start to reconnect.');
  }
});
