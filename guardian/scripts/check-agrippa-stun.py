#!/usr/bin/env python3
"""One STUN binding request, independent of account/relay connectivity."""
import argparse
import ipaddress
import json
import os
import socket
import struct


def binding(host, port, timeout=5):
    transaction = os.urandom(12)
    cookie = 0x2112A442
    packet = struct.pack('!HHI12s', 0x0001, 0, cookie, transaction)
    address = socket.getaddrinfo(host, port, type=socket.SOCK_DGRAM)[0]
    with socket.socket(address[0], socket.SOCK_DGRAM) as sock:
        sock.settimeout(timeout)
        sock.connect(address[4])
        sock.send(packet)
        response = sock.recv(2048)
    if len(response) < 20:
        raise ValueError('Short STUN response')
    kind, length, actual_cookie, actual_tx = struct.unpack('!HHI12s', response[:20])
    if (kind, actual_cookie, actual_tx) != (0x0101, cookie, transaction):
        raise ValueError('Invalid STUN binding response')
    end = 20 + length
    if len(response) < end:
        raise ValueError('Truncated STUN response')
    offset = 20
    while offset + 4 <= end:
        attr, size = struct.unpack('!HH', response[offset:offset + 4])
        offset += 4
        data = response[offset:offset + size]
        if len(data) != size:
            raise ValueError('Truncated STUN attribute')
        if attr == 0x0020 and size >= 8:
            family = data[1]
            mapped_port = struct.unpack('!H', data[2:4])[0] ^ (cookie >> 16)
            count = {1: 4, 2: 16}.get(family)
            if count is None or size != 4 + count:
                raise ValueError('Invalid STUN address family')
            mask = struct.pack('!I', cookie) + transaction
            ip = ipaddress.ip_address(bytes(a ^ b for a, b in zip(data[4:], mask[:count])))
            return {'stun': f'{host}:{port}', 'reflected_ip': str(ip), 'reflected_port': mapped_port}
        offset += (size + 3) & ~3
    raise ValueError('STUN response lacks XOR-MAPPED-ADDRESS')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('host')
    parser.add_argument('--port', type=int, default=3478)
    args = parser.parse_args()
    print(json.dumps(binding(args.host, args.port)))
