import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const TABLE_EVENT = 'table_screen_ads';
const TABLE_PREFIX = 'table-center/';
const LEGACY_LOCATION = 'exclusive';
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}
function db() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) return null;
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}
function safeExt(name) {
  return (String(name || 'image.jpg').split('.').pop() || 'jpg').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'jpg';
}
export function cleanSlug(value) {
  return String(value || '').toLowerCase().trim().replace(/[^a-z0-9-]+/g, '').replace(/^-+|-+$/g, '').slice(0, 80);
}
function publicPrefix() {
  return `${String(process.env.SUPABASE_URL || '').replace(/\/$/, '')}/storage/v1/object/public/location-images/${TABLE_PREFIX}`;
}
function tableImageUrlOk(url) {
  return typeof url === 'string' && url.startsWith(publicPrefix()) && url.length < 800 && !/[\s"'<>\\]/.test(url);
}
function slideFrom(url, secs) {
  const n = [6, 12, 20].includes(+secs) ? +secs : 6;
  return { image: url, textOff: true, fit: false, secs: n, title: '', body: '', cta: '', emoji: '', groups: [] };
}
function cleanSlides(list) {
  return (Array.isArray(list) ? list : [])
    .map(slide => slideFrom(slide && slide.image, slide && slide.secs))
    .filter(slide => tableImageUrlOk(slide.image))
    .slice(0, 30);
}
function slugOf(details) {
  if (!details || typeof details !== 'object') return '';
  return cleanSlug(details.location || details.slug || '');
}
export function pickTableRow(rows, location) {
  const list = Array.isArray(rows) ? rows : [];
  const tagged = list.find(row => slugOf(row && row.details) === location);
  if (tagged) return tagged;
  if (location === LEGACY_LOCATION) {
    return list.find(row => !slugOf(row && row.details) && Array.isArray(row && row.details && row.details.slides)) || null;
  }
  return null;
}
async function findLocation(supabase, slug) {
  const { data, error } = await supabase.from('locations').select('id,slug,name,city').eq('slug', slug).maybeSingle();
  if (error) throw error;
  return data || null;
}
async function readTableAds(supabase, location) {
  const { data, error } = await supabase
    .from('billing_events')
    .select('id,details,created_at')
    .eq('event_type', TABLE_EVENT)
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) throw error;
  const row = pickTableRow(data || [], location);
  return { id: row?.id || null, slides: cleanSlides(row?.details?.slides) };
}
async function writeTableAds(supabase, id, slides, userId, location) {
  const details = { location, slides: cleanSlides(slides), updatedAt: Date.now() };
  const write = id
    ? await supabase.from('billing_events').update({ details, user_id: userId, created_at: new Date().toISOString() }).eq('id', id).eq('event_type', TABLE_EVENT)
    : await supabase.from('billing_events').insert({ event_type: TABLE_EVENT, details, user_id: userId });
  if (write.error) throw write.error;
  return details.slides;
}
async function requireOwner(request, supabase) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return { error: json({ error: 'Sign in required.' }, 401) };
  const { data, error } = await supabase.auth.getUser(token);
  const user = data?.user;
  if (error || !user) return { error: json({ error: 'Sign in required.' }, 401) };
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
  if (profile?.role !== 'owner') return { error: json({ error: 'BeSeen owner access required.' }, 403) };
  return { user };
}
function storagePath(url) {
  const prefix = publicPrefix();
  if (!tableImageUrlOk(url)) return '';
  let path = '';
  try { path = decodeURIComponent(url.slice(prefix.length)).split('?')[0]; }
  catch { return ''; }
  if (!path || path.includes('..') || path.includes('\\') || path.startsWith('/')) return '';
  if (/^[a-z0-9-]{1,80}\/[\w.-]+$/.test(path) || /^[\w.-]+$/.test(path)) return TABLE_PREFIX + path;
  return '';
}
function locationPayload(location) {
  return { slug: location.slug, name: location.name, city: location.city || '' };
}

export async function GET(request) {
  const url = new URL(request.url);
  const kind = String(url.searchParams.get('kind') || '');
  if (kind === 'table-passcode') return passcodeStatus(url.searchParams.get('location') || url.searchParams.get('restaurant') || '');
  if (kind !== 'table-screen') return json({ error: 'Not found.' }, 404);
  const supabase = db();
  if (!supabase) return json({ slides: [], location: null });
  const slug = cleanSlug(url.searchParams.get('location') || url.searchParams.get('restaurant') || '');
  if (!slug) return json({ slides: [], location: null });
  try {
    const location = await findLocation(supabase, slug);
    if (!location) return json({ slides: [], location: null });
    const saved = await readTableAds(supabase, location.slug);
    return json({ slides: saved.slides, location: locationPayload(location) });
  } catch (error) {
    console.error('table screen ads read failed', error?.code || 'error');
    return json({ error: 'Could not load the table screen ads.' }, 500);
  }
}

async function handleTableScreen(supabase, user, form) {
  const owner = user;
  const location = await findLocation(supabase, cleanSlug(form?.get('location') || form?.get('restaurant') || ''));
  if (!location) return json({ error: 'Choose a restaurant first.' }, 400);
  const saved = await readTableAds(supabase, location.slug);
  const action = String(form?.get('action') || '').toLowerCase();
  const file = form?.get('file');
  const hasFile = file && typeof file.arrayBuffer === 'function' && Number(file.size || 0) > 0;

  if (!hasFile && action === 'clear') {
    for (const slide of saved.slides) {
      const path = storagePath(slide.image);
      if (path) await supabase.storage.from('location-images').remove([path]);
    }
    const slides = await writeTableAds(supabase, saved.id, [], owner.id, location.slug);
    return json({ slides, location: locationPayload(location) });
  }

  if (!hasFile && (action === 'remove' || action === 'secs')) {
    const image = String(form?.get('image') || '');
    const current = saved.slides.filter(slide => slide.image === image);
    if (!current.length || !tableImageUrlOk(image)) return json({ error: 'That picture is not on this restaurant\'s table screen.' }, 400);
    let next = saved.slides;
    if (action === 'remove') {
      next = saved.slides.filter(slide => slide.image !== image);
      const path = storagePath(image);
      if (path) await supabase.storage.from('location-images').remove([path]);
    } else {
      const secs = [6, 12, 20].includes(+form?.get('secs')) ? +form.get('secs') : current[0].secs;
      next = saved.slides.map(slide => slide.image === image ? slideFrom(slide.image, secs) : slide);
    }
    const slides = await writeTableAds(supabase, saved.id, next, owner.id, location.slug);
    return json({ slides, location: locationPayload(location) });
  }

  if (!hasFile) return json({ error: 'Choose an image first.' }, 400);
  if (!IMAGE_TYPES.has(String(file.type || '').toLowerCase())) return json({ error: 'Only JPG, PNG, or WEBP image files are allowed.' }, 400);
  if (Number(file.size || 0) > 12 * 1024 * 1024) return json({ error: 'Ad image must be 12 MB or smaller.' }, 400);

  const ext = safeExt(file.name);
  const path = `${TABLE_PREFIX}${location.slug}/${Date.now()}-${crypto.randomUUID()}.${ext}`;
  const buffer = await file.arrayBuffer();
  const { error } = await supabase.storage.from('location-images').upload(path, buffer, {
    contentType: file.type || 'image/jpeg',
    upsert: false
  });
  if (error) {
    console.error('table screen upload failed', error?.message || 'error');
    return json({ error: 'Ad upload failed. Please try again.' }, 500);
  }
  const { data } = supabase.storage.from('location-images').getPublicUrl(path);
  const imageUrl = data?.publicUrl || '';
  if (!tableImageUrlOk(imageUrl)) return json({ error: 'Ad upload failed. Please try again.' }, 500);

  const slide = slideFrom(imageUrl, form?.get('secs'));
  const mode = String(form?.get('mode') || 'replace').toLowerCase();
  const next = mode === 'add' ? [...saved.slides, slide].slice(-30) : [slide];
  const slides = await writeTableAds(supabase, saved.id, next, owner.id, location.slug);
  return json({ slides, url: imageUrl, location: locationPayload(location) });
}

function passcodeDigest(value) {
  return createHash('sha256').update('beseen-tablet:' + value).digest();
}
async function passcodeRows(supabase) {
  const { data, error } = await supabase
    .from('billing_events')
    .select('id,details')
    .eq('event_type', 'table_screen_passcode')
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) throw error;
  return data || [];
}
function passcodeFor(rows, slug) {
  return (rows || []).find(row => slugOf(row && row.details) === slug) || null;
}
function hashMatches(entered, expected) {
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return false;
  const got = passcodeDigest(entered);
  const want = Buffer.from(expected, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}
function latestPasscodes(rows) {
  const found = [];
  const seen = new Set();
  for (const row of rows || []) {
    const slug = slugOf(row && row.details);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    found.push(row);
  }
  return found;
}
async function checkTablePasscode(passcode, location) {
  const slug = cleanSlug(location);
  const entered = String(passcode || '').replace(/\D/g, '');
  if (!/^\d{4}$/.test(entered)) return json({ ok: false, error: 'Enter the 4-digit passcode.' }, 401);
  const supabase = db();
  if (!supabase) return json({ error: 'Passcode check is not available.' }, 503);
  let rows;
  try { rows = latestPasscodes(await passcodeRows(supabase)); }
  catch { return json({ error: 'Passcode check is not available.' }, 500); }
  if (slug) {
    const row = passcodeFor(rows, slug);
    const expected = row && row.details && row.details.hash;
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return json({ error: 'This restaurant does not have a passcode yet.' }, 403);
    if (!hashMatches(entered, expected)) return json({ ok: false, error: 'Wrong passcode.' }, 401);
    return json({ ok: true, location: slug, token: issueTabletToken(slug) });
  }
  const matches = rows
    .filter(row => hashMatches(entered, row && row.details && row.details.hash))
    .map(row => slugOf(row.details))
    .filter(Boolean);
  if (matches.length === 1) return json({ ok: true, location: matches[0], token: issueTabletToken(matches[0]) });
  if (matches.length > 1) return json({ ok: false, error: 'This passcode matches more than one restaurant. Set a unique passcode in the Control Center.' }, 409);
  return json({ ok: false, error: 'Wrong passcode.' }, 401);
}
const CALL_KINDS = new Set(['waiter', 'charcoal', 'bill']);
const CALL_EVENT = 'table_screen_call';
function tabletSecret() {
  return String(process.env.SUPABASE_SECRET_KEY || '');
}
function issueTabletToken(slug) {
  const exp = Date.now() + 30 * 24 * 60 * 60 * 1000;
  const payload = `${slug}.${exp}`;
  const sig = createHmac('sha256', tabletSecret()).update(`beseen-tablet-session:${payload}`).digest('hex');
  return `${payload}.${sig}`;
}
function readTabletToken(token, slug) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== slug || !tabletSecret()) return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const payload = `${parts[0]}.${parts[1]}`;
  const expected = createHmac('sha256', tabletSecret()).update(`beseen-tablet-session:${payload}`).digest();
  let got;
  try { got = Buffer.from(parts[2], 'hex'); } catch { return false; }
  return got.length === expected.length && timingSafeEqual(got, expected);
}
function cleanTable(value) {
  const raw = String(value || '').trim().toUpperCase().replace(/^TABLE\s+/, '');
  if (!/^[0-9]{1,4}[A-Z]?$/.test(raw)) return '';
  const trimmed = raw.replace(/^0+(?=\d)/, '');
  return /^0/.test(trimmed) ? '' : trimmed;
}
function callPayload(row) {
  const details = row && row.details || {};
  return {
    id: row.id,
    location: details.location || '',
    table: details.table || '',
    kind: details.kind || '',
    status: details.status || 'open',
    updatedAt: details.updatedAt || 0
  };
}
async function callRows(supabase, slug) {
  const { data, error } = await supabase
    .from('billing_events')
    .select('id,details')
    .eq('event_type', CALL_EVENT)
    .order('created_at', { ascending: false })
    .limit(400);
  if (error) throw error;
  return (data || []).filter(row => slugOf(row && row.details) === slug);
}
async function requireTablet(location, token) {
  const slug = cleanSlug(location);
  if (!slug) return { error: json({ error: 'Open this restaurant’s tablet link.' }, 400) };
  if (!readTabletToken(token, slug)) return { error: json({ error: 'Enter the restaurant passcode again.' }, 401) };
  const supabase = db();
  if (!supabase) return { error: json({ error: 'Table requests are not available.' }, 503) };
  return { slug, supabase };
}
async function listTableCalls(location, token, table) {
  const auth = await requireTablet(location, token);
  if (auth.error) return auth.error;
  try {
    const wanted = cleanTable(table);
    const calls = (await callRows(auth.supabase, auth.slug))
      .map(callPayload)
      .filter(call => call.status === 'open' && (!wanted || call.table === wanted));
    return json({ calls, location: auth.slug });
  } catch {
    return json({ error: 'Could not load table requests.' }, 500);
  }
}
async function saveTableCall(body) {
  const auth = await requireTablet(body && body.location, body && body.token);
  if (auth.error) return auth.error;
  const table = cleanTable(body && body.table);
  const kind = String(body && body.call || '');
  if (!table) return json({ error: 'Choose a table first.' }, 400);
  if (!CALL_KINDS.has(kind)) return json({ error: 'Unknown table request.' }, 400);
  const details = { location: auth.slug, table, kind, status: 'open', updatedAt: Date.now() };
  try {
    const existing = (await callRows(auth.supabase, auth.slug)).find(row => {
      const call = callPayload(row);
      return call.table === table && call.kind === kind;
    });
    const write = existing
      ? await auth.supabase.from('billing_events').update({ details }).eq('id', existing.id).eq('event_type', CALL_EVENT)
      : await auth.supabase.from('billing_events').insert({ event_type: CALL_EVENT, details });
    if (write.error) return json({ error: 'Could not send the request.' }, 500);
    return json({ ok: true, call: { location: auth.slug, table, kind, status: 'open' } });
  } catch {
    return json({ error: 'Could not send the request.' }, 500);
  }
}
async function closeTableCalls(body, onlyKind) {
  const auth = await requireTablet(body && body.location, body && body.token);
  if (auth.error) return auth.error;
  const table = cleanTable(body && body.table);
  const id = String(body && body.id || '');
  try {
    const rows = await callRows(auth.supabase, auth.slug);
    const targets = rows.filter(row => {
      const call = callPayload(row);
      if (call.status !== 'open') return false;
      if (id) return call.id === id;
      if (!table) return false;
      return call.table === table && (!onlyKind || call.kind === onlyKind);
    });
    for (const row of targets) {
      const details = { ...(row.details || {}), status: 'done', updatedAt: Date.now() };
      const write = await auth.supabase.from('billing_events').update({ details }).eq('id', row.id).eq('event_type', CALL_EVENT);
      if (write.error) return json({ error: 'Could not update the request.' }, 500);
    }
    return json({ ok: true, closed: targets.length });
  } catch {
    return json({ error: 'Could not update the request.' }, 500);
  }
}
async function setTablePasscode(request, body) {
  const supabase = db();
  if (!supabase) return json({ error: 'Passcode check is not available.' }, 503);
  const owner = await requireOwner(request, supabase);
  if (owner.error) return owner.error;
  const slug = cleanSlug(body && body.location);
  const passcode = String(body && body.passcode || '').replace(/\D/g, '');
  if (!slug) return json({ error: 'Choose a restaurant first.' }, 400);
  if (!/^\d{4}$/.test(passcode)) return json({ error: 'Use a 4-digit passcode.' }, 400);
  const location = await findLocation(supabase, slug);
  if (!location) return json({ error: 'Choose a restaurant first.' }, 400);
  const hash = passcodeDigest(passcode).toString('hex');
  const details = { location: slug, hash, updatedAt: Date.now() };
  let rows;
  try { rows = latestPasscodes(await passcodeRows(supabase)); }
  catch { return json({ error: 'Could not save the passcode.' }, 500); }
  const taken = rows.find(row => slugOf(row && row.details) !== slug && row && row.details && row.details.hash === hash);
  if (taken) return json({ error: 'That passcode is already used by another restaurant. Choose a different 4-digit code.' }, 409);
  const existing = passcodeFor(rows, slug);
  const write = existing
    ? await supabase.from('billing_events').update({ details, user_id: owner.user.id }).eq('id', existing.id).eq('event_type', 'table_screen_passcode')
    : await supabase.from('billing_events').insert({ event_type: 'table_screen_passcode', details, user_id: owner.user.id });
  if (write.error) return json({ error: 'Could not save the passcode.' }, 500);
  return json({ ok: true, set: true, location: locationPayload(location) });
}
async function passcodeStatus(location) {
  const slug = cleanSlug(location);
  if (!slug) return json({ set: false });
  const supabase = db();
  if (!supabase) return json({ set: false, location: slug });
  try {
    const row = passcodeFor(await passcodeRows(supabase), slug);
    return json({ set: Boolean(row && row.details && row.details.hash), location: slug });
  } catch {
    return json({ error: 'Could not load the passcode.' }, 500);
  }
}

export async function POST(request) {
  const contentType = request.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const body = await request.json().catch(() => null);
    if (body && String(body.kind || '') === 'table-passcode') return checkTablePasscode(body.passcode, body.location);
    if (body && String(body.kind || '') === 'table-passcode-set') return setTablePasscode(request, body);
    if (body && String(body.kind || '') === 'table-calls') return listTableCalls(body.location, body.token, body.table);
    if (body && String(body.kind || '') === 'table-call') return saveTableCall(body);
    if (body && String(body.kind || '') === 'table-call-done') return closeTableCalls(body);
    if (body && String(body.kind || '') === 'table-call-clear') {
      const onlyKind = String(body.call || '');
      if (onlyKind && !CALL_KINDS.has(onlyKind)) return json({ error: 'Unknown table request.' }, 400);
      return closeTableCalls(body, onlyKind || undefined);
    }
  }
  const supabase = db();
  if (!supabase) return json({ error: 'Supabase is not configured.' }, 503);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const { data: userData } = await supabase.auth.getUser(token);
  const user = userData?.user;
  if (!user) return json({ error: 'Sign in required.' }, 401);
  const form = await request.formData().catch(() => null);
  const kind = String(form?.get('kind') || 'location').toLowerCase();

  if (kind === 'table-screen') {
    const owner = await requireOwner(request, supabase);
    if (owner.error) return owner.error;
    try {
      return await handleTableScreen(supabase, owner.user, form);
    } catch (error) {
      console.error('table screen ads save failed', error?.code || 'error');
      return json({ error: 'Could not save the table screen ad.' }, 500);
    }
  }

  const file = form?.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') return json({ error: 'Choose an image first.' }, 400);
  if (!IMAGE_TYPES.has(String(file.type || '').toLowerCase())) return json({ error: 'Only JPG, PNG, or WEBP image files are allowed.' }, 400);

  if (kind === 'ad') {
    if (Number(file.size || 0) > 12 * 1024 * 1024) return json({ error: 'Ad image must be 12 MB or smaller.' }, 400);
    const ext = safeExt(file.name);
    const path = `${user.id}/ads/${Date.now()}-${crypto.randomUUID()}.${ext}`;
    const buffer = await file.arrayBuffer();
    const { error } = await supabase.storage.from('advertiser-assets').upload(path, buffer, { contentType: file.type || 'image/jpeg', upsert: false });
    if (error) { console.error(error); return json({ error: 'Ad upload failed. Please try again.' }, 500); }
    return json({ bucket: 'advertiser-assets', path });
  }

  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
  if (!['owner', 'admin'].includes(profile?.role)) return json({ error: 'Staff access required.' }, 403);
  if (Number(file.size || 0) > 8 * 1024 * 1024) return json({ error: 'Image must be 8 MB or smaller.' }, 400);
  const ext = safeExt(file.name);
  const path = `locations/${Date.now()}-${crypto.randomUUID()}.${ext}`;
  const buffer = await file.arrayBuffer();
  const { error } = await supabase.storage.from('location-images').upload(path, buffer, { contentType: file.type || 'image/jpeg', upsert: false });
  if (error) return json({ error: 'Image upload failed.' }, 500);
  const { data } = supabase.storage.from('location-images').getPublicUrl(path);
  return json({ url: data.publicUrl, path, bucket: 'location-images' });
}
