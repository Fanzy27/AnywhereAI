import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isAllowedTailscaleAuthUrl,
  isBlockedSsrfIp,
  isPrivateClientRemoteIp,
  isPrivateLanIpv4,
  isValidTailscaleHostname,
  normalizePairingPublicUrl,
  normalizeTailscaleHostname,
  parseStrictIpv6,
  validateCustomTunnelUrl,
} from '../src/personal-server.ts'

test('Tailscale hostname validator enforces strict >=3-label .ts.net regex', () => {
  assert.equal(normalizeTailscaleHostname('MacBook-Pro.tail8a3b2.ts.net.'), 'macbook-pro.tail8a3b2.ts.net')
  assert.equal(isValidTailscaleHostname('my-mac.tail1234.ts.net'), true)
  assert.equal(isValidTailscaleHostname('a.b.c.ts.net'), true)

  // Reject unsafe or malformed hostnames
  for (const bad of [
    '',
    'ts.net',
    'onlytwo.ts.net',
    '*.tail8a3b2.ts.net',
    'mac.tail8a3b2.ts.net:443',
    'mac.tail8a3b2.ts.net/foo',
    'mac.tail8a3b2.ts.net\r\nX-Injected: 1',
    'mac.tail8a3b2.evil.com',
    '-bad.tail8a3b2.ts.net',
    'bad-.tail8a3b2.ts.net',
    'has space.tail8a3b2.ts.net',
  ]) {
    assert.equal(isValidTailscaleHostname(bad), false, `expected invalid: ${JSON.stringify(bad)}`)
  }
})

test('Tailscale auth URL allowlist accepts only https://login.tailscale.com', () => {
  assert.equal(isAllowedTailscaleAuthUrl('https://login.tailscale.com/f/serve?node=n9k2a1'), true)
  assert.equal(isAllowedTailscaleAuthUrl('https://login.tailscale.com/a/1234567890'), true)
  assert.equal(isAllowedTailscaleAuthUrl('http://login.tailscale.com/f/serve'), false)
  assert.equal(isAllowedTailscaleAuthUrl('https://login.tailscale.com.evil.com/f/serve'), false)
  assert.equal(isAllowedTailscaleAuthUrl('https://user:pass@login.tailscale.com/f/serve'), false)
  assert.equal(isAllowedTailscaleAuthUrl('https://login.tailscale.com:8443/f/serve'), false)
  assert.equal(isAllowedTailscaleAuthUrl('javascript:alert(1)'), false)
})

test('validateCustomTunnelUrl requires single-FQDN https root origin and blocks SSRF/wildcards', () => {
  assert.deepEqual(validateCustomTunnelUrl('https://Mac-Hub.Example.COM/'), {
    ok: true,
    url: 'https://mac-hub.example.com',
    host: 'mac-hub.example.com',
    hostname: 'mac-hub.example.com',
  })
  assert.deepEqual(validateCustomTunnelUrl('https://hub.example.com:8443'), {
    ok: true,
    url: 'https://hub.example.com:8443',
    host: 'hub.example.com:8443',
    hostname: 'hub.example.com',
  })

  assert.equal(validateCustomTunnelUrl('http://hub.example.com').ok, false)
  assert.equal(validateCustomTunnelUrl('https://*.example.com').ok, false)
  assert.equal(validateCustomTunnelUrl('https://user:pw@hub.example.com').ok, false)
  assert.equal(validateCustomTunnelUrl('https://hub.example.com/subpath').ok, false)
  assert.equal(validateCustomTunnelUrl('https://hub.example.com?x=1').ok, false)
  assert.equal(validateCustomTunnelUrl('https://localhost').ok, false)
  assert.equal(validateCustomTunnelUrl('https://mac.local').ok, false)
  assert.equal(validateCustomTunnelUrl('https://127.0.0.1').ok, false)
  assert.equal(validateCustomTunnelUrl('https://192.168.1.5').ok, false)
  assert.equal(validateCustomTunnelUrl('https://169.254.169.254').ok, false)
  assert.equal(validateCustomTunnelUrl('https://[::1]').ok, false)
  // Non-canonical octal / hex / shorthand IPv4 & invalid TLDs & backslashes must be rejected
  for (const bad of [
    'https://0177.0.0.1',
    'https://0x7f.0.0.1',
    'https://127.1',
    'https://0x7f.1',
    'https://0177.1',
    'https://mac.example.123',
    'https://localhost.',
    'https://mac.local.',
    'https://evil.com\\foo',
  ]) {
    assert.equal(validateCustomTunnelUrl(bad).ok, false, `expected custom tunnel rejected: ${bad}`)
  }
})

test('isBlockedSsrfIp fails closed on non-canonical IPs and blocks loopback, RFC1918, CGNAT, metadata, ULA, multicast, and all reserved/mapped IPv6 forms', () => {
  for (const blocked of [
    '0.0.0.0',
    '0.1.2.3',
    '127.0.0.1',
    '127.10.20.30',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.100',
    '100.64.0.1',
    '100.100.100.100',
    '169.254.169.254',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1%en0',
    'fec0::1',
    'ff02::1',
    '64:ff9b::1',
    '0064:ff9b::127.0.0.1',
    '64:ff9b:1::127.0.0.1',
    '2002:7f00:0001::',
    '2001::1',
    '2001:db8::1',
    '100::1',
    '::127.0.0.1',
    '::ffff:0:127.0.0.1',
    '::ffff:127.0.0.1',
    '0:0:0:0:0:ffff:127.0.0.1',
    '0000:0000:0000:0000:0000:ffff:7f00:0001',
    '::ffff:7f00:0001',
    '::ffff:a9fe:a9fe',
    '::ffff:192.168.1.1',
    // Non-canonical / unparseable inputs must fail closed (true)
    '0177.0.0.1',
    '0x7f000001',
    '2130706433',
    '127.1',
    'not-an-ip',
    'localhost',
  ]) {
    assert.equal(isBlockedSsrfIp(blocked), true, `expected SSRF-blocked: ${blocked}`)
  }

  for (const allowed of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isBlockedSsrfIp(allowed), false, `expected public IP allowed: ${allowed}`)
  }

  assert.deepEqual(parseStrictIpv6('0:0:0:0:0:ffff:127.0.0.1'), [0, 0, 0, 0, 0, 0xffff, 0x7f00, 1])
  assert.equal(parseStrictIpv6('fc00:not-an-ip'), null)
  assert.equal(parseStrictIpv6('1::2::3'), null)
})

test('LAN private IPv4 and inbound private remote IP checks', () => {
  assert.equal(isPrivateLanIpv4('192.168.31.108'), true)
  assert.equal(isPrivateLanIpv4('10.0.0.42'), true)
  assert.equal(isPrivateLanIpv4('172.20.10.3'), true)
  assert.equal(isPrivateLanIpv4('127.0.0.1'), false)
  assert.equal(isPrivateLanIpv4('169.254.1.2'), false)
  assert.equal(isPrivateLanIpv4('100.64.0.2'), false)
  assert.equal(isPrivateLanIpv4('8.8.8.8'), false)
  assert.equal(isPrivateLanIpv4('0192.168.1.1'), false)

  assert.equal(isPrivateClientRemoteIp('192.168.31.5'), true)
  assert.equal(isPrivateClientRemoteIp('::ffff:192.168.31.5'), true)
  assert.equal(isPrivateClientRemoteIp('0:0:0:0:0:ffff:192.168.31.5'), true)
  assert.equal(isPrivateClientRemoteIp('::ffff:c0a8:1f05'), true)
  assert.equal(isPrivateClientRemoteIp('100.80.1.2'), true)
  assert.equal(isPrivateClientRemoteIp('fd00::1'), true)
  assert.equal(isPrivateClientRemoteIp('fe80::1%en0'), true)
  assert.equal(isPrivateClientRemoteIp('1.1.1.1'), false)
  assert.equal(isPrivateClientRemoteIp('169.254.169.254'), false)
  assert.equal(isPrivateClientRemoteIp('2606:4700::1'), false)
  // Reject malformed strings that merely share a private prefix
  assert.equal(isPrivateClientRemoteIp('fc00:not-an-ip'), false)
  assert.equal(isPrivateClientRemoteIp('fe80:garbage'), false)
  assert.equal(isPrivateClientRemoteIp('0192.168.1.1'), false)
})

test('normalizePairingPublicUrl filters loopback, unspecified, non-canonical IPv4, mapped IPv6 & metadata while keeping valid external origins', () => {
  assert.equal(normalizePairingPublicUrl('https://mac.tail8a3b2.ts.net/'), 'https://mac.tail8a3b2.ts.net')
  assert.equal(normalizePairingPublicUrl('http://192.168.31.108:47929'), 'http://192.168.31.108:47929')
  for (const bad of [
    'http://127.0.0.1:47921',
    'http://localhost:47921',
    'http://localhost.:47921',
    'http://[::1]:47921',
    'http://[::]:47921',
    'http://[0:0:0:0:0:0:0:1]:47921',
    'http://[0:0:0:0:0:ffff:127.0.0.1]:47921',
    'http://[::ffff:127.0.0.1]:47921',
    'http://0.0.0.0:47921',
    'http://0.1.2.3:47921',
    'http://0177.0.0.1:47921',
    'http://0x7f.0.0.1:47921',
    'http://127.1:47921',
    'http://2130706433:47921',
    'http://169.254.169.254',
    'https://user:pass@mac.example.com',
    'https://evil.com\\foo',
  ]) {
    assert.equal(normalizePairingPublicUrl(bad), undefined, `expected pairing URL rejected: ${bad}`)
  }
})
