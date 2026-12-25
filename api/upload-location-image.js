import { createHash, timingSafeEqual } from 'node:crypto';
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
async function checkTablePasscode(passcode, location) {
  const slug = cleanSlug(location);
  const entered = String(passcode || '').replace(/\D/g, '');
  if (!slug) return json({ ok: false, error: 'Open this restaurant’s tablet link.' }, 400);
  if (!/^\d{4}$/.test(entered)) return json({ ok: false, error: 'Enter the 4-digit passcode.' }, 401);
  const supabase = db();
  if (!supabase) return json({ error: 'Passcode check is not available.' }, 503);
  let row;
  try { row = passcodeFor(await passcodeRows(supabase), slug); }
  catch { return json({ error: 'Passcode check is not available.' }, 500); }
  const expected = row && row.details && row.details.hash;
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return json({ error: 'This restaurant does not have a passcode yet.' }, 403);
  const got = passcodeDigest(entered);
  const want = Buffer.from(expected, 'hex');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return json({ ok: false, error: 'Wrong passcode.' }, 401);
  return json({ ok: true, location: slug });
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
  const details = { location: slug, hash: passcodeDigest(passcode).toString('hex'), updatedAt: Date.now() };
  let existing;
  try { existing = passcodeFor(await passcodeRows(supabase), slug); }
  catch { return json({ error: 'Could not save the passcode.' }, 500); }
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
