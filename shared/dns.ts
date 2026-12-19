import type { DnsRecord } from "./types.js";

const ipv4Pattern = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const hexGroupPattern = /^[0-9a-f]{1,4}$/;

export function parseIpv4(value: string): number[] | null {
  const match = ipv4Pattern.exec(value.trim());
  if (!match) return null;
  const octets: number[] = [];
  for (let index = 1; index <= 4; index++) {
    const segment = match[index];
    if (segment.length > 1 && segment.startsWith("0")) return null;
    const octet = Number(segment);
    if (octet < 0 || octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

function parseHexGroups(segments: string[]): number[] | null {
  const groups: number[] = [];
  for (const segment of segments) {
    if (!hexGroupPattern.test(segment)) return null;
    groups.push(Number.parseInt(segment, 16));
  }
  return groups;
}

function parseIpv4Tail(segment: string): {
  prefix: string | null;
  groups: number[];
} | null {
  const lastColon = segment.lastIndexOf(":");
  if (lastColon === 0) return null;
  const prefix = lastColon > 0 ? segment.slice(0, lastColon) : null;
  const ipv4 = parseIpv4(lastColon > 0 ? segment.slice(lastColon + 1) : segment);
  if (!ipv4) return null;
  return {
    prefix,
    groups: [(ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]],
  };
}

export function parseIpv6(value: string): number[] | null {
  const text = value.trim().toLowerCase();
  if (!text || text.includes("%")) return null;

  const doubleColonParts = text.split("::");
  if (doubleColonParts.length > 2) return null;

  if (doubleColonParts.length === 2) {
    const [leftRaw, rightRaw] = doubleColonParts;
    if (leftRaw.includes(".")) return null;

    const leftGroups = leftRaw ? parseHexGroups(leftRaw.split(":")) : [];
    if (!leftGroups) return null;

    let rightGroups: number[] | null = [];
    let tailGroups: number[] = [];
    if (rightRaw.includes(".")) {
      const tail = parseIpv4Tail(rightRaw);
      if (!tail) return null;
      rightGroups = tail.prefix ? parseHexGroups(tail.prefix.split(":")) : [];
      tailGroups = tail.groups;
    } else if (rightRaw) {
      rightGroups = parseHexGroups(rightRaw.split(":"));
    }
    if (!rightGroups) return null;

    const totalGroups =
      leftGroups.length + rightGroups.length + tailGroups.length;
    if (totalGroups >= 8) return null;

    const missing = new Array<number>(8 - totalGroups).fill(0);
    return [...leftGroups, ...missing, ...rightGroups, ...tailGroups];
  }

  let hexGroups: number[] | null;
  let tailGroups: number[] = [];
  if (text.includes(".")) {
    const tail = parseIpv4Tail(text);
    if (!tail || tail.prefix === null) return null;
    hexGroups = parseHexGroups(tail.prefix.split(":"));
    tailGroups = tail.groups;
  } else {
    hexGroups = parseHexGroups(text.split(":"));
  }
  if (!hexGroups || hexGroups.length + tailGroups.length !== 8) return null;
  return [...hexGroups, ...tailGroups];
}

export function compareIpRecords(left: DnsRecord, right: DnsRecord): number {
  const leftParts =
    left.type === "A"
      ? parseIpv4(left.content)
      : left.type === "AAAA"
        ? parseIpv6(left.content)
        : null;
  const rightParts =
    right.type === "A"
      ? parseIpv4(right.content)
      : right.type === "AAAA"
        ? parseIpv6(right.content)
        : null;

  if (leftParts && rightParts) {
    for (let index = 0; index < leftParts.length; index++) {
      if (leftParts[index] !== rightParts[index]) {
        return leftParts[index] - rightParts[index];
      }
    }
  } else if (leftParts || rightParts) {
    return leftParts ? -1 : 1;
  }

  const byContent = left.content.localeCompare(right.content, "en");
  if (byContent !== 0) return byContent;
  return left.id.localeCompare(right.id, "en");
}

export function sortDnsRecords(records: readonly DnsRecord[]): DnsRecord[] {
  const groups = new Map<string, DnsRecord[]>();
  for (const record of records) {
    if (record.type !== "A" && record.type !== "AAAA") continue;
    const key = `${record.type}:${record.name.toLowerCase()}`;
    const list = groups.get(key);
    if (list) list.push(record);
    else groups.set(key, [record]);
  }
  for (const list of groups.values()) {
    if (list.length > 1) list.sort(compareIpRecords);
  }

  const emitted = new Set<string>();
  const result: DnsRecord[] = [];
  for (const record of records) {
    if (record.type !== "A" && record.type !== "AAAA") {
      result.push(record);
      continue;
    }
    const key = `${record.type}:${record.name.toLowerCase()}`;
    if (emitted.has(key)) continue;
    emitted.add(key);
    result.push(...groups.get(key)!);
  }
  return result;
}
