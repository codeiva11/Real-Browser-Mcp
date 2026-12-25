import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { state, requireBrowser, notifyProgress, getHeadlessFromEnv, resolveWaitUntil, detachNetworkRecorderListeners } from './state';
import { maybeAutosaveSession } from './advanced';
import { getEnvBool } from '../../shared/env-utils';
import { assertSafeUrl } from '../../shared/url-utils';
import type { BrowserInitParams, NavigateParams, WaitParams, WaitUntilState, FingerprintConfig } from '../../types';
import { getPatchrightChromiumVersion, derivePlatformVersion, deriveArchitecture } from '../../shared/lib-core';

/** Realistic desktop fingerprint presets for rotation (coherent viewport+timezone+locale per OS).
 * The UA is NOT stored here: it is built at runtime from the real Chromium version
 * (a hard-coded Chrome 130/131 UA would mismatch the client-hints brands of the
 * actual browser). A preset only ever claims the OS the browser really runs on —
 * claiming another OS (with its fonts/GPU) is exactly what fingerprint checkers
 * flag as masking. */
const FINGERPRINT_PRESETS: FingerprintConfig[] = [
  {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 },
    timezoneId: 'America/New_York',
    locale: 'en-US',
  },
  {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1440, height: 900 },
    timezoneId: 'America/Los_Angeles',
    locale: 'en-US',
  },
  {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    viewport: { width: 1366, height: 768 },
    timezoneId: 'Europe/London',
    locale: 'en-GB',
  },
  {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 },
    timezoneId: 'Europe/Berlin',
    locale: 'de-DE',
  },
  {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    viewport: { width: 1512, height: 982 },
    timezoneId: 'Asia/Tokyo',
    locale: 'ja-JP',
  },
  {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1536, height: 864 },
    timezoneId: 'Asia/Kolkata',
    locale: 'en-IN',
  },
];

function pickRandomFingerprint(): FingerprintConfig {
  // Only presets for the OS this browser actually runs on. A profile claiming
  // another OS (different fonts/GPU) is flagged as masking.
  const runtimeOS = os.platform() === 'darwin' ? 'Macintosh' : os.platform() === 'win32' ? 'Windows NT' : 'X11; Linux';
  // userAgent is optional in FingerprintConfig: narrow to presets that have one.
  const withUA = FINGERPRINT_PRESETS.filter((pr): pr is FingerprintConfig & { userAgent: string } => typeof pr.userAgent === 'string');
  const matching = withUA.filter(pr => pr.userAgent.includes(runtimeOS));
  const pool = matching.length > 0 ? matching : withUA;
  const base = pool[Math.floor(Math.random() * pool.length)];
  // Rebuild the UA from the REAL Chromium version + real arch: a stored
  // Chrome 130/131 UA would mismatch the client-hints brands (real 156+),
  // and 'x86_64' would be a lie on arm64.
  const realVersion = getPatchrightChromiumVersion();
  let userAgent = base.userAgent;
  if (realVersion) userAgent = userAgent.replace(/Chrome\/[\d.]+/, `Chrome/${realVersion}`);
  if (os.arch() === 'arm64' || os.arch() === 'arm') {
    userAgent = userAgent.replace('Linux x86_64', 'Linux aarch64').replace('Win64; x64', 'Win64; ARM64');
  }
  return { ...base, userAgent };
}

/**
 * Chromium reports a failed navigation by landing on an internal error
 * page (chrome-error://chromewebdata/) instead of the requested URL.
 * That is a failure, never a success: treating it as "recovered" made
 * navigate return success:true for pages that never loaded, e.g. when a
 * proxy/firewall reset the connection (ERR_CONNECTION_RESET).
 */
function isBrowserErrorUrl(url: string): boolean {
  return url.startsWith('chrome-error://') || url.startsWith('chrome://error');
}

export const browserHandlers = {
  async browser_init(params: BrowserInitParams = {}) {
    notifyProgress('browser_init', 'started', 'Initializing browser...');

    // Self-healing: if a previous browser session exists but is dead/stale
    // (page crashed or was closed externally), tear it down before starting a
    // fresh one. Without this, the old instance kept every following tool call
    // hanging until the MCP client gave up with "-32001 Request timed out".
    try {
      const stalePage = state.pageInstance as any;
      const staleBrowser = state.browserInstance as any;
      const pageClosed = stalePage ? (typeof stalePage.isClosed === 'function' && stalePage.isClosed()) : true;
      const browserConnected = staleBrowser ? (typeof staleBrowser.isConnected === 'function' && staleBrowser.isConnected()) : false;
      if ((state.browserInstance || state.pageInstance) && (pageClosed || !browserConnected)) {
        notifyProgress('browser_init', 'progress', 'Stale browser session detected, cleaning up...');
        try {
          if (typeof staleBrowser?.close === 'function') {
            await Promise.race([
              staleBrowser.close(),
              new Promise(r => setTimeout(r, 8000)),
            ]);
          }
        } catch (e) {
          try {
            if (typeof staleBrowser?.process === 'function') staleBrowser.process()?.kill('SIGKILL');
          } catch { /* ignore */ }
        }
        state.browserInstance = null;
        state.pageInstance = null;
        state.blockerInstance = null;
        state.setupPageFn = null;
      }
    } catch (e) {
      notifyProgress('browser_init', 'progress', `Stale cleanup check failed (${(e as Error)?.message || e}), continuing...`);
    }

    const { connect } = require('../../../lib/cjs/index.js') as { connect: Function };

    const envHeadless = getHeadlessFromEnv();
    const headless = params.headless !== undefined ? params.headless : envHeadless;

    const {
      proxy = {} as Record<string, unknown>,
      contextOptions = {} as Record<string, unknown>,
      enableBlocker = getEnvBool('ENABLE_BLOCKER', true),
      recordVideo = false,
      aiHealing = getEnvBool('AI_HEALING', true),  // stored for use by click/type handlers
    } = params;
    // widgetAssist is the schema name; `turnstile` remains a deprecated alias
    // for backward compatibility (env TURNSTILE still works).
    const widgetAssist =
      (params as any).widgetAssist !== undefined
        ? (params as any).widgetAssist
        : (params as any).turnstile !== undefined
          ? (params as any).turnstile
          : getEnvBool('TURNSTILE', false);

    notifyProgress('browser_init', 'progress', `Mode: ${headless ? 'Headless' : 'GUI (Visible)'}`, { headless });

    const mergedContextOptions: Record<string, unknown> = contextOptions;

    // Downloads are canceled by default in Playwright unless the context opts
    // in. Default to true so download_manager works out of the box; explicit
    // contextOptions.acceptDownloads=false still wins.
    if (mergedContextOptions['acceptDownloads'] === undefined) {
      mergedContextOptions['acceptDownloads'] = true;
    }

    // Fingerprint profile: 'random' picks a coherent realistic profile for
    // the OS this browser runs on, an object applies a custom one. Explicit
    // contextOptions win on conflict. A 'random' preset's timezone/locale are
    // guesses — the live egress IP's geo decides them (lib-core), so they are
    // NOT merged here; an explicit object preset is the user's own choice
    // and IS merged. NOTE: lib-core applies its own UA via CDP after context
    // creation, so a custom userAgent is re-applied via CDP below (stored
    // for that step).
    const fingerprint = (params as any).fingerprint;
    let fingerprintUA: string | null = null;
    if (fingerprint) {
      const profile = fingerprint === 'random' ? pickRandomFingerprint() : fingerprint;
      if (profile && typeof profile === 'object') {
        for (const [k, v] of Object.entries(profile)) {
          if (k === 'userAgent') continue; // applied via CDP below
          // 'random' preset timezone/locale are guesses, not a choice: the
          // live IP geo sets them (lib-core). An explicit object preset is
          // the user's own choice and wins.
          if (fingerprint === 'random' && (k === 'timezoneId' || k === 'locale' || k === 'geolocation')) continue;
          if (mergedContextOptions[k] === undefined && v !== undefined) {
            mergedContextOptions[k] = v;
          }
        }
        if (typeof (profile as any).userAgent === 'string') {
          fingerprintUA = (profile as any).userAgent;
        }
        notifyProgress('browser_init', 'progress',
          `Fingerprint applied: ${fingerprintUA ? 'custom UA' : 'default UA'}, ` +
          `${(profile as any).locale || 'default locale'}, ${(profile as any).timezoneId || 'default timezone'}`);
      }
    }

    // Videos go to the OS temp dir (or REAL_BROWSER_VIDEO_DIR) so they never
    // depend on the server's CWD. Creating ./videos relative to dist/ broke
    // on npx/global installs and left orphaned files in the project tree.
    const videosDir = process.env.REAL_BROWSER_VIDEO_DIR
      ? path.resolve(process.env.REAL_BROWSER_VIDEO_DIR)
      : path.join(os.tmpdir(), 'real-browser-mcp', 'videos');
    try {
      fs.mkdirSync(videosDir, { recursive: true });
    } catch { /* ignore — context creation will fail loudly if unwritable */ }

    const result = await connect({
      headless,
      proxy,
      contextOptions: recordVideo ? { ...mergedContextOptions, recordVideo: { dir: videosDir } } : mergedContextOptions,
      turnstile: widgetAssist,
      enableBlocker,
    });

    if (recordVideo) {
      notifyProgress('browser_init', 'progress', `Recording videos to: ${videosDir}`);
      try {
        ((result.page as any).context())._realBrowserRecording = true;
      } catch { /* ignore */ }
    }

    state.browserInstance = result.browser;
    state.pageInstance = result.page;
    state.blockerInstance = result.blocker;
    state.setupPageFn = result.setupPage;
    state.aiHealingEnabled = aiHealing; // stored for click/type handlers

    // Re-apply fingerprint UA via CDP with FULL client-hints metadata
    // (lib-core's own UA override runs first). Sending only the UA string
    // leaves the brands at the real version while the UA claims another —
    // a version mismatch fingerprint checkers flag.
    if (fingerprintUA && state.pageInstance) {
      try {
        const client: any = await (state.pageInstance as any).context().newCDPSession(state.pageInstance);
        const versionMatch = fingerprintUA.match(/Chrome\/([\d.]+)/);
        const chromeVersion = versionMatch ? versionMatch[1] : getPatchrightChromiumVersion();
        const majorVersion = parseInt(chromeVersion.split('.')[0], 10) || 0;
        const platformName = fingerprintUA.includes('Macintosh') ? 'macOS' : fingerprintUA.includes('Windows') ? 'Windows' : 'Linux';
        const { architecture, bitness } = deriveArchitecture();
        const greaseBrand = ['Not/A)Brand', 'Not A;Brand', 'Not?A_Brand'][majorVersion % 3];
        const userAgentMetadata = {
          brands: [
            { brand: 'Google Chrome', version: String(majorVersion) },
            { brand: 'Chromium', version: String(majorVersion) },
            { brand: greaseBrand, version: '24' },
          ],
          fullVersionList: [
            { brand: 'Google Chrome', version: chromeVersion },
            { brand: 'Chromium', version: chromeVersion },
            { brand: greaseBrand, version: '24.0.0.0' },
          ],
          fullVersion: chromeVersion,
          mobile: false,
          platform: platformName,
          platformVersion: derivePlatformVersion(platformName),
          architecture,
          model: '',
          bitness,
          wow64: false,
        };
        await client.send('Emulation.setUserAgentOverride', { userAgent: fingerprintUA, userAgentMetadata });
        notifyProgress('browser_init', 'progress', 'Custom User-Agent applied via CDP');
      } catch { /* UA override is best-effort */ }
    }

    // spoofFingerprint is deprecated and ignored (see the init-script note
    // below): the browser reports its true hardware values. Only WebRTC leak
    // protection remains as an init-script hardening.
    const { blockWebRTCLeaks = true } = params;

    // Hook auto-switch for popup / target="_blank" new tabs
    try {
      const context = state.pageInstance?.context();
      if (context && !(context as any)._multiTabManaged) {
        (context as any)._multiTabManaged = true;
        context.on('page', async (newPage: any) => {
          notifyProgress('navigate', 'progress', `New tab opened: ${newPage.url() || 'about:blank'}`);
          state.pageInstance = newPage;
          try {
            if (state.setupPageFn) await state.setupPageFn(newPage);
          } catch { /* ignore */ }
        });
      }
    } catch { /* ignore */ }

    if (state.pageInstance) {
      if (!(state.pageInstance as any)._realBrowserDialogBound) {
        (state.pageInstance as any)._realBrowserDialogBound = true;
      // Safety-first dialog policy:
      //   - alert()     → auto-dismissed (informational, non-destructive)
      //   - prompt()    → cancelled (return null)
      //   - confirm()   → DISMISSED by default (i.e. "Cancel") so destructive
      //     confirmations ("Delete everything?") are never auto-confirmed.
      //   - beforeunload → accepted (lets navigation proceed)
      // Redirect/external-navigation confirms are always dismissed.
      state.pageInstance.on('dialog', async (dialog: any) => {
        const dialogType = dialog.type();
        const msg = dialog.message().toLowerCase();

        notifyProgress('browser_init', 'progress',
          `🔔 Handling dialog: ${dialogType} - ${dialog.message().substring(0, 100)}...`);

        try {
          const isNavigationConfirm =
            msg.includes('redirect') || msg.includes('external') || msg.includes('leaving');
          if (dialogType === 'alert') {
            await dialog.dismiss();
          } else if (dialogType === 'beforeunload') {
            await dialog.accept();
          } else if (isNavigationConfirm) {
            console.error('🚫 Blocking redirect dialog (Dismiss)');
            await dialog.dismiss();
          } else {
            // confirm/prompt: cancel by default — never auto-confirm
            await dialog.dismiss();
          }
        } catch (e) {
          // Ignore errors (dialog might be closed by injected script)
        }
      });

      await state.pageInstance.addInitScript(() => {
        (window as any).originalConfirm = window.confirm;
        (window as any).originalAlert = window.alert;
        (window as any).originalPrompt = window.prompt;

        (window as any).confirm = (_msg?: string) => {
          // Never auto-confirm destructive actions; cancel by default.
          return false;
        };

        (window as any).alert = (_msg?: string) => {
          return undefined;
        };

        (window as any).prompt = (_msg?: string, _default?: string) => {
          return null;
        };
      });

      // Anti-detection: WebRTC leak protection ONLY. The browser reports its
      // TRUE hardware values (WebGL vendor/renderer, hardwareConcurrency,
      // deviceMemory, AudioContext). Faking a different device — e.g. a
      // Windows NVIDIA RTX 4070 GPU on a Linux host — is itself detectable
      // as masking, and no single hard-coded profile can be coherent on
      // every OS/arch. Coherence comes from truth + IP-timezone alignment
      // (lib-core), not from spoofing. (spoofFingerprint is deprecated and
      // ignored; the init script it used to drive is removed.)
      if (blockWebRTCLeaks) {
        await state.pageInstance.addInitScript(() => {
          try {
            // WebRTC leak protection: sanitize local IP address leak in ICE candidates
            if (window.RTCPeerConnection) {
              const origCreateOffer = RTCPeerConnection.prototype.createOffer;
              RTCPeerConnection.prototype.createOffer = function (...args: any[]) {
                return origCreateOffer.apply(this, args as any).then((offer: any) => {
                  if (offer && offer.sdp) {
                    // Strip private IPv4 patterns from SDP
                    offer.sdp = offer.sdp.replace(/(\d{1,3}\.){3}\d{1,3}/g, (ip: string) => {
                      if (ip.startsWith('10.') || ip.startsWith('192.168.') || /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip)) {
                        return '0.0.0.0';
                      }
                      return ip;
                    });
                  }
                  return offer;
                });
              };
            }
          } catch { /* ignore */ }
        });
      }
      }
    }

    const pid = (typeof (state.browserInstance as any).process === 'function') ? (state.browserInstance as any).process()?.pid : null;

    // Core: always-on console capture (CDP-based; page.on('console') does not
    // fire in headless shell). Logs feed deep_analysis.
    if (state.pageInstance) {
      try {
        const { startConsoleCapture } = await import('./advanced');
        await startConsoleCapture(state.pageInstance);
      } catch { /* console capture is best-effort */ }
    }

    notifyProgress('browser_init', 'completed', `Browser started (PID: ${pid})`, {
      headless,
      pid,
      blockerEnabled: enableBlocker,
      aiHealingEnabled: aiHealing,
    });

    return {
      success: true,
      message: `Browser initialized in ${headless ? 'headless' : 'GUI'} mode`,
      pid,
      headless,
      blockerEnabled: enableBlocker,
      aiHealingEnabled: aiHealing,
    };
  },

  async navigate(params: NavigateParams) {
    const { page } = requireBrowser();
    const { tabAction = 'navigate', tabIndex } = params;

    // Multi-Tab & Window Management
    if (tabAction && tabAction !== 'navigate') {
      const contexts = state.browserInstance?.contexts() || [];
      const allPages = contexts.flatMap(c => c.pages());

      if (tabAction === 'list') {
        const tabs = await Promise.all(allPages.map(async (p, idx) => {
          let tabTitle = 'Unknown';
          try { tabTitle = await p.title(); } catch { /* ignore */ }
          return {
            index: idx,
            url: p.url(),
            title: tabTitle,
            active: p === state.pageInstance,
            isClosed: p.isClosed()
          };
        }));
        notifyProgress('navigate', 'completed', `Listed ${tabs.length} tabs`);
        return { success: true, count: tabs.length, tabs };
      }

      if (tabAction === 'switch') {
        if (tabIndex === undefined || tabIndex < 0 || tabIndex >= allPages.length) {
          throw new Error(`Invalid tabIndex: ${tabIndex}. Available tabs: 0 to ${allPages.length - 1}`);
        }
        const targetTab = allPages[tabIndex];
        await targetTab.bringToFront();
        state.pageInstance = targetTab;
        const title = await targetTab.title().catch(() => 'Unknown');
        notifyProgress('navigate', 'completed', `Switched to tab [${tabIndex}]: ${title}`);
        return { success: true, activeTabIndex: tabIndex, url: targetTab.url(), title };
      }

      if (tabAction === 'new') {
        // Determine whether video recording is active in the existing context so
        // the new tab inherits the same recording setup (recordVideo is per-context
        // in Playwright; new pages in the SAME context are recorded automatically,
        // but a freshly created context would not be).
        const targetContext = contexts[0] || await (state.browserInstance as any).newContext();
        const newTab = await targetContext.newPage();
        state.pageInstance = newTab;
        if (state.setupPageFn) {
          try { await state.setupPageFn(newTab); } catch { /* ignore */ }
        }
        notifyProgress('navigate', 'progress', 'Created new tab');
        if (params.url) {
          // If url provided, navigate to it
          await newTab.goto(params.url, { waitUntil: 'domcontentloaded' }).catch(() => {});
        }
        const title = await newTab.title().catch(() => 'New Tab');
        const newTabUrl = newTab.url();
        const navigationFailed = !!params.url && isBrowserErrorUrl(newTabUrl);
        notifyProgress('navigate', navigationFailed ? 'error' : 'completed',
          navigationFailed ? `New tab navigation failed: ${params.url}` : `New tab opened: ${title}`);
        return {
          success: !navigationFailed,
          url: newTabUrl,
          title,
          totalTabs: allPages.length + 1,
          videoRecording: (targetContext as any)._realBrowserRecording === true,
          ...(navigationFailed ? { error: `Navigation to ${params.url} failed: browser error page. Check network/proxy settings.` } : {}),
        };
      }

      if (tabAction === 'close') {
        const targetTab = (tabIndex !== undefined && tabIndex >= 0 && tabIndex < allPages.length)
          ? allPages[tabIndex]
          : state.pageInstance;
        if (targetTab) {
          await targetTab.close();
          const remainingPages = contexts.flatMap(c => c.pages()).filter(p => !p.isClosed());
          if (remainingPages.length > 0) {
            state.pageInstance = remainingPages[0];
            await state.pageInstance.bringToFront().catch(() => {});
          } else {
            state.pageInstance = null;
          }
          notifyProgress('navigate', 'completed', 'Closed tab');
          return { success: true, closed: true, remainingTabs: remainingPages.length };
        }
      }
    }

    let { url = '', waitUntil = 'networkidle' as WaitUntilState, timeout = 30000, retries = 3, smartWait = true } = params;
    if (!url) {
      throw new Error('url parameter is required for navigation');
    }
    // P1a defense-in-depth clamps: the schema validator already rejects
    // values beyond these ceilings; clamping here guards internal/direct
    // callers so one navigation can never outlive the caller's budget.
    timeout = Math.min(Math.max(Number(timeout) || 30000, 0), 60000);
    retries = Math.min(Math.max(Math.floor(Number(retries) || 0), 0), 3);
    waitUntil = resolveWaitUntil(waitUntil) as WaitUntilState;

    const checkedUrl = await assertSafeUrl(url, 'navigate');
    if (checkedUrl.valid) url = checkedUrl.url;

    notifyProgress('navigate', 'started', `Navigating to: ${url}`);

    if (state.setupPageFn) {
      try {
        await state.setupPageFn(page);
        notifyProgress('navigate', 'progress', 'CDP early injection setup complete');
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        notifyProgress('navigate', 'progress', `CDP early injection failed: ${msg}`);
      }
    }

    let lastError: unknown = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        if (attempt > 0) {
          notifyProgress('navigate', 'progress', `Retry attempt ${attempt}...`);
          await new Promise(r => setTimeout(r, 1000));
        }

        await page.goto(url, { waitUntil, timeout });

        if (smartWait) {
          try {
            await page.waitForFunction(() => {
              const body = document.body;
              if (!body) return false;
              const text = body.innerText || '';
              return text.length > 50 && !body.querySelector('.loading, .spinner, [class*="loading"]');
            }, { timeout: 5000 });
          } catch {
            // Smart wait timeout — page may still be loading, continue
          }
        }

        await new Promise(r => setTimeout(r, 500));

        // page.goto can resolve while Chromium sits on its internal error
        // page (connection reset, proxy failure, DNS failure...). Surface
        // that as a navigation error so the retry loop — and ultimately
        // the caller — sees the real failure instead of success:true.
        if (isBrowserErrorUrl(page.url())) {
          const bodyText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
          const netError = bodyText.match(/ERR_[A-Z_]+/)?.[0];
          throw new Error(
            `Navigation to ${url} failed: browser error page` +
            (netError ? ` (${netError})` : '') +
            '. Check network/proxy settings (HTTPS_PROXY is honoured when no explicit proxy is given).'
          );
        }

        let title = '';
        try {
          title = await page.title();
        } catch (e) {
          title = 'Loading...';
        }

        notifyProgress('navigate', 'completed', `Loaded: ${title}`, { url: page.url(), title });

        // Core: Cloudflare challenge auto-bypass. When waitForChallenge is
        // set, poll until the "Just a moment" challenge clears (auto-solves
        // in a real browser, typically 10-30s) and report clearance cookies.
        let challenge: any = undefined;
        if ((params as any).waitForChallenge) {
          try {
            const { waitForChallengeToClear } = await import('./advanced');
            challenge = await waitForChallengeToClear(
              page,
              Math.min((params as any).challengeTimeout || 90000, 90000), // P1a clamp
              (params as any).challengePollInterval || 2000
            );
            title = challenge.title || title;
            notifyProgress('navigate', 'completed',
              challenge.solved ? `Challenge solved in ${challenge.elapsedMs}ms` : 'Challenge NOT solved within timeout');
          } catch { /* best-effort */ }
        }

        // Session autosave hook (no-op unless autosave is on)
        await maybeAutosaveSession();

        return { success: true, url: page.url(), title, ...(challenge ? { challenge } : {}) };
      } catch (error: unknown) {
        lastError = error;
        const errMsg = error instanceof Error ? error.message : String(error);

        if (errMsg.includes('Execution context was destroyed') ||
          errMsg.includes('Execution context of the page was destroyed') ||
          errMsg.includes('Target closed') ||
          errMsg.includes('navigating')) {

          notifyProgress('navigate', 'progress', `Navigation interrupted (${errMsg.substring(0, 50)}...), waiting for page...`);

          try {
            await page.waitForNavigation({ timeout: 5000, waitUntil: 'domcontentloaded' as const }).catch(() => {});
          } catch (e) {
            // Ignore timeout
          }

          try {
            const currentUrl = page.url();
            if (currentUrl && currentUrl !== 'about:blank' && !isBrowserErrorUrl(currentUrl)) {
              const title = await page.title().catch(() => 'Unknown');
              notifyProgress('navigate', 'completed', `Loaded after recovery: ${title}`, { url: currentUrl, title });
              return { success: true, url: currentUrl, title, recovered: true };
            }
          } catch (e) {
            // Continue to retry
          }
        }

        // Every other failure (net::ERR_*, DNS, timeout, connection refused,
        // aborted, 5xx…) is retryable: log it and let the retry loop continue.
        // Only after ALL attempts are exhausted do we throw (below the loop).
        if (attempt < retries) {
          notifyProgress('navigate', 'progress', `Attempt ${attempt + 1}/${retries + 1} failed: ${errMsg.substring(0, 120)} — retrying...`);
        }
      }
    }

    const lastErrMsg = lastError instanceof Error ? lastError.message : String(lastError);
    notifyProgress('navigate', 'error', `Navigation failed after ${retries + 1} attempts: ${lastErrMsg}`);
    throw lastError || new Error('Navigation failed');
  },

  async wait(params: WaitParams) {
    const { page } = requireBrowser();
    const { type = 'timeout', value, timeout = 30000 } = params;

    // P1a clamps: `value` arrives as a string for type:'timeout' and bypasses
    // the numeric schema ceiling, so clamp the parsed sleep here too. A wait
    // must never sleep past the caller's request budget.
    const clampedTimeout = Math.min(Math.max(Number(timeout) || 30000, 0), 60000);
    const sleepMs = Math.min(Math.max(parseInt(value || '1000') || 1000, 0), 60000);

    notifyProgress('wait', 'started', `Waiting for ${type}: ${value}`);

    switch (type) {
      case 'selector':
        await page.waitForSelector(value!, { timeout: clampedTimeout });
        break;
      case 'navigation':
        await page.waitForNavigation({ timeout: clampedTimeout });
        break;
      case 'networkidle':
        await page.waitForLoadState('networkidle', { timeout: clampedTimeout });
        break;
      case 'timeout':
      default:
        await new Promise(r => setTimeout(r, sleepMs));
    }

    notifyProgress('wait', 'completed', `Wait completed: ${type}`, { type, value });

    return { success: true, type, value };
  },

  async browser_close(params: Record<string, unknown> = {}) {
    const { force = false } = params as { force?: boolean };

    notifyProgress('browser_close', 'started', 'Closing browser...');

    // Detach network recorder listeners and stop recording before closing
    try {
      detachNetworkRecorderListeners();
    } catch { /* ignore */ }
    state.isRecordingNetwork = false;

    if (state.browserInstance) {
      try {
        // Explicitly close all active contexts to prevent orphaned background pages
        if (typeof (state.browserInstance as any).contexts === 'function') {
          const contexts = (state.browserInstance as any).contexts();
          for (const ctx of contexts) {
            try { await ctx.close(); } catch { /* ignore */ }
          }
        }
        await state.browserInstance.close();
        notifyProgress('browser_close', 'progress', 'Browser closed gracefully');
      } catch (e) {
        if (force) {
          if (typeof (state.browserInstance as any).process === 'function') {
            (state.browserInstance as any).process()?.kill('SIGKILL');
          }
          notifyProgress('browser_close', 'progress', 'Browser force killed');
        }
      }
      state.browserInstance = null;
      state.pageInstance = null;
      state.blockerInstance = null;
      state.setupPageFn = null;
    }

    // Reset memory state
    state.networkRecords = [];
    state.networkRecorderBoundPage = null;
    state.networkRecorderListeners = null;
    state.activeAnnotations = undefined;

    notifyProgress('browser_close', 'completed', 'Browser closed');

    return { success: true, message: 'Browser closed' };
  }
};
