import { createClient } from '@supabase/supabase-js';

const TABLE_EVENT = 'table_screen_ads';
const TABLE_PREFIX = 'table-center/';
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
async function readTableAds(supabase) {
  const { data, error } = await supabase
    .from('billing_events')
    .select('id,details')
    .eq('event_type', TABLE_EVENT)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return { id: data?.id || null, slides: cleanSlides(data?.details?.slides) };
}
async function writeTableAds(supabase, id, slides, userId) {
  const details = { slides: cleanSlides(slides), updatedAt: Date.now() };
  const write = id
    ? await supabase.from('billing_events').update({ details, user_id: userId, created_at: new Date().toISOString() }).eq('id', id)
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
  const path = decodeURIComponent(url.slice(prefix.length)).split('?')[0];
  if (!path || path.includes('..') || path.includes('/') || !/^[\w.-]+$/.test(path)) return '';
  return TABLE_PREFIX + path;
}

export async function GET(request) {
  const kind = String(new URL(request.url).searchParams.get('kind') || '');
  if (kind !== 'table-screen') return json({ error: 'Not found.' }, 404);
  const supabase = db();
  if (!supabase) return json({ slides: [] });
  try {
    const saved = await readTableAds(supabase);
    return json({ slides: saved.slides });
  } catch (error) {
    console.error('table screen ads read failed', error?.code || 'error');
    return json({ error: 'Could not load the table screen ads.' }, 500);
  }
}

async function handleTableScreen(supabase, user, form) {
  const owner = user;
  const saved = await readTableAds(supabase);
  const action = String(form?.get('action') || '').toLowerCase();
  const file = form?.get('file');
  const hasFile = file && typeof file.arrayBuffer === 'function' && Number(file.size || 0) > 0;

  if (!hasFile && action === 'clear') {
    for (const slide of saved.slides) {
      const path = storagePath(slide.image);
      if (path) await supabase.storage.from('location-images').remove([path]);
    }
    const slides = await writeTableAds(supabase, saved.id, [], owner.id);
    return json({ slides });
  }

  if (!hasFile && (action === 'remove' || action === 'secs')) {
    const image = String(form?.get('image') || '');
    const current = saved.slides.filter(slide => slide.image === image);
    if (!current.length || !tableImageUrlOk(image)) return json({ error: 'That picture is not on the table screen.' }, 400);
    let next = saved.slides;
    if (action === 'remove') {
      next = saved.slides.filter(slide => slide.image !== image);
      const path = storagePath(image);
      if (path) await supabase.storage.from('location-images').remove([path]);
    } else {
      const secs = [6, 12, 20].includes(+form?.get('secs')) ? +form.get('secs') : current[0].secs;
      next = saved.slides.map(slide => slide.image === image ? slideFrom(slide.image, secs) : slide);
    }
    const slides = await writeTableAds(supabase, saved.id, next, owner.id);
    return json({ slides });
  }

  if (!hasFile) return json({ error: 'Choose an image first.' }, 400);
  if (!IMAGE_TYPES.has(String(file.type || '').toLowerCase())) return json({ error: 'Only JPG, PNG, or WEBP image files are allowed.' }, 400);
  if (Number(file.size || 0) > 12 * 1024 * 1024) return json({ error: 'Ad image must be 12 MB or smaller.' }, 400);

  const ext = safeExt(file.name);
  const path = `${TABLE_PREFIX}${Date.now()}-${crypto.randomUUID()}.${ext}`;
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
  const url = data?.publicUrl || '';
  if (!tableImageUrlOk(url)) return json({ error: 'Ad upload failed. Please try again.' }, 500);

  const slide = slideFrom(url, form?.get('secs'));
  const mode = String(form?.get('mode') || 'replace').toLowerCase();
  const next = mode === 'add' ? [...saved.slides, slide].slice(-30) : [slide];
  const slides = await writeTableAds(supabase, saved.id, next, owner.id);
  return json({ slides, url });
}

export async function POST(request) {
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
