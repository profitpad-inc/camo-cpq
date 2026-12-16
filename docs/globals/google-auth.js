// globals/google-auth.js
//
// App-agnostic Google Sign-In helpers shared by every app under docs/
// (cpq/, forms/, ...). Classic script (not an ES module), load it with a
// plain <script src="../globals/google-auth.js"></script> before the app's
// own script; it defines window.CamoAuth and nothing else.
//
// There is no client-side secret anywhere in here: the security boundary is
// entirely server-side (n8n verifies the ID token's signature, aud and exp).
// This file only obtains a Google ID token, remembers the last verified one
// for offline continuity, and re-checks it when the page is resumed. Each
// app supplies its own onCredential/check callbacks that actually talk to
// its backend and decide what a 401/403 means.
(function () {
  // From the OAuth 2.0 Client ID (type "Web application") created in the GCP
  // project's "APIs & Services > Credentials" page. Public value, safe to ship
  // client-side, it only identifies which app is requesting sign-in; it is not
  // a secret and does not grant access by itself. See HANDOFF.md for the full
  // GCP setup checklist and what n8n needs to verify on its end.
  // chris.becher@profitpad.com https://console.cloud.google.com/auth/clients?project=camobility
  const GOOGLE_CLIENT_ID = "1062410601074-lkp9bo5oi2s893asvk0saa4bdsq4pshg.apps.googleusercontent.com";

  // Decodes the ID token's payload for display only (name/email shown in the
  // header). This is NOT verification, it's just reading a JWT's own claims
  // client-side; the token's signature is verified server-side by n8n before
  // any data is served.
  function decodeIdTokenPayload(idToken) {
    try {
      const payload = idToken.split(".")[1];
      return JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    } catch {
      return null;
    }
  }

  // A signed-in user's name is a single display string (Google's "name"
  // claim, or e.g. "Local dev" on a dev bypass); backends that want
  // first/last separately get it split on the first space rather than
  // storing both shapes.
  function splitFullName(fullName) {
    const trimmed = (fullName || "").trim();
    if (!trimmed) return { firstName: "", lastName: "" };
    const spaceIndex = trimmed.indexOf(" ");
    if (spaceIndex === -1) return { firstName: trimmed, lastName: "" };
    return {
      firstName: trimmed.slice(0, spaceIndex),
      lastName: trimmed.slice(spaceIndex + 1),
    };
  }

  // While online, returning visitors are recognized by Google's own sign-in
  // session, not by anything this app stores: on boot, google.accounts.id
  // .prompt() attempts a silent sign-in (One Tap / auto-select) using that
  // existing Google session, and if it succeeds we get a fresh ID token
  // without the user clicking anything. If there's no active Google session
  // (or the user dismissed it before), the explicit "Sign in with Google"
  // button renders instead. See renderButton() and initGoogleAuth() below.
  //
  // That path needs a live network round-trip to Google, though, so it can't
  // work offline. The last successfully-verified token is kept in localStorage
  // purely so an offline returning visitor isn't stranded on the sign-in
  // screen: if the app boots offline and finds one, boot() replays it
  // straight into the app's onCredential() without going through Google at
  // all. The app's fetch then fails over the network (there's no connection
  // to n8n either) and the service worker's cache fallback serves the last
  // successful response instead, see service-worker.js. Because that path
  // never actually reaches n8n, it doesn't matter that the replayed token may
  // have since expired; it's only there so the fetch has *a* header to send.
  // Whenever the app is online, this stored value is never trusted on its
  // own, n8n re-verifies it on every request like any fresh token.
  //
  // Every app on this origin shares ONE key, so signing in to the CPQ also
  // signs you in to /forms and vice versa (and signing out of one signs out
  // of both). Both apps use the same GOOGLE_CLIENT_ID, so the same ID token
  // is valid for either backend. Each app passes its old per-app key as
  // `legacyKeys` so a session stored before the keys were merged is picked
  // up once, moved to the shared key, and not lost.
  const SHARED_SESSION_KEY = "camo-google-last-session";

  function createSessionStore(...legacyKeys) {
    function removeLegacy() {
      for (const k of legacyKeys) localStorage.removeItem(k);
    }
    return {
      load() {
        try {
          const raw = localStorage.getItem(SHARED_SESSION_KEY);
          if (raw) return JSON.parse(raw);
          for (const k of legacyKeys) {
            const legacy = localStorage.getItem(k);
            if (!legacy) continue;
            localStorage.setItem(SHARED_SESSION_KEY, legacy);
            removeLegacy();
            return JSON.parse(legacy);
          }
          return null;
        } catch {
          return null;
        }
      },
      store(idToken, email, name) {
        try {
          localStorage.setItem(SHARED_SESSION_KEY, JSON.stringify({ idToken, email, name }));
          removeLegacy();
        } catch {
          // localStorage unavailable (private browsing, quota, etc.); sign-in
          // still works, offline replay just won't be available on this device.
        }
      },
      clear() {
        try {
          localStorage.removeItem(SHARED_SESSION_KEY);
          removeLegacy();
        } catch {
          // ignore
        }
      },
    };
  }

  // True when the token's own `exp` claim has passed (or can't be read).
  // Client-side only, not verification. Apps use it on a stored-session
  // replay that came back 401: an expired token means plain expiry (clear
  // the shared session and reload into a silent re-sign-in), while a token
  // that is still in date means this app's allowlist rejected an account the
  // OTHER app accepted. In that case the shared session is left alone so the
  // other app stays signed in, and this app just shows its sign-in screen.
  function isTokenExpired(idToken) {
    const exp = decodeIdTokenPayload(idToken)?.exp;
    if (!exp) return true;
    return exp * 1000 <= Date.now() + 30 * 1000;
  }

  function gisReady() {
    return !!window.google?.accounts?.id;
  }

  // Set once initGoogleAuth() has run google.accounts.id.initialize().
  let gisInitialized = false;
  // The session watcher registered by watchSession(), see below. While its
  // app is signed in, credentials go to it instead of the app's onCredential.
  let activeWatcher = null;
  // The silent refresh waiting on Google, see requestSilentToken().
  let pendingRefresh = null;

  // Called once the Google Identity Services script (loaded async in the
  // app's index.html) is confirmed ready, see the load/error listeners on that
  // script tag in boot() below, which is what actually invokes this. Always
  // sets Google up to handle an explicit button click; when
  // `attemptSilentSignIn` is true (there was no stored session to replay, see
  // boot below) it also fires a one-tap silent sign-in attempt off Google's
  // own browser session, so a returning visitor whose stored token has
  // expired gets a fresh one without clicking anything, as long as they're
  // still signed into Google in this browser. `auto_select: true` is what
  // makes that silent when exactly one Google session is available; without
  // it, one-tap still shows a small (still clickless-if-ignored, but visible)
  // account chooser instead of firing the callback outright.
  // How long the sign-in button stays hidden behind "Signing you in" while a
  // silent re-sign-in is expected to succeed, measured from prompt(). Google's
  // own failure signal can't be relied on to end the wait: under FedCM the
  // skipped moment is only partly supported, the no-Google-session case isn't
  // documented to produce one, and notifications "can be received up to 1
  // minute after the actual event" (Google's GIS JS reference). This is a
  // chosen value, not a measured one; raise it if re-sign-ins on slow phones
  // flash the button before the spinner takes over.
  const SILENT_SIGN_IN_WAIT_MS = 4000;

  function initGoogleAuth(attemptSilentSignIn, silentWait, onCredential, onLoadError, onReady) {
    if (!gisReady()) {
      // Script didn't load (blocked, offline, etc). There's no local fallback,
      // Google has to do the actual signing in, so just surface it instead of
      // leaving an unexplained empty button container.
      silentWait.end();
      onLoadError("Could not load Google Sign-In. Check your connection and reload.");
      return;
    }
    google.accounts.id.initialize({
      client_id: GOOGLE_CLIENT_ID,
      callback: (response) => {
        // The app's own onCredential takes over the spinner from here.
        silentWait.cancel();
        // "btn" / "btn_confirm" etc. mean the user clicked the Google button.
        const explicit = /^btn/.test(response.select_by || "");
        if (pendingRefresh && !explicit) {
          pendingRefresh.finish(response.credential);
          return;
        }
        // Already signed in: a session refresh, never a fresh sign-in, so
        // the app keeps everything on screen. See watchSession below.
        if (activeWatcher && activeWatcher.isActive()) {
          pendingRefresh?.finish(null);
          activeWatcher.accept(response.credential, explicit);
          return;
        }
        onCredential(response.credential, false);
      },
      auto_select: true,
    });
    gisInitialized = true;
    if (attemptSilentSignIn) {
      silentWait.startTimer();
      google.accounts.id.prompt((notification) => {
        // A "credential_returned" dismissal is success, the callback above
        // handles it; any other dismissal or a skip means show the button.
        if (notification.isDismissedMoment?.()) {
          if (notification.getDismissedReason?.() !== "credential_returned") silentWait.end();
        } else if (notification.isSkippedMoment?.()) {
          silentWait.end();
        }
      });
    }
    onReady();
  }

  // Tracks the "button hidden while silent sign-in runs" wait. Inactive
  // waits make every method a no-op. end() reveals the button (app's
  // onSilentSignIn(false)); cancel() just stops the timer because a credential
  // arrived and the app is already showing its own spinner for that.
  function createSilentWait(active, onSilentSignIn) {
    let pending = active;
    let timer = null;
    function stop() {
      pending = false;
      clearTimeout(timer);
    }
    if (active) onSilentSignIn(true);
    return {
      startTimer() {
        if (pending) timer = setTimeout(() => this.end(), SILENT_SIGN_IN_WAIT_MS);
      },
      end() {
        if (!pending) return;
        stop();
        onSilentSignIn(false);
      },
      cancel() {
        stop();
      },
    };
  }

  // `onCredential(idToken, isStoredSessionReplay)` is the app's own
  // authenticate step. `isStoredSessionReplay` is true only when the token
  // came from the localStorage-cached session (see createSessionStore above),
  // not from Google. A 401 on that path is almost always just the cached
  // token's normal ~1hr expiry, not a genuinely unauthorized account, since
  // an unauthorized account would never have been able to store a session in
  // the first place, so apps should clear the stored session and reload
  // straight into a clean sign-in screen instead of showing an error, and
  // should NOT call disableAutoSelect() for it (that would block the silent
  // one-tap re-sign-in on the very next reload). Only a genuinely-rejected
  // explicit pick (isStoredSessionReplay false) should disableAutoSelect().
  // `onSilentSignIn(waiting)` (optional): called with true when the button
  // should stay hidden behind the app's "Signing you in" spinner because a
  // silent re-sign-in is expected, and false when that wait is over without a
  // credential (show the button). Only used when this visit is a re-sign-in:
  // an expired stored session, or a reload from reloadForReSignIn(). A first
  // visit or a visit after sign-out shows the button straight away, since
  // silent sign-in is unlikely there and hiding it would only slow them down.
  function boot({ sessionStore, onCredential, onLoadError, onReady, onSilentSignIn = () => {} }) {
    const storedSession = sessionStore.load();

    // A stored token past its own `exp` (ID tokens live ~1hr) is certain to
    // come back 401 while online, so replaying it only cost a wasted n8n
    // round-trip plus a full page reload before the silent one-tap below
    // could even start. Online, skip straight to one-tap instead. Offline it
    // is still replayed: nothing reaches n8n then, the service worker serves
    // the last good response, and the token only needs to exist.
    const replay =
      storedSession && (!navigator.onLine || !isTokenExpired(storedSession.idToken));

    if (replay) {
      // Skip Google's own sign-in flow (and its silent-sign-in prompt) entirely
      // on a returning visit: replay the last verified ID token straight into
      // the app's onCredential() instead. While online, that token still gets
      // fully re-verified by n8n on that call; an expired/rejected token just
      // falls back to the explicit Google button, same as a first-time
      // visitor. While offline, there's no reaching n8n either, so the service
      // worker's cache fallback serves the last successful response, see
      // createSessionStore above.
      onCredential(storedSession.idToken, true);
    }

    // Only attempt the silent one-tap sign-in when there's no stored token to
    // replay instead; if the replay above succeeds, one-tap would just be a
    // redundant round-trip, and if it's still in flight, a second concurrent
    // sign-in call would be wasted work at best.
    const attemptSilentSignIn = !replay;
    const expectSilentSuccess =
      attemptSilentSignIn && navigator.onLine && (!!storedSession || wasReSignInReload());
    // Started now, before Google's script has loaded, so the button never
    // flashes while that script downloads; the timeout only starts at prompt().
    const silentWait = createSilentWait(expectSilentSuccess, onSilentSignIn);
    const init = () =>
      initGoogleAuth(attemptSilentSignIn, silentWait, onCredential, onLoadError, onReady);

    // Google Identity Services is still initialized in parallel (not only when
    // there's no stored session) so the explicit "Sign in with Google" button
    // is ready to use immediately if the stored-token replay above fails.
    if (gisReady()) {
      // Already loaded and executed by the time this line runs (e.g. cached,
      // or this synchronous script happened to run after the async one).
      init();
    } else {
      // Deliberately NOT window's `load` event here, that waits for every
      // resource on the page, including the header/favicon images pulled from
      // HubSpot's CDN, which was adding multiple seconds before the sign-in
      // button ever had a chance to appear. Waiting on this one script tag's
      // own load/error event gets the button up as soon as Google's script
      // itself is actually ready, nothing else on the page should hold it back.
      const script = document.getElementById("google-identity-script");
      if (script) {
        script.addEventListener("load", init, { once: true });
        script.addEventListener("error", init, { once: true });
      } else {
        // Shouldn't happen (the tag lives in index.html), but don't hang forever.
        window.addEventListener("load", init);
      }
    }
  }

  // Reloads the page into a clean sign-in after a stored token was rejected.
  // Flagged in sessionStorage so the reloaded page can tell this apart from a
  // visitor pressing refresh: a browser reports both as navigation type
  // "reload", and the CPQ treats a real refresh as "fetch all pricing sheets
  // fresh", which made every automatic re-sign-in skip the pricing cache.
  const AUTH_RELOAD_FLAG = "camo-auth-reload";

  function reloadForReSignIn() {
    try {
      sessionStorage.setItem(AUTH_RELOAD_FLAG, "1");
    } catch {
      // ignore, worst case the next load refetches pricing
    }
    window.location.reload();
  }

  // Read (and cleared) once when this script loads, so every caller on this
  // page load sees the same answer and a later manual refresh doesn't.
  const RE_SIGN_IN_RELOAD = (() => {
    try {
      const was = sessionStorage.getItem(AUTH_RELOAD_FLAG) === "1";
      sessionStorage.removeItem(AUTH_RELOAD_FLAG);
      return was;
    } catch {
      return false;
    }
  })();

  // True when this page load came from reloadForReSignIn().
  function wasReSignInReload() {
    return RE_SIGN_IN_RELOAD;
  }

  // Google Identity Services attaches its button to a live DOM node rather
  // than accepting an HTML string, so it can't be part of an app's HTML
  // template like everything else; apps render a placeholder and call this
  // into it after every re-render.
  function renderButton(containerEl) {
    if (!containerEl || !gisReady()) return;
    window.google.accounts.id.renderButton(containerEl, {
      type: "standard",
      theme: "outline",
      size: "large",
      width: 300,
      // "pill" is the roundest corner option Google's button supports; it's
      // rendered inside a cross-origin iframe, so its CSS isn't ours to
      // override otherwise.
      shape: "pill",
    });
  }

  // Tells Google to stop silently offering this account via one-tap. Only
  // for an explicit sign-out or a genuinely-rejected explicit account pick,
  // never for a plain stored-session expiry (see boot above).
  function disableAutoSelect() {
    window.google?.accounts?.id?.disableAutoSelect();
  }

  // --- keep a signed-in session alive: silent token refresh ---
  // Google ID tokens last about an hour and can't be made to last longer, so
  // instead of letting the app hit a 401 mid-use, watchSession() asks Google
  // for a fresh token shortly before the current one expires, the same
  // auto-select one-tap the boot uses, and swaps it in without a reload.
  //
  // When it runs:
  // - a check every REFRESH_CHECK_MS while the app is signed in, online and
  //   visible; it only does anything once the stored token is within
  //   REFRESH_LEAD_MS of its `exp`. Each token gets ONE silent attempt from
  //   these checks, because a one-tap that can't auto-select shows Google's
  //   account chooser, and asking again every minute would nag the user and
  //   push Google into its prompt cooldown.
  // - whenever the app is resumed (switching back to the tab/window/PWA, or a
  //   back/forward cache restore), since timers in a hidden tab are throttled
  //   or frozen. Switching away and back often resumes the same JS without a
  //   reload, so none of the boot code runs again; the resume also re-runs
  //   the app's `check(idToken)` so a revoked account is still caught while
  //   the page stays open. A resume allows a fresh silent attempt.
  //
  // What happens to a new token:
  // - a silent one for a different Google account than the session's is
  //   ignored, the app never switches users without a click;
  // - it's checked against the app's backend (`check`) first. Rejected means
  //   the account was taken off the allowlist: clear the session and reload
  //   into the sign-in screen, the same as before this existed. Any other
  //   failure (network, 5xx) still keeps the token, it is a valid Google
  //   token and the next real request re-verifies it;
  // - otherwise it's stored in the shared session (so the other app on this
  //   origin and other open tabs pick it up too) and handed to the app's
  //   `onToken(idToken)`, which swaps it in and keeps everything on screen.
  //
  // If the token expires with no fresh one (no Google session left in this
  // browser, auto-select blocked, the user dismissed the chooser), the
  // session is cleared and the app's `onExpired(message?)` shows an inline
  // "sign in again" card with the Google button, keeping the user's work.
  // While the app is signed in, ANY credential Google returns (that card's
  // button, or a late one-tap) comes here rather than to the app's boot-time
  // onCredential, see the callback in initGoogleAuth. An explicit button
  // pick may switch accounts; a rejected explicit pick calls onExpired with
  // the backend's message instead of reloading, so work isn't lost.
  //
  // These are chosen values, not measured ones.
  const REFRESH_LEAD_MS = 5 * 60 * 1000;
  const REFRESH_CHECK_MS = 60 * 1000;
  // How long to wait on Google for the silent token before giving up.
  // Generous because Google's notifications can arrive late (see
  // SILENT_SIGN_IN_WAIT_MS above) and nothing is on hold meanwhile.
  const REFRESH_TIMEOUT_MS = 15 * 1000;

  // True when the token expires within `ms` (or its `exp` can't be read).
  function expiresWithin(idToken, ms) {
    const exp = decodeIdTokenPayload(idToken)?.exp;
    if (!exp) return true;
    return exp * 1000 <= Date.now() + ms;
  }

  // Asks Google for a token without a click. Resolves to the token, or null
  // when Google declines, skips or doesn't answer in time. Only one at a time.
  function requestSilentToken() {
    if (!gisInitialized || !gisReady()) return Promise.resolve(null);
    if (pendingRefresh) return pendingRefresh.promise;
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    const timer = setTimeout(() => finish(null), REFRESH_TIMEOUT_MS);
    function finish(token) {
      if (pendingRefresh?.promise !== promise) return;
      clearTimeout(timer);
      pendingRefresh = null;
      resolve(token);
    }
    pendingRefresh = { promise, finish };
    google.accounts.id.prompt((notification) => {
      if (notification.isDismissedMoment?.()) {
        if (notification.getDismissedReason?.() !== "credential_returned") finish(null);
      } else if (notification.isSkippedMoment?.()) {
        finish(null);
      }
    });
    return promise;
  }

  function watchSession({ isActive, sessionStore, check, onToken, onExpired }) {
    let running = false;
    // The token this tab last knew about, to notice one another tab stored.
    let knownToken = null;
    let knownEmail = null;
    // The token a silent refresh was already tried for, see above.
    let attemptedFor = null;

    // Verifies a fresh token and swaps it in. True when it was accepted.
    async function apply(token, { explicit = false, expectedEmail = knownEmail } = {}) {
      const claims = decodeIdTokenPayload(token);
      if (!explicit && expectedEmail && claims?.email !== expectedEmail) return false;
      try {
        await check(token);
      } catch (e) {
        if (e && e.code === "unauthorized") {
          if (explicit) {
            disableAutoSelect();
            onExpired(e.message);
          } else {
            sessionStore.clear();
            reloadForReSignIn();
          }
          return false;
        }
      }
      sessionStore.store(token, claims?.email || null, claims?.name || null);
      knownToken = token;
      knownEmail = claims?.email || null;
      onToken(token);
      return true;
    }

    async function refresh(expectedEmail = knownEmail) {
      if (!navigator.onLine) return false;
      const token = await requestSilentToken();
      if (!token) return false;
      return apply(token, { expectedEmail });
    }

    async function tick({ resumed = false } = {}) {
      if (!isActive() || !navigator.onLine || running) return;
      if (document.visibilityState === "hidden") return;
      running = true;
      try {
        if (resumed) attemptedFor = null;
        const stored = sessionStore.load();
        // Signed out, or the app already showed its "sign in again" card.
        if (!stored) return;

        if (stored.idToken !== knownToken) {
          // First look, or another tab/app on this origin stored a fresher one.
          const adopt = knownToken !== null && !isTokenExpired(stored.idToken);
          knownToken = stored.idToken;
          knownEmail = stored.email || decodeIdTokenPayload(stored.idToken)?.email || null;
          if (adopt) onToken(stored.idToken);
        }

        if (expiresWithin(stored.idToken, REFRESH_LEAD_MS)) {
          if (attemptedFor !== stored.idToken) {
            attemptedFor = stored.idToken;
            if (await refresh()) return;
          }
          if (isTokenExpired(stored.idToken)) {
            sessionStore.clear();
            onExpired();
          }
          return;
        }

        if (resumed) {
          try {
            await check(stored.idToken);
          } catch (e) {
            // An in-date token rejected: the account was taken off the
            // allowlist. Continuing to let it use the data isn't the safer
            // failure mode, so reload into a clean sign-in screen.
            // Deliberately NOT disableAutoSelect(), see boot above.
            if (e && e.code === "unauthorized") {
              sessionStore.clear();
              reloadForReSignIn();
            }
            // Anything else (network hiccup, transient 5xx) isn't worth
            // interrupting a working session over.
          }
        }
      } finally {
        running = false;
      }
    }

    activeWatcher = {
      isActive,
      accept(token, explicit) {
        apply(token, { explicit });
      },
    };

    setInterval(() => tick(), REFRESH_CHECK_MS);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") tick({ resumed: true });
    });
    window.addEventListener("pageshow", (e) => {
      if (e.persisted) tick({ resumed: true });
    });
    window.addEventListener("online", () => tick({ resumed: true }));

    // For an app that got a 401 mid-use: try once to get a fresh token
    // silently before the user has to click. Resolves true on success.
    return { refresh };
  }

  window.CamoAuth = {
    GOOGLE_CLIENT_ID,
    decodeIdTokenPayload,
    splitFullName,
    createSessionStore,
    isTokenExpired,
    boot,
    renderButton,
    disableAutoSelect,
    watchSession,
    reloadForReSignIn,
    wasReSignInReload,
  };
})();
