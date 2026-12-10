#!/usr/bin/env python3
"""Read-only, on-demand Naver recruitment mail headers. Credentials stay in macOS Keychain."""
import ctypes
import ctypes.util
import email
import email.header
import getpass
from datetime import datetime, timezone, timedelta
from html.parser import HTMLParser
import imaplib
import json
import re
import subprocess
import sys
from email.utils import parsedate_to_datetime

SERVICE = 'org.starlightforge.naver-mail'
KEYWORDS = re.compile(r'채용|면접|입사지원|지원서|서류전형|합격|불합격|전형결과|인재영입|recruit|interview|job application|hiring', re.I)

# 파이썬이 모르는 한글 인코딩 별칭(예: cseuckr). 모르는 이름 하나 때문에 메일 조회 전체가 실패하지 않게 한다.
KOREAN_ALIASES = {'cseuckr': 'cp949', 'ks_c_5601-1987': 'cp949', 'ks_c_5601_1987': 'cp949', 'ksc5601': 'cp949', 'euckr': 'cp949', 'euc-kr': 'cp949', 'x-windows-949': 'cp949', 'ms949': 'cp949'}

def decode_bytes(data, charset):
    name = (charset or 'utf-8').strip().lower()
    try: return data.decode(KOREAN_ALIASES.get(name, name), errors='replace')
    except LookupError: return data.decode('utf-8', errors='replace')

def decode(value):
    return ''.join(decode_bytes(part, enc) if isinstance(part, bytes) else part for part, enc in email.header.decode_header(value or ''))[:500]

def setup():
    existing = subprocess.run(['/usr/bin/security', 'find-generic-password', '-s', SERVICE], capture_output=True, timeout=15)
    if existing.returncode == 0:
        raise ValueError('이미 연결된 계정이 있습니다. 키체인 접근에서 별빛공방 메일 항목을 삭제하고 다시 등록하세요.')
    account = input('네이버 아이디: ').strip().removesuffix('@naver.com')
    if not re.fullmatch(r'[A-Za-z0-9_-]{2,50}', account):
        raise ValueError('네이버 아이디를 확인해 주세요.')
    password = getpass.getpass('네이버 애플리케이션 비밀번호: ').encode()
    if not 1 <= len(password) <= 256:
        raise ValueError('비밀번호를 확인해 주세요.')
    # Keychain Services avoids passing a password in command-line arguments or files.
    security = ctypes.CDLL(ctypes.util.find_library('Security'))
    service, user = SERVICE.encode(), account.encode()
    security.SecKeychainAddGenericPassword.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_char_p, ctypes.c_uint32, ctypes.c_char_p, ctypes.c_uint32, ctypes.c_char_p, ctypes.c_void_p]
    result = security.SecKeychainAddGenericPassword(None, len(service), service, len(user), user, len(password), password, None)
    if result == -25299:
        raise ValueError('이미 등록된 계정입니다. 키체인 접근에서 기존 항목을 삭제하고 다시 등록하세요.')
    if result:
        raise RuntimeError('macOS 키체인에 저장하지 못했습니다.')
    print('키체인에 저장했습니다. 별빛공방에서 채용 메일을 확인하세요.')

def get_credentials():
    # Ask Keychain for the account and password separately; never print either.
    try:
        result = subprocess.run(['/usr/bin/security', 'find-generic-password', '-s', SERVICE], capture_output=True, text=True, timeout=15)
    except subprocess.TimeoutExpired:
        raise RuntimeError('Mac 키체인 접근 승인을 기다리다 시간이 초과됐습니다.')
    if result.returncode:
        raise RuntimeError('키체인에 네이버 메일이 연결되지 않았거나 접근이 허용되지 않았습니다.')
    account = re.search(r'"acct"<blob>="([^"\n]+)"', result.stdout)
    if not account or not re.fullmatch(r'[A-Za-z0-9_-]{2,50}', account.group(1)):
        raise RuntimeError('등록된 네이버 아이디를 확인할 수 없습니다.')
    try:
        secret = subprocess.run(['/usr/bin/security', 'find-generic-password', '-s', SERVICE, '-a', account.group(1), '-w'], capture_output=True, text=True, timeout=15)
    except subprocess.TimeoutExpired:
        raise RuntimeError('Mac 키체인 접근 승인을 기다리다 시간이 초과됐습니다.')
    if secret.returncode:
        raise RuntimeError('키체인 접근이 허용되지 않았습니다.')
    return account.group(1), secret.stdout.rstrip('\n')

class TextOnly(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.hidden = [], 0
    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style', 'head'): self.hidden += 1
        if tag in ('br', 'p', 'div', 'li', 'tr'): self.parts.append('\n')
    def handle_endtag(self, tag):
        if tag in ('script', 'style', 'head') and self.hidden: self.hidden -= 1
        if tag in ('p', 'div', 'li', 'tr'): self.parts.append('\n')
    def handle_data(self, data):
        if not self.hidden: self.parts.append(data)

def schedule_hints(raw):
    # Untrusted mail stays in this process. Only structured dates and kinds leave it.
    message = email.message_from_bytes(raw)
    parts = []
    for part in message.walk():
        if part.is_multipart() or part.get_content_disposition() == 'attachment': continue
        if part.get_content_type() not in ('text/plain', 'text/html'): continue
        payload = part.get_payload(decode=True)
        if not payload: continue
        text = decode_bytes(payload[:131072], part.get_content_charset())
        if part.get_content_type() == 'text/html':
            parser = TextOnly(); parser.feed(text); text = ''.join(parser.parts)
        parts.append(text[:60000])
    hints = []
    date_re = re.compile(r'(?<!\d)(20\d{2})[./년-]\s*(\d{1,2})[./월-]\s*(\d{1,2})(?:일)?(?!\d)')
    time_re = re.compile(r'(?:(오전|오후|AM|PM)\s*)?(\d{1,2})(?::([0-5]\d)|시(?:\s*([0-5]?\d)분)?)', re.I)
    previous_label = ''
    for line in '\n'.join(parts).splitlines()[:1500]:
        line = re.sub(r'\s+', ' ', line).strip()[:500]
        if not line or line.startswith('>'): continue
        context = re.search(r'면접|인터뷰|전형|제출|접수|마감|interview|deadline', line, re.I)
        if not context and previous_label: line = previous_label + ' ' + line
        previous_label = line if context and not date_re.search(line) else ''
        if not re.search(r'면접|인터뷰|전형|제출|접수|마감|interview|deadline', line, re.I): continue
        dates = list(date_re.finditer(line))
        if len(dates) != 1: continue
        date = dates[0]
        try: day = datetime(int(date[1]), int(date[2]), int(date[3])).strftime('%Y-%m-%d')
        except ValueError: continue
        remainder = line[date.end():]
        times = list(time_re.finditer(remainder))
        hourminute = None
        if len(times) == 1:
            t = times[0]; h = int(t[2]); minute = int(t[3] or t[4] or 0); marker = (t[1] or '').upper()
            if marker in ('오후','PM') and 1 <= h <= 11: h += 12
            elif marker in ('오전','AM') and h == 12: h = 0
            if h < 24: hourminute = f'{h:02d}:{minute:02d}'
        kind = 'task' if re.search(r'제출|접수|마감|deadline', line, re.I) and not re.search(r'면접|인터뷰|interview', line, re.I) else 'event'
        hint = {'date': day, 'time': hourminute, 'kind': kind}
        if hint not in hints: hints.append(hint)
        if len(hints) >= 4: break
    return hints

def collect(include_schedule=False):
    account, password = get_credentials()
    mail = imaplib.IMAP4_SSL('imap.naver.com', 993, timeout=20)
    try:
        mail.login(account, password)
        status, _ = mail.select('INBOX', readonly=True)
        if status != 'OK':
            raise RuntimeError('받은 메일함을 열 수 없습니다.')
        status, data = mail.uid('search', None, 'ALL')
        if status != 'OK':
            raise RuntimeError('메일 목록을 조회하지 못했습니다.')
        ids = data[0].split()[-100:][::-1]
        items = []
        for uid in ids:
            status, parts = mail.uid('fetch', uid, '(BODY.PEEK[HEADER.FIELDS (SUBJECT FROM DATE)])')
            if status != 'OK':
                raise RuntimeError('메일 헤더를 조회하지 못했습니다.')
            raw = next((part[1] for part in parts if isinstance(part, tuple)), None)
            if not raw:
                continue
            msg = email.message_from_bytes(raw)
            subject, sender = decode(msg.get('Subject')), decode(msg.get('From'))
            if not KEYWORDS.search(subject + ' ' + sender):
                continue
            try:
                date = parsedate_to_datetime(msg.get('Date')).isoformat()
            except (TypeError, ValueError, OverflowError):
                date = ''
            item = {'subject': subject, 'sender': sender, 'date': date}
            if include_schedule:
                try:
                    received = parsedate_to_datetime(msg.get('Date'))
                    if received.tzinfo is None: received = received.replace(tzinfo=timezone.utc)
                    recent = datetime.now(timezone.utc) - timedelta(days=7) <= received <= datetime.now(timezone.utc) + timedelta(days=1)
                except (TypeError, ValueError, OverflowError): recent = False
                if recent:
                    status, body_parts = mail.uid('fetch', uid, '(BODY.PEEK[]<0.131072>)')
                    if status != 'OK': raise RuntimeError('채용 메일 본문을 조회하지 못했습니다.')
                    body_raw = next((part[1] for part in body_parts if isinstance(part, tuple)), None)
                    if body_raw: item['scheduleHints'] = schedule_hints(body_raw)
            items.append(item)
        return {'items': items, 'scanned': len(ids), 'limit': 100, 'method': '제목·발신자 키워드'}
    finally:
        try: mail.logout()
        except Exception: pass

if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['setup']:
            setup()
        elif sys.argv[1:] in (['collect'], ['collect-schedule']):
            print(json.dumps(collect(include_schedule=sys.argv[1:] == ['collect-schedule']), ensure_ascii=False))
        else:
            raise ValueError('지원하지 않는 명령입니다.')
    except Exception as exc:
        print(json.dumps({'error': str(exc) if isinstance(exc, (ValueError, RuntimeError)) else '메일 연결 또는 조회에 실패했습니다. IMAP 설정과 인증 상태를 확인해 주세요.'}, ensure_ascii=False))
        sys.exit(1)
