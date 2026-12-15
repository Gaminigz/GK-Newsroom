// Run: npm run 30da:test (or node --test src/lib/thirtyda-review.test.mjs)
// App review accounts (owner 2026-10-14, src/lib/thirtyda-review.mjs): the two worlds both ways, the review code only
// for a review account's mock number and only while the switch is ON, the PIN set exactly as the app sets one, turning a
// profile into a review account and back, what the admin page shows (never a real number in full), and the admin
// routes' sign-in / Origin gates. In-memory Mongo stand-in: no database, no network, no real key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync as readSource } from 'node:fs';
import crypto from 'node:crypto';

process.env.THIRTYDA_SECRET_KEY ||= crypto.randomBytes(32).toString('hex');

const {
  REVIEW, REVIEW_MAX, REVIEW_DEFAULTS, REVIEW_SPOTS, REVIEW_PLACE, reviewSpotFor, REVIEW_CODE, REVIEW_SWITCH, REVIEW_WRONG_MAX, isReview, sameWorld, worldFilter, pairsInWorld,
  maskTail, spacedPhone, waysOf, profileRow, reviewNotes, reviewSwitch, setReviewSwitch, newReviewCode, reviewCodeView, sameCode,
  tryCounter, reviewAccountFor, checkReviewCode, makeReviewAccount, stopReviewAccount, reviewPinOf, reviewView, ReviewError,
  reviewAccountForPin, reviewPinCheck, reviewPinProbe, REVIEW_PIN_TRIES,
} = await import('./thirtyda-review.mjs');
const { verifyPin, hashPin, whileLocked } = await import('./thirtyda-pin.mjs');
const { SETTINGS_COLLECTION, clearSettingsCache } = await import('./thirtyda-settings.mjs');
const { normalizePhone } = await import('./thirtyda-app.mjs');

// ---------------------------------------------------------------- an in-memory Mongo, just enough

const get = (doc, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc);
const val = (v) => (v instanceof Date ? v.getTime() : v);
// An array asked for matches that exact array (Mongo: same length, same order), as the photo writes ask for the list read.
const eq = (v, want) => (want === null ? v == null
  : Array.isArray(want) ? Array.isArray(v) && v.length === want.length && v.every((x, i) => eq(x, want[i]))
    : Array.isArray(v) ? v.some((x) => val(x) === val(want)) : val(v) === val(want));
function matches(doc, q) {
  for (const [k, cond] of Object.entries(q || {})) {
    if (k === '$or') { if (!cond.some((c) => matches(doc, c))) return false; continue; }
    const v = get(doc, k);
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond) && Object.keys(cond).some((x) => x.startsWith('$'))) {
      for (const [op, want] of Object.entries(cond)) {
        if (op === '$exists' && (v !== undefined) !== want) return false;
        if (op === '$gte' && !(v != null && val(v) >= val(want))) return false;
        if (op === '$ne' && eq(v, want)) return false;
        if (op === '$in' && !want.some((w) => eq(v, w))) return false;
      }
    } else if (!eq(v, cond)) return false;
  }
  return true;
}
function setPath(doc, path, value) {
  const keys = path.split('.');
  let o = doc;
  for (const k of keys.slice(0, -1)) o = (o[k] ??= {});
  o[keys.at(-1)] = structuredClone(value);
}
function unsetPath(doc, path) {
  const keys = path.split('.');
  let o = doc;
  for (const k of keys.slice(0, -1)) { o = o?.[k]; if (o == null) return; }
  delete o[keys.at(-1)];
}
function apply(doc, u) {
  for (const [k, v] of Object.entries(u.$set || {})) setPath(doc, k, v);
  for (const k of Object.keys(u.$unset || {})) unsetPath(doc, k);
  for (const [k, v] of Object.entries(u.$inc || {})) setPath(doc, k, (Number(get(doc, k)) || 0) + v);
}
function fakeDb() {
  const cols = new Map();
  const collection = (name) => {
    if (!cols.has(name)) {
      const docs = new Map();
      const all = (q) => [...docs.values()].filter((x) => matches(x, q));
      const uniquePhone = (doc, id) => name === 'thirtyda_users' && doc.phone && [...docs.values()].some((x) => x._id !== id && x.phone === doc.phone);
      cols.set(name, {
        docs,
        async findOne(q) { const x = all(q)[0]; return x ? structuredClone(x) : null; },
        find(q) { return { async toArray() { return all(q).map((x) => structuredClone(x)); } }; },
        async countDocuments(q) { return all(q).length; },
        async insertOne(doc) { docs.set(doc._id, structuredClone(doc)); return { insertedId: doc._id }; },
        async updateOne(q, u, opts = {}) {
          const x = all(q)[0];
          if (!x && opts.upsert) {
            const d = { _id: q._id };
            apply(d, u);
            docs.set(d._id, d);
            return { matchedCount: 0, upsertedCount: 1 };
          }
          if (!x) return { matchedCount: 0, modifiedCount: 0 };
          const next = structuredClone(x);
          apply(next, u);
          if (uniquePhone(next, x._id)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
          docs.set(x._id, next);
          return { matchedCount: 1, modifiedCount: 1 };
        },
        async replaceOne(q, doc, opts = {}) {
          const x = all(q)[0];
          if (!x && !opts.upsert) return { matchedCount: 0 };
          docs.set(doc._id ?? x._id, structuredClone(doc));
          return { matchedCount: x ? 1 : 0 };
        },
        async deleteMany(q) { const xs = all(q); xs.forEach((x) => docs.delete(x._id)); return { deletedCount: xs.length }; },
      });
    }
    return cols.get(name);
  };
  return { collection, docs: (name) => [...collection(name).docs.values()] };
}

const PIN_HASH_OLD = 'scrypt$16384$8$1$c2FsdHNhbHRzYWx0c2FsdA$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g';
/** Dara (real number + PIN + Google, 3 photos, Level 3), Sophea (4 photos), Kk (no phone), Nn (blocked). */
async function world() {
  clearSettingsCache();
  const d = fakeDb();
  const users = d.collection('thirtyda_users');
  await users.insertOne({
    _id: 'U-10001', name: 'Dara', birthYear: 1985, level: 3, photos: ['a'.repeat(32), null, 'b'.repeat(32), 'c'.repeat(32)],
    phone: '+85512345678', phoneVia: 'telegram', verified: { phone: true, gmail: true }, signin: { google: { id: 'g1', email: 'dara@example.com' } },
    pinHash: PIN_HASH_OLD, pinAt: new Date('2026-10-01'), createdAt: new Date('2026-10-01'),
  });
  await users.insertOne({
    _id: 'U-10002', name: 'Sophea', birthYear: 1988, level: 3, photos: ['d'.repeat(32), 'e'.repeat(32), 'f'.repeat(32), '1'.repeat(32)],
    phone: '+85598765432', verified: { phone: true }, createdAt: new Date('2026-10-02'),
  });
  await users.insertOne({ _id: 'U-10003', name: 'kk', level: 1, photos: ['2'.repeat(32)], verified: {}, createdAt: new Date('2026-10-10') });
  await users.insertOne({ _id: 'U-10004', name: 'nn', level: 1, photos: [], verified: {}, blocked: true, createdAt: new Date('2026-10-11') });
  await d.collection('thirtyda_pairs').insertOne({ _id: 'P-1', members: ['U-10001', 'U-10002'], a: 'U-10001', b: 'U-10002', stage: 'l3_open', level: 3 });
  await d.collection('thirtyda_pairs').insertOne({ _id: 'P-2', members: ['U-10001', 'U-10003'], a: 'U-10001', b: 'U-10003', stage: 'l1', level: 1 });
  return d;
}
const [DARA_PHONE, SOPHEA_PHONE] = REVIEW_DEFAULTS.map((x) => x.phone);

// ---------------------------------------------------------------- the two worlds

test('worlds: review profiles see only review profiles; real people and guests never see them', () => {
  const real = { _id: 'U-1' };
  const review = { _id: 'U-2', demo: REVIEW };
  const other = { _id: 'U-3', demo: REVIEW };
  assert.equal(isReview(review), true);
  assert.equal(isReview(real), false);
  assert.equal(isReview(null), false, 'a guest is the real world');
  assert.equal(isReview({ demo: 'Review' }), false, 'only the exact mark');
  assert.equal(sameWorld(real, review), false, 'a real person never sees a review account');
  assert.equal(sameWorld(review, real), false, 'a review account never sees a real person');
  assert.equal(sameWorld(null, review), false, 'a guest never sees a review account');
  assert.equal(sameWorld(null, real), true);
  assert.equal(sameWorld(review, other), true, 'two review accounts see each other');
  assert.equal(sameWorld(real, { _id: 'U-4' }), true);
  assert.deepEqual(worldFilter(review), { demo: REVIEW });
  assert.deepEqual(worldFilter(real), { demo: { $ne: REVIEW } });
  assert.deepEqual(worldFilter(null), { demo: { $ne: REVIEW } }, 'a guest: real profiles only');
});

test('worlds: conversations are kept only inside one world (lists, heartbeat, pending count)', async () => {
  const d = await world();
  const dara = await d.collection('thirtyda_users').findOne({ _id: 'U-10001' });
  const pairs = d.docs('thirtyda_pairs');
  assert.deepEqual((await pairsInWorld(d, dara, pairs)).map((p) => p._id), ['P-1', 'P-2'], 'all real: both');
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10002' }, { $set: { demo: REVIEW } });
  assert.deepEqual((await pairsInWorld(d, dara, pairs)).map((p) => p._id), ['P-2'], 'real Dara: the pair with review Sophea is gone');
  const sophea = await d.collection('thirtyda_users').findOne({ _id: 'U-10002' });
  assert.deepEqual((await pairsInWorld(d, sophea, pairs.filter((p) => p.members.includes('U-10002')))).map((p) => p._id), [], 'review Sophea: not with real Dara');
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10001' }, { $set: { demo: REVIEW } });
  const dara2 = await d.collection('thirtyda_users').findOne({ _id: 'U-10001' });
  assert.deepEqual((await pairsInWorld(d, dara2, pairs)).map((p) => p._id), ['P-1'], 'both review: their pair works; the real one is gone');
  assert.deepEqual(await pairsInWorld(d, dara2, []), []);
});

test('the app checks the world in every route that shows or reaches a person (server-side, not only hiding)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./thirtyda-app.mjs', import.meta.url), 'utf8');
  const body = (name) => {
    const i = src.indexOf(`async function ${name}(`);
    assert.ok(i >= 0, name);
    return src.slice(i, src.indexOf('\n}\n', i));
  };
  assert.match(body('nearby'), /worldFilter\(me\)/, 'Nearby');
  assert.match(body('guestNearby'), /worldFilter\(me\)/, 'guest cards');
  assert.match(body('person'), /sameWorld\(me, u\)/, 'a profile');
  assert.match(body('getPhoto'), /sameWorld\(me, owner\)/, 'photos');
  assert.match(body('createPair'), /sameWorld\(me, other\)/, 'start a conversation');
  assert.match(body('pairFor'), /sameWorld\(me, (other|stored)\)/, 'every conversation route (read and write)');
  for (const fn of ['listPairs', 'heartbeat', 'pendingCount']) assert.match(body(fn), /pairsInWorld\(d, me,/, fn);
  assert.match(body('signInWithPhone'), /if \(isReview\(user\)\) throw phoneInUse\(\)/, 'a review number never signs in by a code or Telegram');
  assert.match(body('sendCode'), /refuseReviewNumber\(d, phone\)/);
  assert.match(body('telegramStart'), /refuseReviewNumber\(d, phone\)/);
});

test('a signed-in review account adds or changes no way in: its number stays the admin\'s, no Google / Facebook / TikTok', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./thirtyda-app.mjs', import.meta.url), 'utf8');
  const body = (name) => {
    const i = src.indexOf(`async function ${name}(`);
    assert.ok(i >= 0, name);
    return src.slice(i, src.indexOf('\n}\n', i));
  };
  // Proving a number (verify-code, the Telegram bot's status) from a review account: refused before anything is written.
  const phone = body('signInWithPhone');
  assert.ok(phone.indexOf('if (isReview(me)) throw reviewFixed();') >= 0, 'signInWithPhone refuses a review account');
  assert.ok(phone.indexOf('if (isReview(me)) throw reviewFixed();') < phone.indexOf('users.updateOne('), '…before any write');
  for (const fn of ['sendCode', 'telegramStart', 'verifySocial']) assert.match(body(fn), /if \(isReview\((ctx\.)?me\)\) throw reviewFixed\(\);/, fn);
  assert.match(body('telegramStatus'), /err\?\.code !== "review_account"/, 'the bot path ends calmly (the check is used up)');
  // Google / Facebook / TikTok: never into a review account, never added to one (the switch and Stop would not stop it).
  const signin = body('completeSignin');
  assert.match(signin, /if \(isReview\(user\) \|\| \(isReview\(ctx\.me\) && !user\)\) return \{ existing: false, refused: "review" \};/);
  assert.ok(signin.indexOf('refused: "review"') < signin.indexOf('planSignin('), '…before any plan is carried out');
  assert.match(src, /const reviewFixed = \(\) => fail\(409, "review_account"/);
  // A renewed review session keeps its mark, so "Stop being a review account" still ends it.
  assert.match(body('startSession'), /if \(session\?\.reviewSignin && doc\.userId && doc\.userId === session\.userId\) doc\.reviewSignin = true;/);
  // The app words both in 5 languages.
  const cp = readFileSync(new URL('../thirtyda-app/screens/create-profile.js', import.meta.url), 'utf8');
  assert.equal((cp.match(/cp_review_fixed: '/g) || []).length, 5, 'cp_review_fixed in en / km / zh / ko / ja');
  for (const f of ['create-profile', 'my-profile', 'verify-chat']) {
    const js = readFileSync(new URL(`../thirtyda-app/screens/${f}.js`, import.meta.url), 'utf8');
    assert.match(js, /'review'\) return \{ ok: false, icon: [A-Z_]+\.review, text: t\('cp_review_fixed'\) \}/, f);
  }
});

// ---------------------------------------------------------------- the switch and the code

test('switch: off until the admin turns it on; read from the database every time', async () => {
  const d = await world();
  assert.deepEqual(await reviewSwitch(d), { on: false, updatedAt: null });
  assert.equal((await setReviewSwitch(d, true)).on, true);
  assert.equal((await reviewSwitch(d)).on, true);
  assert.equal((await setReviewSwitch(d, 'yes')).on, false, 'only a real true turns it on');
  assert.equal(d.docs(SETTINGS_COLLECTION).find((x) => x._id === REVIEW_SWITCH).on, false);
});

test('switch OFF ends every review sign-in session (code or PIN-only); ON ends none; other sessions stay', async () => {
  const d = await world();
  const sessions = d.collection('thirtyda_user_sessions');
  await sessions.insertOne({ _id: 'S-review', userId: 'U-10001', reviewSignin: true });
  await sessions.insertOne({ _id: 'S-real', userId: 'U-10003' });
  assert.equal((await setReviewSwitch(d, true)).sessionsEnded, 0);
  assert.equal(d.docs('thirtyda_user_sessions').length, 2);
  assert.equal((await setReviewSwitch(d, false)).sessionsEnded, 1);
  assert.deepEqual(d.docs('thirtyda_user_sessions').map((x) => x._id), ['S-real']);
});

/** One function of the app's lock.js, from its line to the next top-level function. */
const lockJs = readSource(new URL('../thirtyda-app/lock.js', import.meta.url), 'utf8');
function lockFn(name) {
  const i = lockJs.search(new RegExp(`\n(export )?(async )?function ${name}\\(`));
  assert.ok(i >= 0, name);
  const rest = lockJs.slice(i + 1);
  const j = rest.search(/\n(export )?(async )?function |\n\/\/ -{10,}|\nregisterStrings\(/);
  return rest.slice(0, j);
}

test('"App review sign-in" sits on the VISITOR PIN screens only ("Set your PIN" + a visitor\'s "Enter your PIN"), never on a signed-in profile\'s lock', () => {
  assert.match(lockFn('guestBody'), /reviewLink\(\)/, 'a phone with no profile: "Enter your PIN" has it');
  assert.match(readSource(new URL('../thirtyda-app/screens/pin.js', import.meta.url), 'utf8'), /pinFrame\(steps\.node, reviewLink\(\)\)/, '"Set your PIN" has it');
  for (const f of ['signinBody', 'setBody', 'changePinSheet']) {
    assert.doesNotMatch(lockFn(f), /reviewLink|reviewPinSignIn|reviewSheet|reviewSignedIn|\/auth\/review/, `${f}: a signed-in profile never swaps to a demo one`);
  }
  // The signed-in lock (enterBody) has no review button and never asks about a demo PIN itself. Only on a demo account's
  // OWN lock may the SERVER switch it to another demo account (owner 2026-10-15, POST /me/unlock): it follows that answer.
  const enter = lockFn('enterBody');
  assert.doesNotMatch(enter, /reviewLink|reviewPinSignIn|reviewSheet|\/auth\/review/, 'enterBody: no demo button, no probe');
  assert.match(enter, /if \(r\?\.switched === true\) return reviewSignedIn\(r\);\s*opened\(r\);/, 'only the server\'s switched answer');
  assert.equal([...enter.matchAll(/reviewSignedIn\(/g)].length, 1);
  // A visible small outlined button (not a faint link), only once GET /auth/methods says review:true.
  const link = lockFn('reviewLink');
  assert.match(link, /reviewShown\(\)\.then\(\(on\) => \{\s*if \(!on\) return;/);
  assert.match(link, /class: 'btn btn-ghost-light btn-sm btn-auto pin-review-btn'/);
  assert.doesNotMatch(link, /class: 'link/);
  assert.match(lockJs, /review_link: 'App review sign-in'/);
});

test('A: while ON a demo PIN typed on a visitor PIN screen SIGNS STRAIGHT IN (probe → the normal sign-in → fresh boot), no confirm sheet', () => {
  const fn = lockFn('reviewPinSignIn');
  // ON (GET /auth/methods review:true): the probe first (never signs in), then — on { review: true } — the sign-in itself.
  const probeAt = fn.indexOf("api.post('/auth/review/pin', { pin, probe: true }, { redirect: false })");
  const signAt = fn.indexOf("api.post('/auth/review/pin', await reviewSignInBody(pin), { redirect: false })");
  assert.ok(probeAt > 0 && signAt > probeAt, 'probe, then the real sign-in');
  assert.match(fn, /return probe\?\.review === true;/);
  assert.match(fn, /if \(demo !== true\) return false;/, 'only a demo PIN goes on to the sign-in');
  assert.ok(fn.indexOf('if (demo !== true) return false;') < signAt);
  assert.match(fn, /await reviewSignedIn\(r\);\s*return true;/, 'signed in → the fresh boot, and the screen stops');
  // (reviewSignInBody: { pin, ...termsBody(), deviceId? } — the phone's id for review devices, src/lib/thirtyda-review-world.mjs)
  assert.match(lockFn('reviewSignInBody'), /return \{ pin, \.\.\.termsBody\(\), \.\.\.\(device \? \{ deviceId: device \} : \{\}\) \};/);
  assert.match(lockFn('reviewSheet'), /r = await api\.post\('\/auth\/review\/pin', await reviewSignInBody\(pin\), \{ redirect: false \}\);/);
  // No question in between: no sheet, no buttons, no "No, this is my own PIN".
  assert.doesNotMatch(fn, /modal\(|reviewOffer|review_offer|declineReview|sayNo/);
  assert.doesNotMatch(lockJs, /function reviewOffer\(|review_offer_(title|yes|no)|REVIEW_NO_KEY|reviewDeclined|declineReview/, 'the confirm sheet is gone');
  assert.match(lockJs, /kept\.del\('30da_review_no'\);/, 'an older version\'s "No" answers are cleared, never read');
  // A refused sign-in says why (15-minute limits) and the screen goes on; switched off meanwhile (404): as before. A
  // screen that shows it itself (onRefused: the visitor's cover, which hides toasts) gets the words; else a toast.
  assert.match(fn, /if \(e\.status === 404\) reviewOn = null;[^\n]*\n\s*else if \(onRefused\) onRefused\(reviewFailText\(e\)\);\s*else toast\(reviewFailText\(e\)\);\s*return false;/);
  assert.match(fn, /^export async function reviewPinSignIn\(pin, \{ within = 0, onRefused = null \} = \{\}\)/);
  // "Set your PIN": asked about the first 4 before "Type it again"; true → stop, anything else → the steps go on.
  const pinJs = readSource(new URL('../thirtyda-app/screens/pin.js', import.meta.url), 'utf8');
  assert.match(pinJs, /checkFirst: reviewPinSignIn,/);
  const steps = lockFn('setPinSteps');
  assert.match(steps, /if \(checkFirst\) \{[\s\S]*const took = await [^\n]*checkFirst\(pin\)[^\n]*\.catch\(\(\) => false\);[\s\S]*if \(took === true\) return;\s*\}\s*first = pin;/);
  assert.ok(steps.indexOf('checkNewPin(pin)') < steps.indexOf('checkFirst(pin)'), 'only a PIN the app would take is asked about');
  // A visitor's "Enter your PIN": a WRONG one and the visitor's OWN one (owner's iPhone: his visitor PIN was 1122) both
  // sign in when they are a demo PIN; the own one waits at most GUEST_ASK_MS, then the home screen as always.
  const guest = lockFn('guestBody');
  assert.match(guest, /\/\/ Not this phone's PIN[^\n]*\n[\s\S]*?let refused = '';\s*const took = await reviewPinSignIn\(pin, \{ onRefused: \(text\) => \{ refused = text; \} \}\)\.catch\(\(\) => false\);\s*if \(took\) return;[\s\S]*err\.show\(refused \|\| t\('pin_wrong'\)\);/);
  const right = guest.slice(guest.indexOf('if (pin === want) {'));
  assert.match(right, /^if \(pin === want\) \{[\s\S]*?let refused = '';\s*const took = await reviewPinSignIn\(pin, \{ within: GUEST_ASK_MS, onRefused: \(text\) => \{ refused = text; \} \}\)\.catch\(\(\) => false\);\s*if \(took\) return;\s*guestOpened\(\);\s*if \(refused\) toast\(refused\);[^\n]*\n\s*return;\s*\}/);
  assert.match(fn, /within > 0 \? Promise\.race\(\[ask, new Promise\(\(r\) => \{ setTimeout\(\(\) => r\(false\), within\); \}\)\]\) : ask/);
  const wait = Number(lockJs.match(/const GUEST_ASK_MS = (\d+);/)[1]);
  assert.ok(wait >= 1000 && wait <= 5000, 'the own PIN never waits long on the network');
  // The "App review sign-in" sheet signs in the same way (same fresh boot).
  assert.match(lockFn('reviewSheet'), /sheet\.close\(\);\s*await reviewSignedIn\(r\);/);
  for (const lang of ['en', 'km', 'zh', 'ko', 'ja']) {
    const at = lockJs.slice(lockJs.indexOf(`  ${lang}: {`));
    for (const key of ['review_link', 'review_title', 'review_text', 'review_wrong', 'review_too_many', 'pin_wrong']) {
      assert.ok(at.match(new RegExp(`${key}: '([^']+)'`))?.[1], `${lang}.${key}`);
    }
  }
});

test('A: switch OFF → nothing changes (no probe, no sign-in, the screen goes on); never on a signed-in profile\'s lock', () => {
  const fn = lockFn('reviewPinSignIn');
  const off = fn.indexOf('if (!(await reviewShown())) return false;');
  assert.ok(off > 0 && off < fn.indexOf("'/auth/review/pin'"), 'OFF: nothing is asked, nothing signs in');
  assert.match(lockFn('reviewShown'), /reviewOn = \{ at: Date\.now\(\), value: m\?\.review === true \};/, 'ON only when GET /auth/methods says so');
  // The visitor screens are the only callers; the signed-in lock, the "Sign in again" body, a PIN set after sign-in and
  // Change PIN never reach it.
  const callers = [...lockJs.matchAll(/reviewPinSignIn\(/g)].length;
  assert.equal(callers, 3, 'its own definition + the two calls in guestBody');
  for (const f of ['signinBody', 'setBody', 'changePinSheet', 'afterUser', 'lockNow']) {
    assert.doesNotMatch(lockFn(f), /reviewPinSignIn|reviewSignedIn|\/auth\/review/, f);
  }
  // The signed-in lock asks nothing about demo PINs itself (the server decides a demo account's switch: POST /me/unlock).
  for (const f of ['enterBody', 'unlockBody']) assert.doesNotMatch(lockFn(f), /reviewPinSignIn|\/auth\/review/, f);
  // The server too: OFF → 404 before anything; a signed-in (or locked real) phone → 409, demo or not.
  const app = readSource(new URL('./thirtyda-app.mjs', import.meta.url), 'utf8');
  const i = app.indexOf('async function reviewPin(');
  const route = app.slice(i, app.indexOf('\n}\n', i));
  assert.ok(route.indexOf('throw fail(404, "not_found"') < route.indexOf('if (me) throw fail(409, "signed_in"'));
  assert.ok(route.indexOf('if (me) throw fail(409, "signed_in"') < route.indexOf('body.probe === true'));
  assert.match(route, /if \(lockedId && !isReview\(await d\.collection\(C\.users\)\.findOne\(\{ _id: lockedId \}\)\)\) \{\s*throw fail\(409, "signed_in"/);
});

test('B: a demo sign-in keeps the language picked on the opening screen (PATCH /me { lang } before the fresh boot)', async () => {
  const fn = lockFn('reviewSignedIn');
  // The picked language is read BEFORE setMe (which would switch the app to the account's own).
  const pick = fn.indexOf('const lang = state.lang;');
  assert.ok(pick > 0 && pick < fn.indexOf('setMe('), 'read first');
  assert.match(fn, /if \(user && user\.lang !== lang\) \{\s*const saved = await saveReviewLang\(lang\);\s*if \(saved\) user = saved;/);
  const save = fn.indexOf('await saveReviewLang(lang)');
  assert.ok(save < fn.indexOf('location.reload()') && save < fn.indexOf('setMe(user)') && save < fn.indexOf('opened({ ...r, user })'), 'saved before the fresh boot');
  // One retry: PATCH /me { lang } twice at most, then null.
  const saver = lockFn('saveReviewLang');
  assert.match(saver, /for \(let i = 0; i < 2; i \+= 1\) \{\s*try \{\s*return \(await api\.patch\('\/me', \{ lang \}, \{ redirect: false \}\)\)\?\.user \?\? null;\s*\} catch/);
  assert.match(saver, /\} catch [^\n]*\n\s*\}\n\s*return null;\n\}\n/, 'then null: the boot keeps it');
  // Not saved even then: kept in this tab for the fresh boot (GET /me would bring back the account's own language)…
  assert.match(fn, /else \{\s*tab\.set\(REVIEW_LANG_KEY, JSON\.stringify\(\{ id: user\.id, lang \}\)\);[^\n]*\n\s*user = \{ \.\.\.user, lang \};/);
  assert.ok(fn.indexOf('tab.set(REVIEW_LANG_KEY') < fn.indexOf('location.reload()'), 'kept before the reload');
  assert.match(lockJs, /const tab = storageOf\(\(\) => sessionStorage\);/, 'this tab only: our own reload keeps it, a closed app does not');
  // …and the boot reads it ONCE, right after setMe, for that same account only, then tries the save again.
  const keep = lockFn('keepReviewLang');
  assert.match(keep, /const raw = tab\.get\(REVIEW_LANG_KEY\);\s*if \(raw == null\) return;\s*tab\.del\(REVIEW_LANG_KEY\);/, 'one-shot');
  assert.match(keep, /if \(!user \|\| v\?\.id !== user\.id \|\| typeof v\.lang !== 'string' \|\| v\.lang === user\.lang\) return;\s*setLang\(v\.lang, \{ rerender: false \}\);/);
  assert.match(keep, /api\.patch\('\/me', \{ lang: v\.lang \}, \{ redirect: false \}\)/);
  const appJs = readSource(new URL('../thirtyda-app/app.js', import.meta.url), 'utf8');
  assert.match(appJs, /if \(r\.user\) \{\s*setMe\(r\.user\);\s*keepReviewLang\(r\.user\);/, 'the boot: after setMe (which sets the account\'s own)');
  assert.match(fn, /clearPinFlags\(\);[\s\S]*leaveWithoutLock\(\);\s*history\.replaceState\(null, '', '\/30da\/#\/nearby'\);\s*location\.reload\(\);/, 'the existing fresh boot');
  // The server allows exactly that on a demo account: a language-only PATCH /me (anything more → 409 review_account).
  const app = readSource(new URL('./thirtyda-app.mjs', import.meta.url), 'utf8');
  const i = app.indexOf('async function patchMe(');
  const patch = app.slice(i, app.indexOf('\n}\n', i));
  assert.match(patch, /if \(isReview\(me\) && Object\.keys\(body \?\? \{\}\)\.some\(\(k\) => k !== "lang"\)\) throw reviewKept\(\);/);
  assert.match(patch, /if \(body\.lang !== undefined\) Object\.assign\(set, \{ lang: checkLang\(body\.lang\), language: LANG_ENGLISH\[body\.lang\] \}\);/);
  // …and the next boot (GET /me → setMe) reads it back: setMe sets the app language from the account.
  const core = readSource(new URL('../thirtyda-app/core.js', import.meta.url), 'utf8');
  assert.match(core, /if \(user\?\.lang\) setLang\(user\.lang, \{ rerender: false \}\);/);
});

test('the review sign-in\'s 15-minute limits say 15 minutes; "Wait a minute" is only the PIN guard\'s (too_many_tries)', () => {
  const pinFail = lockJs.slice(lockJs.indexOf('const pinFailText = '), lockJs.indexOf('\n', lockJs.indexOf('const pinFailText = ')));
  assert.match(pinFail, /e\?\.code === 'too_many_tries' \? t\('pin_too_many'\)/);
  assert.doesNotMatch(pinFail, /status === 429/, 'not every 429 is "Wait a minute"');
  const i = lockJs.indexOf('const reviewFailText = ');
  const reviewFail = lockJs.slice(i, lockJs.indexOf(';\n', i));
  assert.match(reviewFail, /e\?\.code === 'not_review' \? t\('review_wrong'\)/);
  assert.match(reviewFail, /e\?\.code === 'too_many_attempts' \|\| e\?\.code === 'rate_limited' \? t\('review_too_many'\)/);
  assert.match(lockFn('reviewSheet'), /err\.show\(reviewFailText\(e\)\);/);
  assert.match(lockFn('reviewPinSignIn'), /toast\(reviewFailText\(e\)\);/);
  for (const f of ['reviewSheet', 'reviewPinSignIn']) assert.doesNotMatch(lockFn(f), /pinFailText/, `${f}: never the PIN guard's "Wait a minute"`);
  // A demo account's lock screen switching to another demo account meets the same limits (owner 2026-10-15): the same words.
  assert.match(lockFn('enterBody'), /err\.show\(reviewFailText\(e\)\);/);
  // The server's own words for those two codes on POST /auth/review/pin (its sign-in: reviewPinSession).
  const review = readSource(new URL('./thirtyda-review.mjs', import.meta.url), 'utf8');
  assert.match(review, /new ReviewError\(429, "too_many_attempts", "Too many tries\. Try again in 15 minutes\."\)/);
  const app = readSource(new URL('./thirtyda-app.mjs', import.meta.url), 'utf8');
  const route = app.slice(app.indexOf('async function reviewPinSession('), app.indexOf('\n}\n', app.indexOf('async function reviewPinSession(')));
  assert.match(route, /fail\(429, "rate_limited", "Too many tries\. Try again in 15 minutes\."\)/);
  const words = [...lockJs.matchAll(/review_too_many: '([^']+)'/g)].map((m) => m[1]);
  assert.equal(words.length, 5, 'en / km / zh / ko / ja');
  assert.equal(words[0], 'Too many tries. Wait 15 minutes.');
  assert.ok(words.every((w) => w.includes('15')), '15 minutes in every language');
});

test('a signed-in review account keeps its PIN, profile and photos (409 review_account); its delete keeps the profile', () => {
  const app = readSource(new URL('./thirtyda-app.mjs', import.meta.url), 'utf8');
  const body = (name) => app.slice(app.indexOf(`async function ${name}(`), app.indexOf('\n}\n', app.indexOf(`async function ${name}(`)));
  for (const f of ['patchMe', 'addPhoto', 'putPhoto', 'removePhoto', 'setPin']) assert.match(body(f), /isReview\((ctx\.)?me\)[^\n]*throw reviewKept\(\)/, f);
  // "Delete my account" on a demo account answers like a real delete for the reviewer, the profile kept (review-world).
  assert.match(app, /\/\^\\\/me\\\/delete\$\/, \(ctx\) => deleteMe\(ctx, \{[^\n]*demo: isReview\(ctx\.me\) \}\)/);
  assert.match(body('reviewPin'), /ctx\.lockedSession\?\.userId/, 'a locked real profile is never swapped for a demo one');
});

test('code: 6 digits, kept sealed (never in plain in the database), a new one replaces it and its wrong-try count', async () => {
  const d = await world();
  const code = await newReviewCode(d);
  assert.match(code, /^\d{6}$/);
  const doc = d.docs(SETTINGS_COLLECTION).find((x) => x._id === REVIEW_CODE);
  assert.ok(doc.box && !JSON.stringify(doc).includes(code), 'sealed');
  assert.equal('last4' in doc, false, 'not even its last 4 digits in plain (that would leave 100 guesses)');
  assert.equal((await reviewCodeView(d)).code, code);
  assert.deepEqual(await checkReviewCode(d, code), { ok: true });
  assert.deepEqual(await checkReviewCode(d, code === '000000' ? '111111' : '000000'), { ok: false, reason: 'wrong' });
  assert.equal((await reviewCodeView(d)).wrong, 1);
  const again = await newReviewCode(d);
  assert.equal((await reviewCodeView(d)).wrong, 0, 'a new code starts from 0');
  assert.equal((await checkReviewCode(d, code)).ok, code === again, 'the old code stops at once');
});

test('code: too many wrong tries in total → it stops working until a New code', async () => {
  const d = await world();
  const code = await newReviewCode(d);
  await d.collection(SETTINGS_COLLECTION).updateOne({ _id: REVIEW_CODE }, { $set: { wrong: REVIEW_WRONG_MAX } });
  assert.deepEqual(await checkReviewCode(d, code), { ok: false, reason: 'blocked' }, 'even the right code');
  assert.equal((await reviewCodeView(d)).blocked, true);
  await newReviewCode(d);
  assert.equal((await reviewCodeView(d)).blocked, false);
  const fresh = await world();
  assert.deepEqual(await checkReviewCode(fresh, '123456'), { ok: false, reason: 'no_code' }, 'no code made yet: nothing works');
});

test('code: compared timing-safe; the try counter counts before the check and gives a right one back', () => {
  assert.equal(sameCode('123456', '123456'), true);
  assert.equal(sameCode('123456', '123457'), false);
  assert.equal(sameCode('', ''), false);
  assert.equal(sameCode(undefined, '123456'), false);
  const c = tryCounter(60e3);
  for (let i = 0; i < 5; i++) assert.equal(c.take('+855', 5, 1000 + i), true);
  assert.equal(c.take('+855', 5, 2000), false, 'the 6th try in the window is refused');
  assert.equal(c.left('+855', 5, 2000), 0);
  c.giveBack('+855', 2000);
  assert.equal(c.take('+855', 5, 2000), true, 'a given-back try can be used again');
  assert.equal(c.take('+855', 5, 70_000), true, 'a new window');
  assert.equal(c.take('+856', 5, 2000), true, 'per number');
});

test('sign-in: the code is for a CURRENT review account mock number only, and only while ON', async () => {
  const d = await world();
  await makeReviewAccount(d, 'U-10001', REVIEW_DEFAULTS[0]);
  assert.equal(await reviewAccountFor(d, DARA_PHONE), null, 'OFF: no review account answers');
  await setReviewSwitch(d, true);
  assert.equal((await reviewAccountFor(d, DARA_PHONE))?._id, 'U-10001', 'ON + its mock number');
  assert.equal(await reviewAccountFor(d, '+85598765432'), null, "a real profile's number: never");
  assert.equal(await reviewAccountFor(d, '+85512345678'), null, "Dara's old real number: never");
  assert.equal(await reviewAccountFor(d, SOPHEA_PHONE), null, 'a number nobody has');
  assert.equal(await reviewAccountFor(d, null), null);
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10001' }, { $set: { blocked: true } });
  assert.equal(await reviewAccountFor(d, DARA_PHONE), null, 'blocked: no');
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10001' }, { $set: { blocked: false, deleting: { at: new Date() } } });
  assert.equal(await reviewAccountFor(d, DARA_PHONE), null, 'being deleted: no');
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10001' }, { $unset: { deleting: '' } });
  await setReviewSwitch(d, false);
  assert.equal(await reviewAccountFor(d, DARA_PHONE), null, 'switched OFF: stops at once');
  // Only the number the admin set (phoneVia 'review'): a review account whose number came another way never takes the code.
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10001' }, { $set: { phoneVia: 'telegram' } });
  assert.equal(await reviewAccountFor(d, DARA_PHONE), null, 'a number not set by the admin: no');
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10001' }, { $set: { phoneVia: 'review' } });
  await setReviewSwitch(d, true);
  await stopReviewAccount(d, 'U-10001');
  assert.equal(await reviewAccountFor(d, DARA_PHONE), null, 'no longer a review account: no');
});

// ---------------------------------------------------------------- the PIN-only way ("App review" on the PIN screen)

/** Dara + Sophea as the owner's review accounts (1122 / 3344), and kk a REAL profile whose own PIN is 1122. */
async function pinWorld() {
  const d = await world();
  await makeReviewAccount(d, 'U-10001', REVIEW_DEFAULTS[0]);
  await makeReviewAccount(d, 'U-10002', REVIEW_DEFAULTS[1]);
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10003' }, { $set: { pinHash: await hashPin('5678'), phone: '+85511223344', verified: { phone: true } } });
  await d.collection('thirtyda_users').insertOne({ _id: 'U-10005', name: 'Real', level: 1, photos: [], verified: { phone: true }, phone: '+85511112222', pinHash: await hashPin('1122') });
  return d;
}

test('PIN-only: OFF → 404 like an unknown route (nothing counted, nothing compared)', async () => {
  const d = await pinWorld();
  const tries = tryCounter();
  assert.equal(await reviewAccountForPin(d, '1122'), null, 'OFF: no review account answers');
  await assert.rejects(reviewPinCheck(d, { pin: '1122', key: 'ip-1', tries }), (e) => e instanceof ReviewError && e.status === 404 && e.code === 'not_found');
  assert.equal(tries.left('ip-1', REVIEW_PIN_TRIES), REVIEW_PIN_TRIES, 'no try counted while OFF');
});

test('PIN-only: 1122 → Dara, 3344 → Sophea; a wrong PIN → "That PIN is not a review account."', async () => {
  const d = await pinWorld();
  await setReviewSwitch(d, true);
  const tries = tryCounter();
  assert.equal((await reviewPinCheck(d, { pin: '1122', key: 'ip-1', tries }))._id, 'U-10001');
  assert.equal((await reviewPinCheck(d, { pin: '3344', key: 'ip-1', tries }))._id, 'U-10002');
  assert.equal((await reviewPinCheck(d, { pin: '១១២២', key: 'ip-1', tries }))._id, 'U-10001', 'Khmer digits, like the app');
  assert.equal(tries.left('ip-1', REVIEW_PIN_TRIES), REVIEW_PIN_TRIES, 'a right PIN does not count');
  await assert.rejects(reviewPinCheck(d, { pin: '9999', key: 'ip-1', tries }),
    (e) => e.status === 400 && e.code === 'not_review' && e.message === 'That PIN is not a review account.' && e.attemptsLeft === REVIEW_PIN_TRIES - 1);
  await assert.rejects(reviewPinCheck(d, { pin: '12', key: 'ip-1', tries }), (e) => e.status === 422 && e.code === 'bad_pin');
  await assert.rejects(reviewPinCheck(d, { pin: undefined, key: 'ip-1', tries }), (e) => e.status === 422);
});

test('probe ("is this a demo PIN?"): { review, name } for a review account\'s PIN, NEVER a session; OFF → 404; real PINs → not_review', async () => {
  const d = await pinWorld();
  const tries = tryCounter();
  const sessionsBefore = d.docs('thirtyda_user_sessions').length;
  await assert.rejects(reviewPinProbe(d, { pin: '1122', key: 'ip-1', tries }), (e) => e.status === 404 && e.code === 'not_found', 'OFF: nothing answers');
  assert.equal(tries.left('ip-1', REVIEW_PIN_TRIES), REVIEW_PIN_TRIES, 'OFF: nothing counted');
  await setReviewSwitch(d, true);
  assert.deepEqual(await reviewPinProbe(d, { pin: '1122', key: 'ip-1', tries }), { review: true, name: 'Dara' });
  assert.deepEqual(await reviewPinProbe(d, { pin: '3344', key: 'ip-1', tries }), { review: true, name: 'Sophea' });
  assert.equal(tries.left('ip-1', REVIEW_PIN_TRIES), REVIEW_PIN_TRIES, 'a demo PIN gives its try back');
  await assert.rejects(reviewPinProbe(d, { pin: '5678', key: 'ip-1', tries }), (e) => e.status === 400 && e.code === 'not_review', "kk's own PIN: only review accounts are compared");
  await assert.rejects(reviewPinProbe(d, { pin: '2468', key: 'ip-1', tries }), (e) => e.code === 'not_review', 'a visitor\'s own new PIN');
  assert.equal(tries.left('ip-1', REVIEW_PIN_TRIES), REVIEW_PIN_TRIES - 2, 'a wrong probe counts like a wrong sign-in');
  assert.equal(d.docs('thirtyda_user_sessions').length, sessionsBefore, 'never a session');
  assert.equal(d.docs('thirtyda_audit').length, 0, 'not audited: nobody signed in');
  await setReviewSwitch(d, false);
  await assert.rejects(reviewPinProbe(d, { pin: '1122', key: 'ip-1', tries }), (e) => e.status === 404, 'switched OFF: stops at once');
});

test('probe: the same review-PIN limit per address as the sign-in (429), shared with it', async () => {
  const d = await pinWorld();
  await setReviewSwitch(d, true);
  const tries = tryCounter();
  const t0 = 2_000_000;
  for (let i = 0; i < REVIEW_PIN_TRIES - 1; i++) {
    await assert.rejects(reviewPinProbe(d, { pin: '9999', key: 'ip-1', tries, now: t0 + i }), (e) => e.code === 'not_review');
  }
  await assert.rejects(reviewPinCheck(d, { pin: '9998', key: 'ip-1', tries, now: t0 + 40 }), (e) => e.code === 'not_review', 'the sign-in counts on the same limit');
  await assert.rejects(reviewPinProbe(d, { pin: '1122', key: 'ip-1', tries, now: t0 + 50 }), (e) => e.status === 429 && e.code === 'too_many_attempts');
  assert.deepEqual(await reviewPinProbe(d, { pin: '1122', key: 'ip-2', tries, now: t0 + 50 }), { review: true, name: 'Dara' }, 'another address');
});

test('PIN-only: a real profile\'s PIN never matches (a real person whose PIN is 1122 never lands in Dara, nor in themselves)', async () => {
  const d = await pinWorld();
  await setReviewSwitch(d, true);
  assert.equal(await reviewAccountForPin(d, '5678'), null, "kk's own PIN: not a review account");
  assert.equal((await reviewAccountForPin(d, '1122'))._id, 'U-10001', "1122 is Dara's — never 'Real', whose own PIN is also 1122");
  // Dara stops being a review account: 1122 now matches nobody (not 'Real', not Dara's old PIN).
  await stopReviewAccount(d, 'U-10001');
  assert.equal(await reviewAccountForPin(d, '1122'), null);
  // Only CURRENT review accounts: blocked / being deleted / a number not set by the admin → no.
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10002' }, { $set: { blocked: true } });
  assert.equal(await reviewAccountForPin(d, '3344'), null, 'blocked');
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10002' }, { $set: { blocked: false, deleting: { at: new Date() } } });
  assert.equal(await reviewAccountForPin(d, '3344'), null, 'being deleted');
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10002' }, { $unset: { deleting: '' }, $set: { phoneVia: 'telegram' } });
  assert.equal(await reviewAccountForPin(d, '3344'), null, 'a number not set by the admin');
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10002' }, { $set: { phoneVia: 'review' } });
  assert.equal((await reviewAccountForPin(d, '3344'))._id, 'U-10002');
  await setReviewSwitch(d, false);
  assert.equal(await reviewAccountForPin(d, '3344'), null, 'switched OFF: stops at once');
});

test('PIN-only: 30 wrong per address per 15 minutes (owner 2026-10-14, was 5), then 429 even for a right PIN; another address is not affected', async () => {
  const d = await pinWorld();
  await setReviewSwitch(d, true);
  const tries = tryCounter();
  const t0 = 1_000_000;
  for (let i = 0; i < REVIEW_PIN_TRIES; i++) {
    await assert.rejects(reviewPinCheck(d, { pin: '9999', key: 'ip-1', tries, now: t0 + i }), (e) => e.code === 'not_review');
  }
  await assert.rejects(reviewPinCheck(d, { pin: '1122', key: 'ip-1', tries, now: t0 + 10 }), (e) => e.status === 429 && e.code === 'too_many_attempts');
  assert.equal((await reviewPinCheck(d, { pin: '1122', key: 'ip-2', tries, now: t0 + 10 }))._id, 'U-10001', 'another address');
  assert.equal((await reviewPinCheck(d, { pin: '1122', key: 'ip-1', tries, now: t0 + 15 * 60e3 + 1 }))._id, 'U-10001', '15 minutes later');
  assert.equal(REVIEW_PIN_TRIES, 30);
});

test('PIN-only route: POST /auth/review/pin is real, a sign-in while locked, signs in OPEN as that profile, audited with ids only', async () => {
  const { readFileSync } = await import('node:fs');
  const { API_ROUTES } = await import('./thirtyda-app.mjs');
  assert.ok(API_ROUTES.some((r) => r.method === 'POST' && r.re.test('/auth/review/pin')));
  assert.equal(whileLocked('POST', '/auth/review/pin'), 'signin');
  const src = readFileSync(new URL('./thirtyda-app.mjs', import.meta.url), 'utf8');
  const fn = (name) => src.slice(src.indexOf(`async function ${name}(`), src.indexOf('\n}\n', src.indexOf(`async function ${name}(`)));
  // The route's gates, then the sign-in itself: reviewPinSession (shared with a demo account's lock-screen switch).
  const body = fn('reviewPin');
  const sign = fn('reviewPinSession');
  assert.match(body, /if \(!\(await reviewSwitch\(d\)[^\n]*\.on\) throw fail\(404, "not_found"/, 'OFF → 404 first');
  assert.match(body, /return reviewPinSession\(ctx, \{ pin: body\.pin, agreement: readAgreement\(body\.terms\), deviceId: body\.deviceId \}\);\s*$/);
  assert.match(sign, /reviewPinCheck\(d, \{ pin, key: ip, tries: reviewPinTries, now \}\)/);
  assert.match(sign, /startSession\(ctx, \{\s*userId: user\._id, phone: user\.phone, phoneVerified: true, phoneVia: null, reviewSignin: true,/);
  assert.match(sign, /\$set: \{ pinOk: true \}, \$unset: \{ pinResetUntil: "" \}/, 'open, and no new PIN without the old one');
  assert.doesNotMatch(sign, /pinOk: false/, 'never locked after the PIN was just proven');
  assert.match(sign, /locked: false/);
  assert.match(sign, /IP_GUESSES/, 'the address limit of verify-code too');
  assert.ok(sign.indexOf('IP_GUESSES') < sign.indexOf('await '), 'counted before any await');
  assert.match(sign, /const audit = \(extra\) => d\.collection\("thirtyda_audit"\)\.insertOne\(\{ at: new Date\(\), action: "review_signin", via: "pin", \.\.\.extra \}\)/);
  assert.deepEqual([...sign.matchAll(/await audit\((\{[^}]*\})\)/g)].map((m) => m[1]), ['{ ok: false, reason: "wrong" }', '{ ok: true, userId: user._id }'], 'the audit carries ids only');
  // { probe: true }: after the switch / signed-in checks, it answers and returns BEFORE any session, audit or address count.
  const probeAt = body.indexOf('if (body.probe === true) {');
  assert.ok(probeAt > body.indexOf('throw fail(404, "not_found"') && probeAt > body.indexOf('ctx.lockedSession?.userId'), 'OFF → 404 and a signed-in phone → 409 first');
  const probe = body.slice(probeAt, body.indexOf('\n  }\n', probeAt));
  assert.match(probe, /return await reviewPinProbe\(d, \{ pin: body\.pin, key: clientIp\(req\), tries: reviewPinTries, now: Date\.now\(\) \}\);/, 'the same review-PIN counter as the sign-in');
  assert.doesNotMatch(probe, /startSession|audit|guesses|saveTerms|Set-Cookie|reviewPinSession/, 'a probe never signs in');
  assert.ok(probeAt < body.indexOf('reviewPinSession('), 'the probe returns before the sign-in');
  assert.doesNotMatch(body, /startSession|const audit|IP_GUESSES/, 'the route itself signs nobody in: reviewPinSession does');
});

// ---------------------------------------------------------------- turning a profile into a review account and back

test('Use as review account: mock number verified (phoneVia review), the PIN set as the app sets it, the rest untouched', async () => {
  const d = await world();
  const before = await d.collection('thirtyda_users').findOne({ _id: 'U-10001' });
  const u = await makeReviewAccount(d, 'U-10001', { phone: normalizePhone('+855 10 000 1122'), pin: '1122' });
  assert.equal(u.demo, REVIEW);
  assert.equal(u.phone, '+855100001122');
  assert.equal(u.verified.phone, true);
  assert.equal(u.verified.gmail, true, 'other verified ways stay');
  assert.equal(u.phoneVia, 'review');
  assert.equal(await verifyPin('1122', u.pinHash), true, 'the PIN works on the lock screen');
  assert.equal(await verifyPin('2580', u.pinHash), false);
  assert.match(u.pinHash, /^scrypt2?\$16384\$8\$1\$/, "the app's own PIN hash");
  assert.equal(reviewPinOf(u), '1122', 'kept sealed for the review notes');
  assert.ok(!JSON.stringify(u).includes('"1122"'), 'never in plain on the profile');
  for (const k of ['photos', 'birthYear', 'level', 'name', 'signin', 'createdAt']) assert.deepEqual(u[k], before[k], `${k} untouched`);
  assert.deepEqual(d.docs('thirtyda_pairs').map((p) => p.stage), ['l3_open', 'l1'], 'conversations untouched');
  assert.deepEqual(u.reviewWas, {
    phone: '+85512345678', verifiedPhone: true, phoneVia: 'telegram', pinHash: PIN_HASH_OLD, pinAt: before.pinAt, location: null, area: '', city: '',
  });
  // Saved again with another PIN: still the first reviewWas.
  const again = await makeReviewAccount(d, 'U-10001', { phone: '+855100001122', pin: '4826' });
  assert.equal(await verifyPin('4826', again.pinHash), true);
  assert.equal(again.reviewWas.phone, '+85512345678', 'what to put back is kept from the first time');
});

test('Use as review account: refusals (no profile, blocked, taken number, bad number, weak PIN, too many)', async () => {
  const d = await world();
  const code = async (p) => { try { await p; return 'ok'; } catch (err) { assert.ok(err instanceof ReviewError); return `${err.status} ${err.code}`; } };
  assert.equal(await code(makeReviewAccount(d, 'U-99999', REVIEW_DEFAULTS[0])), '404 not_found');
  assert.equal(await code(makeReviewAccount(d, 'U-10004', REVIEW_DEFAULTS[0])), '409 blocked');
  assert.equal(await code(makeReviewAccount(d, 'U-10001', { phone: '+85598765432', pin: '1122' })), '409 phone_in_use', "Sophea's number");
  assert.equal(await code(makeReviewAccount(d, 'U-10001', { phone: normalizePhone('12'), pin: '1122' })), '422 bad_phone', 'fails the app phone check');
  assert.equal(await code(makeReviewAccount(d, 'U-10001', { phone: DARA_PHONE, pin: '1111' })), '422 bad_pin');
  assert.equal(await code(makeReviewAccount(d, 'U-10001', { phone: DARA_PHONE, pin: '1234' })), '422 bad_pin');
  assert.equal(await code(makeReviewAccount(d, 'U-10001', { phone: DARA_PHONE, pin: '12' })), '422 bad_pin');
  assert.equal(await code(makeReviewAccount(d, 'U-10001', REVIEW_DEFAULTS[0])), 'ok');
  assert.equal(await code(makeReviewAccount(d, 'U-10002', REVIEW_DEFAULTS[0])), '409 phone_in_use', "Dara's mock number");
  assert.equal(await code(makeReviewAccount(d, 'U-10002', REVIEW_DEFAULTS[1])), 'ok');
  for (let i = 0; i < REVIEW_MAX; i++) {
    await d.collection('thirtyda_users').insertOne({ _id: `U-2000${i}`, name: `x${i}`, photos: [], verified: {} });
  }
  assert.equal(await code(makeReviewAccount(d, 'U-20000', { phone: '+855100003366', pin: '3366' })), 'ok');
  assert.equal(await code(makeReviewAccount(d, 'U-20001', { phone: '+855100004488', pin: '4488' })), 'ok');
  assert.equal(await code(makeReviewAccount(d, 'U-20002', { phone: '+855100005577', pin: '5577' })), `409 too_many`, `at most ${REVIEW_MAX}`);
  assert.equal(await code(makeReviewAccount(d, 'U-10001', { phone: DARA_PHONE, pin: '9182' })), 'ok', 'saving an existing one again is fine');
});

test('Stop being a review account: its own number, phoneVia and PIN come back; review sessions end, others stay', async () => {
  const d = await world();
  const sessions = d.collection('thirtyda_user_sessions');
  await sessions.insertOne({ _id: 's-own', userId: 'U-10001', created: new Date('2026-10-05') }); // the owner's phone, from before
  await makeReviewAccount(d, 'U-10001', REVIEW_DEFAULTS[0], { now: Date.parse('2026-10-14T01:00:00Z') });
  await sessions.insertOne({ _id: 's-review', userId: 'U-10001', reviewSignin: true, created: new Date('2026-10-14T02:00:00Z') });
  // A session renewed since (a sign-in step) that lost its mark: it started after the profile became a review account.
  await sessions.insertOne({ _id: 's-renewed', userId: 'U-10001', created: new Date('2026-10-14T03:00:00Z') });
  await sessions.insertOne({ _id: 's-other', userId: 'U-10002', reviewSignin: true });
  const { user, sessionsEnded } = await stopReviewAccount(d, 'U-10001');
  assert.equal(sessionsEnded, 2);
  assert.deepEqual(d.docs('thirtyda_user_sessions').map((s) => s._id).sort(), ['s-other', 's-own']);
  assert.equal(user.demo, undefined);
  assert.equal(user.phone, '+85512345678');
  assert.equal(user.phoneVia, 'telegram');
  assert.equal(user.verified.phone, true);
  assert.equal(user.pinHash, PIN_HASH_OLD);
  for (const k of ['reviewWas', 'reviewPinBox', 'reviewAt']) assert.equal(user[k], undefined, k);
  await assert.rejects(stopReviewAccount(d, 'U-10001'), (e) => e instanceof ReviewError && e.status === 404, 'not a review account any more');

  // A profile with no number / PIN of its own, and one whose number someone else took meanwhile.
  await makeReviewAccount(d, 'U-10003', REVIEW_DEFAULTS[0]);
  const kk = (await stopReviewAccount(d, 'U-10003')).user;
  assert.equal(kk.phone, undefined);
  assert.equal(kk.verified.phone, false);
  assert.equal(kk.pinHash, undefined, 'no PIN of its own: the app asks for one');
  await makeReviewAccount(d, 'U-10002', REVIEW_DEFAULTS[1]);
  await d.collection('thirtyda_users').updateOne({ _id: 'U-10003' }, { $set: { phone: '+85598765432', 'verified.phone': true } });
  const so = (await stopReviewAccount(d, 'U-10002')).user;
  assert.equal(so.phone, undefined, 'its old number has another profile now: not put back');
  assert.equal(so.verified.phone, false);
});

// ---------------------------------------------------------------- a pinned Phnom Penh location

test('the owner\'s two review accounts: Dara +855 10 000 1122 / 1122, Sophea +855 10 000 3344 / 3344', () => {
  assert.deepEqual(REVIEW_DEFAULTS, [{ phone: '+855100001122', pin: '1122' }, { phone: '+855100003344', pin: '3344' }]);
});

test('location: a review account is pinned on a Phnom Penh spot (area Phnom Penh), ~1.2 km from the other; Stop puts its own back', async () => {
  const { haversineKm } = await import('./thirtyda-geo.mjs');
  const round3 = (n) => Math.round(n * 1000) / 1000;
  assert.equal(REVIEW_SPOTS.length, REVIEW_MAX, 'a spot for every review account');
  for (const [lng, lat] of REVIEW_SPOTS) {
    assert.ok(lng === round3(lng) && lat === round3(lat), 'rounded like the app rounds (3 decimals)');
    assert.ok(lng > 104.88 && lng < 104.95 && lat > 11.53 && lat < 11.59, `central Phnom Penh: ${lng},${lat}`);
  }
  assert.deepEqual(REVIEW_PLACE, { area: 'Phnom Penh', city: 'Phnom Penh' });
  const d = await world();
  const users = d.collection('thirtyda_users');
  const abroad = { type: 'Point', coordinates: [103.851, 1.29] };
  await users.updateOne({ _id: 'U-10001' }, { $set: { location: abroad, area: 'Downtown Core', city: 'Singapore' } });
  const dara = await makeReviewAccount(d, 'U-10001', REVIEW_DEFAULTS[0]);
  const sophea = await makeReviewAccount(d, 'U-10002', REVIEW_DEFAULTS[1]);
  assert.deepEqual(dara.location, { type: 'Point', coordinates: REVIEW_SPOTS[0] });
  assert.deepEqual(sophea.location, { type: 'Point', coordinates: REVIEW_SPOTS[1] }, 'the next free spot');
  for (const u of [dara, sophea]) assert.deepEqual([u.area, u.city], ['Phnom Penh', 'Phnom Penh']);
  const km = haversineKm(dara.location.coordinates, sophea.location.coordinates);
  assert.equal(Math.round(km * 10) / 10, 1.2, `Nearby shows them 1.2 km apart (${km})`);
  for (let i = 0; i < REVIEW_SPOTS.length; i++) {
    for (let j = i + 1; j < REVIEW_SPOTS.length; j++) {
      const k = haversineKm(REVIEW_SPOTS[i], REVIEW_SPOTS[j]);
      assert.ok(k > 0.5 && k < 3, `spots ${i} and ${j}: small and sensible (${k} km)`);
    }
  }
  assert.deepEqual(dara.reviewWas.location, abroad, 'its own location is kept for Stop');
  assert.equal(dara.reviewWas.area, 'Downtown Core');
  // Saved again (another PIN): it keeps its own spot, never the other's.
  const again = await makeReviewAccount(d, 'U-10001', { phone: DARA_PHONE, pin: '9182' });
  assert.deepEqual(again.location.coordinates, REVIEW_SPOTS[0]);
  assert.deepEqual(again.reviewWas.location, abroad, 'still the first one');
  // A review account standing somewhere else (made before the pin) is put on a free spot when saved again.
  await users.updateOne({ _id: 'U-10002' }, { $set: { location: abroad } });
  assert.deepEqual(await reviewSpotFor(d, await users.findOne({ _id: 'U-10002' })), REVIEW_SPOTS[1]);
  await users.updateOne({ _id: 'U-10002' }, { $set: { location: { type: 'Point', coordinates: REVIEW_SPOTS[0] } } });
  assert.deepEqual(await reviewSpotFor(d, await users.findOne({ _id: 'U-10002' })), REVIEW_SPOTS[1], 'never the spot another review account has');
  // Stop: its own location and area come back; one with none has none again (the app's next fix sets it).
  const back = (await stopReviewAccount(d, 'U-10001')).user;
  assert.deepEqual([back.location, back.area, back.city], [abroad, 'Downtown Core', 'Singapore']);
  const so = (await stopReviewAccount(d, 'U-10002')).user;
  assert.deepEqual([so.location, so.area, so.city], [null, '', '']);
});

test('location: the app\'s POST /me/location answers OK and moves nothing for a review account (any later update)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./thirtyda-app.mjs', import.meta.url), 'utf8');
  const i = src.indexOf('async function setLocation(');
  const body = src.slice(i, src.indexOf('\n}\n', i));
  const pinned = body.indexOf('if (isReview(me)) {');
  assert.ok(pinned > 0 && pinned < body.indexOf('location: { type: "Point"'), 'answered before any location write');
  assert.match(body, /if \(isReview\(me\)\) \{\n\s+await users\.updateOne\(\{ _id: me\._id \}, \{ \$set: \{ lastSeenAt: new Date\(now\) \} \}\);\n\s+return \{ area: me\.area \?\? "", city: me\.city \?\? "", moved: false \};\n\s+\}/,
    'only lastSeenAt; the answer is its pinned area');
  // Made a review account while a move was in flight: the move's writes require "not a review account".
  assert.match(body, /\{ _id: me\._id, demo: \{ \$ne: REVIEW \}, \$or: \[\{ locAt: null \}/, 'the claimed move');
  assert.match(body, /const at = \{ _id: me\._id, demo: \{ \$ne: REVIEW \}, "location\.coordinates": point \};/, 'its area (now and later)');
  // No other route writes a location (create profile starts with none; the delete clears it).
  const writes = [...src.matchAll(/location: \{ type: "Point"/g)].length;
  assert.equal(writes, 1, 'setLocation is the one place a point is written');
});

// ---------------------------------------------------------------- the admin page's data

test('page: real numbers masked to the last 3 digits, mock numbers in full, never an email', async () => {
  assert.equal(maskTail('+85512345678'), '•••••••••678');
  assert.equal(maskTail(''), null);
  assert.equal(spacedPhone('+855100001122'), '+855 10 000 1122');
  assert.equal(spacedPhone('+85512345678'), '+855 12 345 678');
  assert.equal(spacedPhone('+6591234567'), '+6591234567');
  const d = await world();
  await makeReviewAccount(d, 'U-10002', REVIEW_DEFAULTS[1]);
  const v = await reviewView(d);
  const raw = JSON.stringify(v.profiles);
  assert.ok(!raw.includes('12345678') && !raw.includes('dara@example.com'), 'no real number, no email');
  const dara = v.profiles.find((p) => p.id === 'U-10001');
  assert.deepEqual(dara, {
    id: 'U-10001', name: 'Dara', created: '2026-10-01T00:00:00.000Z', level: 3, photos: 3, photoMax: 4, birthYear: 1985,
    ways: { phone: '•••••••••678', google: true, facebook: false, tiktok: false }, review: false, blocked: false,
  });
  assert.equal(v.profiles.find((p) => p.id === 'U-10002').ways.phone, '+855 10 000 3344', 'a mock number is not real: shown in full');
  assert.deepEqual(waysOf({ verified: { phone: true } }).phone, null, 'no number: nothing');
  assert.equal(waysOf({ demo: REVIEW, phoneVia: 'telegram', phone: '+85512345678', verified: { phone: true } }).phone, '•••••••••678',
    'a review account whose number the admin did not set: masked like any real number');
  assert.equal(profileRow({ _id: 'U-1', photos: ['x', null, 'y', 'z', 'w'] }).photos, 3, 'slots, max 4');
});

test('page: review accounts with number + PIN + their conversations, and the notes text for the stores', async () => {
  const d = await world();
  await makeReviewAccount(d, 'U-10001', REVIEW_DEFAULTS[0]);
  await makeReviewAccount(d, 'U-10002', REVIEW_DEFAULTS[1]);
  const code = await newReviewCode(d);
  await setReviewSwitch(d, true);
  const v = await reviewView(d);
  assert.equal(v.on, true);
  assert.equal(v.code.code, code);
  assert.deepEqual(v.counts, { profiles: 4, review: 2, real: 2 });
  assert.deepEqual(v.accounts.map((a) => [a.id, a.phone, a.pin, a.photos, a.birthYear, a.level]), [
    ['U-10001', '+855100001122', '1122', 3, 1985, 3], ['U-10002', '+855100003344', '3344', 4, 1988, 3],
  ]);
  assert.deepEqual(v.accounts[0].talks, [{ pairId: 'P-1', with: 'U-10002', withName: 'Sophea', stage: 'l3_open', level: 3 }], 'only the talk with the other review account');
  for (const want of ['Dara', '+855 10 000 1122', 'PIN 1122', 'Sophea', '+855 10 000 3344', 'PIN 3344', `Review code (for every demo account): ${code}`,
    'Sign in (no phone number, no code):', '1. Open the app and pick a language.', '2. Read the community rules and tap "I agree".',
    '3. On "Set your PIN" type a demo PIN (1122 or 3344): you are signed in to that demo account at once, in the language you picked.',
    '4. Nearby shows the other demo accounts with their photos. Dara and Sophea already have a conversation (Level 3 chat). To report a message, tap it in the chat.',
    'unlock it with the same PIN (1122 / 3344)', 'Second way (not needed)', 'tap Telegram', 'enter the review code',
    'The demo accounts stay in Phnom Penh, Cambodia: allowing location on your device does not move them.']) {
    assert.ok(v.notes.includes(want), want);
  }
  assert.ok(v.notes.indexOf('App review') < v.notes.indexOf('review code'), 'the PIN-only way comes first');
  assert.ok(!v.notes.includes('12345678'), 'never a real number');
  assert.ok(!v.notes.includes('Set any 4-digit PIN'), 'no PIN of their own needed first');
  assert.match(reviewNotes({ accounts: [], code: null }), /<no code yet/);
});

// ---------------------------------------------------------------- the admin routes: signed in + same origin only

const { handleThirtyDaAdmin } = await import('./thirtyda-admin.mjs');
async function admin(method, path, headers = {}, body = undefined) {
  const req = { method, url: path, headers: { host: 'ecom.ggmt.sg', ...headers }, resume() {}, on(ev, fn) {
    if (ev === 'data' && body !== undefined) fn(Buffer.from(JSON.stringify(body)));
    if (ev === 'end') setImmediate(fn);
  } };
  const res = { status: null, headers: null, body: undefined };
  res.writeHead = (s, h = {}) => { res.status = s; res.headers = h; return res; };
  res.end = (b) => { res.body = b === undefined ? undefined : String(b); return res; };
  await handleThirtyDaAdmin(req, res, new URL(path, 'https://ecom.ggmt.sg'));
  return res;
}
const JSON_HEADERS = { 'content-type': 'application/json', origin: 'https://ecom.ggmt.sg' };
const WRITES = ['/30da/admin/api/review/switch', '/30da/admin/api/review/code', '/30da/admin/api/review/accounts/U-10001',
  '/30da/admin/api/review/accounts/U-10001/stop', '/30da/admin/api/users/U-10001/delete'];

test('admin routes: another site, a non-JSON body or no admin session are refused (before any database)', async () => {
  for (const path of WRITES) {
    let r = await admin('POST', path, { ...JSON_HEADERS, origin: 'https://evil.example' }, { on: true });
    assert.equal(r.status, 403, `${path}: foreign Origin`);
    r = await admin('POST', path, { ...JSON_HEADERS, 'sec-fetch-site': 'cross-site' }, { on: true });
    assert.equal(r.status, 403, `${path}: cross-site fetch`);
    r = await admin('POST', path, { origin: 'https://ecom.ggmt.sg', 'content-type': 'text/plain' }, { on: true });
    assert.equal(r.status, 415, `${path}: a form post`);
    r = await admin('POST', path, JSON_HEADERS, { on: true, confirm: 'U-10001', phone: DARA_PHONE, pin: '1122' });
    assert.equal(r.status, 401, `${path}: not signed in`);
  }
  let r = await admin('GET', '/30da/admin/api/review');
  assert.equal(r.status, 401, 'the data: signed in only');
  r = await admin('GET', '/30da/admin/review');
  assert.equal(r.status, 302, 'the page: back to the sign-in');
  assert.equal(r.headers.Location, '/30da/admin');
});

test('admin page: in the sidebar of every 30+DA Admin page (the API Hub page reaches it through Workspaces); one delete path, no innerHTML', async () => {
  const { readFileSync } = await import('node:fs');
  for (const page of ['monitor', 'questions', 'support', 'photos', 'review']) {
    const html = readFileSync(new URL(`../thirtyda-admin/${page}.html`, import.meta.url), 'utf8');
    const nav = html.slice(html.indexOf('<nav class="sidenav"'), html.indexOf('</nav>'));
    assert.match(nav, /href="\/30da\/admin\/review"/, page);
    assert.match(nav, /App review/, page);
  }
  const js = readFileSync(new URL('../thirtyda-admin/review.js', import.meta.url), 'utf8');
  assert.ok(!/innerHTML/.test(js), 'everything from the server goes on the page as text');
  // "Remove" is the admin's one delete path: the shared dialog + POST /api/users/:id/delete (thirtyda-admin.test.mjs).
  assert.match(js, /window\.thirtydaDeleteProfile\(\{ id: p\.id, name: p\.name \}\)/, 'Remove asks first in the admin dialog, naming the profile');
  assert.ok(!js.includes('profiles/${p.id}/remove'), 'no second delete route');
  const html = readFileSync(new URL('../thirtyda-admin/review.html', import.meta.url), 'utf8');
  assert.match(html, /<script src="\/30da\/admin\/delete-profile\.js" defer><\/script>/);
});
