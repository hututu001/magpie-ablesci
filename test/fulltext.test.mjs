import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { MockAgent } from 'undici/index.js';
import { FullText } from '../lib/fulltext.mjs';

const identity = { doi: '10.1234/example', title: 'An exact research paper' };
const originalDNS = { ...dns };
const dnsHosts = [];
let bunMock;
before(async () => {
  const lookup = async hostname => { dnsHosts.push(hostname); return [{ address: '93.184.215.14', family: 4 }]; };
  if (process.versions.bun) {
    ({ mock: bunMock } = await import('bun:test'));
    bunMock.module('node:dns/promises', () => ({ ...originalDNS, lookup, default: { ...originalDNS, lookup } }));
  } else {
    dns.lookup = lookup;
    syncBuiltinESMExports();
  }
});
after(() => {
  if (bunMock) bunMock.module('node:dns/promises', () => ({ ...originalDNS, default: originalDNS }));
  else { dns.lookup = originalDNS.lookup; syncBuiltinESMExports(); }
});

function pdfBytes(texts = ['An exact research paper DOI: 10.1234/example.']) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids = [];
  for (const text of texts) {
    const pageId = objects.length + 1, streamId = pageId + 1;
    const escaped = text.replace(/[\\()]/g, value => `\\${value}`);
    const stream = text ? `BT /F1 12 Tf 40 700 Td (${escaped}) Tj ET` : '';
    kids.push(`${pageId} 0 R`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamId} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${texts.length} >>`;
  let body = '%PDF-1.4\n';
  const offsets = [];
  for (const [index, object] of objects.entries()) { offsets.push(Buffer.byteLength(body)); body += `${index + 1} 0 obj\n${object}\nendobj\n`; }
  const start = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(body);
}

async function fixture(context) {
  const directory = await mkdtemp(join(tmpdir(), 'magpie-fulltext-'));
  const client = new FullText(), mock = new MockAgent();
  mock.disableNetConnect(); client.dispatcher = mock;
  context.after(async () => { await client.close(); await rm(directory, { recursive: true, force: true }); });
  const reply = (url, body, headers = {}, status = 200) => {
    const parsed = new URL(url);
    return mock.get(parsed.origin).intercept({
      path: parsed.pathname + parsed.search,
      headers: values => !values.cookie && !values.authorization && values['accept-encoding'] === 'identity',
    }).reply(status, body, { headers });
  };
  return { client, mock, reply, directory, target: join(directory, 'paper.pdf') };
}

const candidate = (url = 'https://papers.example.org/paper.pdf') => ({ source: 'openalex', url, ...identity, version: 'publishedVersion', license: 'cc-by' });
const crossrefURL = doi => `https://api.crossref.org/works/${encodeURIComponent(doi)}`;
const titleURL = title => `https://api.crossref.org/works?${new URLSearchParams({ 'query.title': title, rows: '100', select: 'DOI,title,URL' })}`;
const openalexURL = 'https://api.openalex.org/works/https://doi.org/10.1234%2Fexample';
const epmcURL = query => `https://www.ebi.ac.uk/europepmc/webservices/rest/search?${new URLSearchParams({ query, format: 'json', resultType: 'core', pageSize: '100' })}`;

test('DOI 使用 Crossref 元数据，失败或返回其他 DOI 仍保留输入身份', async context => {
  const { client, reply, mock } = await fixture(context);
  reply(crossrefURL(identity.doi), { message: { DOI: identity.doi, title: [identity.title] } });
  assert.deepEqual(await client.resolveIdentity('DOI: https://doi.org/10.1234/EXAMPLE'), { ...identity, url: `https://doi.org/${identity.doi}` });
  reply(crossrefURL(identity.doi), 'down', {}, 503);
  assert.equal((await client.resolveIdentity(identity.doi)).title, identity.doi);
  reply(crossrefURL(identity.doi), { message: { DOI: '10.1234/other', title: ['Wrong paper'] } });
  assert.equal((await client.resolveIdentity(identity.doi)).title, identity.doi);
  mock.assertNoPendingInterceptors();
});

test('标题要求规范化精确匹配，多个 DOI 和仅相似标题均拒绝', async context => {
  const { client, reply, mock } = await fixture(context);
  reply(titleURL(identity.title), { message: { items: [
    { DOI: identity.doi, title: ['An EXACT research paper!'] },
    { DOI: '10.1234/other', title: [identity.title] },
  ] } });
  await assert.rejects(client.resolveIdentity(identity.title), { code: 'IDENTITY_AMBIGUOUS' });
  reply(titleURL(identity.title), { message: { items: [{ DOI: identity.doi, title: [`${identity.title} extended`] }] } });
  await assert.rejects(client.resolveIdentity(identity.title), { code: 'IDENTITY_UNCONFIRMED' });
  reply(titleURL(identity.title), { message: { items: [{ DOI: identity.doi, title: ['An EXACT research paper!'] }, { DOI: identity.doi, title: [identity.title] }] } });
  assert.equal((await client.resolveIdentity(identity.title)).doi, identity.doi);
  mock.assertNoPendingInterceptors();
});

test('PMID 只采用 Europe PMC 的 MED 精确记录，支持无 DOI', async context => {
  const { client, reply, mock } = await fixture(context);
  reply(epmcURL('EXT_ID:12345678 AND SRC:MED'), { resultList: { result: [
    { id: '12345678', source: 'PMC', doi: '10.1234/wrong', title: 'Wrong paper' },
    { id: '12345678', source: 'MED', title: identity.title },
  ] } });
  const result = await client.resolveIdentity('PMID: 12345678');
  assert.equal(result.pmid, '12345678'); assert.equal(result.doi, ''); assert.equal(result.title, identity.title);
  mock.assertNoPendingInterceptors();
});

test('Unpaywall 未配置邮箱明确报错，不发起请求', async context => {
  const { client } = await fixture(context);
  await assert.rejects(client.candidates('unpaywall', identity, {}), error => error.code === 'UNPAYWALL_EMAIL_REQUIRED' && /未配置/.test(error.message));
});

test('OpenAlex 返回 OA PDF 与落地页，官方 content 必须存在且配置 key', async context => {
  const { client, reply, mock } = await fixture(context);
  const record = {
    doi: `https://doi.org/${identity.doi}`,
    best_oa_location: { is_oa: true, pdf_url: candidate().url, landing_page_url: 'https://papers.example.org/article', version: 'acceptedVersion', license: 'cc-by' },
    locations: [{ is_oa: false, pdf_url: 'https://papers.example.org/closed.pdf' }],
    has_content: { pdf: true }, content_urls: { pdf: 'https://content.openalex.org/works/W123.pdf' },
  };
  reply(openalexURL, record);
  const without = await client.candidates('openalex', identity, {});
  assert.equal(without.length, 2); assert.equal(without[0].version, 'acceptedVersion');
  reply(`${openalexURL}?api_key=private-fixture-key`, record);
  const withKey = await client.candidates('openalex', identity, { openalexApiKey: 'private-fixture-key' });
  assert.equal(withKey.length, 3); assert.equal(withKey[0].url, record.content_urls.pdf); assert.ok(!JSON.stringify(withKey).includes('private-fixture-key'));
  reply(`${openalexURL}?api_key=private-fixture-key`, { ...record, has_content: { pdf: false } });
  assert.equal((await client.candidates('openalex', identity, { openalexApiKey: 'private-fixture-key' })).length, 2);
  mock.assertNoPendingInterceptors();
});

test('OpenAlex key 只内部用于官方请求，重定向不会泄漏且结果 URL 不带 key', async context => {
  const { client, reply, mock, target } = await fixture(context);
  const content = 'https://content.openalex.org/works/W123.pdf';
  reply(`${openalexURL}?api_key=private-fixture-key`, { has_content: { pdf: true }, content_urls: { pdf: content } });
  const [item] = await client.candidates('openalex', identity, { openalexApiKey: 'private-fixture-key' });
  assert.equal(item.url, content);
  reply(`${content}?api_key=private-fixture-key`, '', { location: 'https://papers.example.org/paper.pdf?api_key=private-fixture-key' }, 302);
  reply(candidate().url, pdfBytes(), { 'content-type': 'application/pdf' });
  const result = await client.download(JSON.parse(JSON.stringify(item)), target, identity);
  assert.equal(result.identityCheck.status, 'matched'); assert.equal(result.sourceUrl, candidate().url);
  assert.ok(!JSON.stringify(result).includes('private-fixture-key')); assert.ok(!JSON.stringify(client).includes('private-fixture-key'));
  mock.assertNoPendingInterceptors();
});

test('Unpaywall 去重保留 PDF 和 landing；Europe PMC 精确 DOI 返回 OA 链接', async context => {
  const { client, reply, mock } = await fixture(context);
  const location = { url_for_pdf: candidate().url, url_for_landing_page: 'https://papers.example.org/article', version: 'publishedVersion', license: 'cc-by' };
  reply('https://api.unpaywall.org/v2/10.1234%2Fexample?email=reader%40example.org', { doi: identity.doi, best_oa_location: location, oa_locations: [location] });
  assert.equal((await client.candidates('unpaywall', identity, { unpaywallEmail: 'reader@example.org' })).length, 2);
  reply(epmcURL('DOI:"10.1234/example"'), { resultList: { result: [
    { doi: '10.1234/wrong', isOpenAccess: 'Y', pmcid: 'PMC999' },
    { doi: identity.doi, isOpenAccess: 'Y', pmcid: 'PMC123', fullTextUrlList: { fullTextUrl: [{ documentStyle: 'pdf', availabilityCode: 'OA', url: candidate().url }] } },
  ] } });
  const result = await client.candidates('europepmc', identity, {});
  assert.deepEqual(result.map(item => item.url), [candidate().url, 'https://europepmc.org/articles/PMC123?pdf=render']);
  mock.assertNoPendingInterceptors();
});

test('Sci-Hub 镜像 HTTP 200 无 PDF 继续下一个，解析相对 iframe', async context => {
  const { client, reply, mock } = await fixture(context);
  reply('https://mirror-one.example.org/10.1234/example', '<html>Not found</html>');
  reply('https://mirror-two.example.org/10.1234/example', '<iframe src="//papers.example.org/paper.pdf#navpanes=0"></iframe>');
  const result = await client.candidates('scihub', identity, { scihubMirrors: ['https://mirror-one.example.org', 'https://mirror-two.example.org'] });
  assert.equal(result[0].url, candidate().url); assert.equal(result[0].source, 'scihub');
  mock.assertNoPendingInterceptors();
});

test('Sci-Hub challenge 会继续镜像，全部失败区分验证码与未找到', async context => {
  const { client, reply, mock } = await fixture(context);
  const mirrors = ['https://mirror-one.example.org', 'https://mirror-two.example.org'];
  reply(`${mirrors[0]}/${identity.doi}`, '<html>Verify you are human</html>', {}, 403);
  reply(`${mirrors[1]}/${identity.doi}`, '<button onclick="location.href=\'/files/paper.pdf\'">save</button>');
  assert.equal((await client.candidates('scihub', identity, { scihubMirrors: mirrors }))[0].url, `${mirrors[1]}/files/paper.pdf`);
  reply(`${mirrors[0]}/${identity.doi}`, '<div class="g-recaptcha">challenge</div>');
  await assert.rejects(client.candidates('scihub', identity, { scihubMirrors: mirrors.slice(0, 1) }), { code: 'SCIHUB_CHALLENGE' });
  reply(`${mirrors[0]}/${identity.doi}`, '<html>not found</html>');
  await assert.rejects(client.candidates('scihub', identity, { scihubMirrors: mirrors.slice(0, 1) }), { code: 'SCIHUB_NOT_FOUND' });
  mock.assertNoPendingInterceptors();
});

test('OA 各来源将所有 PDF 放在 landing 前，避免前八项浪费', async context => {
  const { client, reply, mock } = await fixture(context);
  const locations = Array.from({ length: 5 }, (_, index) => ({
    is_oa: true, pdf_url: `https://papers.example.org/${index}.pdf`, landing_page_url: `https://papers.example.org/article/${index}`,
  }));
  reply(`${openalexURL}?api_key=fixture-key`, { locations, has_content: { pdf: true }, content_urls: { pdf: 'https://content.openalex.org/works/W123.pdf' } });
  const openalex = await client.candidates('openalex', identity, { openalexApiKey: 'fixture-key' });
  assert.equal(openalex[0].url, 'https://content.openalex.org/works/W123.pdf');
  assert.deepEqual(openalex.slice(1, 6).map(item => item.url), locations.map(item => item.pdf_url));
  reply('https://api.unpaywall.org/v2/10.1234%2Fexample?email=reader%40example.org', {
    oa_locations: locations.map(item => ({ url_for_pdf: item.pdf_url, url_for_landing_page: item.landing_page_url })),
  });
  const unpaywall = await client.candidates('unpaywall', identity, { unpaywallEmail: 'reader@example.org' });
  assert.deepEqual(unpaywall.slice(0, 5).map(item => item.url), locations.map(item => item.pdf_url));
  reply(epmcURL('DOI:"10.1234/example"'), { resultList: { result: [{ doi: identity.doi, isOpenAccess: 'Y', pmcid: 'PMC123', fullTextUrlList: { fullTextUrl: [
    { documentStyle: 'html', url: locations[0].landing_page_url },
    { documentStyle: 'pdf', url: locations[0].pdf_url },
  ] } }] } });
  assert.deepEqual((await client.candidates('europepmc', identity)).map(item => item.url), [locations[0].pdf_url, 'https://europepmc.org/articles/PMC123?pdf=render', locations[0].landing_page_url]);
  mock.assertNoPendingInterceptors();
});

test('Sci-Hub 保留后续镜像候选，首个 PDF 损坏后可下载下一镜像', async context => {
  const { client, reply, mock, target } = await fixture(context);
  const mirrors = ['https://mirror-one.example.org', 'https://mirror-two.example.org'];
  reply(`${mirrors[0]}/${identity.doi}`, '<embed src="/broken.pdf">');
  reply(`${mirrors[1]}/${identity.doi}`, '<embed src="/valid.pdf">');
  const results = await client.candidates('scihub', identity, { scihubMirrors: mirrors });
  assert.equal(results.length, 2);
  reply(results[0].url, '<html>download unavailable</html>');
  reply(results[1].url, pdfBytes());
  await assert.rejects(client.download(results[0], target, identity), { code: 'NOT_PDF' });
  assert.equal((await client.download(results[1], target, identity)).identityCheck.status, 'matched');
  mock.assertNoPendingInterceptors();
});

test('Sci-Hub 整体期限耗尽仍保留此前镜像候选', async context => {
  const { client } = await fixture(context);
  const timeout = AbortSignal.timeout, calls = [];
  AbortSignal.timeout = milliseconds => timeout(milliseconds === 90000 ? 50 : milliseconds);
  const keepAlive = setInterval(() => {}, 1000);
  client.response = async url => {
    calls.push(url);
    return calls.length === 1 ? new Response('<embed src="/valid.pdf">') : new Response(new ReadableStream({ pull() {} }));
  };
  try {
    const results = await client.candidates('scihub', identity, { scihubMirrors: ['https://one.example.org', 'https://two.example.org', 'https://three.example.org'] });
    assert.equal(results[0].url, 'https://one.example.org/valid.pdf'); assert.equal(calls.length, 2);
  } finally { AbortSignal.timeout = timeout; clearInterval(keepAlive); }
});

test('HTML 假 PDF 与无页损坏 PDF 均不能保存', async context => {
  const { client, reply, mock, target, directory } = await fixture(context);
  reply(candidate().url, '<html>Access denied</html>', { 'content-type': 'application/pdf' });
  await assert.rejects(client.download(candidate(), target, identity), { code: 'NOT_PDF' });
  reply(candidate().url, '%PDF-1.4\nnot a document', { 'content-type': 'application/pdf' });
  await assert.rejects(client.download(candidate(), target, identity), { code: 'INVALID_PDF' });
  assert.deepEqual(await readdir(directory), []); mock.assertNoPendingInterceptors();
});

test('错文献拒绝后候选可回退，保留旧目标并清理自己的 part', async context => {
  const { client, reply, mock, target, directory } = await fixture(context);
  await writeFile(target, 'previous file');
  reply(candidate().url, pdfBytes(['Another publication DOI: 10.9999/wrong.']));
  await assert.rejects(client.download(candidate(), target, identity), { code: 'IDENTITY_MISMATCH' });
  assert.equal(await readFile(target, 'utf8'), 'previous file'); assert.deepEqual(await readdir(directory), ['paper.pdf']);
  const next = candidate('https://papers.example.org/second.pdf');
  reply(next.url, pdfBytes(['Cover page', 'DOI: 10.1234/example.']));
  const result = await client.download(next, target, identity);
  assert.equal(result.identityCheck.status, 'matched'); assert.equal(result.totalPages, 2);
  assert.equal(result.source, 'openalex'); assert.equal(result.version, 'publishedVersion'); assert.equal(result.license, 'cc-by');
  assert.equal(result.bytes, (await readFile(target)).length); mock.assertNoPendingInterceptors();
});

test('仅标题匹配可确认；扫描件和无依据文件保存为 unverified', async context => {
  const { client, reply, mock, target } = await fixture(context);
  for (const [text, status] of [[identity.title, 'matched'], [`${identity.title} References DOI: 10.9999/other`, 'matched'], ['', 'unverified'], ['No reliable bibliographic identifiers', 'unverified']]) {
    reply(candidate().url, pdfBytes([text]));
    const result = await client.download(candidate(), target, identity);
    assert.equal(result.identityCheck.status, status); assert.equal(result.totalPages, 1);
  }
  mock.assertNoPendingInterceptors();
});

test('landing 一层解析依次回退 citation_pdf_url 和 PDF 链接', async context => {
  const { client, reply, mock, target } = await fixture(context);
  const landing = candidate('https://papers.example.org/article');
  reply(landing.url, '<meta name="citation_pdf_url" content="/bad.pdf"><a href="/paper.pdf">PDF</a>', { 'content-type': 'text/html' });
  reply('https://papers.example.org/bad.pdf', '<html>login</html>');
  reply(candidate().url, pdfBytes());
  assert.equal((await client.download(landing, target, identity)).sourceUrl, candidate().url);
  mock.assertNoPendingInterceptors();
});

test('landing 不继续解析第二层 HTML，循环 URL 不重复请求', async context => {
  const { client, reply, mock, target } = await fixture(context);
  const landing = candidate('https://papers.example.org/article');
  reply(landing.url, '<a href="/next.pdf">PDF</a>');
  reply('https://papers.example.org/next.pdf', '<a href="/paper.pdf">PDF</a>');
  await assert.rejects(client.download(landing, target, identity), { code: 'NOT_PDF' });
  reply(landing.url, '<meta name="citation_pdf_url" content="/article">');
  await assert.rejects(client.download(landing, target, identity), { code: 'URL_LOOP' });
  mock.assertNoPendingInterceptors();
});

test('HTML 超过 512 KiB 的链接不会被解析', async context => {
  const { client, reply, mock, target } = await fixture(context);
  reply(candidate().url, `<html>${' '.repeat(512 * 1024)}<a href="/other.pdf">PDF</a></html>`);
  await assert.rejects(client.download(candidate(), target, identity), { code: 'NOT_PDF' });
  mock.assertNoPendingInterceptors();
});

test('下载验证 Content-Length，压缩响应按解压后 PDF 校验', async context => {
  const { client, reply, mock, target, directory } = await fixture(context);
  const bytes = pdfBytes();
  client.response = async () => new Response(bytes, { headers: { 'content-length': String(bytes.length + 10) } });
  await assert.rejects(client.download(candidate(), target, identity), { code: 'PDF_LENGTH' });
  assert.deepEqual(await readdir(directory), []);
  delete client.response;
  const compressed = gzipSync(bytes);
  reply(candidate().url, compressed, { 'content-type': 'application/pdf', 'content-encoding': 'gzip', 'content-length': String(compressed.length) });
  const result = await client.download(candidate(), target, identity);
  assert.equal(result.bytes, bytes.length); mock.assertNoPendingInterceptors();
});

test('拒绝超 64 MiB、空内容和不完整 HTTP 206', async context => {
  const { client, reply, mock, target, directory } = await fixture(context);
  reply(candidate().url, pdfBytes(), { 'content-length': String(64 * 1024 * 1024 + 1) });
  await assert.rejects(client.download(candidate(), target, identity), { code: 'PDF_SIZE' });
  reply(candidate().url, '');
  await assert.rejects(client.download(candidate(), target, identity), { code: 'NOT_PDF' });
  reply(candidate().url, pdfBytes(), {}, 206);
  await assert.rejects(client.download(candidate(), target, identity), { code: 'DOWNLOAD_HTTP' });
  assert.deepEqual(await readdir(directory), []); mock.assertNoPendingInterceptors();
});

test('已有 part 不被覆盖或删除', async context => {
  const { client, reply, target } = await fixture(context);
  await writeFile(`${target}.part`, 'another operation');
  reply(candidate().url, pdfBytes());
  await assert.rejects(client.download(candidate(), target, identity));
  assert.equal(await readFile(`${target}.part`, 'utf8'), 'another operation');
});

test('未知长度的流超过 64 MiB 立即停止并删除 part', async context => {
  const { client, target, directory } = await fixture(context);
  let produced = 0, cancelled = false;
  client.response = async () => new Response(new ReadableStream({
    pull(controller) {
      const chunk = Buffer.alloc(1024 * 1024);
      if (!produced) chunk.write('%PDF-');
      produced++; controller.enqueue(chunk);
    },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(client.download(candidate(), target, identity), { code: 'PDF_SIZE' });
  assert.ok(produced >= 65 && produced <= 70); assert.equal(cancelled, true);
  assert.deepEqual(await readdir(directory), []);
});

test('下载总超时覆盖流式读取并清理 part，元数据使用 15 秒期限', async context => {
  const { client, target, directory } = await fixture(context);
  const timeout = AbortSignal.timeout, deadlines = [];
  AbortSignal.timeout = milliseconds => { deadlines.push(milliseconds); return timeout(milliseconds === 90000 ? 100 : 50); };
  const keepAlive = setInterval(() => {}, 1000);
  try {
    let delivered = false;
    client.response = async () => new Response(new ReadableStream({
      pull(controller) { if (!delivered) { delivered = true; controller.enqueue(Buffer.from('%PDF-1.4\n')); } },
    }));
    await assert.rejects(client.download(candidate(), target, identity), { code: 'TIMEOUT' });
    assert.deepEqual(await readdir(directory), []);
    client.response = async () => new Response(new ReadableStream({ pull() {} }));
    await assert.rejects(client.metadata('https://metadata.example.org/work'), { code: 'TIMEOUT' });
    assert.deepEqual(deadlines, [90000, 15000]);
  } finally { AbortSignal.timeout = timeout; clearInterval(keepAlive); }
});

test('流式 PDF 魔数可跨 chunk，短标题匹配仍是有效依据', async context => {
  const { client, target } = await fixture(context);
  const bytes = pdfBytes(['RNA editing DOI: 10.9999/other']);
  client.response = async () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(bytes.subarray(0, 2)); controller.enqueue(bytes.subarray(2, 4)); controller.enqueue(bytes.subarray(4)); controller.close();
  } }));
  const result = await client.download(candidate(), target, { ...identity, title: 'RNA editing' });
  assert.equal(result.identityCheck.titleMatched, true); assert.equal(result.identityCheck.status, 'matched');
});

test('所有跳转重做 publicURL 校验，内网/HTTP 与循环均拒绝', async context => {
  const { client, reply, mock, target } = await fixture(context);
  for (const location of ['http://papers.example.org/plain.pdf', 'https://127.0.0.1/private.pdf', 'https://192.168.1.10/private.pdf', candidate().url]) {
    reply(candidate().url, '', { location }, 302);
    await assert.rejects(client.download(candidate(), target, identity), error => ['UNSAFE_URL', 'URL_LOOP'].includes(error.code));
  }
  assert.ok(dnsHosts.includes('papers.example.org')); mock.assertNoPendingInterceptors();
});

test('上游错误不暴露 key，超时错误明确', async context => {
  const { client, reply } = await fixture(context);
  reply(`${openalexURL}?api_key=private-fixture-key`, 'private-fixture-key', {}, 401);
  await assert.rejects(client.candidates('openalex', identity, { openalexApiKey: 'private-fixture-key' }), error => error.code === 'METADATA_HTTP' && !String(error.stack).includes('private-fixture-key'));
  const controller = new AbortController(); controller.abort(new Error('private-fixture-key'));
  await assert.rejects(client.response(candidate().url, { signal: controller.signal }), { code: 'TIMEOUT' });
});
