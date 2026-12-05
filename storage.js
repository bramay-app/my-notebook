/* storage.js — IndexedDB backend for the note data
   (notes_index, note_file_*, recent_files).

   Why: localStorage is capped at roughly 5MB per origin, which a notepad
   eventually hits (and then saves start failing silently). IndexedDB has no
   such small quota. The tiny google_sync_* flags deliberately stay in
   localStorage — they are read synchronously while rendering the status dot.

   Nothing about the DATA changes: keys, the payload shape
   (note_name / page_name / text_note) and the Google Drive backup format are
   byte-identical — only where the raw strings are kept moves. Values are
   stored as the exact strings localStorage used to hold, so the Drive sync
   round-trip is unchanged.

   IndexedDB is async, so every helper returns a Promise. If the database
   cannot open (ancient browser, some private-mode windows) the module falls
   back to localStorage and the app behaves exactly as it did before.

   First load migrates existing localStorage note data: copy into IndexedDB,
   read every key back, and only delete the localStorage copy once the
   IndexedDB value matches byte for byte — a copy is never removed before its
   replacement is proven. On any verification failure nothing is deleted and
   the session falls back to localStorage. */

(function () {
    'use strict';

    // Same strings app.js uses (this file loads first, so they are repeated
    // here — google-sync.js does the same for notes_index).
    const NOTES_INDEX = 'notes_index';
    const RECENT_FILES = 'recent_files';

    const DB_NAME = 'my-notepad-v2';
    const DB_VERSION = 1;
    const STORE = 'kv'; // records: { k: <storage key>, v: <raw string> }

    let db = null;
    let mode = 'ls'; // 'idb' once the database is open, else 'ls'
    let readyPromise = null;

    /* --------------------------- account scope ----------------------------
       Note data is partitioned per Google account so switching accounts can
       never mix two notebooks, and the signed-out notebook stays separate.
       `data_scope` (localStorage, read synchronously) holds the active scope
       id: '' = signed out, otherwise the account's Google `sub`. With an
       active scope every physical key is prefixed "<scope>::"; with no scope
       the keys are byte-identical to the old ones, so a signed-out install
       behaves exactly as before. The API keeps taking BARE keys — only the
       physical storage is prefixed — so callers and the Drive backup payload
       are unchanged. */
    const SCOPE_KEY = 'data_scope';
    let scope = '';
    try { scope = localStorage.getItem(SCOPE_KEY) || ''; } catch (e) { scope = ''; }

    function scopePfx() { return scope ? scope + '::' : ''; }
    function physKey(key) { return scopePfx() + key; }
    function bareKey(key) {
        const i = typeof key === 'string' ? key.indexOf('::') : -1;
        return i > 0 ? key.slice(i + 2) : key;
    }

    function isNoteKey(key) {
        const bare = bareKey(key);
        return bare === NOTES_INDEX || bare === RECENT_FILES || bare.indexOf('note_file_') === 0;
    }

    /* Does this PHYSICAL key belong to the active scope? Note names can never
       contain ":" (normalizeNameInput strips it), so any "::" marks a key
       owned by some account scope. */
    function inActiveScope(key) {
        if (scope) return key.indexOf(scope + '::') === 0;
        return key.indexOf('::') === -1;
    }

    /* ------------------------------ IndexedDB ------------------------------ */

    function openDb() {
        return new Promise(function(resolve, reject) {
            if (!window.indexedDB) {
                reject(new Error('IndexedDB is not available'));
                return;
            }
            let req;
            try {
                req = indexedDB.open(DB_NAME, DB_VERSION);
            } catch (e) {
                reject(e);
                return;
            }
            req.onupgradeneeded = function() {
                const d = req.result;
                if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: 'k' });
            };
            req.onsuccess = function() { resolve(req.result); };
            req.onerror = function() { reject(req.error || new Error('IndexedDB open failed')); };
            req.onblocked = function() { reject(new Error('IndexedDB open blocked')); };
        });
    }

    function idbGet(key) {
        return new Promise(function(resolve, reject) {
            const tx = db.transaction(STORE, 'readonly');
            const req = tx.objectStore(STORE).get(key);
            req.onsuccess = function() { resolve(req.result ? req.result.v : null); };
            req.onerror = function() { reject(req.error); };
        });
    }

    function idbAll() {
        return new Promise(function(resolve, reject) {
            const tx = db.transaction(STORE, 'readonly');
            const req = tx.objectStore(STORE).getAll();
            req.onsuccess = function() { resolve(req.result || []); };
            req.onerror = function() { reject(req.error); };
        });
    }

    /* One readwrite transaction: fn(store) queues puts/deletes, the promise
       resolves only when the transaction has actually committed */
    function idbWrite(fn) {
        return new Promise(function(resolve, reject) {
            let tx;
            try {
                tx = db.transaction(STORE, 'readwrite');
                fn(tx.objectStore(STORE));
            } catch (e) {
                reject(e);
                return;
            }
            tx.oncomplete = function() { resolve(true); };
            tx.onerror = function() { reject(tx.error || new Error('IndexedDB write failed')); };
            tx.onabort = function() { reject(tx.error || new Error('IndexedDB write aborted')); };
        });
    }

    /* ------------------------------ migration ------------------------------ */

    /* Copy localStorage note data into IndexedDB, verify it, then delete the
       localStorage copy. Throws (→ localStorage fallback) if any key does not
       read back identically, in which case nothing is deleted. */
    async function migrateFromLocalStorage() {
        const ls = {}; // note keys currently in localStorage, raw values
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && isNoteKey(k)) ls[k] = localStorage.getItem(k);
            }
        } catch (e) {
            return; // storage blocked — nothing to migrate
        }
        const keys = Object.keys(ls);
        if (!keys.length) return;

        // localStorage only ever gets written while IndexedDB is unavailable,
        // so where the two disagree the localStorage copy is the newer one.
        const existing = {};
        (await idbAll()).forEach(function(rec) {
            if (rec && typeof rec.k === 'string') existing[rec.k] = rec.v;
        });
        const setMap = {};
        keys.forEach(function(k) { if (existing[k] !== ls[k]) setMap[k] = ls[k]; });
        if (Object.keys(setMap).length) {
            await idbWrite(function(store) {
                Object.keys(setMap).forEach(function(k) { store.put({ k: k, v: setMap[k] }); });
            });
        }

        /* If localStorage still holds the index, it is authoritative: a file
           deleted during a fallback session (written only to localStorage)
           must not resurface from an older IndexedDB copy. */
        const indexKey = physKey(NOTES_INDEX);
        if (ls[indexKey] !== undefined) {
            const stale = Object.keys(existing).filter(function(k) {
                return isNoteKey(k) && inActiveScope(k) && !ls.hasOwnProperty(k);
            });
            if (stale.length) {
                await idbWrite(function(store) {
                    stale.forEach(function(k) { store.delete(k); });
                });
            }
        }

        // read every key back before deleting anything
        const verified = [];
        for (const k of keys) {
            const v = await idbGet(k);
            if (v !== null && v === ls[k]) verified.push(k);
            else throw new Error('migration could not verify "' + k + '"');
        }
        verified.forEach(function(k) {
            try { localStorage.removeItem(k); } catch (e) { /* ignore */ }
        });
        console.log('[storage] migrated ' + verified.length + ' note key(s) from localStorage to IndexedDB');
    }

    /* -------------------------------- ready -------------------------------- */

    async function init() {
        try {
            db = await openDb();
            await migrateFromLocalStorage();
            mode = 'idb';
        } catch (e) {
            db = null;
            mode = 'ls';
            console.warn('[storage] IndexedDB unavailable — keeping localStorage:', e && e.message);
        }
        return mode;
    }

    /* Opens the database (once) and migrates old data. Every read/write goes
       through this first, so callers just await it. */
    function stReady() {
        if (!readyPromise) readyPromise = init();
        return readyPromise;
    }

    /* -------------------------------- API --------------------------------- */

    async function stGet(key) {
        await stReady();
        const k = physKey(key);
        if (mode === 'idb') return idbGet(k);
        try { return localStorage.getItem(k); } catch (e) { return null; }
    }

    async function stSet(key, value) {
        await stReady();
        const raw = String(value);
        const k = physKey(key);
        if (mode === 'idb') {
            try {
                await idbWrite(function(store) { store.put({ k: k, v: raw }); });
                return true;
            } catch (e) {
                console.error('Failed to store "' + key + '"', e);
                return false;
            }
        }
        try {
            localStorage.setItem(k, raw);
            return true;
        } catch (e) {
            console.error('Failed to store "' + key + '"', e);
            return false;
        }
    }

    async function stRemove(key) {
        await stReady();
        const k = physKey(key);
        if (mode === 'idb') {
            try { await idbWrite(function(store) { store.delete(k); }); } catch (e) { /* ignore */ }
            return;
        }
        try { localStorage.removeItem(k); } catch (e) { /* ignore */ }
    }

    /* All stored values whose key starts with prefix ({key: rawString}).
       With no prefix, every note-data key is returned. Keys come back BARE
       (scope prefix stripped) — they are handed straight back to stBatch /
       the Drive payload, which add the prefix themselves. Only the active
       scope is ever visible. */
    async function stEntries(prefix) {
        await stReady();
        const pfx = scopePfx();
        const want = pfx + (prefix || '');
        const out = {};
        if (mode === 'idb') {
            const all = await idbAll();
            all.forEach(function(rec) {
                if (!rec || typeof rec.k !== 'string' || rec.k.indexOf(want) !== 0) return;
                if (!inActiveScope(rec.k)) return;      // never leak another scope's keys
                if (!prefix && !isNoteKey(rec.k)) return;
                out[rec.k.slice(pfx.length)] = rec.v;
            });
            return out;
        }
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (!k || k.indexOf(want) !== 0 || !inActiveScope(k)) continue;
                if (prefix) out[k.slice(pfx.length)] = localStorage.getItem(k);
                else if (isNoteKey(k)) out[k.slice(pfx.length)] = localStorage.getItem(k);
            }
        } catch (e) { /* ignore */ }
        return out;
    }

    /* Apply several writes (and deletes) together — one transaction in
       IndexedDB, so a partial rename/merge can never be observed. */
    async function stBatch(setMap, removeKeys) {
        await stReady();
        const sets = setMap || {};
        const removes = removeKeys || [];
        const setPhys = {}, remPhys = [];
        Object.keys(sets).forEach(function(k) { setPhys[physKey(k)] = String(sets[k]); });
        removes.forEach(function(k) { remPhys.push(physKey(k)); });
        if (mode === 'idb') {
            try {
                await idbWrite(function(store) {
                    Object.keys(setPhys).forEach(function(k) { store.put({ k: k, v: setPhys[k] }); });
                    remPhys.forEach(function(k) { store.delete(k); });
                });
                return true;
            } catch (e) {
                console.error('Failed to write storage batch', e);
                return false;
            }
        }
        try {
            Object.keys(setPhys).forEach(function(k) { localStorage.setItem(k, setPhys[k]); });
            remPhys.forEach(function(k) { localStorage.removeItem(k); });
            return true;
        } catch (e) {
            console.error('Failed to write storage batch', e);
            return false;
        }
    }

    /* --------------------------- account scope ----------------------------
       stSetScope(next) moves the active scope. Two data moves happen around
       the switch:

         leaving an account  → its note set REPLACES the signed-out set
                               (sign-out shows the same notes the account
                               showed, and the next account seeds from them)
         entering an account for the first time (no note data yet)
                           → the signed-out set is COPIED in, so signing in
                               never makes notes disappear

       Once seeded, each account scope owns its data: nothing is ever merged
       between two account scopes, so switching accounts can only swap sets,
       never blend them. */

    function keyInScope(key, s) {
        if (s) return key.indexOf(s + '::') === 0;
        return key.indexOf('::') === -1;
    }

    async function scopeNoteSet(s) {
        const pfx = s ? s + '::' : '';
        const out = {};
        if (mode === 'idb') {
            (await idbAll()).forEach(function(rec) {
                if (rec && typeof rec.k === 'string' && rec.k.indexOf(pfx) === 0 &&
                    keyInScope(rec.k, s) && isNoteKey(rec.k)) {
                    out[rec.k.slice(pfx.length)] = rec.v;
                }
            });
            return out;
        }
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (!k || k.indexOf(pfx) !== 0 || !keyInScope(k, s) || !isNoteKey(k)) continue;
                out[k.slice(pfx.length)] = localStorage.getItem(k);
            }
        } catch (e) { /* ignore */ }
        return out;
    }

    async function scopeHasNotes(s) {
        const set = await scopeNoteSet(s);
        return Object.keys(set).length > 0;
    }

    /* Replace the note set of scope `target` with the note set of `source`
       (one IndexedDB transaction — never observable half-copied). */
    async function copyScopeSet(target, source) {
        const src = await scopeNoteSet(source);
        const tgtPfx = target ? target + '::' : '';
        const keep = {};
        Object.keys(src).forEach(function(bare) { keep[tgtPfx + bare] = String(src[bare]); });

        const stale = [];
        if (mode === 'idb') {
            (await idbAll()).forEach(function(rec) {
                if (rec && typeof rec.k === 'string' && rec.k.indexOf(tgtPfx) === 0 &&
                    keyInScope(rec.k, target) && isNoteKey(rec.k) && !keep.hasOwnProperty(rec.k)) {
                    stale.push(rec.k);
                }
            });
            try {
                await idbWrite(function(store) {
                    Object.keys(keep).forEach(function(k) { store.put({ k: k, v: keep[k] }); });
                    stale.forEach(function(k) { store.delete(k); });
                });
            } catch (e) {
                console.error('[storage] scope copy failed', e);
                return false;
            }
            return true;
        }
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && k.indexOf(tgtPfx) === 0 && keyInScope(k, target) && isNoteKey(k) && !keep.hasOwnProperty(k)) {
                    stale.push(k);
                }
            }
            Object.keys(keep).forEach(function(k) { localStorage.setItem(k, keep[k]); });
            stale.forEach(function(k) { localStorage.removeItem(k); });
            return true;
        } catch (e) {
            console.error('[storage] scope copy failed', e);
            return false;
        }
    }

    /* Sync is running: return the current scope without waiting for anything */
    function stGetScope() { return scope; }

    async function stSetScope(next) {
        next = next || '';
        if (next === scope) return scope;
        await stReady();

        if (scope) await copyScopeSet('', scope);           // account → signed-out set
        if (next && !(await scopeHasNotes(next))) {         // first entry: seed from it
            await copyScopeSet(next, '');
        }

        scope = next;
        try { localStorage.setItem(SCOPE_KEY, scope); } catch (e) { /* ignore */ }
        return scope;
    }

    /* 'idb' or 'ls' — for tests and the console */
    function stMode() { return mode; }

    window.stReady = stReady;
    window.stGet = stGet;
    window.stSet = stSet;
    window.stRemove = stRemove;
    window.stEntries = stEntries;
    window.stBatch = stBatch;
    window.stGetScope = stGetScope;
    window.stSetScope = stSetScope;
    window.stMode = stMode;
})();
