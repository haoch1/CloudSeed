import { test } from "node:test";
import assert from "node:assert/strict";
import { parseIpv4, parseIpv6, sortDnsRecords } from "../shared/dns.js";
import type { DnsRecord } from "../shared/types.js";

function makeRecord(
  id: string,
  type: string,
  name: string,
  content: string,
): DnsRecord {
  return { id, type, name, content, ttl: 1 };
}

test("parseIpv4 正确解析 IPv4 并拒绝前导零或越界分段", () => {
  assert.deepEqual(parseIpv4("8.217.10.13"), [8, 217, 10, 13]);
  assert.deepEqual(parseIpv4(" 0.0.0.0 "), [0, 0, 0, 0]);
  assert.equal(parseIpv4("01.2.3.4"), null);
  assert.equal(parseIpv4("256.1.1.1"), null);
  assert.equal(parseIpv4("1.2.3"), null);
});

test("parseIpv6 支持压缩、大小写及 IPv4 映射地址", () => {
  assert.deepEqual(parseIpv6("2001:DB8::1"), [
    0x2001, 0x0db8, 0, 0, 0, 0, 0, 1,
  ]);
  assert.deepEqual(parseIpv6("::1"), [0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(parseIpv6("::"), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(parseIpv6("::ffff:10.0.0.2"), [
    0, 0, 0, 0, 0, 0xffff, 0x0a00, 0x0002,
  ]);
  assert.equal(parseIpv6("2001::1::2"), null);
  assert.equal(parseIpv6("10.0.0.1::1"), null);
  assert.equal(parseIpv6("fe80::1%eth0"), null);
  assert.equal(parseIpv6("1:2:3:4:5:6:7:8:9"), null);
});

test("同域名多条 A 记录按 IPv4 数值升序排列且不影响其他记录顺序", () => {
  const input: DnsRecord[] = [
    makeRecord("1", "A", "gz.001071.xyz", "94.118.189.149"),
    makeRecord("2", "A", "gz.001071.xyz", "8.134.213.110"),
    makeRecord("3", "A", "hk1.001071.xyz", "47.243.194.85"),
    makeRecord("4", "A", "hk1.001071.xyz", "47.238.124.128"),
    makeRecord("5", "A", "hk1.001071.xyz", "8.217.10.13"),
    makeRecord("6", "A", "num.001071.xyz", "10.0.0.10"),
    makeRecord("7", "A", "num.001071.xyz", "10.0.0.2"),
    makeRecord("8", "CNAME", "www.001071.xyz", "001071.xyz"),
    makeRecord("9", "MX", "001071.xyz", "mail.001071.xyz"),
    makeRecord("10", "TXT", "001071.xyz", "v=spf1 ~all"),
  ];
  const snapshot = input.map((item) => item.content);

  const sorted = sortDnsRecords(input);

  assert.deepEqual(
    input.map((item) => item.content),
    snapshot,
  );
  assert.deepEqual(
    sorted.map((item) => `${item.type}:${item.name}:${item.content}`),
    [
      "A:gz.001071.xyz:8.134.213.110",
      "A:gz.001071.xyz:94.118.189.149",
      "A:hk1.001071.xyz:8.217.10.13",
      "A:hk1.001071.xyz:47.238.124.128",
      "A:hk1.001071.xyz:47.243.194.85",
      "A:num.001071.xyz:10.0.0.2",
      "A:num.001071.xyz:10.0.0.10",
      "CNAME:www.001071.xyz:001071.xyz",
      "MX:001071.xyz:mail.001071.xyz",
      "TXT:001071.xyz:v=spf1 ~all",
    ],
  );
});

test("同域名多条 AAAA 记录按 IPv6 数值升序排列", () => {
  const input: DnsRecord[] = [
    makeRecord("1", "AAAA", "v6.example.com", "2001:db8::10"),
    makeRecord("2", "AAAA", "v6.example.com", "::ffff:10.0.0.10"),
    makeRecord("3", "AAAA", "v6.example.com", "2001:0db8::2"),
    makeRecord("4", "AAAA", "v6.example.com", "::ffff:10.0.0.2"),
    makeRecord("5", "AAAA", "v6.example.com", "::1"),
  ];

  const sorted = sortDnsRecords(input);

  assert.deepEqual(
    sorted.map((item) => item.content),
    [
      "::1",
      "::ffff:10.0.0.2",
      "::ffff:10.0.0.10",
      "2001:0db8::2",
      "2001:db8::10",
    ],
  );
});

test("忽略域名大小写并将跨页非连续同域名记录聚拢到首次出现位置", () => {
  const input: DnsRecord[] = [
    makeRecord("1", "A", "hk1.example.com", "47.243.194.85"),
    makeRecord("2", "A", "other.example.com", "1.1.1.1"),
    makeRecord("3", "A", "HK1.example.com", "8.217.10.13"),
    makeRecord("4", "AAAA", "hk1.example.com", "2001:db8::2"),
    makeRecord("5", "AAAA", "hk1.example.com", "2001:db8::1"),
  ];

  const sorted = sortDnsRecords(input);

  assert.deepEqual(
    sorted.map((item) => `${item.id}:${item.type}:${item.content}`),
    [
      "3:A:8.217.10.13",
      "1:A:47.243.194.85",
      "2:A:1.1.1.1",
      "5:AAAA:2001:db8::1",
      "4:AAAA:2001:db8::2",
    ],
  );
});
