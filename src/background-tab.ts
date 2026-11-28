/** Owns debugger connections for explicitly started background sessions.
 * Each connection is scoped to one tab and never changes tab activation/window state. */
type Protection = { tabId: number; autoDiscardable: boolean };
const STORAGE_KEY = 'backgroundTabs';
const LEGACY_STORAGE_KEY = 'backgroundTab';

function bounded<T>(promise: Promise<T>, timeout: number, detail: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(detail)), timeout);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export class BackgroundTab {
  private protections = new Map<number, Protection>();
  private connected = new Set<number>();
  private transition: Promise<void> = Promise.resolve();

  private queue(task: () => Promise<void>): Promise<void> {
    const next = this.transition.catch(() => undefined).then(task);
    this.transition = next;
    return next;
  }

  private async save(): Promise<void> {
    await chrome.storage.session.set({ [STORAGE_KEY]: [...this.protections.values()] });
    await chrome.storage.session.remove(LEGACY_STORAGE_KEY);
  }

  owns(tabId: number): boolean { return this.connected.has(tabId) && this.protections.has(tabId); }

  handleDetach(tabId: number): boolean {
    if (!this.owns(tabId)) return false;
    this.connected.delete(tabId);
    return true;
  }

  async recover(): Promise<void> {
    return this.queue(async () => {
      const saved = await chrome.storage.session.get([STORAGE_KEY, LEGACY_STORAGE_KEY]);
      const stored = Array.isArray(saved[STORAGE_KEY]) ? saved[STORAGE_KEY] as Protection[]
        : saved[LEGACY_STORAGE_KEY] && Number.isInteger(saved[LEGACY_STORAGE_KEY].tabId)
          ? [saved[LEGACY_STORAGE_KEY] as Protection] : [];
      this.protections.clear();
      this.connected.clear();
      for (const protection of stored) {
        if (Number.isInteger(protection?.tabId) && typeof protection.autoDiscardable === 'boolean') {
          this.protections.set(protection.tabId, protection);
          // The old service worker may still have owned these attachments.
          this.connected.add(protection.tabId);
        }
      }
      for (const tabId of [...this.protections.keys()]) await this.cleanup(tabId);
      await this.save();
    });
  }

  acquire(tabId: number, assertActive: () => void): Promise<void> {
    return this.queue(async () => {
      assertActive();
      await this.cleanup(tabId);
      assertActive();
      if (!chrome.debugger || !await chrome.permissions.contains({ permissions: ['debugger'] })) {
        throw new Error('Background mode needs the updated extension debugger permission. Reload the extension in Edge.');
      }
      assertActive();
      const tab = await chrome.tabs.get(tabId);
      assertActive();
      this.protections.set(tabId, { tabId, autoDiscardable: tab.autoDiscardable });
      try {
        await this.save();
        assertActive();
        await chrome.tabs.update(tabId, { autoDiscardable: false });
        assertActive();
        try { await chrome.debugger.attach({ tabId }, '1.3'); }
        catch { throw new Error('Could not connect background mode. Close DevTools or another debugger on this tab, then press Start.'); }
        this.connected.add(tabId);
        assertActive();
        await bounded(chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }),
          5000, 'The background tab did not become ready. Monitoring stopped.');
        assertActive();
      } catch (error) {
        await this.cleanup(tabId);
        throw error;
      }
    });
  }

  release(tabId: number): Promise<void> { return this.queue(() => this.cleanup(tabId)); }

  private async cleanup(tabId: number): Promise<void> {
    const saved = this.protections.get(tabId);
    if (!saved) return;
    const wasConnected = this.connected.delete(tabId);
    this.protections.delete(tabId);
    if (wasConnected) await chrome.debugger.detach({ tabId }).catch(() => undefined);
    try {
      await chrome.tabs.update(tabId, { autoDiscardable: saved.autoDiscardable });
    } catch {
      const exists = await chrome.tabs.get(tabId).catch(() => null);
      if (exists) {
        this.protections.set(tabId, saved);
        throw new Error('Could not restore the monitored tab settings. Pause again before starting.');
      }
    }
    await this.save();
  }

  async capture(tabId: number): Promise<string> {
    if (!this.owns(tabId)) throw new Error('The background connection ended. Press Start to reconnect.');
    const original = this.protections.get(tabId);
    const result = await bounded(chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
      format: 'png', fromSurface: true, captureBeyondViewport: false
    }), 10_000, 'Background image capture timed out. Monitoring stopped.') as { data?: unknown } | undefined;
    if (!this.owns(tabId) || original !== this.protections.get(tabId)) throw new Error('The background connection ended during image capture.');
    if (typeof result?.data !== 'string' || !result.data || result.data.length > 40_000_000) throw new Error('The background screenshot was empty or too large.');
    return `data:image/png;base64,${result.data}`;
  }
}
