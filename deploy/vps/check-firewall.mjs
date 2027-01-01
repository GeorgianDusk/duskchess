/** Compare saved Hetzner API responses with the intended inbound rules. This makes no requests. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";

const [serverPath, firewallPath, v4, v6, expectedIp, ...admins] = process.argv.slice(2);
assert.ok(expectedIp && isIP(expectedIp) === 4 && admins.length, "Supply server.json firewall.json ips-v4 ips-v6 <server-ipv4> and at least one approved SSH source CIDR");
const read = (path) => readFileSync(path, "utf8").trim();
const serverJson = JSON.parse(read(serverPath));
const firewallJson = JSON.parse(read(firewallPath));
const server = serverJson.server ?? serverJson;
const firewall = firewallJson.firewall ?? firewallJson;
assert.equal(server.public_net.ipv4.ip, expectedIp, "wrong game server");
assert.ok(Number.isInteger(firewall.id), "missing firewall ID");
assert.deepEqual(server.public_net.firewalls.map(({ id, status }) => [id, status]), [[firewall.id, "applied"]], "expected one applied firewall");

function sources(list, family) {
  for (const prefix of list) {
    const [address, bits, extra] = prefix.split("/");
    const version = isIP(address);
    assert.ok(version && (!family || version === family) && extra === undefined && /^[1-9]\d*$/.test(bits) && Number(bits) <= (version === 4 ? 32 : 128), prefix);
  }
  return list;
}
const edge = [...sources(read(v4).split(/\s+/), 4), ...sources(read(v6).split(/\s+/), 6)];
const expected = new Map([["22", sources(admins)], ["80", edge], ["443", edge]]);
const actual = new Map();
for (const rule of firewall.rules) {
  assert.equal(rule.direction, "in", "this template leaves outbound unrestricted");
  assert.equal(rule.protocol, "tcp");
  const port = String(rule.port);
  assert.ok(expected.has(port), `unexpected port ${port}`);
  assert.ok(rule.source_ips?.length, `missing sources on ${port}`);
  actual.set(port, [...(actual.get(port) ?? []), ...rule.source_ips]);
}
for (const [port, list] of expected) assert.deepEqual(new Set(actual.get(port)), new Set(list), `source mismatch on TCP ${port}`);
console.log(`Firewall ${firewall.id} on ${expectedIp} matches the approved SSH sources and ${edge.length} Cloudflare prefixes.`);
