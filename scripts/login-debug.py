#!/usr/bin/env python3
"""Login to AlgoHub via API and print a bearer token (debug helper)."""
import json, sys, urllib.request

BASE = 'http://localhost:3000'
def post(path, payload):
    req = urllib.request.Request(BASE + path,
                                 data=json.dumps(payload).encode(),
                                 headers={'Content-Type': 'application/json'})
    return json.load(urllib.request.urlopen(req))

lr = post('/api/auth/login', {'email': 'owner@algohub.local', 'password': 'Trade!Owner-2026#AH'})
print('login keys:', list(lr.keys()))
code = sys.argv[1]
mr = post('/api/auth/mfa', {'userId': lr.get('userId'), 'code': code})
print('mfa ok:', mr.get('ok') or bool(mr.get('token')), 'keys:', list(mr.keys()))
print('TOKEN=' + str(mr.get('token')))
