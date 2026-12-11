/**
 * Outbound address policy for restricted workflow runs (policy/OutboundPolicy.ts).
 *
 * No test reaches the real network. Name resolution is replaced by a fake
 * resolver; requests either go to a fake transport that records what it was
 * asked to do, or, where the node transport itself is under test, to an HTTP
 * server on 127.0.0.1 reached through a host name the test allowlists.
 */

import * as http from 'http';
import { AddressInfo } from 'net';
import {
  AddressClass,
  OutboundPolicyError,
  OutboundTransport,
  ResolvedAddress,
  TransportRequest,
  checkOutboundDestination,
  classifyAddress,
  configureOutboundPolicy,
  pinnedLookup,
  readClientAllowedHosts,
  resetOutboundPolicy,
  restrictedRequest,
} from '../../policy/OutboundPolicy';
import {
  ENV_OUTBOUND_MAX_RESPONSE_BYTES,
  ENV_OUTBOUND_TIMEOUT_MS,
  OUTBOUND_MAX_REDIRECTS,
} from '../../policy/RestrictedLimits';

jest.setTimeout(15000);

/** A public address that is never contacted: every test that uses it fakes the transport. */
const PUBLIC_V4 = '93.184.215.14';
const PUBLIC_V4_B = '151.101.1.69';
const PUBLIC_V6 = '2606:2800:21f:cb07:6820:80da:af6b:8b2c';

type Answers = Record<string, string[] | Array<string[]>>;

/**
 * A resolver with fixed answers. A host may have a list of answers per call,
 * to model a DNS answer that changes between lookups.
 */
function fakeResolver(answers: Answers) {
  const calls: string[] = [];
  const resolve = async (host: string): Promise<ResolvedAddress[]> => {
    calls.push(host);
    const entry = answers[host];
    if (!entry) throw new Error(`getaddrinfo ENOTFOUND ${host}`);
    const perCall = Array.isArray(entry[0]) ? (entry as string[][]) : [entry as string[]];
    const count = calls.filter((h) => h === host).length;
    const list = perCall[Math.min(count - 1, perCall.length - 1)];
    return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  return { resolve, calls };
}

interface FakeReply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

/** A transport that answers from a function and records every request. */
function fakeTransport(reply: (req: TransportRequest, index: number) => FakeReply = () => ({})) {
  const requests: TransportRequest[] = [];
  const transport: OutboundTransport = async (req) => {
    requests.push(req);
    const r = reply(req, requests.length - 1);
    return {
      status: r.status ?? 200,
      statusText: 'OK',
      headers: r.headers ?? { 'content-type': 'application/json' },
      body: Buffer.from(r.body ?? '{"ok":true}'),
    };
  };
  return { transport, requests };
}

async function refusal(promise: Promise<unknown>): Promise<OutboundPolicyError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(OutboundPolicyError);
    return err as OutboundPolicyError;
  }
  throw new Error('expected a refusal');
}

afterEach(() => {
  resetOutboundPolicy();
  delete process.env[ENV_OUTBOUND_MAX_RESPONSE_BYTES];
  delete process.env[ENV_OUTBOUND_TIMEOUT_MS];
});

describe('classifyAddress', () => {
  const cases: Array<[string, AddressClass]> = [
    // IPv4
    ['93.184.215.14', 'public'],
    ['8.8.8.8', 'public'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['10.0.0.1', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['172.32.0.1', 'public'],
    ['192.168.1.1', 'private'],
    ['100.64.0.1', 'private'],
    ['169.254.1.1', 'link-local'],
    ['169.254.169.254', 'metadata'],
    ['169.254.170.2', 'metadata'],
    ['100.100.100.200', 'metadata'],
    ['0.0.0.0', 'unspecified'],
    ['0.1.2.3', 'unspecified'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.250', 'multicast'],
    ['255.255.255.255', 'reserved'],
    ['240.0.0.1', 'reserved'],
    ['192.0.2.10', 'reserved'],
    ['198.18.0.1', 'reserved'],
    // IPv6
    [PUBLIC_V6, 'public'],
    ['2001:4860:4860::8888', 'public'],
    ['::', 'unspecified'],
    ['::1', 'loopback'],
    ['0:0:0:0:0:0:0:1', 'loopback'],
    ['fe80::1', 'link-local'],
    ['fe80::1%eth0', 'link-local'],
    ['fc00::1', 'private'],
    ['fd12:3456::1', 'private'],
    ['fec0::1', 'private'],
    ['fd00:ec2::254', 'metadata'],
    ['ff02::1', 'multicast'],
    ['2001:db8::1', 'reserved'],
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'reserved'], // Teredo
    ['100::1', 'reserved'],
    // IPv4 embedded in IPv6: the embedded address decides
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['::ffff:10.0.0.1', 'private'],
    ['::ffff:169.254.169.254', 'metadata'],
    ['::ffff:a9fe:a9fe', 'metadata'],
    ['::ffff:93.184.215.14', 'public'],
    ['::ffff:0:127.0.0.1', 'loopback'],
    ['::127.0.0.1', 'reserved'],
    ['64:ff9b::127.0.0.1', 'loopback'],
    ['64:ff9b::a9fe:a9fe', 'metadata'],
    ['64:ff9b::93.184.215.14', 'public'],
    ['64:ff9b:1::1', 'private'],
    ['2002:7f00:1::1', 'loopback'], // 6to4 of 127.0.0.1
    ['2002:c0a8:101::1', 'private'], // 6to4 of 192.168.1.1
    ['[::1]', 'loopback'],
    // not an address at all
    ['localhost', 'reserved'],
    ['', 'reserved'],
    ['1.2.3', 'reserved'],
    ['1:2:3', 'reserved'],
  ];

  it.each(cases)('%s is %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });
});

describe('checkOutboundDestination', () => {
  beforeEach(() => {
    configureOutboundPolicy({
      resolve: fakeResolver({
        'api.example.com': [PUBLIC_V4],
        'v6.example.com': [PUBLIC_V6],
        localhost: ['127.0.0.1', '::1'],
        'internal.example.com': ['10.1.2.3'],
        'mixed.example.com': [PUBLIC_V4, '10.0.0.7'],
        'metadata.example.com': ['169.254.169.254'],
        'linklocal.example.com': ['fe80::1'],
        'mapped.example.com': ['::ffff:127.0.0.1'],
      }).resolve,
    });
  });

  it('allows a public host on its default port and returns the checked address', async () => {
    await expect(checkOutboundDestination(new URL('https://api.example.com/v1'))).resolves.toEqual({
      address: PUBLIC_V4,
      family: 4,
    });
    await expect(checkOutboundDestination(new URL('http://v6.example.com/'))).resolves.toEqual({
      address: PUBLIC_V6,
      family: 6,
    });
    await expect(checkOutboundDestination(new URL(`http://${PUBLIC_V4}/`))).resolves.toEqual({
      address: PUBLIC_V4,
      family: 4,
    });
  });

  it.each(['ftp://api.example.com/', 'file:///etc/hosts', 'gopher://api.example.com/', 'ws://api.example.com/', 'data:text/plain,hi'])(
    'refuses the scheme of %s',
    async (url) => {
      const err = await refusal(checkOutboundDestination(new URL(url)));
      expect(err.code).toBe('OUTBOUND_REFUSED');
      expect(err.message).toMatch(/scheme is not allowed/);
    },
  );

  describe('refuses each address class other than public', () => {
    it.each([
      ['loopback by name', 'http://localhost/', /localhost resolves to a loopback address/],
      ['loopback literal', 'http://127.0.0.1/', /127\.0\.0\.1 is a loopback address/],
      ['loopback IPv6 literal', 'http://[::1]/', /::1 is a loopback address/],
      ['private by name', 'http://internal.example.com/', /a private address/],
      ['private literal', 'http://192.168.0.10/', /a private address/],
      ['unique-local IPv6', 'http://[fd12::1]/', /a private address/],
      ['link-local by name', 'http://linklocal.example.com/', /a link-local address/],
      ['link-local literal', 'http://169.254.10.10/', /a link-local address/],
      ['metadata literal', 'http://169.254.169.254/latest/meta-data/', /a metadata address/],
      ['metadata by name', 'http://metadata.example.com/', /a metadata address/],
      ['metadata IPv6', 'http://[fd00:ec2::254]/', /a metadata address/],
      ['unspecified', 'http://0.0.0.0/', /an? unspecified address/],
      ['unspecified IPv6', 'http://[::]/', /an? unspecified address/],
      ['multicast', 'http://224.0.0.1/', /a multicast address/],
      ['multicast IPv6', 'http://[ff02::1]/', /a multicast address/],
      ['IPv4-mapped loopback literal', 'http://[::ffff:127.0.0.1]/', /a loopback address/],
      ['IPv4-mapped metadata literal', 'http://[::ffff:169.254.169.254]/', /a metadata address/],
      ['IPv4-mapped loopback by name', 'http://mapped.example.com/', /a loopback address/],
      ['NAT64 of loopback', 'http://[64:ff9b::7f00:1]/', /a loopback address/],
    ])('%s: %s', async (_label, url, message) => {
      const err = await refusal(checkOutboundDestination(new URL(url)));
      expect(err.code).toBe('OUTBOUND_REFUSED');
      expect(err.message).toMatch(message);
    });
  });

  it.each([
    ['decimal', 'http://2130706433/'],
    ['hexadecimal', 'http://0x7f000001/'],
    ['octal', 'http://0177.0.0.1/'],
    ['short form', 'http://127.1/'],
    ['mixed radix', 'http://0x7f.0.0.1/'],
    ['decimal metadata', 'http://2852039166/'],
    ['zero', 'http://0/'],
  ])('refuses a numeric host spelling (%s): %s', async (_label, url) => {
    const err = await refusal(checkOutboundDestination(new URL(url)));
    expect(err.code).toBe('OUTBOUND_REFUSED');
    expect(err.message).toMatch(/is an? (loopback|metadata|unspecified) address/);
  });

  it('refuses a host when any address in its answer is refused', async () => {
    const err = await refusal(checkOutboundDestination(new URL('http://mixed.example.com/')));
    expect(err.message).toMatch(/mixed\.example\.com resolves to a private address/);
  });

  it('refuses a host that does not resolve', async () => {
    const err = await refusal(checkOutboundDestination(new URL('http://nowhere.example.com/')));
    expect(err.message).toMatch(/could not be resolved/);
  });

  describe('ports and the client allowlist', () => {
    it('refuses a port other than the default', async () => {
      const err = await refusal(checkOutboundDestination(new URL('http://api.example.com:8080/')));
      expect(err.message).toMatch(/port 8080 is not allowed for api\.example\.com/);
      await expect(checkOutboundDestination(new URL('http://api.example.com:80/'))).resolves.toBeTruthy();
      await expect(checkOutboundDestination(new URL('https://api.example.com:443/'))).resolves.toBeTruthy();
      await refusal(checkOutboundDestination(new URL('https://api.example.com:80/')));
    });

    it('allows any port on a host listed without a port', async () => {
      await expect(
        checkOutboundDestination(new URL('http://api.example.com:8080/'), { allowedHosts: ['API.example.com'] }),
      ).resolves.toEqual({ address: PUBLIC_V4, family: 4 });
    });

    it('allows only the listed port on a host listed with one', async () => {
      const allowedHosts = ['api.example.com:8443'];
      await expect(checkOutboundDestination(new URL('https://api.example.com:8443/'), { allowedHosts })).resolves.toBeTruthy();
      await refusal(checkOutboundDestination(new URL('https://api.example.com:9443/'), { allowedHosts }));
    });

    it('matches host names exactly', async () => {
      await refusal(checkOutboundDestination(new URL('http://api.example.com:8080/'), { allowedHosts: ['example.com'] }));
      await refusal(checkOutboundDestination(new URL('http://api.example.com:8080/'), { allowedHosts: ['*.example.com'] }));
    });

    it('lets a listed host reach private and loopback addresses', async () => {
      await expect(
        checkOutboundDestination(new URL('http://internal.example.com:9000/'), { allowedHosts: ['internal.example.com'] }),
      ).resolves.toEqual({ address: '10.1.2.3', family: 4 });
      await expect(
        checkOutboundDestination(new URL('http://localhost:4000/'), { allowedHosts: ['localhost:4000'] }),
      ).resolves.toEqual({ address: '127.0.0.1', family: 4 });
      await expect(
        checkOutboundDestination(new URL('http://[fd12::1]:8080/'), { allowedHosts: ['[fd12::1]:8080'] }),
      ).resolves.toEqual({ address: 'fd12::1', family: 6 });
    });

    it('never lets a listed host reach metadata, link-local, unspecified or multicast addresses', async () => {
      for (const [url, entry] of [
        ['http://metadata.example.com/', 'metadata.example.com'],
        ['http://169.254.169.254/', '169.254.169.254'],
        ['http://linklocal.example.com/', 'linklocal.example.com'],
        ['http://0.0.0.0:8080/', '0.0.0.0'],
        ['http://224.0.0.1/', '224.0.0.1'],
      ]) {
        const err = await refusal(checkOutboundDestination(new URL(url), { allowedHosts: [entry] }));
        expect(err.message).not.toMatch(/unless the client allowlist/);
      }
    });
  });
});

describe('readClientAllowedHosts', () => {
  it('reads allowedHosts from the client setting without creating it', () => {
    const getSetting = jest.fn().mockReturnValue({ data: { allowedHosts: ['a.example.com', 42, 'b.example.com:8443'] } });
    expect(readClientAllowedHosts({ partner: { getSetting } })).toEqual(['a.example.com', 'b.example.com:8443']);
    expect(getSetting).toHaveBeenCalledWith('workflow.restricted.outbound', { allowedHosts: [] }, false);
  });

  it('reads an empty list when there is no client, no setting or a malformed one', () => {
    expect(readClientAllowedHosts(undefined)).toEqual([]);
    expect(readClientAllowedHosts({ partner: null })).toEqual([]);
    expect(readClientAllowedHosts({ partner: { getSetting: () => ({ data: { allowedHosts: 'x' } }) } })).toEqual([]);
    expect(readClientAllowedHosts({ partner: { getSetting: () => { throw new Error('boom'); } } })).toEqual([]);
  });
});

describe('restrictedRequest with a fake transport', () => {
  it('connects to the address it checked and passes the request through', async () => {
    const dns = fakeResolver({ 'api.example.com': [PUBLIC_V4] });
    const { transport, requests } = fakeTransport(() => ({ body: '{"hello":"world"}' }));
    configureOutboundPolicy({ resolve: dns.resolve, transport });

    const response = await restrictedRequest('https://api.example.com/v1/items?q=1', {
      method: 'post',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
      body: '{"a":1}',
    });

    expect(response.status).toBe(200);
    expect(response.body.toString()).toBe('{"hello":"world"}');
    expect(response.redirects).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      address: PUBLIC_V4,
      family: 4,
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
    });
    expect(requests[0].url.toString()).toBe('https://api.example.com/v1/items?q=1');
    expect(requests[0].body?.toString()).toBe('{"a":1}');
  });

  it('never reaches the transport for a refused address', async () => {
    const { transport, requests } = fakeTransport();
    configureOutboundPolicy({ resolve: fakeResolver({}).resolve, transport });
    await refusal(restrictedRequest('http://169.254.169.254/latest/meta-data/'));
    expect(requests).toHaveLength(0);
  });

  it('uses the first DNS answer even when a later lookup of the same host would answer differently', async () => {
    // The first lookup answers with a public address, every later one with
    // loopback. The request must go to the address that was checked.
    const dns = fakeResolver({ 'rebind.example.com': [[PUBLIC_V4], ['127.0.0.1']] });
    const { transport, requests } = fakeTransport();
    configureOutboundPolicy({ resolve: dns.resolve, transport });

    await restrictedRequest('http://rebind.example.com/');

    expect(dns.calls).toEqual(['rebind.example.com']);
    expect(requests).toHaveLength(1);
    expect(requests[0].address).toBe(PUBLIC_V4);
  });

  it('refuses a redirect to a refused address and never requests it', async () => {
    const dns = fakeResolver({ 'api.example.com': [PUBLIC_V4] });
    const { transport, requests } = fakeTransport(() => ({
      status: 302,
      headers: { location: 'http://169.254.169.254/latest/meta-data/iam/' },
      body: '',
    }));
    configureOutboundPolicy({ resolve: dns.resolve, transport });

    const err = await refusal(restrictedRequest('https://api.example.com/start'));
    expect(err.code).toBe('OUTBOUND_REFUSED');
    expect(err.message).toMatch(/169\.254\.169\.254 is a metadata address/);
    expect(requests).toHaveLength(1);
  });

  it('refuses a redirect to a host whose answer is refused, and to another scheme or port', async () => {
    const dns = fakeResolver({ 'api.example.com': [PUBLIC_V4], 'inside.example.com': ['10.0.0.5'] });
    for (const location of ['http://inside.example.com/', 'file:///etc/passwd', 'http://api.example.com:2375/']) {
      const { transport, requests } = fakeTransport(() => ({ status: 301, headers: { location }, body: '' }));
      configureOutboundPolicy({ resolve: dns.resolve, transport });
      await refusal(restrictedRequest('https://api.example.com/'));
      expect(requests).toHaveLength(1);
    }
  });

  it('re-checks a relative redirect and follows it on the checked address', async () => {
    const dns = fakeResolver({ 'api.example.com': [[PUBLIC_V4], [PUBLIC_V4_B]] });
    const { transport, requests } = fakeTransport((_req, i) =>
      i === 0 ? { status: 307, headers: { location: '/moved' }, body: '' } : { body: '{"done":true}' },
    );
    configureOutboundPolicy({ resolve: dns.resolve, transport });

    const response = await restrictedRequest('https://api.example.com/start', { method: 'PUT', body: 'x' });
    expect(response.redirects).toBe(1);
    expect(response.url).toBe('https://api.example.com/moved');
    expect(dns.calls).toEqual(['api.example.com', 'api.example.com']);
    expect(requests.map((r) => [r.address, r.method, r.body?.toString()])).toEqual([
      [PUBLIC_V4, 'PUT', 'x'],
      [PUBLIC_V4_B, 'PUT', 'x'],
    ]);
  });

  it('turns a POST into a GET on 303 and drops credentials on a cross-origin redirect', async () => {
    const dns = fakeResolver({ 'api.example.com': [PUBLIC_V4], 'cdn.example.net': [PUBLIC_V4_B] });
    const { transport, requests } = fakeTransport((_req, i) =>
      i === 0 ? { status: 303, headers: { location: 'https://cdn.example.net/result' }, body: '' } : {},
    );
    configureOutboundPolicy({ resolve: dns.resolve, transport });

    await restrictedRequest('https://api.example.com/submit', {
      method: 'POST',
      headers: { Authorization: 'Bearer secret', Cookie: 'a=b', 'Content-Type': 'application/json', 'X-Trace': '1' },
      body: '{}',
    });
    expect(requests[1].method).toBe('GET');
    expect(requests[1].body).toBeUndefined();
    expect(requests[1].headers).toEqual({ 'x-trace': '1' });
  });

  it(`stops after ${OUTBOUND_MAX_REDIRECTS} redirects`, async () => {
    const dns = fakeResolver({ 'api.example.com': [PUBLIC_V4] });
    const { transport, requests } = fakeTransport((_req, i) => ({
      status: 302,
      headers: { location: `/hop/${i + 1}` },
      body: '',
    }));
    configureOutboundPolicy({ resolve: dns.resolve, transport });

    const err = await refusal(restrictedRequest('https://api.example.com/hop/0'));
    expect(err.code).toBe('OUTBOUND_TOO_MANY_REDIRECTS');
    expect(requests).toHaveLength(OUTBOUND_MAX_REDIRECTS + 1);
  });

  it('returns a redirect as it is when redirects are not to be followed', async () => {
    const dns = fakeResolver({ 'api.example.com': [PUBLIC_V4] });
    const { transport, requests } = fakeTransport(() => ({
      status: 302,
      headers: { location: 'http://127.0.0.1/' },
      body: '',
    }));
    configureOutboundPolicy({ resolve: dns.resolve, transport });

    const response = await restrictedRequest('https://api.example.com/', { followRedirects: false });
    expect(response.status).toBe(302);
    expect(requests).toHaveLength(1);
  });

  it('times out a resolution that does not answer', async () => {
    configureOutboundPolicy({ resolve: () => new Promise(() => undefined), transport: fakeTransport().transport });
    const started = Date.now();
    const err = await refusal(restrictedRequest('https://slow-dns.example.com/', { timeoutMs: 150 }));
    expect(err.code).toBe('OUTBOUND_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('caps the requested timeout at the configured maximum', async () => {
    process.env[ENV_OUTBOUND_TIMEOUT_MS] = '120';
    configureOutboundPolicy({ resolve: () => new Promise(() => undefined), transport: fakeTransport().transport });
    const started = Date.now();
    const err = await refusal(restrictedRequest('https://slow-dns.example.com/', { timeoutMs: 60_000 }));
    expect(err.code).toBe('OUTBOUND_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('gives the transport the size cap and the time that is left', async () => {
    process.env[ENV_OUTBOUND_MAX_RESPONSE_BYTES] = '2048';
    const { transport, requests } = fakeTransport();
    configureOutboundPolicy({ resolve: fakeResolver({ 'api.example.com': [PUBLIC_V4] }).resolve, transport });
    await restrictedRequest('https://api.example.com/', { timeoutMs: 5000 });
    expect(requests[0].maxResponseBytes).toBe(2048);
    expect(requests[0].timeoutMs).toBeGreaterThan(0);
    expect(requests[0].timeoutMs).toBeLessThanOrEqual(5000);
  });
});

describe('pinnedLookup', () => {
  it('answers in both callback shapes node uses', () => {
    const lookup = pinnedLookup('93.184.215.14', 4);
    const single = jest.fn();
    lookup('any.example.com', { family: 0 }, single);
    expect(single).toHaveBeenCalledWith(null, '93.184.215.14', 4);
    const all = jest.fn();
    lookup('any.example.com', { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [{ address: '93.184.215.14', family: 4 }]);
    const noOptions = jest.fn();
    lookup('any.example.com', noOptions);
    expect(noOptions).toHaveBeenCalledWith(null, '93.184.215.14', 4);
  });
});

describe('restrictedRequest with the node transport, against a local server', () => {
  // The server listens on 127.0.0.1. The tests reach it through a host name
  // the fake resolver answers for and the allowlist names, because loopback
  // is otherwise refused.
  let server: http.Server;
  let port: number;
  let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  const seen: Array<{ host?: string; url?: string; method?: string }> = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ host: req.headers.host, url: req.url, method: req.method });
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    seen.length = 0;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('hello');
    };
  });

  it('connects to the checked address although a later lookup answers differently', async () => {
    // First answer: the local server. Any later answer: a documentation
    // address that nothing listens on. Only the first answer may be used.
    const dns = fakeResolver({ 'pinned.test': [['127.0.0.1'], ['192.0.2.55']] });
    configureOutboundPolicy({ resolve: dns.resolve });

    const response = await restrictedRequest(`http://pinned.test:${port}/path?x=1`, {}, { allowedHosts: [`pinned.test:${port}`] });

    expect(response.status).toBe(200);
    expect(response.body.toString()).toBe('hello');
    expect(dns.calls).toEqual(['pinned.test']);
    expect(seen).toEqual([{ host: `pinned.test:${port}`, url: '/path?x=1', method: 'GET' }]);
  });

  it('follows a redirect hop by hop and refuses one to a refused address', async () => {
    configureOutboundPolicy({ resolve: fakeResolver({ 'pinned.test': ['127.0.0.1'] }).resolve });
    handler = (req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/next' });
        res.end();
      } else if (req.url === '/next') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
      } else {
        res.end('unexpected');
      }
    };

    const err = await refusal(
      restrictedRequest(`http://pinned.test:${port}/start`, {}, { allowedHosts: [`pinned.test:${port}`] }),
    );
    expect(err.message).toMatch(/169\.254\.169\.254 is a metadata address/);
    expect(seen.map((s) => s.url)).toEqual(['/start', '/next']);
  });

  it('times out a server that does not answer', async () => {
    configureOutboundPolicy({ resolve: fakeResolver({ 'pinned.test': ['127.0.0.1'] }).resolve });
    handler = () => undefined; // never responds

    const started = Date.now();
    const err = await refusal(
      restrictedRequest(`http://pinned.test:${port}/hang`, { timeoutMs: 200 }, { allowedHosts: [`pinned.test:${port}`] }),
    );
    expect(err.code).toBe('OUTBOUND_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('refuses a body larger than the cap, streamed without a length', async () => {
    process.env[ENV_OUTBOUND_MAX_RESPONSE_BYTES] = '1024';
    configureOutboundPolicy({ resolve: fakeResolver({ 'pinned.test': ['127.0.0.1'] }).resolve });
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      for (let i = 0; i < 8; i++) res.write(Buffer.alloc(512, 97));
      res.end();
    };

    const err = await refusal(
      restrictedRequest(`http://pinned.test:${port}/big`, {}, { allowedHosts: [`pinned.test:${port}`] }),
    );
    expect(err.code).toBe('OUTBOUND_TOO_LARGE');
  });

  it('refuses an oversized body that arrives in a single write', async () => {
    process.env[ENV_OUTBOUND_MAX_RESPONSE_BYTES] = '1024';
    configureOutboundPolicy({ resolve: fakeResolver({ 'pinned.test': ['127.0.0.1'] }).resolve });
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.alloc(64 * 1024, 97));
    };
    // No Content-Length: the server sends it chunked.
    const err = await refusal(
      restrictedRequest(`http://pinned.test:${port}/big`, {}, { allowedHosts: [`pinned.test:${port}`] }),
    );
    expect(err.code).toBe('OUTBOUND_TOO_LARGE');
  });

  it('times out a body that is still arriving', async () => {
    configureOutboundPolicy({ resolve: fakeResolver({ 'pinned.test': ['127.0.0.1'] }).resolve });
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('first part');
      // ...and never the rest.
    };

    const started = Date.now();
    const err = await refusal(
      restrictedRequest(`http://pinned.test:${port}/drip`, { timeoutMs: 200 }, { allowedHosts: [`pinned.test:${port}`] }),
    );
    expect(err.code).toBe('OUTBOUND_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('fails a response cut off before its declared length', async () => {
    configureOutboundPolicy({ resolve: fakeResolver({ 'pinned.test': ['127.0.0.1'] }).resolve });
    handler = (_req, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.write('only a little');
      setTimeout(() => (res as http.ServerResponse & { socket?: { destroy(): void } }).socket?.destroy(), 20);
    };

    await expect(
      restrictedRequest(`http://pinned.test:${port}/cut`, {}, { allowedHosts: [`pinned.test:${port}`] }),
    ).rejects.toThrow();
  });

  it('refuses a body whose declared length is larger than the cap', async () => {
    process.env[ENV_OUTBOUND_MAX_RESPONSE_BYTES] = '1024';
    configureOutboundPolicy({ resolve: fakeResolver({ 'pinned.test': ['127.0.0.1'] }).resolve });
    handler = (_req, res) => {
      const body = Buffer.alloc(4096, 98);
      res.writeHead(200, { 'content-length': String(body.length) });
      res.end(body);
    };

    const err = await refusal(
      restrictedRequest(`http://pinned.test:${port}/big`, {}, { allowedHosts: [`pinned.test:${port}`] }),
    );
    expect(err.code).toBe('OUTBOUND_TOO_LARGE');
  });

  it('accepts a body at the cap', async () => {
    process.env[ENV_OUTBOUND_MAX_RESPONSE_BYTES] = '1024';
    configureOutboundPolicy({ resolve: fakeResolver({ 'pinned.test': ['127.0.0.1'] }).resolve });
    handler = (_req, res) => {
      res.end(Buffer.alloc(1024, 99));
    };
    const response = await restrictedRequest(`http://pinned.test:${port}/`, {}, { allowedHosts: [`pinned.test:${port}`] });
    expect(response.body.length).toBe(1024);
  });

  it('refuses the same server without the allowlist entry', async () => {
    configureOutboundPolicy({ resolve: fakeResolver({ 'pinned.test': ['127.0.0.1'] }).resolve });
    const err = await refusal(restrictedRequest(`http://pinned.test:${port}/`));
    expect(err.message).toMatch(/port \d+ is not allowed/);
    expect(seen).toHaveLength(0);
  });
});
