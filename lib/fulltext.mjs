import { load } from 'cheerio';
import { fetch, ProxyAgent } from 'undici/index.js';
import { open, readFile, mkdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { publicURL } from './protocol.mjs';
import { normalizeDOI } from './supplements.mjs';

const MAX_PDF = 64 * 1024 * 1024;
const MAX_HTML = 512 * 1024;
const EUROPE_PMC = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search';
const cleanTitle = value => load(String(value || '')).text().normalize('NFKC').replace(/\s+/g, ' ').trim();
const titleKey = value => cleanTitle(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

class FullTextError extends Error {
  constructor(code, message) { super(message); this.name = 'FullTextError'; this.code = code; }
}
const failure = (code, message) => new FullTextError(code, message);
const safeError = (error, signal) => signal?.aborted
  ? failure('TIMEOUT', '全文请求超时')
  : error instanceof FullTextError ? error : failure('FULLTEXT_FAILED', '全文处理失败，请重试或更换来源');

function cleanURL(raw, base) {
  try {
    const url = new URL(raw, base);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    for (const key of [...url.searchParams.keys()]) if (/^(?:api[_-]?key|key)$/i.test(key)) url.searchParams.delete(key);
    url.hash = '';
    return url.href;
  } catch { return ''; }
}

async function bounded(promise, signal) {
  signal.throwIfAborted();
  let abort;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}

async function* responseChunks(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    while (true) {
      const { done, value } = await bounded(reader.read(), signal);
      if (done) return;
      yield Buffer.from(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

async function prefix(chunks, limit) {
  const parts = [];
  let bytes = 0;
  for await (const chunk of chunks) {
    const part = chunk.subarray(0, limit - bytes);
    parts.push(part); bytes += part.length;
    if (bytes >= limit) break;
  }
  return Buffer.concat(parts);
}

function pdfLinks(html, base) {
  const $ = load(html), urls = [];
  const add = raw => { const url = raw && cleanURL(raw, base); if (url && !urls.includes(url)) urls.push(url); };
  $('meta[name="citation_pdf_url"]').each((_, element) => add($(element).attr('content')));
  $('embed[src],iframe[src],object[data]').each((_, element) => add($(element).attr('src') || $(element).attr('data')));
  $('a[href],button,a[onclick],input[type="button"]').each((_, element) => {
    const node = $(element), href = node.attr('href');
    const label = `${node.text()} ${node.attr('value') || ''} ${node.attr('id') || ''}`;
    if (/\.pdf(?:$|[?#])/i.test(href || '') || /\b(?:pdf|download|save)\b|下载|保存/i.test(label) || node.attr('download') !== undefined) {
      add(href); add(node.attr('data-url') || node.attr('data-href'));
      const onclick = node.attr('onclick') || '';
      add(onclick.match(/(?:location(?:\.href)?\s*=\s*|(?:window\.)?open\s*\(\s*)['"]([^'"]+)['"]/i)?.[1]);
    }
  });
  return urls.slice(0, 20);
}

function isChallenge(html) {
  return /(?:g-recaptcha|h-captcha|cf-chl-|challenge-platform|verify (?:that )?you are human|checking your browser|captcha|验证码|人机验证)/i.test(html);
}

function epmcURL(identity) {
  const query = identity.doi ? `DOI:"${normalizeDOI(identity.doi)}"` : `EXT_ID:${identity.pmid} AND SRC:MED`;
  return `${EUROPE_PMC}?${new URLSearchParams({ query, format: 'json', resultType: 'core', pageSize: '100' })}`;
}

function epmcMatches(data, identity) {
  return (data?.resultList?.result || []).filter(item => identity.doi
    ? normalizeDOI(item.doi) === normalizeDOI(identity.doi)
    : item.source === 'MED' && String(item.id) === String(identity.pmid));
}

async function inspectPDF(path, identity, signal) {
  const { getDocument } = await bounded(import('pdfjs-dist/legacy/build/pdf.mjs'), signal);
  const data = new Uint8Array(await bounded(readFile(path), signal));
  const task = getDocument({ data, useSystemFonts: true, isEvalSupported: false, stopAtErrors: true });
  try {
    const document = await bounded(task.promise, signal);
    if (!document.numPages) throw failure('INVALID_PDF', 'PDF 没有可读取的页面');
    const texts = [];
    for (let number = 1; number <= Math.min(2, document.numPages); number++) {
      const page = await bounded(document.getPage(number), signal);
      try {
        const content = await bounded(page.getTextContent(), signal);
        texts.push(content.items.map(item => item.str || '').join(' '));
      } finally { page.cleanup(); }
    }
    const text = texts.join('\n');
    const foundDois = [...new Set((text.match(/10\.\d{4,9}\/[^\s"'<>]+/gi) || []).map(normalizeDOI).filter(Boolean))];
    const doi = normalizeDOI(identity?.doi);
    const title = titleKey(identity?.title) === titleKey(doi) ? '' : titleKey(identity?.title);
    const doiMatched = Boolean(doi && foundDois.includes(doi));
    const titleMatched = Boolean(title && titleKey(text).includes(title));
    if (doi && foundDois.length && !doiMatched && !titleMatched) throw failure('IDENTITY_MISMATCH', 'PDF 前两页 DOI 与目标文献不符，且标题未匹配，已拒绝保存');
    return {
      totalPages: document.numPages,
      identityCheck: {
        status: doiMatched || titleMatched ? 'matched' : 'unverified',
        doiMatched, titleMatched, foundDois,
        reason: doiMatched ? '前两页 DOI 匹配' : titleMatched ? '前两页完整标题匹配' : '前两页没有可靠身份依据，尚未核实文献身份',
      },
    };
  } catch (error) {
    if (error instanceof FullTextError || signal.aborted) throw error;
    throw failure('INVALID_PDF', 'PDF 无法打开或读取页面');
  } finally { await task.destroy(); }
}

async function savePDF(chunks, response, target, identity, signal) {
  const part = `${target}.part`;
  let handle, owned = false, bytes = 0;
  try {
    const length = response.headers.get('content-length');
    const compressed = /\b(?:gzip|deflate|br|zstd)\b/i.test(response.headers.get('content-encoding') || '');
    if (!compressed && length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_PDF)) throw failure('PDF_SIZE', 'PDF 声明大小无效或超过 64 MiB');
    await mkdir(dirname(target), { recursive: true });
    handle = await open(part, 'wx'); owned = true;
    const counter = new Transform({ transform(chunk, encoding, callback) {
      bytes += chunk.length;
      callback(bytes > MAX_PDF ? failure('PDF_SIZE', 'PDF 超过 64 MiB') : null, chunk);
    } });
    await pipeline(Readable.from(chunks), counter, handle.createWriteStream(), { signal });
    if (!bytes || (!compressed && length !== null && bytes !== Number(length))) throw failure('PDF_LENGTH', 'PDF 为空或 Content-Length 与实际大小不符');
    const checked = await inspectPDF(part, identity, signal);
    signal.throwIfAborted();
    await rename(part, target); owned = false;
    return { path: target, name: basename(target), bytes, ...checked };
  } finally {
    await handle?.close();
    if (owned) await rm(part, { force: true });
  }
}

export class FullText {
  #openalexApiKey = '';

  constructor(proxy = '') { this.dispatcher = proxy ? new ProxyAgent(proxy) : undefined; }
  close() { this.#openalexApiKey = ''; return this.dispatcher?.close(); }

  async response(raw, { signal = AbortSignal.timeout(15000), seen = new Set() } = {}) {
    try {
      for (let count = 0; count < 6; count++) {
        const clean = cleanURL(raw);
        if (!clean) throw failure('UNSAFE_URL', '全文地址必须是公共 HTTPS 地址');
        if (seen.has(clean)) throw failure('URL_LOOP', '全文地址发生循环跳转');
        seen.add(clean);
        let url;
        try { url = await bounded(publicURL(clean), signal); }
        catch { throw failure('UNSAFE_URL', '全文地址未通过公共 HTTPS 校验'); }
        if (this.#openalexApiKey && ['api.openalex.org', 'content.openalex.org'].includes(url.hostname)) url.searchParams.set('api_key', this.#openalexApiKey);
        const response = await fetch(url, {
          dispatcher: this.dispatcher, redirect: 'manual', signal,
          headers: { 'User-Agent': 'Mozilla/5.0 ResearchLiterature/2.0', 'Accept-Encoding': 'identity' },
        });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const next = response.headers.get('location');
          await response.body?.cancel();
          if (!next) throw failure('INVALID_REDIRECT', '全文跳转没有目标地址');
          try { raw = new URL(next, clean).href; }
          catch { throw failure('INVALID_REDIRECT', '全文跳转地址无效'); }
          continue;
        }
        return response;
      }
      throw failure('REDIRECT_LIMIT', '全文跳转次数过多');
    } catch (error) {
      if (error instanceof FullTextError || signal.aborted) throw safeError(error, signal);
      throw failure('NETWORK_ERROR', '全文来源网络请求失败');
    }
  }

  async metadata(url, signal = AbortSignal.timeout(15000)) {
    const response = await this.response(url, { signal });
    if (response.status === 404) { await response.body?.cancel(); return null; }
    if (!response.ok) { await response.body?.cancel(); throw failure('METADATA_HTTP', `全文元数据返回 HTTP ${response.status}`); }
    try { return JSON.parse((await prefix(responseChunks(response, signal), 2 * 1024 * 1024)).toString('utf8')); }
    catch (error) { if (signal.aborted) throw safeError(error, signal); throw failure('INVALID_METADATA', '全文来源未返回有效元数据'); }
  }

  async resolveIdentity(keyword) {
    const input = String(keyword || '').trim();
    if (!input || input.length > 2000) throw failure('INVALID_KEYWORD', '请输入 DOI、PMID 或完整论文标题');
    const doi = normalizeDOI(input);
    if (doi) {
      const identity = { doi, title: doi, url: `https://doi.org/${doi}` };
      try {
        const item = (await this.metadata(`https://api.crossref.org/works/${encodeURIComponent(doi)}`))?.message;
        if (item && normalizeDOI(item.DOI) === doi) identity.title = cleanTitle([item.title].flat()[0]) || doi;
      } catch {}
      return identity;
    }
    const pmid = input.match(/^(?:pmid\s*:?\s*)?(\d{1,12})$/i)?.[1]
      || input.match(/^https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/(\d{1,12})\/?(?:[?#].*)?$/i)?.[1];
    try {
      if (pmid) {
        const matches = epmcMatches(await this.metadata(epmcURL({ pmid })), { pmid });
        const identities = new Map(matches.map(item => {
          const identity = { doi: normalizeDOI(item.doi), title: cleanTitle(item.title), pmid, url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` };
          return [`${identity.doi}|${titleKey(identity.title)}`, identity];
        }));
        if (identities.size > 1) throw failure('IDENTITY_AMBIGUOUS', 'PMID 元数据存在多个文献身份，请核对 DOI');
        if (!identities.size || ![...identities.values()][0].title) throw failure('IDENTITY_UNCONFIRMED', '无法通过 Europe PMC 确认此 PMID');
        return [...identities.values()][0];
      }
      if (/^https?:/i.test(input)) throw failure('INVALID_KEYWORD', '此链接不含明确 DOI 或 PMID，请提供完整论文标题');
      const query = new URLSearchParams({ 'query.title': cleanTitle(input), rows: '100', select: 'DOI,title,URL' });
      const items = (await this.metadata(`https://api.crossref.org/works?${query}`))?.message?.items || [];
      const matches = items.filter(item => [item.title].flat().some(title => titleKey(title) === titleKey(input)));
      const dois = [...new Set(matches.map(item => normalizeDOI(item.DOI)).filter(Boolean))];
      if (dois.length > 1) throw failure('IDENTITY_AMBIGUOUS', '完整标题精确匹配到多个 DOI，请提供 DOI 或 PMID');
      if (dois.length !== 1 || matches.some(item => !normalizeDOI(item.DOI))) throw failure('IDENTITY_UNCONFIRMED', '无法按完整标题唯一确认 DOI，请提供 DOI 或 PMID');
      const match = matches.find(item => normalizeDOI(item.DOI) === dois[0]);
      return { doi: dois[0], title: cleanTitle([match.title].flat()[0]), url: `https://doi.org/${dois[0]}` };
    } catch (error) { throw safeError(error); }
  }

  async candidates(source, identity, prefs = {}) {
    const signal = AbortSignal.timeout(90000);
    try {
      const doi = normalizeDOI(identity?.doi), pmid = /^\d{1,12}$/.test(String(identity?.pmid || '')) ? String(identity.pmid) : '';
      if (!['openalex', 'unpaywall', 'europepmc', 'scihub'].includes(source)) throw failure('INVALID_SOURCE', '未知全文来源');
      if (source === 'unpaywall' && !String(prefs.unpaywallEmail || '').trim()) throw failure('UNPAYWALL_EMAIL_REQUIRED', '未配置 Unpaywall 邮箱（unpaywallEmail）');
      if (!doi && !pmid) throw failure('IDENTITY_REQUIRED', '查找全文需要已确认的 DOI 或 PMID');
      const rows = [], seen = new Set();
      const add = (raw, location = {}) => {
        const url = raw && cleanURL(raw);
        if (!url || seen.has(url)) return;
        seen.add(url);
        rows.push({ source, url, doi, title: cleanTitle(identity.title), ...(location.version ? { version: location.version } : {}), ...(location.license ? { license: location.license } : {}) });
      };
      if (source === 'openalex') {
        this.#openalexApiKey = String(prefs.openalexApiKey || '').trim();
        const item = await this.metadata(`https://api.openalex.org/works/${doi ? `https://doi.org/${encodeURIComponent(doi)}` : `pmid:${pmid}`}`);
        if (!item) return [];
        if (doi && item.doi && normalizeDOI(item.doi) !== doi) throw failure('IDENTITY_MISMATCH', 'OpenAlex 元数据 DOI 与目标不符');
        const locations = [item.best_oa_location, item.primary_location?.is_oa ? item.primary_location : null, ...(item.locations || []).filter(location => location.is_oa)].filter(location => location && location.is_oa !== false);
        const content = cleanURL(item.content_urls?.pdf);
        if (this.#openalexApiKey && item.has_content?.pdf === true && content && new URL(content).hostname === 'content.openalex.org') add(content);
        for (const location of locations) add(location.pdf_url, location);
        for (const location of locations) add(location.landing_page_url, location);
      } else if (source === 'unpaywall') {
        if (!doi) return [];
        const item = await this.metadata(`https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?${new URLSearchParams({ email: String(prefs.unpaywallEmail).trim() })}`);
        if (item?.doi && normalizeDOI(item.doi) !== doi) throw failure('IDENTITY_MISMATCH', 'Unpaywall 元数据 DOI 与目标不符');
        const locations = [item?.best_oa_location, ...(item?.oa_locations || [])].filter(Boolean);
        for (const location of locations) add(location.url_for_pdf, location);
        for (const location of locations) if (/\.pdf(?:$|[?#])/i.test(location.url || '')) add(location.url, location);
        for (const location of locations) { add(location.url_for_landing_page, location); add(location.url, location); }
      } else if (source === 'europepmc') {
        const items = epmcMatches(await this.metadata(epmcURL({ doi, pmid })), { doi, pmid });
        const links = items.flatMap(item => (item.fullTextUrlList?.fullTextUrl || [])
          .filter(link => link.availabilityCode === 'OA' || /^open access$/i.test(link.availability || '') || item.isOpenAccess === 'Y')
          .map(link => ({ ...link, license: item.license })));
        const isPDF = link => /^pdf$/i.test(link.documentStyle || '') || /\.pdf(?:$|[?#])/i.test(link.url || '');
        for (const link of links.filter(isPDF)) add(link.url, link);
        for (const item of items) {
          if (item.isOpenAccess === 'Y' && /^PMC\d+$/i.test(item.pmcid || '')) add(`https://europepmc.org/articles/${item.pmcid.toUpperCase()}?pdf=render`, { license: item.license });
        }
        for (const link of links.filter(link => !isPDF(link))) add(link.url, link);
      } else {
        if (!Array.isArray(prefs.scihubMirrors) || !prefs.scihubMirrors.length) throw failure('SCIHUB_MIRRORS_REQUIRED', '未配置 Sci-Hub HTTPS 镜像（scihubMirrors）');
        if (!doi) return [];
        let challenged = false, lastError;
        for (const mirror of prefs.scihubMirrors) {
          if (signal.aborted && rows.length) break;
          signal.throwIfAborted();
          try {
            const base = cleanURL(mirror);
            if (!base) throw failure('UNSAFE_URL', 'Sci-Hub 镜像必须是公共 HTTPS 地址');
            const url = new URL(doi, base.endsWith('/') ? base : `${base}/`).href;
            const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
            const response = await this.response(url, { signal: attemptSignal });
            const text = (await prefix(responseChunks(response, attemptSignal), MAX_HTML)).toString('utf8');
            if (isChallenge(text)) { challenged = true; continue; }
            if ([404, 410].includes(response.status)) continue;
            if (!response.ok) throw failure('SCIHUB_HTTP', `Sci-Hub 镜像返回 HTTP ${response.status}`);
            if (text.startsWith('%PDF-')) add(response.url || url);
            else for (const link of pdfLinks(text, response.url || url)) add(link);
          } catch (error) { lastError = safeError(error, signal); }
        }
        if (rows.length) return rows;
        if (challenged) throw failure('SCIHUB_CHALLENGE', 'Sci-Hub 镜像要求验证码或人机验证，未自动处理');
        if (lastError) throw lastError;
        throw failure('SCIHUB_NOT_FOUND', '所有配置的 Sci-Hub 镜像均未找到 PDF');
      }
      return rows;
    } catch (error) { throw safeError(error, signal); }
  }

  async download(candidate, target, identity) {
    const signal = AbortSignal.timeout(90000);
    try {
      const result = await this.#downloadURL(candidate.url, resolve(target), identity, signal, new Set(), true);
      return { ...result, source: candidate.source, version: candidate.version || '', license: candidate.license || '' };
    } catch (error) { throw safeError(error, signal); }
  }

  async #downloadURL(url, target, identity, signal, seen, allowHTML) {
    const response = await this.response(url, { signal, seen });
    if (!response.ok || response.status === 206) {
      await response.body?.cancel();
      throw failure('DOWNLOAD_HTTP', `全文下载返回 HTTP ${response.status}`);
    }
    const sourceUrl = cleanURL(response.url || url);
    const chunks = responseChunks(response, signal);
    const initial = [];
    let length = 0;
    try {
      while (length < 5) {
        const { done, value } = await chunks.next();
        if (done) break;
        initial.push(value); length += value.length;
      }
      const head = Buffer.concat(initial);
      async function* body() { yield head; yield* chunks; }
      if (head.subarray(0, 5).toString() === '%PDF-') {
        return { ...await savePDF(body(), response, target, identity, signal), sourceUrl };
      }
      const html = (await prefix(body(), MAX_HTML)).toString('utf8');
      if (isChallenge(html)) throw failure('CHALLENGE', '全文页面要求验证码或人机验证');
      if (!allowHTML) throw failure('NOT_PDF', '全文链接返回网页或非 PDF 内容');
      const links = pdfLinks(html, sourceUrl);
      let lastError;
      for (const link of links) {
        signal.throwIfAborted();
        try { return await this.#downloadURL(link, target, identity, signal, seen, false); }
        catch (error) { lastError = error; }
      }
      throw lastError || failure('NOT_PDF', '全文候选返回网页或非 PDF 内容，未找到 PDF 链接');
    } finally { await chunks.return(); }
  }
}
