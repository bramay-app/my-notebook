/* ==========================================================================
   Google Drive sync for my-notepad-v2
   - Sign in with Google (Identity Services button)
   - Backs up notes + files as a visible JSON file in the user's My Drive
   - Auto-syncs a few seconds after any change, plus "Sync now" / "Restore"
   - Two-way sync: when sync runs it first checks Drive for an existing
     backup, downloads it and MERGES it with local data (newest edit wins)
     before writing anything, so a device never clobbers changes that were
     made elsewhere
   - The Drive access token expires every hour, so it is renewed silently
     (prompt='none', no popup) whenever it is needed, which keeps auto-sync
     running instead of stopping when the session expires
   ========================================================================== */

const GS_CONFIG = {
    // >>> PASTE YOUR WEB APPLICATION OAUTH CLIENT ID HERE <<<
    clientId: '362568772028-mff6hpvilde2k34vpmel72d14501c735.apps.googleusercontent.com',
    backupFileName: 'my-notebook-backup.json',        // current branding
    legacyBackupFileName: 'my-notepad-backup.json',   // pre-rebrand file, renamed in place on first find
    scope: 'https://www.googleapis.com/auth/drive.file'
};

// Use app.js constants when available, otherwise the same literal values
const GS_INDEX_KEY = (typeof NOTES_INDEX_KEY !== 'undefined') ? NOTES_INDEX_KEY : 'notes_index';
const GS_FILE_PREFIX = (typeof FILE_KEY_PREFIX !== 'undefined') ? FILE_KEY_PREFIX : 'note_file_';
const GS_USER_KEY = 'google_sync_user';
const GS_LAST_SYNC_KEY = 'google_sync_last_sync';
const GS_TOKEN_KEY = 'google_sync_token';
const GS_GRANTED_KEY = 'google_sync_granted';
const GS_ERROR_KEY = 'google_sync_last_error';
const GS_TIMES_KEY = 'google_sync_times';         // storageKey -> last edited/deleted time
const GS_BASELINE_KEY = 'google_sync_baseline';   // snapshot of the last successful upload
const GS_PAYLOAD_VERSION = 2;                     // v2 = carries per-key edit times
const GS_SILENT_RETRY_COOLDOWN = 60000;           // don't hammer Drive after a failed background renewal
const GS_EVENTS_KEY = 'google_sync_events';       // last sync steps, shown as "Sync details"
const GS_HANDOFF_KEY = 'google_sync_token_handoff'; // token parked by the consent popup window
const GS_REDIRECT_KEY = 'google_sync_redirect';   // a full-page Google sign-in is in progress
const GS_RESUME_KEY = 'google_sync_auth_resume';  // sync again after coming back from Google
const GS_STATE_KEY = 'google_sync_state';         // state of the redirect above (CSRF guard)
const GS_MAX_EVENTS = 10;                         // how many steps "Sync details" keeps
const GS_DIRTY_KEY = 'google_sync_pending';       // local edits not uploaded to Drive yet
const GS_STASH_KEY = 'google_sync_meta_accounts'; // per-account stash of the sync keys below
const GS_LOCAL_COPY_KEY = 'gs_backup_copy';       // offline copy of the Drive backup (scope-prefixed)

// The sync state that belongs to ONE account. The plain keys always describe
// gsAccountId(gsUser) ('' = signed out → all cleared); switching accounts
// moves them through the stash so no account ever sees another's state.
const GS_META_KEYS = [GS_TIMES_KEY, GS_BASELINE_KEY, GS_LAST_SYNC_KEY,
                      GS_DIRTY_KEY, GS_ERROR_KEY, GS_GRANTED_KEY, GS_EVENTS_KEY];

let gsUser = null;
let gsToken = null;
let gsTokenExpiresAt = 0;
let gsTokenClient = null;
let gsSyncTimer = null;
let gsConsentHintShown = false;
let gsTokenInteractive = false;   // is the token request in flight user-triggered?
let gsTokenRequest = null;        // promise of that request (one at a time)
let gsSilentRetryAt = 0;          // cooldown after a failed background renewal
let gsPreferConsent = false;      // a silent attempt already failed on this device
let gsSyncInFlight = false;       // a sync is running (resume checks this)
let gsAutoToastAt = 0;            // last time auto-sync explained why it paused
let gsResumeAfterAuth = false;    // a full-page Google sign-in just delivered a token
let gsScopeSwitching = false;     // an account scope swap is in progress

/* ----------------------------- small helpers ----------------------------- */

function gsToast(message, type) {
    if (typeof showToast === 'function') showToast(message, type || 'success');
    else console.log('[GS]', message);
}

/* ----------------------------- diagnostics --------------------------------
   Every token / sync step is appended here and rendered into the sidebar as
   "Sync details". A phone can then be diagnosed from a screenshot — nobody
   opens DevTools on a mobile device, and the sidebar error line alone has
   never been enough to tell WHERE the chain broke. */
function gsLogEvent(kind, detail) {
    const text = new Date().toTimeString().slice(0, 8) + '  ' + kind + (detail ? ' — ' + detail : '');
    console.log('[GS]', text);
    let list = [];
    try {
        list = JSON.parse(localStorage.getItem(GS_EVENTS_KEY) || '[]');
        if (!Array.isArray(list)) list = [];
    } catch (e) { list = []; }
    list.push(text);
    while (list.length > GS_MAX_EVENTS) list.shift();
    try { localStorage.setItem(GS_EVENTS_KEY, JSON.stringify(list)); } catch (e) { /* ignore */ }
    gsRenderEvents(list);
}

function gsRenderEvents(list) {
    try {
        const el = document.getElementById('gsEvents');
        if (!el) return;
        if (!Array.isArray(list)) {
            try { list = JSON.parse(localStorage.getItem(GS_EVENTS_KEY) || '[]'); } catch (e) { list = []; }
            if (!Array.isArray(list)) list = [];
        }
        el.textContent = list.join('\n');
        const box = document.getElementById('gsDetails');
        if (box) box.style.display = list.length ? '' : 'none';
    } catch (e) { /* never let a status update break the token flow */ }
}

function gsDecodeJwt(token) {
    try {
        const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const padded = part + '='.repeat((4 - (part.length % 4)) % 4);
        return JSON.parse(atob(padded));
    } catch (e) {
        return null;
    }
}

function gsReadUser() {
    try {
        const raw = localStorage.getItem(GS_USER_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

// Access token survives page reloads (sessionStorage) so auto-sync keeps
// working after an update-triggered reload without needing a popup
function gsSaveToken(token, expiresAt) {
    try {
        sessionStorage.setItem(GS_TOKEN_KEY, JSON.stringify({ token: token, expiresAt: expiresAt }));
    } catch (e) { /* ignore */ }
}

function gsLoadToken() {
    try {
        const raw = sessionStorage.getItem(GS_TOKEN_KEY);
        if (!raw) return null;
        const data = JSON.parse(raw);
        if (data && data.token && data.expiresAt > Date.now()) {
            gsToken = data.token;
            gsTokenExpiresAt = data.expiresAt;
            return gsToken;
        }
        gsClearToken(); // expired → forget it so a renewal is attempted
    } catch (e) { /* ignore */ }
    return null;
}

function gsClearToken() {
    try { sessionStorage.removeItem(GS_TOKEN_KEY); } catch (e) { /* ignore */ }
}

/* ------------------------- per-account scope ----------------------------
   Note data is partitioned per Google account in storage.js (key prefix +
   data_scope). Two things move together on every account change:

     note data  → stSetScope() in storage.js (swap / seed rules)
     sync state → the plain google_sync_* keys are stashed into
                   google_sync_meta_accounts under the account id, and the
                   incoming account's stash is restored, so times, baseline,
                   last-sync, pending, error, granted and the event log can
                   never leak from one account into another.

   Invariant: the plain keys always describe gsAccountId(gsUser). Identity,
   stash and plain keys are therefore swapped in ONE synchronous block — a
   reload landing anywhere around it still reads a consistent state. */

function gsAccountId(user) {
    if (!user) return '';
    return String(user.sub || user.email || user.name || '');
}

function gsMetaSnapshot() {
    const out = {};
    GS_META_KEYS.forEach(function(k) {
        try {
            const v = localStorage.getItem(k);
            if (v !== null) out[k] = v;
        } catch (e) { /* ignore */ }
    });
    return out;
}

function gsStashMeta(id) {
    if (!id) return; // the signed-out session owns no Google state
    try {
        const all = JSON.parse(localStorage.getItem(GS_STASH_KEY) || '{}');
        all[id] = gsMetaSnapshot();
        localStorage.setItem(GS_STASH_KEY, JSON.stringify(all));
    } catch (e) { /* ignore */ }
}

/* Make the plain sync keys describe `id` ('' = signed out → all cleared) */
function gsRestoreMeta(id) {
    let entry = null;
    if (id) {
        try { entry = JSON.parse(localStorage.getItem(GS_STASH_KEY) || '{}')[id] || null; } catch (e) { entry = null; }
    }
    GS_META_KEYS.forEach(function(k) {
        try {
            if (entry && entry[k] !== undefined) localStorage.setItem(k, entry[k]);
            else localStorage.removeItem(k);
        } catch (e) { /* ignore */ }
    });
}

/* A sync already talking to Drive reads and writes the OUTGOING scope, so
   a switch waits for it (bounded — never hang a sign-in on a stuck request) */
async function gsWaitForSync() {
    for (let i = 0; i < 100 && gsSyncInFlight; i++) {
        await new Promise(function(resolve) { setTimeout(resolve, 100); });
    }
}

/* The open editor showed the previous account's notebook: drop it and
   re-render the sidebar from the scope that is active now */
async function gsReloadNotesAfterScopeChange() {
    try {
        if (typeof loadNotesFromStorage === 'function') notes = await loadNotesFromStorage();
        activeNote = '';
        activePage = '';
        gsResetEditor();
        if (typeof showIndex === 'function') showIndex();
    } catch (e) {
        console.warn('[GS] could not re-render after the scope switch', e);
    }
}

/* After a page load the storage scope must match the signed-in account —
   they only disagree after a crash mid-switch or right after upgrading to
   the per-account version. Returns true when the scope changed (the caller
   must re-render: the sidebar may have loaded the other notebook). */
async function gsReconcileScope() {
    if (typeof stGetScope !== 'function' || typeof stSetScope !== 'function') return false;
    const active = gsAccountId(gsUser);
    if (stGetScope() === active) return false;
    gsScopeSwitching = true;
    try {
        await stSetScope(active);
    } finally {
        gsScopeSwitching = false;
    }
    return true;
}

function gsRelativeTime(d) {
    const s = Math.floor((Date.now() - d.getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    return d.toLocaleString();
}

/* --------------------------------- UI ----------------------------------- */

function gsUpdateUserUi() {
    const signedOut = document.getElementById('gsSignedOut');
    const signedIn = document.getElementById('gsSignedIn');
    if (!signedOut || !signedIn) return;

    if (gsUser) {
        signedOut.style.display = 'none';
        signedIn.style.display = 'block';
        const avatar = document.getElementById('gsAvatar');
        if (avatar) {
            if (gsUser.picture) { avatar.src = gsUser.picture; avatar.style.display = ''; }
            else avatar.style.display = 'none';
        }
        const nameEl = document.getElementById('gsName');
        if (nameEl) nameEl.textContent = gsUser.name;
        gsRenderLastSync();
    } else {
        signedOut.style.display = 'block';
        signedIn.style.display = 'none';
    }
    gsRefreshPermissionPulse();
    gsRenderStatusDot();
}

function gsRenderLastSync() {
    const el = document.getElementById('gsLastSync');
    if (!el) return;
    const raw = localStorage.getItem(GS_LAST_SYNC_KEY);
    el.textContent = raw ? 'Last synced: ' + gsRelativeTime(new Date(raw)) : 'Not synced yet';
}

/* Status dot in the phone top bar (index.html #gsStatusDot). The sidebar's
   Google Sync block is hidden behind the ☰ drawer on phones, so the header
   shows the same state at a glance:
     spinner = a sync is running now,
     red     = signed out / never synced / edits pending / error,
     green   = Drive is up to date. */
function gsRenderStatusDot() {
    const el = document.getElementById('gsStatusDot');
    if (!el) return;
    let cls, label;
    if (gsSyncInFlight) {
        cls = 'gs-dot gs-dot-busy';
        label = 'Syncing to Google Drive…';
    } else if (!gsUser) {
        cls = 'gs-dot gs-dot-off';
        label = 'Google Drive: not signed in';
    } else if (localStorage.getItem(GS_ERROR_KEY)) {
        cls = 'gs-dot gs-dot-off';
        label = 'Google Drive: sync error — ' + localStorage.getItem(GS_ERROR_KEY);
    } else if (localStorage.getItem(GS_DIRTY_KEY) === '1') {
        cls = 'gs-dot gs-dot-off';
        label = 'Google Drive: changes not synced yet';
    } else if (!localStorage.getItem(GS_LAST_SYNC_KEY)) {
        cls = 'gs-dot gs-dot-off';
        label = 'Google Drive: not synced yet';
    } else {
        cls = 'gs-dot gs-dot-ok';
        label = 'Google Drive: up to date';
    }
    if (el.className !== cls) el.className = cls;
    if (el.title !== label) { el.title = label; el.setAttribute('aria-label', label); }
}

function gsMarkSynced() {
    localStorage.setItem(GS_LAST_SYNC_KEY, new Date().toISOString());
    try { localStorage.removeItem(GS_DIRTY_KEY); } catch (e) { /* ignore */ }
    gsSetError(null);
    gsRenderLastSync();
    gsRenderStatusDot();
    gsLogEvent('sync ok', 'Google Drive is up to date');
}

/* Persistent on-page status: every failure is shown in the sidebar so the
   exact cause is visible without opening the browser console */
function gsRenderError() {
    const el = document.getElementById('gsError');
    if (!el) return;
    let msg = '';
    try { msg = localStorage.getItem(GS_ERROR_KEY) || ''; } catch (e) { msg = ''; }
    el.textContent = msg;
    el.style.display = msg ? 'block' : 'none';
    gsRenderStatusDot(); // error state also drives the header dot
}

/* Pulsing "Sync now" while Drive permission is still missing */
function gsRefreshPermissionPulse() {
    const btn = document.getElementById('gsSyncNow');
    if (!btn) return;
    const needs = !!gsUser && localStorage.getItem(GS_GRANTED_KEY) !== '1';
    btn.classList.toggle('gs-needs-permission', needs);
}

function gsSetError(msg) {
    try {
        if (msg) localStorage.setItem(GS_ERROR_KEY, msg);
        else localStorage.removeItem(GS_ERROR_KEY);
    } catch (e) { /* ignore */ }
    gsRenderError();
}

function gsSetSyncing(isSyncing) {
    const btn = document.getElementById('gsSyncNow');
    if (btn) {
        btn.disabled = isSyncing;
        btn.textContent = isSyncing ? 'Syncing…' : 'Sync now';
    }
    gsRenderStatusDot(); // spinner in the header while a sync runs
}

/* ----------------------------- Google auth ------------------------------ */

function gsDecodeCredential(response) {
    const payload = gsDecodeJwt((response && response.credential) || '');
    if (!payload || !payload.sub) return null;
    return {
        sub: payload.sub,
        name: payload.name || payload.email || 'Signed in',
        email: payload.email || '',
        picture: payload.picture || ''
    };
}

async function gsHandleCredential(response) {
    const user = gsDecodeCredential(response);
    if (!user) {
        gsToast('Google sign-in failed.', 'danger');
        return;
    }

    const newId = gsAccountId(user);
    const scopeNow = (typeof stGetScope === 'function') ? stGetScope() : '';
    const metaNow = gsAccountId(gsUser);

    if (newId !== scopeNow || newId !== metaNow) {
        /* A different account is signing in. Everything that still belongs
           to the outgoing scope finishes first (its sync, its unsaved editor
           text), then identity + sync state are swapped in one synchronous
           block, then the note sets move by stSetScope's rules. */
        gsScopeSwitching = true;
        try {
            await gsWaitForSync();                                       // old account's sync finishes first
            if (window.flushOpenEditor) await window.flushOpenEditor(); // unsaved edits → outgoing scope
            clearTimeout(gsSyncTimer);                                   // its debounce must not fire after the switch

            gsStashMeta(metaNow);                                        // ┐ one synchronous block:
            gsRestoreMeta(newId);                                        // │ old state → stash,
            gsUser = user;                                               // │ new account's state → plain keys,
            localStorage.setItem(GS_USER_KEY, JSON.stringify(user));     // │ identity adopted,
            gsInvalidateToken();                                         // ┘ old token never reused

            if (newId !== scopeNow && typeof stSetScope === 'function') {
                await stSetScope(newId); // swap/seed the note sets
                await gsReloadNotesAfterScopeChange();
            }
        } finally {
            gsScopeSwitching = false;
        }
    } else {
        gsUser = user; // same account re-signing in — keep state and scope
        localStorage.setItem(GS_USER_KEY, JSON.stringify(user));
    }

    gsUpdateUserUi();
    gsSetError(null); // fresh sign-in: clear any old error
    // Instruction toast doubles as the consent hint for the first sync
    gsConsentHintShown = true;
    gsToast('Signed in as ' + gsUser.name + '. Click "Sync now" to allow Drive access.', 'info');
    // If Drive access was granted before, this syncs silently right away
    gsSyncToDrive(false).then(function(ok) {
        if (ok) gsToast('Synced to Google Drive.', 'success');
    });
}

let gsTokenResolve = null; // resolver of the token request currently in flight
let gsTokenOwner = null;   // account id the pending token request was made for

/* Global token-response callback: requestAccessToken() only delivers to this
   one callback (a per-request "callback" is ignored by GIS).
   It must NEVER throw before resolving the request: a throw here left the
   caller hanging forever with no token and no error (seen on phones, where
   a Google popup closes without the response reaching us). */
function gsDeliverToken(resp) {
    /* A token answered for ANOTHER account must never be used: it belongs
       to the previous account's Google session, and syncing with it would
       push the current account's notes into that other Drive. Dropped both
       while the scope is mid-swap and when the account changed (or signed
       out) while Google was answering. */
    const ownerChanged = gsTokenOwner !== null && gsTokenOwner !== gsAccountId(gsUser);
    if (gsScopeSwitching || ownerChanged) {
        const dropped = gsTokenResolve;
        gsTokenResolve = null;
        gsLogEvent('token arrived for another account',
                   ownerChanged ? 'discarded — the account was switched or signed out while Google answered'
                                : 'discarded — the account scope is being swapped');
        if (dropped) dropped(null);
        return;
    }
    const interactive = gsTokenInteractive;
    const done = gsTokenResolve;
    gsTokenResolve = null;
    try {
        if (resp && resp.access_token) {
            gsToken = resp.access_token;
            gsTokenExpiresAt = Date.now() + Math.max(60, (resp.expires_in || 3600) - 60) * 1000;
            gsSaveToken(gsToken, gsTokenExpiresAt);
            localStorage.setItem(GS_GRANTED_KEY, '1');
            gsSilentRetryAt = 0;
            gsPreferConsent = false;      // silent renew works on this device again
            gsRefreshPermissionPulse();
            gsLogEvent(done ? 'token ok' : 'token arrived after the app gave up',
                        done ? null : 'kept it — sync continues');
            // A late answer still counts: store it and carry on instead of
            // leaving the app waiting for a request that will never return
            if (!done && gsUser) scheduleSync();
        } else if (resp && resp.error && resp.error !== 'interaction_required') {
            // interaction_required is the normal "not granted yet" answer
            console.warn('[GS] no access token', resp.error);
            gsLogEvent('token error', resp.error);
            if (interactive) {
                gsSetError(resp.error === 'access_denied'
                    ? 'Google denied access — add your account under Cloud Console → OAuth consent screen → Test users'
                    : 'Google token error: ' + resp.error);
            } else {
                gsSessionExpired();
            }
        } else if (resp && resp.error === 'interaction_required' && !interactive) {
            // prompt='none' could not be satisfied: the Google session behind the
            // grant is gone, so auto-sync has to pause until the user clicks again
            gsSessionExpired();
        } else {
            // silent attempt refused while the user was waiting (phones do this
            // a lot) — the consent popup comes next, so just record it
            gsLogEvent('token request refused', (resp && resp.error) || 'empty response');
        }
    } catch (e) {
        console.error('[GS] handling the token response failed', e);
        try { gsLogEvent('token response handling threw', e.message || String(e)); } catch (ignore) { /* ignore */ }
    } finally {
        if (done) done(resp && resp.access_token ? gsToken : null);
    }
}

/* A silent renewal can fail (Google session ended, grant withdrawn, timeout).
   Auto-sync cannot open a popup, so say so instead of stopping silently */
function gsSessionExpired() {
    gsSilentRetryAt = Date.now() + GS_SILENT_RETRY_COOLDOWN;
    gsLogEvent('auto-renew paused', 'silent renew refused — needs one tap on Sync now');
    gsSetError('Google session expired — click "Sync now" to resume auto-sync');
}

function gsRequestToken(prompt, interactive) {
    // GIS delivers every response to ONE global callback, so two requests must
    // never run at once — a background renewal and a "Sync now" click share it
    if (gsTokenRequest) return gsTokenRequest;

    gsTokenInteractive = !!interactive;
    gsTokenOwner = gsAccountId(gsUser); // a response arriving for another account must be droppable
    gsTokenRequest = new Promise(function(resolve) {
        if (!gsTokenClient) return resolve(null);
        let finished = false;
        /* Hand-off path: if the consent popup lands on OUR page carrying
           #access_token=..., GIS posts it back to this window — but on phones
           that postMessage is sometimes lost and the popup just closes. That is
           exactly "the Google window opens, closes, nothing happens". Read the
           same token from localStorage / a direct message instead. */
        let handoffPoll = null;
        function acceptHandoff(raw) {
            let d = null;
            try { d = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { return; }
            if (!d || !d.token || Date.now() - (d.ts || 0) > 600000) return;
            if (gsTokenResolve !== settle) return;   // already answered another way
            gsLogEvent('token via popup hand-off', 'the popup did answer after all');
            gsDeliverToken({ access_token: d.token, expires_in: d.expires || 3600 });
        }
        function checkHandoff() {
            let raw = null;
            try { raw = localStorage.getItem(GS_HANDOFF_KEY); } catch (e) { return; }
            if (!raw) return;
            try { localStorage.removeItem(GS_HANDOFF_KEY); } catch (e) { /* ignore */ }
            acceptHandoff(raw);
        }
        function onHandoffMessage(e) {
            if (!e || e.origin !== location.origin || !e.data || !e.data.gsHandoff) return;
            acceptHandoff(e.data.gsHandoff);
        }
        function settle(v) {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (handoffPoll) { clearInterval(handoffPoll); handoffPoll = null; }
            if (interactive) {
                try { window.removeEventListener('message', onHandoffMessage); } catch (e) { /* ignore */ }
            }
            window.__gsAuthBusy = false; // a service-worker update may reload us now
            // Always leave a terminal marker. Without it a request that dies
            // with the page (or gets swallowed by Google) is indistinguishable
            // from one that is still running, which is how "sync just stopped"
            // ended up with nothing to show for it.
            gsLogEvent('token request finished', v ? 'token received' : 'no token');
            resolve(v);
        }
        // Safety net: never leave the UI hanging if Google's response is lost
        // (short: on phones a popup can close without answering, and waiting
        // three minutes with no feedback feels like "sync just stopped").
        // A silent renewal uses a hidden iframe — it answers in a couple of
        // seconds or not at all, so it gets a much shorter leash: otherwise
        // the phone backgrounds/reloads the page first and the failure is
        // never recorded, leaving auto-sync to retry forever with no message.
        const timeoutMs = interactive ? 45000 : 10000;
        const timer = setTimeout(function() {
            if (gsTokenResolve === settle) gsTokenResolve = null;
            console.warn('[GS] Google did not answer the token request in time');
            gsLogEvent('no answer from Google',
                interactive ? 'the popup closed without a token' : 'silent renew timed out');
            if (interactive) gsSetError('Google did not respond — tap "Sync now" again');
            else gsSessionExpired();
            settle(null);
        }, timeoutMs);
        if (interactive) {
            try { localStorage.removeItem(GS_HANDOFF_KEY); } catch (e) { /* ignore */ }
            try { window.addEventListener('message', onHandoffMessage); } catch (e) { /* ignore */ }
            handoffPoll = setInterval(checkHandoff, 300);
        }
        try {
            gsTokenResolve = settle; // responses arrive at the GLOBAL callback (see gsDeliverToken)
            window.__gsAuthBusy = true;
            gsLogEvent('asking Google for a token',
                'prompt=' + (prompt || 'default') + (interactive ? ', after a tap' : ', silent'));
            gsTokenClient.requestAccessToken({
                prompt: prompt,
                error_callback: function(err) {
                    if (gsTokenResolve === settle) gsTokenResolve = null;
                    console.warn('[GS] token request error', err);
                    gsLogEvent('Google popup problem', (err && err.type) || 'unknown');
                    if (interactive) {
                        const t = err && err.type;
                        if (t === 'popup_failed_to_open') {
                            gsSetError('Google popup was blocked — allow popups for this site, then click "Sync now" again');
                        } else if (t === 'popup_closed') {
                            gsSetError('Google popup was closed before finishing — click "Sync now" again');
                        } else {
                            gsSetError('Google sign-in problem' + (t ? ': ' + t : ''));
                        }
                    } else {
                        gsSessionExpired(); // background renewal: no popup wording
                    }
                    settle(null);
                }
            });
        } catch (e) {
            if (gsTokenResolve === settle) gsTokenResolve = null;
            console.error('[GS] token request failed', e);
            gsLogEvent('token request threw', e.message || String(e));
            if (interactive) gsSetError('Google sign-in problem: ' + (e.message || e));
            settle(null);
        }
    }).then(function(v) {
        gsTokenRequest = null;
        return v;
    });
    return gsTokenRequest;
}

async function gsEnsureToken(interactive) {
    if (gsToken && Date.now() < gsTokenExpiresAt) return gsToken;

    // GIS never loaded (slow network / ad-blocker): without this check every
    // token request resolved null with no message at all
    if (!gsTokenClient) {
        gsSetError('Google sign-in services did not load — check your connection or an ad-blocker, then reload the app.');
        return null;
    }

    const granted = localStorage.getItem(GS_GRANTED_KEY) === '1';

    // Auto-sync must NEVER open a popup (no user gesture = browser blocks it),
    // so it only renews silently with prompt='none'. This is what keeps
    // auto-sync running after the one-hour access token expires.
    if (!interactive) {
        if (!granted) return null;                     // Drive never authorised yet
        if (Date.now() < gsSilentRetryAt) return null; // cooldown after a failed renewal
        return gsRequestToken('none', false);
    }
    // First-ever grant: go STRAIGHT to consent — one popup, gesture intact.
    // (Trying a silent attempt first could spend the click's popup permission.)
    if (!granted) return (await gsRequestToken('consent', true)) || gsRedirectAuth();
    // A silent attempt already failed on this device (common on phones: the
    // Google session cookie is invisible to the hidden iframe), so don't burn
    // time on it again — open consent straight away.
    if (gsPreferConsent) return (await gsRequestToken('consent', true)) || gsRedirectAuth();
    // Already granted before: renew silently, fall back to consent if Google
    // insists (session ended / grant withdrawn)
    const silent = await gsRequestToken('none', true);
    if (silent) return silent;
    /* Keep GS_GRANTED_KEY. It used to be removed here, which made every later
       auto-sync bail out at "if (!granted) return null" — silently, forever,
       until the next successful sign-in. That is exactly why phones stopped
       syncing after the first expired token while desktops kept working. */
    gsPreferConsent = true; // next click skips straight to consent
    return (await gsRequestToken('consent', true)) || gsRedirectAuth();
}

/* --------------- fallback when the popup cannot deliver a token -------------
   The consent popup returns its answer through Google's own relay: a
   postMessage sent from accounts.google.com to this window. On some phones
   that relay does not survive, the popup closes, and the app is left with no
   token and no error — which looks exactly like "Google window opens and
   closes, nothing happens, sync stops". When the popup route yields nothing,
   finish the approval in THIS window instead: Google redirects back to the
   app with #access_token=... and gsConsumeFragment() picks it up. */
function gsRedirectAuth() {
    try {
        if (sessionStorage.getItem(GS_REDIRECT_KEY) === '1') {
            gsSetError('Google sign-in could not be completed — see "Sync details" in the sidebar.');
            return null;
        }
        sessionStorage.setItem(GS_REDIRECT_KEY, '1');
        sessionStorage.setItem(GS_RESUME_KEY, '1');
    } catch (e) {
        gsSetError('This browser blocked the sign-in (session storage unavailable).');
        return null;
    }
    // Attempt 0 sends just the origin (what GIS itself uses); if Google rejects
    // that redirect URI the app returns with no token, the next attempt adds
    // the path — so both common registrations work without guessing.
    let attempt = 0;
    try { attempt = parseInt(sessionStorage.getItem('google_sync_redirect_attempt') || '0', 10) || 0; } catch (e) { /* ignore */ }
    const redirectUri = attempt === 0 ? location.origin : location.origin + location.pathname;
    const state = 'gs' + Date.now().toString(36);
    try { sessionStorage.setItem(GS_STATE_KEY, state); } catch (e) { /* ignore */ }
    const url = 'https://accounts.google.com/o/oauth2/v2/auth'
        + '?client_id=' + encodeURIComponent(GS_CONFIG.clientId)
        + '&redirect_uri=' + encodeURIComponent(redirectUri)
        + '&response_type=token'
        + '&scope=' + encodeURIComponent(GS_CONFIG.scope)
        + '&include_granted_scopes=true'
        + '&state=' + encodeURIComponent(state)
        + (gsUser && gsUser.email ? '&login_hint=' + encodeURIComponent(gsUser.email) : '');
    gsLogEvent('popup produced no token', 'continuing the sign-in in this window → ' + redirectUri);
    location.assign(url);
    return null; // the page is navigating away — nothing left to await
}

/* Pick up a token that arrived in OUR OWN url (full-page sign-in). Called as
   soon as this file loads, before anything else inspects stored state. */
function gsConsumeFragment() {
    let hash = '';
    try { hash = location.hash || ''; } catch (e) { return false; }
    if (!hash || hash.indexOf('=') === -1) return false;
    const params = new URLSearchParams(hash.substring(1));
    const token = params.get('access_token');
    const err = params.get('error');
    if (!token && !err) return false;

    // Only accept an answer to a sign-in this tab started
    let initiated = null, expected = null;
    try {
        initiated = sessionStorage.getItem(GS_REDIRECT_KEY);
        expected = sessionStorage.getItem(GS_STATE_KEY);
    } catch (e) { /* ignore */ }
    const state = params.get('state');
    if (state && expected && state !== expected) {
        gsLogEvent('ignoring a Google response meant for another request', state);
        return false;
    }
    if (!token && initiated !== '1') return false;

    // Drop it from the URL so a reload never replays an old answer
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }

    if (token) {
        const inPopup = !!(window.opener && window.opener !== window);
        const expires = parseInt(params.get('expires_in') || '3600', 10);
        if (inPopup) {
            // This ran inside the consent popup: park the token where the window
            // that opened us can find it — its own GIS listener may be the thing
            // that failed, which is the whole reason we are here.
            const handoff = { token: token, expires: expires, ts: Date.now() };
            try { localStorage.setItem(GS_HANDOFF_KEY, JSON.stringify(handoff)); } catch (e) { /* ignore */ }
            try { window.opener.postMessage({ gsHandoff: handoff }, location.origin); } catch (e) { /* ignore */ }
            gsLogEvent('popup reached our page', 'token handed to the opener');
        } else {
            gsResumeAfterAuth = true; // the load handler will run the sync
        }
        gsDeliverToken({ access_token: token, expires_in: expires });
        gsLogEvent('token from the full-page sign-in', 'redirect completed');
        try {
            // GS_RESUME_KEY stays set on purpose: the load handler reads it to
            // finish the sync this sign-in was started for
            sessionStorage.removeItem(GS_REDIRECT_KEY);
            sessionStorage.removeItem(GS_STATE_KEY);
            sessionStorage.removeItem('google_sync_redirect_attempt');
        } catch (e) { /* ignore */ }
        return true;
    }

    gsLogEvent('Google answered with an error', err);
    gsSetError(err === 'access_denied'
        ? 'Google denied access — add your account under Cloud Console → OAuth consent screen → Test users.'
        : 'Google sign-in error: ' + err);
    try {
        sessionStorage.removeItem(GS_REDIRECT_KEY);
        sessionStorage.removeItem(GS_RESUME_KEY);
        sessionStorage.removeItem(GS_STATE_KEY);
    } catch (e) { /* ignore */ }
    return true;
}

/* Came back from Google WITHOUT a token: the redirect URI was refused
   (Error 400 / redirect_uri_mismatch) or the user pressed Back. Record which
   URI was tried so the next attempt uses the other form, and say exactly what
   to add in Cloud Console if that is what Google complained about. */
function gsHandleRedirectReturn() {
    let started = null;
    try { started = sessionStorage.getItem(GS_REDIRECT_KEY); } catch (e) { return; }
    if (started !== '1') return;
    if (location.hash && location.hash.indexOf('access_token=') !== -1) return; // consumed already
    let attempt = 1;
    try {
        attempt = (parseInt(sessionStorage.getItem('google_sync_redirect_attempt') || '0', 10) || 0) + 1;
        sessionStorage.setItem('google_sync_redirect_attempt', String(attempt));
        sessionStorage.removeItem(GS_REDIRECT_KEY);
        sessionStorage.removeItem(GS_RESUME_KEY);
        sessionStorage.removeItem(GS_STATE_KEY);
    } catch (e) { /* ignore */ }
    const tried = attempt === 1 ? location.origin : location.origin + location.pathname;
    gsLogEvent('sign-in returned without a token', 'redirect URI tried: ' + tried);
    gsSetError('Google did not send a token back. If it showed "Error 400: redirect_uri_mismatch", add "'
        + tried + '" to Authorized redirect URIs (Cloud Console → Credentials → your OAuth client) and tap "Sync now" again.');
}

/* Drop the current token so the next call renews it (used after a 401) */
function gsInvalidateToken() {
    gsToken = null;
    gsTokenExpiresAt = 0;
    gsSilentRetryAt = 0;
    gsClearToken();
}

async function gsSignOut() {
    const token = gsToken;
    gsScopeSwitching = true;
    try {
        await gsWaitForSync(); // let an outgoing sync finish against this scope
        if (window.flushOpenEditor) await window.flushOpenEditor(); // unsaved edits → the account's set
        clearTimeout(gsSyncTimer);

        gsToken = null;
        gsTokenExpiresAt = 0;
        gsSilentRetryAt = 0;
        /* One synchronous block: this account's sync state → its stash,
           plain keys → empty (a signed-out session has no Google state),
           identity dropped. The baseline/timestamps/pending flag must not
           survive into the next account — a stale timestamp here would show
           a green dot for someone who never synced, and a stale baseline
           would mis-resolve deletions. */
        gsStashMeta(gsAccountId(gsUser));
        gsRestoreMeta('');
        localStorage.removeItem(GS_USER_KEY);
        gsUser = null;
        gsClearToken();

        // Account's note set becomes the signed-out set (same notes stay
        // visible), so the next account seeds from what is on screen now
        if (typeof stSetScope === 'function') await stSetScope('');
    } finally {
        gsScopeSwitching = false;
    }

    gsSetError(null);
    clearTimeout(gsSyncTimer);
    if (window.google && google.accounts) {
        try {
            if (token && google.accounts.oauth2) google.accounts.oauth2.revoke(token, function() {});
            if (google.accounts.id) google.accounts.id.disableAutoSelect();
        } catch (e) { /* ignore */ }
    }
    gsUpdateUserUi();
    gsToast('Signed out of Google sync.', 'success');
}

/* ------------------------------ Drive API ------------------------------- */

function gsAuthHeaders(token) {
    return { Authorization: 'Bearer ' + token };
}

function gsApiError(what, status) {
    let hint = '';
    if (status === 403) hint = ' — the Google Drive API may be disabled: enable it in Cloud Console → APIs & Services → Library → Google Drive API';
    else if (status === 401) hint = ' — access token expired';
    const err = new Error(what + ' (' + status + ')' + hint);
    err.status = status; // lets the sync retry once with a fresh token
    throw err;
}

async function gsListBackupNamed(token, name) {
    const q = "name='" + name + "' and trashed=false";
    const url = 'https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) +
                '&fields=files(id,name,modifiedTime)';
    const r = await fetch(url, { headers: gsAuthHeaders(token) });
    if (!r.ok) gsApiError('Drive list failed', r.status);
    const data = await r.json();
    return (data.files && data.files.length) ? data.files[0] : null;
}

async function gsFindBackup(token) {
    const fresh = await gsListBackupNamed(token, GS_CONFIG.backupFileName);
    if (fresh) return fresh.id;

    /* Pre-rebrand installs left my-notepad-backup.json behind. Rename it in
       place — never copy — so this account keeps exactly one backup, now
       under the new name. Older app versions then find no backup and start
       their own, which is the agreed cost of the rebrand. If the rename is
       refused the data is still safe under the old name: use it anyway. */
    const legacy = await gsListBackupNamed(token, GS_CONFIG.legacyBackupFileName);
    if (!legacy) return null;
    try {
        const r = await fetch('https://www.googleapis.com/drive/v3/files/' + legacy.id, {
            method: 'PATCH',
            headers: Object.assign(gsAuthHeaders(token), { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ name: GS_CONFIG.backupFileName })
        });
        if (!r.ok) gsApiError('Drive rename failed', r.status);
        gsLogEvent('renamed the legacy backup',
                   GS_CONFIG.legacyBackupFileName + ' → ' + GS_CONFIG.backupFileName);
    } catch (e) {
        console.warn('[GS] could not rename the legacy backup', e);
        gsLogEvent('legacy backup kept its old name', (e && e.message) || String(e));
    }
    return legacy.id;
}

async function gsBuildPayload() {
    // Same raw-string round-trip as the old localStorage version, just async
    const files = await stEntries(GS_FILE_PREFIX);
    const notesRaw = await stGet(GS_INDEX_KEY);
    return {
        app: 'my-notepad-v2',
        version: GS_PAYLOAD_VERSION,
        savedAt: new Date().toISOString(),
        notes: notesRaw,  // raw string or null
        files: files,
        times: gsReadTimes() // per-key edit times → conflicts resolve "newest edit wins"
    };
}

async function gsCreateFile(token, payload) {
    const boundary = 'my-notepad-' + Date.now();
    const meta = {
        name: GS_CONFIG.backupFileName,
        description: 'my-notebook backup (created automatically by the app)'
    };
    const body = new Blob([
        '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',
        JSON.stringify(meta),
        '\r\n--' + boundary + '\r\nContent-Type: application/json\r\n\r\n',
        JSON.stringify(payload),
        '\r\n--' + boundary + '--\r\n'
    ], { type: 'multipart/related; boundary=' + boundary });

    const r = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
        method: 'POST',
        headers: gsAuthHeaders(token),
        body: body
    });
    if (!r.ok) gsApiError('Drive create failed', r.status);
}

async function gsUpdateFile(token, fileId, payload) {
    const r = await fetch('https://www.googleapis.com/upload/drive/v3/files/' + fileId + '?uploadType=media', {
        method: 'PATCH',
        headers: Object.assign(gsAuthHeaders(token), { 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
    });
    if (!r.ok) gsApiError('Drive update failed', r.status);
}

async function gsDownload(token, fileId) {
    const r = await fetch('https://www.googleapis.com/drive/v3/files/' + fileId + '?alt=media', {
        headers: gsAuthHeaders(token)
    });
    if (!r.ok) gsApiError('Backup download failed', r.status);
    return r.json();
}

/* ------------------------------- merging --------------------------------
   Before a sync writes anything to Drive, the backup that is already there
   is downloaded and merged with the local data:

   - notes index : merged note-by-note / page-by-page (union of both sides).
                   Deletions are detected with the baseline (the state of the
                   last successful upload from THIS device), so removing a
                   note here also removes it everywhere — unless the other
                   device changed it more recently, in which case its copy
                   wins.
   - page text   : when both sides edited the same page, the newest edit wins
                   (per-key times recorded by gsMarkChange in app.js).
   ------------------------------------------------------------------------- */

function gsHash(str) {
    if (str === null || str === undefined) return null;
    const s = String(str);
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return h + ':' + s.length; // hash + length = cheap collision guard
}

function gsFileKey(note, page) {
    if (typeof fileKey === 'function') return fileKey(note, page); // app.js helper
    return GS_FILE_PREFIX + note + '__' + page;
}

function gsReadTimes() {
    try {
        const raw = localStorage.getItem(GS_TIMES_KEY);
        const v = raw ? JSON.parse(raw) : null;
        return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
    } catch (e) {
        return {};
    }
}

function gsWriteTimes(map) {
    try { localStorage.setItem(GS_TIMES_KEY, JSON.stringify(map || {})); } catch (e) { /* ignore */ }
}

function gsMergeTimes(a, b) {
    const out = {};
    [a || {}, b || {}].forEach(function(map) {
        Object.keys(map).forEach(function(k) {
            const t = Date.parse(map[k] || '') || 0;
            const cur = Date.parse(out[k] || '') || 0;
            if (t >= cur) out[k] = map[k];
        });
    });
    return out;
}

/* Called by app.js on every create / save / delete */
function gsMarkChange(key) {
    gsWriteTimes(gsMergeTimes(gsReadTimes(), { [key]: new Date().toISOString() }));
    try { localStorage.setItem(GS_DIRTY_KEY, '1'); } catch (e) { /* ignore */ }
    gsRenderStatusDot(); // header dot turns red: edits are not on Drive yet
}

function gsLoadBaseline() {
    try {
        const raw = localStorage.getItem(GS_BASELINE_KEY);
        const v = raw ? JSON.parse(raw) : null;
        return (v && typeof v === 'object' && v.hashes) ? v : null;
    } catch (e) {
        return null;
    }
}

/* Remember exactly what this device last uploaded — it is what makes
   "was this deleted here, or added there?" answerable on the next sync */
function gsSaveBaseline(payload) {
    try {
        const hashes = {};
        Object.keys(payload.files || {}).forEach(function(k) {
            hashes[k] = gsHash(payload.files[k]);
        });
        localStorage.setItem(GS_BASELINE_KEY, JSON.stringify({
            savedAt: payload.savedAt || new Date().toISOString(),
            index: payload.notes || null,
            hashes: hashes
        }));
    } catch (e) { /* ignore */ }
}

/* Offline copy of what is now on Drive, written after every successful
   sync. storage.js prefixes it with the active scope, so each account has
   its own copy and a restore works even when Google Drive is unreachable. */
function gsStoreLocalCopy(payload) {
    if (typeof stSet !== 'function' || !payload) return;
    try {
        const p = Promise.resolve(stSet(GS_LOCAL_COPY_KEY, JSON.stringify(payload)));
        p.catch(function() { /* ignore */ });
    } catch (e) { /* ignore */ }
}

function gsParseIndex(raw) {
    if (!raw) return {};
    try {
        const v = (typeof raw === 'string') ? JSON.parse(raw) : raw;
        return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
    } catch (e) {
        return {};
    }
}

function gsPagesOf(v) {
    return Array.isArray(v) ? v.filter(function(p) { return typeof p === 'string'; }) : [];
}

function gsOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

/* Last time a device touched a key. Falls back to that device's whole-file
   timestamps when the key has no per-key time (data saved by older versions) */
function gsActivityTime(side, key, ctx) {
    const map = side === 'local' ? ctx.localTimes : ctx.remoteTimes;
    const t = Date.parse((map && map[key]) || '');
    if (t) return t;
    return side === 'local' ? ctx.localLastSync : ctx.remoteSavedAt;
}

function gsBuildContext(remote) {
    const baseline = gsLoadBaseline();
    return {
        hasBaseline: !!baseline,
        baseIndex: baseline ? (baseline.index || null) : null,
        baseHashes: (baseline && baseline.hashes) ? baseline.hashes : {},
        localTimes: gsReadTimes(),
        remoteTimes: (remote && remote.times && typeof remote.times === 'object') ? remote.times : {},
        localLastSync: Date.parse(localStorage.getItem(GS_LAST_SYNC_KEY) || '') || 0,
        remoteSavedAt: Date.parse((remote && remote.savedAt) || '') || 0
    };
}

/* Newest activity for a note on one device (a note deletion stamps the time
   of every page it removed, so deletions take part in the comparison too) */
function gsMaxActivity(side, note, pages, ctx) {
    let max = 0;
    const seen = {};
    (pages || []).forEach(function(p) {
        const key = gsFileKey(note, p);
        if (seen[key]) return;
        seen[key] = true;
        const t = gsActivityTime(side, key, ctx);
        if (t > max) max = t;
    });
    return max;
}

/* Page list of one note. basePages === null means "note is new / unknown",
   so deletions cannot be judged and everything is kept */
function gsMergePages(lPages, rPages, basePages, note, ctx) {
    const lSet = {}, rSet = {}, bSet = {};
    lPages.forEach(function(p) { lSet[p] = true; });
    rPages.forEach(function(p) { rSet[p] = true; });
    if (basePages) basePages.forEach(function(p) { bSet[p] = true; });

    const order = lPages.slice();
    rPages.forEach(function(p) { if (!lSet[p]) order.push(p); });

    const out = [];
    order.forEach(function(p) {
        const inL = !!lSet[p], inR = !!rSet[p];
        if (inL && inR) { out.push(p); return; }        // exists on both sides
        if (!basePages) { out.push(p); return; }        // new note — keep everything
        if (!bSet[p]) { out.push(p); return; }          // added by one side — keep it

        // In the last sync but missing on one side → that side deleted it.
        // The deletion only stands when it is at least as recent as the
        // other device's activity on that page.
        const key = gsFileKey(note, p);
        const deletedAt = gsActivityTime(inL ? 'remote' : 'local', key, ctx);
        const keptAt = gsActivityTime(inL ? 'local' : 'remote', key, ctx);
        if (deletedAt >= keptAt) return;
        out.push(p);
    });
    return out;
}

function gsMergeIndex(localRaw, remoteRaw, ctx) {
    const L = gsParseIndex(localRaw);
    const R = gsParseIndex(remoteRaw);
    const B = ctx.hasBaseline ? gsParseIndex(ctx.baseIndex) : null;

    const order = Object.keys(L);
    Object.keys(R).forEach(function(n) { if (!gsOwn(L, n)) order.push(n); });

    const merged = {};
    order.forEach(function(note) {
        const inL = gsOwn(L, note), inR = gsOwn(R, note);
        if (!inL && !inR) return; // gone from both sides

        const known = ctx.hasBaseline && gsOwn(B, note);
        const lPages = inL ? gsPagesOf(L[note]) : [];
        const rPages = inR ? gsPagesOf(R[note]) : [];
        const bPages = known ? gsPagesOf(B[note]) : null;

        if (known && inL !== inR) {
            // The whole note was deleted on one device. Keep it only when the
            // other device has worked on it since that deletion.
            const all = lPages.concat(rPages, bPages || []);
            const deletedAt = gsMaxActivity(inL ? 'remote' : 'local', note, all, ctx);
            const keptAt = gsMaxActivity(inL ? 'local' : 'remote', note, all, ctx);
            if (deletedAt >= keptAt) return; // deletion stands
            merged[note] = (inL ? lPages : rPages).slice();
            return;
        }

        merged[note] = gsMergePages(lPages, rPages, bPages, note, ctx);
    });
    return merged;
}

/* Pick the text of one page when both devices have it */
function gsPickValue(key, localVal, remoteVal, ctx) {
    if (localVal !== null && remoteVal !== null && String(localVal) === String(remoteVal)) return localVal;
    if (localVal === null) return remoteVal;
    if (remoteVal === null) return localVal;

    const lt = gsActivityTime('local', key, ctx);
    const rt = gsActivityTime('remote', key, ctx);
    if (lt !== rt) return lt > rt ? localVal : remoteVal; // newest edit wins

    // Same activity time → fall back to "who changed it since the last sync"
    const baseHash = ctx.baseHashes[key];
    if (baseHash !== undefined && baseHash !== null) {
        const lChanged = gsHash(localVal) !== baseHash;
        const rChanged = gsHash(remoteVal) !== baseHash;
        if (lChanged && !rChanged) return localVal;
        if (rChanged && !lChanged) return remoteVal;
    }
    return localVal;
}

function gsMergeFiles(localFiles, remoteFiles, mergedIndex, ctx) {
    // Only pages that survived the index merge keep their text
    const expected = {};
    Object.keys(mergedIndex).forEach(function(note) {
        gsPagesOf(mergedIndex[note]).forEach(function(p) {
            expected[gsFileKey(note, p)] = true;
        });
    });

    const keys = {};
    [localFiles || {}, remoteFiles || {}].forEach(function(src) {
        Object.keys(src).forEach(function(k) {
            if (k.indexOf(GS_FILE_PREFIX) === 0) keys[k] = true;
        });
    });

    const out = {};
    Object.keys(keys).forEach(function(k) {
        if (!expected[k]) return; // page no longer exists → drop its text
        const lv = gsOwn(localFiles || {}, k) ? localFiles[k] : null;
        const rv = gsOwn(remoteFiles || {}, k) ? remoteFiles[k] : null;
        const v = gsPickValue(k, lv, rv, ctx);
        if (v !== null) out[k] = v;
    });
    return out;
}

/* Both payloads must already be through gsNormalizePayload */
function gsMergePayloads(local, remote) {
    const ctx = gsBuildContext(remote);
    const mergedIndex = gsMergeIndex(local.notes, remote.notes, ctx);
    const mergedFiles = gsMergeFiles(local.files, remote.files, mergedIndex, ctx);
    return {
        notes: Object.keys(mergedIndex).length ? JSON.stringify(mergedIndex) : null,
        files: mergedFiles,
        times: gsMergeTimes(ctx.localTimes, ctx.remoteTimes)
    };
}

/* Uniform shape for local and downloaded payloads: strings only */
function gsNormalizePayload(p) {
    const files = {};
    const src = (p && p.files && typeof p.files === 'object') ? p.files : {};
    Object.keys(src).forEach(function(k) {
        if (k.indexOf(GS_FILE_PREFIX) !== 0) return;
        const v = src[k];
        files[k] = (typeof v === 'string') ? v : JSON.stringify(v);
    });
    let notes = p ? p.notes : null;
    if (notes !== null && notes !== undefined && typeof notes !== 'string') notes = JSON.stringify(notes);
    return {
        app: (p && p.app) || 'my-notepad-v2',
        version: (p && p.version) || GS_PAYLOAD_VERSION,
        savedAt: (p && p.savedAt) || new Date().toISOString(),
        notes: notes || null,
        files: files,
        times: (p && p.times && typeof p.times === 'object') ? p.times : {}
    };
}

function gsIsValidPayload(p) {
    return !!(p && typeof p === 'object' && !Array.isArray(p)) &&
        (typeof p.notes === 'string' || p.notes === null || typeof p.notes === 'object') &&
        (p.files === undefined || (p.files && typeof p.files === 'object'));
}

function gsPagesEqual(a, b) {
    const x = gsPagesOf(a), y = gsPagesOf(b);
    return x.length === y.length && x.every(function(v, i) { return v === y[i]; });
}

function gsIndexEqual(a, b) {
    const A = gsParseIndex(a), B = gsParseIndex(b);
    const ka = Object.keys(A), kb = Object.keys(B);
    if (ka.length !== kb.length) return false;
    return ka.every(function(k) { return gsOwn(B, k) && gsPagesEqual(A[k], B[k]); });
}

/* Content only — savedAt / times are metadata and always differ */
function gsSameContent(a, b) {
    if (!gsIndexEqual(a.notes, b.notes)) return false;
    const af = a.files || {}, bf = b.files || {};
    const ak = Object.keys(af), bk = Object.keys(bf);
    if (ak.length !== bk.length) return false;
    return ak.every(function(k) { return gsOwn(bf, k) && String(af[k]) === String(bf[k]); });
}

function gsResetEditor() {
    if (window.jQuery) {
        window.jQuery('#fileTitle').val('').prop('disabled', true);
        window.jQuery('#saveNote').text('');
    }
    // #fileText is a Quill container now — use app.js helpers when present
    if (typeof editorClear === 'function' && typeof editorEnable === 'function') {
        editorClear();
        editorEnable(false);
    } else if (window.jQuery) {
        window.jQuery('#fileText').val('').prop('disabled', true); // textarea fallback
    }
}

/* Write the merged state (only what actually differs) and re-render the
   sidebar / open page. Returns true when local data changed */
async function gsApplyMerged(merged) {
    let indexChanged = false;
    let filesChanged = false;

    const local = await stEntries(GS_FILE_PREFIX);
    const localKeys = Object.keys(local);
    const sets = {};
    const removes = [];

    localKeys.forEach(function(k) {
        if (!gsOwn(merged.files, k)) {
            removes.push(k);
            filesChanged = true;
        } else if (merged.files[k] !== local[k]) {
            sets[k] = merged.files[k];
            filesChanged = true;
        }
    });
    Object.keys(merged.files).forEach(function(k) {
        if (local[k] == null) {
            sets[k] = merged.files[k];
            filesChanged = true;
        }
    });

    const currentIndex = await stGet(GS_INDEX_KEY);
    const nextIndex = merged.notes || null;
    if ((currentIndex || null) !== nextIndex) {
        if (nextIndex) sets[GS_INDEX_KEY] = nextIndex;
        else removes.push(GS_INDEX_KEY);
        indexChanged = true;
    }

    // one transaction for the whole merge — a partial merge is never observable
    if (Object.keys(sets).length || removes.length) {
        const ok = await stBatch(sets, removes);
        if (!ok) {
            console.error('[GS] failed to write merged state');
            return false;
        }
    }

    gsWriteTimes(gsMergeTimes(gsReadTimes(), merged.times));

    if (!indexChanged && !filesChanged) return false;
    await gsRefreshAfterMerge(indexChanged, filesChanged);
    return true;
}

async function gsRefreshAfterMerge(indexChanged, filesChanged) {
    // activeNote / activePage / notes come from app.js — guard so sync still
    // works (and never throws) if app.js has not loaded
    const hasApp = typeof activeNote !== 'undefined';

    if (indexChanged) {
        if (typeof loadNotesFromStorage === 'function') notes = await loadNotesFromStorage();
        if (hasApp) {
            const idx = (typeof notes === 'object' && notes) ? notes : {};
            if (activeNote && !gsOwn(idx, activeNote)) {
                activeNote = '';
                activePage = '';
                gsResetEditor();
            } else if (activeNote && activePage && gsPagesOf(idx[activeNote]).indexOf(activePage) === -1) {
                activePage = '';
                gsResetEditor();
            }
        }
        if (typeof showIndex === 'function') showIndex();
    }

    if (!filesChanged || !hasApp) return;
    const editor = document.getElementById('fileText');
    const saveBtn = document.getElementById('saveNote');
    if (!editor || !activeNote || !activePage) return;
    // Never overwrite text the user is currently typing
    const editing = (typeof editorEnabled === 'function') ? editorEnabled() : !editor.disabled;
    if (editing && saveBtn && saveBtn.textContent.trim() === 'Save') return;

    const data = (typeof getFileFromStorage === 'function') ? await getFileFromStorage(activeNote, activePage) : {};
    if (data && typeof data === 'object' && gsOwn(data, 'text_note')) {
        // viewPage() loads the content into the Quill editor itself
        if (typeof viewPage === 'function') viewPage(data);
        else editor.value = data.text_note || ''; // app.js missing: textarea fallback
    } else {
        gsResetEditor();
    }
}

/* --------------------------- sync / restore ----------------------------- */

async function gsSyncToDrive(interactive, retried) {
    if (!gsUser) return false;
    if (gsScopeSwitching) return false; // the scope is mid-swap: never build a payload across it
    const token = await gsEnsureToken(interactive);
    if (!token) {
        gsLogEvent(interactive ? 'Sync now got no token' : 'auto-sync skipped', 'no Google token available');
        const granted = localStorage.getItem(GS_GRANTED_KEY) === '1';
        if (interactive) {
            // Don't overwrite a more specific error set during the token request
            try {
                if (!localStorage.getItem(GS_ERROR_KEY)) {
                    gsSetError('Drive permission not granted yet — a Google popup must open and be approved. If none appeared, allow popups for this site.');
                }
            } catch (e) { /* ignore */ }
            gsToast('Google permission is required to sync.', 'danger');
        } else if (!granted && !gsConsentHintShown) {
            gsConsentHintShown = true;
            gsToast('Google sync needs one-time permission — tap "Sync now" in the sidebar.', 'info');
        } else if (granted) {
            /* Auto-sync must say WHY it stopped. The sidebar (where the error
               lives) sits behind the ☰ drawer on phones, and the old hint was
               skipped because signing in already marked it as shown — so a
               phone just looked like it had silently stopped syncing. */
            const now = Date.now();
            if (now - gsAutoToastAt > 120000) {   // at most one nudge per 2 min
                gsAutoToastAt = now;
                gsToast('Auto-sync paused — open the menu (☰) and tap "Sync now" to reconnect Google Drive.', 'info');
            }
        }
        return false;
    }
    gsSyncInFlight = true;
    gsSetSyncing(true);
    try {
        const local = gsNormalizePayload(await gsBuildPayload());
        const fileId = await gsFindBackup(token);

        /* Drive already has a backup → fetch it and merge BEFORE overwriting */
        if (fileId) {
            let remoteRaw;
            try {
                remoteRaw = await gsDownload(token, fileId);
            } catch (e) {
                // Never overwrite a backup that could not be read
                const err = new Error('Could not read the existing Google Drive backup, so nothing was overwritten — ' + (e.message || e));
                err.status = e && e.status; // keep 401 so the sync can renew + retry
                throw err;
            }
            if (!gsIsValidPayload(remoteRaw)) {
                throw new Error('The file in Google Drive is not a my-notebook backup — nothing was overwritten. Rename or delete it in Drive, then sync again.');
            }
            const remote = gsNormalizePayload(remoteRaw);
            const pulled = await gsApplyMerged(gsMergePayloads(local, remote));
            const payload = gsNormalizePayload(await gsBuildPayload()); // rebuilt = merged state

            if (gsSameContent(payload, remote)) {
                gsSaveBaseline(payload);
                gsMarkSynced();
                gsStoreLocalCopy(payload);
                if (pulled) gsToast('Merged changes from Google Drive.', 'info');
                else if (interactive) gsToast('Already up to date with Google Drive.', 'success');
                return true;
            }

            await gsUpdateFile(token, fileId, payload);
            gsSaveBaseline(payload);
            gsMarkSynced();
            gsStoreLocalCopy(payload);
            if (interactive) gsToast(pulled ? 'Merged with Google Drive and synced.' : 'Synced to Google Drive.', 'success');
            else if (pulled) gsToast('Merged changes from Google Drive.', 'info');
            return true;
        }

        /* No backup yet → first upload */
        await gsCreateFile(token, local);
        gsSaveBaseline(local);
        gsMarkSynced();
        gsStoreLocalCopy(local);
        if (interactive) gsToast('Synced to Google Drive.', 'success');
        return true;
    } catch (e) {
        // Drive rejected the token (expired / revoked despite our own clock):
        // renew it silently and run the whole sync once more
        if (e && e.status === 401 && !retried) {
            console.warn('[GS] access token rejected by Drive — refreshing it and retrying');
            gsLogEvent('token rejected by Drive', 'renewing it and retrying once');
            gsInvalidateToken();
            return await gsSyncToDrive(interactive, true);
        }
        console.error('[GS] sync failed:', e);
        gsLogEvent('sync failed', (e && e.message) || String(e));
        gsSetError(e.message || String(e));
        if (interactive) gsToast('Google sync failed: ' + (e.message || e), 'danger');
        return false;
    } finally {
        gsSyncInFlight = false;
        gsSetSyncing(false);
    }
}

async function gsApplyPayload(payload) {
    // Remove every local file entry, then write the backup's entries —
    // one transaction so a restore is all-or-nothing
    const local = await stEntries(GS_FILE_PREFIX);
    const sets = {};
    const removes = Object.keys(local);

    Object.keys(payload.files || {}).forEach(function(k) {
        if (k.indexOf(GS_FILE_PREFIX) !== 0) return;
        const v = payload.files[k];
        sets[k] = typeof v === 'string' ? v : JSON.stringify(v);
    });

    if (payload.notes) {
        sets[GS_INDEX_KEY] = typeof payload.notes === 'string' ? payload.notes : JSON.stringify(payload.notes);
    } else {
        removes.push(GS_INDEX_KEY);
    }

    const ok = await stBatch(sets, removes);
    if (!ok) throw new Error('Could not write the restored backup to storage');

    // Keep the newest edit time for every restored key
    gsWriteTimes(gsMergeTimes(gsReadTimes(), payload.times || {}));

    // Reset the open editor (its note/file may no longer exist) and re-render
    if (typeof loadNotesFromStorage === 'function') notes = await loadNotesFromStorage();
    activeNote = '';
    activePage = '';
    gsResetEditor(); // clears the title, the Quill editor and the save button
    if (typeof showIndex === 'function') showIndex();
}

async function gsRestoreFromGoogle() {
    if (!gsUser || gsScopeSwitching) return;

    /* Drive is the preferred source, but a restore must also work when it
       cannot be reached: the per-account offline copy written after the
       last successful sync takes over (no token / offline / file gone). */
    let payload = null;
    let source = null;
    let driveError = null;
    let token = null;

    try {
        token = await gsEnsureToken(true);
    } catch (e) {
        driveError = e;
    }

    if (token) {
        try {
            const fileId = await gsFindBackup(token);
            if (fileId) {
                payload = await gsDownload(token, fileId);
                source = 'Google Drive';
            }
        } catch (e) {
            driveError = e; // unreadable or offline → try the local copy
        }
    }

    if (!payload && typeof stGet === 'function') {
        try {
            const raw = await stGet(GS_LOCAL_COPY_KEY);
            const parsed = raw ? JSON.parse(raw) : null;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                payload = parsed;
                source = 'the local offline copy';
            }
        } catch (e) { /* ignore */ }
    }

    if (!payload) {
        if (!token) gsToast('Google permission is required to restore.', 'danger');
        else if (driveError) {
            console.error('[GS] restore failed:', driveError);
            gsSetError(driveError.message || String(driveError));
            gsToast('Restore failed: ' + (driveError.message || driveError), 'danger');
        } else {
            gsToast('No backup found in your Google Drive.', 'warning');
        }
        return;
    }

    try {
        const valid = payload &&
            (typeof payload.notes === 'string' || payload.notes === null || typeof payload.notes === 'object') &&
            (payload.files === undefined || typeof payload.files === 'object');
        if (!valid) throw new Error('Backup file is not valid');

        const when = payload.savedAt ? new Date(payload.savedAt).toLocaleString() : 'an unknown time';
        if (!confirm('Restore backup from ' + when + ' (' + source + ')?\n\nYour current notes will be replaced.')) return;

        await gsApplyPayload(payload);
        gsToast('Backup restored from ' + source + '.', 'success');
        scheduleSync(); // refresh the baseline so the header dot turns green
    } catch (e) {
        console.error('[GS] restore failed:', e);
        gsSetError(e.message || String(e));
        gsToast('Restore failed: ' + (e.message || e), 'danger');
    }
}

/* ------------------------------ auto sync ------------------------------- */

// Called by app.js after every successful save (debounced)
function scheduleSync() {
    if (!gsUser || gsScopeSwitching) return;
    clearTimeout(gsSyncTimer);
    gsSyncTimer = setTimeout(function() {
        gsSyncToDrive(false);
    }, 8000);
}

/* Mobile browsers freeze timers while the app is backgrounded, so the 8s
   debounce above often never fires — and the one-hour access token expires
   while the phone is in a pocket. Renew (silently) and sync as soon as the
   app is visible again, which is what makes auto-sync recover on phones. */
function gsResumeSync() {
    if (!gsUser || gsSyncInFlight || gsTokenRequest) return;   // busy
    if (document.visibilityState === 'hidden') return;
    if (localStorage.getItem(GS_GRANTED_KEY) !== '1') return;  // never connected
    if (gsToken && Date.now() < gsTokenExpiresAt) return;      // token still valid
    if (Date.now() < gsSilentRetryAt) return;                  // cooldown after a failure
    clearTimeout(gsSyncTimer);
    gsSyncTimer = null;
    gsLogEvent('app came back to the front', 'Google token had expired — renewing');
    gsSyncToDrive(false);
}

/* --------------------------------- init --------------------------------- */

function gsWhenGisReady(callback, tries) {
    if (window.google && google.accounts && google.accounts.id && google.accounts.oauth2) {
        callback();
        return;
    }
    if ((tries || 0) > 50) {
        console.error('[GS] Google Identity Services did not load. Check network / ad-blocker.');
        return;
    }
    setTimeout(function() { gsWhenGisReady(callback, (tries || 0) + 1); }, 100);
}

/* One marker per page load. If it appears between "asking Google for a token"
   and the next attempt, the phone reloaded/killed the page while a request
   was in flight — that request dies with the page and never records an
   outcome, which is what a missing terminal line means */
try {
    gsLogEvent('page loaded', (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
        ? 'installed app (full screen)' : 'browser tab');
} catch (e) { /* ignore */ }

/* A full-page Google sign-in returns to this URL with #access_token=... in
   the fragment — take it before anything else looks at stored state */
try { gsConsumeFragment(); } catch (e) { console.warn('[GS] fragment handling failed', e); }

window.addEventListener('load', function() {
    gsUser = gsReadUser();
    if (gsUser) gsLoadToken();
    gsUpdateUserUi();
    gsRenderError();
    gsRenderEvents();
    gsHandleRedirectReturn();

    /* The storage scope must match the signed-in account before anything
       builds a payload — they disagree only after a crash mid-switch or
       right after upgrading to the per-account version. The sidebar may
       have rendered the other notebook meanwhile, so re-render if it moved. */
    const scopeReady = (typeof gsReconcileScope === 'function')
        ? gsReconcileScope().catch(function(e) {
            console.warn('[GS] scope reconcile failed', e);
            return false;
        })
        : Promise.resolve(false);

    scopeReady.then(function(changed) {
        if (changed) gsReloadNotesAfterScopeChange();

        // Returned from a full-page Google sign-in with a fresh token → carry on
        // with the sync that could not be finished before the redirect
        let wantsResume = gsResumeAfterAuth;
        try { wantsResume = wantsResume || sessionStorage.getItem(GS_RESUME_KEY) === '1'; } catch (e) { /* ignore */ }
        if (wantsResume) {
            gsResumeAfterAuth = false;
            try { sessionStorage.removeItem(GS_RESUME_KEY); } catch (e) { /* ignore */ }
            if (gsUser && gsToken && Date.now() < gsTokenExpiresAt) {
                gsLogEvent('resuming the sync that was waiting for the sign-in');
                gsSyncToDrive(false).then(function(ok) {
                    if (ok) gsToast('Synced to Google Drive.', 'success');
                });
            }
        }
    });

    gsWhenGisReady(function() {
        try {
            google.accounts.id.initialize({
                client_id: GS_CONFIG.clientId,
                callback: gsHandleCredential
            });
            const btnContainer = document.getElementById('gsGoogleBtn');
            if (btnContainer) {
                google.accounts.id.renderButton(btnContainer, {
                    theme: 'outline',
                    size: 'medium',
                    text: 'signin_with'
                });
            }
            gsTokenClient = google.accounts.oauth2.initTokenClient({
                client_id: GS_CONFIG.clientId,
                scope: GS_CONFIG.scope,
                // Per-request "callback" is NOT supported by GIS — every token
                // response is delivered to this global callback only
                callback: gsDeliverToken
            });
        } catch (e) {
            console.error('[GS] Init failed — check GS_CONFIG.clientId:', e);
        }
    });

    const syncBtn = document.getElementById('gsSyncNow');
    if (syncBtn) syncBtn.addEventListener('click', function() { gsSyncToDrive(true); });

    const restoreBtn = document.getElementById('gsRestore');
    if (restoreBtn) restoreBtn.addEventListener('click', gsRestoreFromGoogle);

    const signOutBtn = document.getElementById('gsSignOut');
    if (signOutBtn) signOutBtn.addEventListener('click', gsSignOut);

    // Keep "Last synced: x ago" fresh
    setInterval(function() { if (gsUser) gsRenderLastSync(); }, 60000);

    // Coming back to the app (tab focus, returning from the background on a
    // phone) is the moment to renew an expired token and catch up on sync
    if (document.addEventListener) {
        document.addEventListener('visibilitychange', function() {
            if (!document.hidden) gsResumeSync();
        });
    }
    window.addEventListener('pageshow', gsResumeSync);
    window.addEventListener('focus', gsResumeSync);
});

/* --------------------- debug handle (console use) ----------------------- */
window.myNotepadGoogle = {
    state: function() {
        return {
            signedIn: !!gsUser,
            name: gsUser ? gsUser.name : null,
            scope: (typeof stGetScope === 'function') ? stGetScope() : null,
            clientIdSet: GS_CONFIG.clientId.indexOf('YOUR_CLIENT_ID') !== 0,
            grantedBefore: localStorage.getItem(GS_GRANTED_KEY) === '1',
            tokenValid: !!(gsToken && Date.now() < gsTokenExpiresAt),
            tokenExpiresInSec: gsToken ? Math.max(0, Math.round((gsTokenExpiresAt - Date.now()) / 1000)) : 0,
            lastSync: localStorage.getItem(GS_LAST_SYNC_KEY),
            hasBaseline: !!gsLoadBaseline(),
            baselineAt: (gsLoadBaseline() || {}).savedAt || null,
            trackedTimes: Object.keys(gsReadTimes()).length,
            silentRenewPausedForSec: Math.max(0, Math.round((gsSilentRetryAt - Date.now()) / 1000)),
            lastError: localStorage.getItem(GS_ERROR_KEY) || null
        };
    },
    sync: function() { return gsSyncToDrive(true); },
    /* Last sync/token steps — what the sidebar "Sync details" shows */
    events: function() {
        try { return JSON.parse(localStorage.getItem(GS_EVENTS_KEY) || '[]'); } catch (e) { return []; }
    },
    /* Force a token renewal — proves auto-sync can recover after expiry */
    refreshToken: function() {
        gsInvalidateToken();
        return gsEnsureToken(true).then(function(t) {
            if (!t) return 'renewal failed — check myNotepadGoogle.state().lastError';
            return 'token renewed, expires in ' + Math.max(0, Math.round((gsTokenExpiresAt - Date.now()) / 1000)) + 's';
        });
    },
    restore: function() { return gsRestoreFromGoogle(); },
    signOut: function() { gsSignOut(); },
    /* Dry-run of the merge: downloads the Drive backup and reports what a
       sync would change locally, without uploading anything */
    mergePreview: function() {
        const token = gsToken || gsLoadToken();
        if (!token) return Promise.resolve('No access token — click "Sync now" once first.');
        return gsFindBackup(token).then(function(fileId) {
            if (!fileId) return 'No backup on Drive yet — first sync just uploads the local data.';
            return gsDownload(token, fileId).then(async function(remoteRaw) {
                if (!gsIsValidPayload(remoteRaw)) return { error: 'Existing Drive file is not a my-notebook backup.' };
                const local = gsNormalizePayload(await gsBuildPayload());
                const remote = gsNormalizePayload(remoteRaw);
                const merged = gsMergePayloads(local, remote);
                const remoteIdx = gsParseIndex(remote.notes);
                const mergedIdx = gsParseIndex(merged.notes);
                const localIdx = gsParseIndex(local.notes);
                const added = Object.keys(mergedIdx).filter(function(n) { return !gsOwn(localIdx, n); });
                const removed = Object.keys(localIdx).filter(function(n) { return !gsOwn(mergedIdx, n); });
                const changed = Object.keys(merged.files).filter(function(k) {
                    return String(local.files[k]) !== String(merged.files[k]);
                });
                return {
                    wouldUpload: !gsSameContent(gsNormalizePayload({
                        notes: merged.notes, files: merged.files, savedAt: local.savedAt, times: merged.times
                    }), remote),
                    notesFromDrive: added,
                    notesRemovedHere: removed,
                    pagesPulledFromDrive: changed,
                    mergedNoteCount: Object.keys(mergedIdx).length,
                    remoteNoteCount: Object.keys(remoteIdx).length
                };
            });
        });
    },
    // Ask Drive directly with the current token and print the raw answer
    probe: function() {
        const token = gsToken || gsLoadToken();
        if (!token) {
            console.log('[probe] No access token yet — click "Sync now" and approve once, then re-run myNotepadGoogle.probe()');
            return Promise.resolve(null);
        }
        const url = 'https://www.googleapis.com/drive/v3/files?q=' +
            encodeURIComponent("name='" + GS_CONFIG.backupFileName + "' and trashed=false") +
            '&fields=files(id,name,modifiedTime)';
        return fetch(url, { headers: gsAuthHeaders(token) }).then(function(r) {
            console.log('[probe] HTTP', r.status, r.statusText);
            return r.text().then(function(t) {
                try { console.log('[probe] body', JSON.parse(t)); }
                catch (e) { console.log('[probe] body', t); }
                return t;
            });
        });
    }
};
