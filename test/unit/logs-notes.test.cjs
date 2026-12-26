'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_NOTES, validateLogNote, compileLogNotes, matchNote,
} = require('../../src/core/logs/notes.cjs');

const samples = {
  'ssh-accepted': ['sshd-session', 'Accepted keyboard-interactive/pam for alice from 203.0.113.8 port 22 ssh2'],
  'ssh-failed': ['sshd-session', 'Failed password for alice from 203.0.113.8 port 22 ssh2'],
  'ssh-invalid-user': ['sshd-session', 'Invalid user guest from 203.0.113.9 port 22'],
  'ssh-disconnect': ['sshd-session', 'Disconnected from user bob 1.2.3.4 port 22'],
  'ssh-kex-close': ['sshd-session', 'kex_exchange_identification: Connection closed by remote host'],
  'ssh-preauth-close': ['sshd-session', 'Connection closed by authenticating user alice 203.0.113.8 port 22 [preauth]'],
  'sudo-command': ['sudo', '    bob : TTY=pts/0 ; PWD=/home/bob ; USER=root ; COMMAND=/usr/bin/id'],
  'su-session': ['su', '(to root) alice on pts/0'],
  'pam-session-open': ['sshd', 'pam_unix(sshd:session): session opened for user alice(uid=1000) by (uid=0)'],
  'pam-session-close': ['sshd', 'pam_unix(sshd:session): session closed for user alice'],
  'cron-command': ['cron', '(root) CMD (/usr/local/bin/rotate)'],
  'systemd-starting': ['systemd', 'Starting OpenSSH server daemon...'],
  'systemd-started': ['systemd', 'Started OpenSSH server daemon.'],
  'systemd-stopped': ['systemd', 'Stopped OpenSSH server daemon.'],
  'systemd-failed': ['systemd', 'Failed to start Example service.'],
  'systemd-failed-state': ['systemd', 'Unit example.service entered failed state.'],
  'systemd-restart': ['systemd', 'nginx.service: Scheduled restart job, restart counter is at 5.'],
  'systemd-oom': ['systemd', 'nginx.service: A process of this unit has been killed by the OOM killer.'],
  'systemd-dependency': ['systemd', 'Dependency failed for Network Service.'],
  'systemd-failed-result': ['systemd', "nginx.service: Failed with result 'exit-code'."],
  'systemd-main-exit': ['systemd', 'nginx.service: Main process exited, code=exited, status=1/FAILURE'],
  'systemd-deactivated': ['systemd', 'nginx.service: Deactivated successfully.'],
  'logind-new-session': ['systemd-logind', "New session '5' of user 'bob' with class 'user'."],
  'logind-removed-session': ['systemd-logind', 'Session 5 logged out. Waiting for processes to exit.'],
  'dhcp-discover': ['dhclient', 'DHCPDISCOVER on eth0 to 255.255.255.255 port 67 interval 3'],
  'dhcp-offer': ['dhclient', 'DHCPOFFER of 192.0.2.10 from 192.0.2.1'],
  'dhcp-request': ['dhclient', 'DHCPREQUEST for 192.0.2.10 on eth0'],
  'dhcp-ack': ['dhclient', 'DHCPACK of 192.0.2.10 from 192.0.2.1'],
  'dhcp-nak': ['dhclient', 'DHCPNAK from 192.0.2.1'],
  'nm-dhcp-address': ['NetworkManager', '<info>  [1700000000.1234] dhcp4 (eth0): state changed new lease, address=192.168.1.5'],
  'networkd-dhcp-address': ['systemd-networkd', 'eth0: DHCPv4 address 192.0.2.10/24'],
  'dnsmasq-query': ['dnsmasq', 'query[HTTPS] example.com from 192.0.2.44'],
  'dnsmasq-forward': ['dnsmasq', 'forwarded example.com to 192.0.2.53'],
  'dnsmasq-reply': ['dnsmasq', 'reply example.com is 192.0.2.80'],
  'dnsmasq-cached': ['dnsmasq', 'cached example.com is 192.0.2.80'],
  'dnsmasq-dhcpack': ['dnsmasq', 'DHCPACK(br0) 192.168.1.5 aa:bb:cc:dd:ee:ff desktop'],
  'resolved-degraded-udp': ['systemd-resolved', 'Using degraded feature set UDP instead of UDP+EDNS0 for DNS server 1.1.1.1.'],
  'chrony-source': ['chronyd', 'Selected source 192.0.2.123'],
  'timesyncd-sync': ['systemd-timesyncd', 'Synchronized to time server 192.0.2.123:123 (ntp.example).'],
  'tls-verify-failed': ['curl', 'SSL certificate problem: certificate verify failed'],
  'http-access': ['nginx', '203.0.113.7 - - [30/May/2025:12:00:00 +0000] "GET /health HTTP/1.1" 200 17'],
  'nginx-upstream-timeout': ['nginx', '2025/05/30 12:00:00 [error] 12#12: *1 upstream timed out while reading response header from upstream, client: 203.0.113.7, server: example, request: "GET /"'],
  'wpa-connected': ['wpa_supplicant', 'wlan0: CTRL-EVENT-CONNECTED - Connection to 00:11:22:33:44:55 completed [id=0 id_str=]'],
  'wpa-handshake-failed': ['wpa_supplicant', 'wlan0: WPA: 4-Way Handshake failed - pre-shared key may be incorrect'],
  'mqtt-connected': ['mosquitto', '1700000000: New client connected from 192.0.2.44:51515 as sensor01 (p2, c1, k60).'],
  'mqtt-subscribe': ['mosquitto', '1700000000: Received SUBSCRIBE from sensor01'],
  'mqtt-disconnect': ['mosquitto', '1700000000: Client sensor01 disconnected.'],
  'kernel-link-up': ['kernel', 'r8169 0000:02:00.0 eth0: Link is Up - 1Gbps/Full - flow control rx/tx'],
  'kernel-link-down': ['kernel', 'r8169 0000:02:00.0 eth0: Link is Down'],
  'kernel-usb': ['kernel', 'usb 1-1: new SuperSpeed USB device number 4 using xhci_hcd'],
  'kernel-oom-kill': ['kernel', 'Memory cgroup out of memory: Killed process 771 (python3) total-vm:1000kB'],
  'kernel-segfault': ['kernel', 'python3[771]: segfault at 0 ip 00000000 sp 00000000 error 4'],
  'kernel-ext4-error': ['kernel', 'EXT4-fs error (device sda1): ext4_find_entry:1455: inode #2: comm ls: reading directory lblock 0'],
  'kernel-ufw-block': ['kernel', '[UFW BLOCK] IN=eth0 OUT= MAC= SRC=203.0.113.8 DST=192.0.2.10 LEN=40 PROTO=TCP SPT=1234 DPT=22'],
  'containerd-shim-disconnect': ['containerd', 'shim disconnected id=ab12 namespace=moby'],
  'bluetooth-connected': ['bluetoothd', 'Device 01:23:45:67:89:AB Connected: yes'],
  'avahi-record': ['avahi-daemon', 'Registering new address record for 192.0.2.5 on eth0.IPv4.'],
  'samba-session': ['smbd', 'pam_unix(samba:session): session opened for user alice(uid=1000) by (uid=0)'],
  'kernel-nfs-timeout': ['kernel', 'nfs: server 192.0.2.20 not responding, still trying'],
};

test('every built-in note has a matching daemon sample and a negative sample', () => {
  assert.equal(Object.keys(samples).length, DEFAULT_NOTES.length);
  const compiled = compileLogNotes();
  for (const rule of DEFAULT_NOTES) {
    const [app, message] = samples[rule.id] || [];
    assert.ok(app && message, `sample exists for ${rule.id}`);
    const hit = matchNote({ app, message }, compiled);
    assert.equal(hit?.ruleId, rule.id, `positive sample for ${rule.id}`);
    const negative = matchNote({ app, message: 'ordinary service heartbeat, no protocol event' }, compiled);
    assert.notEqual(negative?.ruleId, rule.id, `negative sample for ${rule.id}`);
    assert.equal(hit.source, 'builtin');
  }
});

test('built-in patterns cover sshd-session variants, dnsmasq numeric query types and kernel link forms', () => {
  const compiled = compileLogNotes();
  const samplesToCheck = [
    ['sshd-session', 'Disconnected from authenticating user bob 1.2.3.4 port 22 [preauth]', 'ssh-disconnect'],
    ['sshd-session', 'Disconnected from invalid user bob 1.2.3.4 port 22', 'ssh-disconnect'],
    ['dnsmasq', 'query[type=65] example.com from 192.0.2.44', 'dnsmasq-query'],
    ['kernel', 'igb 0000:01:00.0 eth0: igb: eth0 NIC Link is Up 1000 Mbps Full Duplex', 'kernel-link-up'],
  ];
  for (const [app, message, ruleId] of samplesToCheck) {
    assert.equal(matchNote({ app, message }, compiled)?.ruleId, ruleId, message);
  }
});

test('user notes always outrank built-ins and templates are bounded and sanitized', () => {
  const compiled = compileLogNotes({
    userSet: 'custom',
    userRules: [{
      id: 'custom-login',
      pattern: '^login (\\S+) from (\\S+)$',
      flags: 'i',
      note: '用户 $1 来自 $2 $$',
      color: '#12abef',
      priority: 0,
    }],
    builtinRules: [{
      id: 'builtin-login',
      pattern: '^login (\\S+) from (\\S+)$',
      flags: 'i',
      note: 'builtin $1',
      color: 'red',
      priority: 1000,
    }],
  });
  const hit = matchNote({ app: 'sshd', message: 'login alice\u001b[31m from 192.0.2.1' }, compiled);
  assert.equal(hit.ruleId, 'custom-login');
  assert.equal(hit.source, 'user');
  assert.equal(hit.sourceName, 'custom');
  assert.equal(hit.text, '用户 alice[31m 来自 192.0.2.1 $');
  assert.equal(hit.color, '#12abef');
});

test('note validation accepts app prefixes and rejects unknown capture references', () => {
  const rule = validateLogNote({
    id: 'test', app: 'sshd*', pattern: '(user) (\\d+)', flags: 'mi',
    note: '$1 has $2', color: 'yellow',
  });
  assert.equal(rule.app, 'sshd*');
  assert.equal(rule.flags, 'im');
  assert.throws(() => validateLogNote({
    id: 'bad-capture', pattern: '(one)', note: '$2', color: 'red',
  }), /missing capture/);
  assert.throws(() => validateLogNote({
    id: 'bad-app', app: 'ss*hd', pattern: 'x', note: 'x', color: 'red',
  }), /app must/);
});

test('disabled notes and disabled built-ins do not match', () => {
  const compiled = compileLogNotes({
    builtinEnabled: false,
    userRules: [{ id: 'off', enabled: false, pattern: 'event', note: 'off', color: 'red' }],
  });
  assert.equal(matchNote({ app: 'app', message: 'event' }, compiled), null);
});
